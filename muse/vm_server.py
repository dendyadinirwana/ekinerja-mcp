#!/usr/bin/env python3
"""VM adapter for the e-Kinerja BKN MCP server.

The upstream repo server (`index.js`) stays byte-for-byte identical to
GitHub. On macOS it can refresh its token from Dia; on this Linux VM it
cannot. This stdio MCP server exposes the same eight tools and delegates
authenticated API calls to `vault_api.py`, where the Bearer credential is
supplied by Muse's Secure Vault surrogate. Raw tokens are never accepted,
printed, or written to disk by this adapter.
"""
import datetime
import json
import re
import sys
import urllib.parse

import vault_api

TOOLS = [
    {
        "name": "ekinerja_status",
        "description": "Cek status autentikasi dan profil pegawai yang sedang login di e-Kinerja BKN.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "ekinerja_set_token",
        "description": "Di VM, token diatur lewat kartu aman Muse, bukan dikirim sebagai argumen tool.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "token": {
                    "type": "string",
                    "description": "Tidak dipakai di VM. Masukkan token segar lewat kartu aman Muse.",
                }
            },
        },
    },
    {
        "name": "ekinerja_list_skp",
        "description": "Ambil daftar Sasaran Kinerja Pegawai (SKP) aktif pada tanggal tertentu.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "date": {
                    "type": "string",
                    "description": "Format tanggal YYYY-MM-DD (default hari ini)",
                }
            },
        },
    },
    {
        "name": "ekinerja_list_rhk",
        "description": "Ambil daftar Rencana Hasil Kerja (RHK) dari suatu SKP.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "skp_id": {
                    "type": "string",
                    "description": "ID SKP aktif, 32 karakter hex (ambil dari hasil ekinerja_list_skp)",
                }
            },
            "required": ["skp_id"],
        },
    },
    {
        "name": "ekinerja_list_renaksi",
        "description": "Ambil daftar Rencana Aksi (Renaksi) per SKP dan periode.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "skp_id": {"type": "string", "description": "ID SKP"},
                "periode_id": {"type": "string", "description": "ID Periode SKP"},
            },
            "required": ["skp_id", "periode_id"],
        },
    },
    {
        "name": "ekinerja_get_daily_activities",
        "description": "Melihat daftar log aktivitas kinerja harian pada tanggal tertentu.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "skp_id": {"type": "string", "description": "ID SKP"},
                "date": {
                    "type": "string",
                    "description": "Format tanggal YYYY-MM-DD",
                },
            },
            "required": ["skp_id", "date"],
        },
    },
    {
        "name": "ekinerja_add_daily_activity",
        "description": "Menambahkan laporan aktivitas/progres kinerja harian baru.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "skp_id": {"type": "string", "description": "ID SKP"},
                "date": {"type": "string", "description": "Tanggal kegiatan (YYYY-MM-DD)"},
                "kegiatan": {"type": "string", "description": "Uraian aktivitas/kegiatan yang dilaksanakan"},
                "start": {"type": "string", "description": "Jam mulai (format HH:mm, contoh 08:00)"},
                "end": {"type": "string", "description": "Jam selesai (format HH:mm, contoh 10:00)"},
                "satuan_activity": {"type": "string", "description": "Satuan hasil (misal: Dokumen, Kegiatan, Laporan)"},
                "realisasi_activity": {"type": "number", "description": "Jumlah realisasi capaian (contoh: 1)"},
                "is_selesai": {
                    "type": "string",
                    "enum": ["0"],
                    "description": "Di VM wajib 0 agar Rencana Aksi tidak terkunci.",
                },
                "rhk_id": {"type": "string", "description": "ID RHK terkait"},
                "rhk_bagian": {"type": "string", "description": "Bagian RHK (misal: utama / tambahan)"},
                "renaksi_id": {"type": "string", "description": "ID Rencana Aksi terkait"},
                "periode_id": {"type": "string", "description": "ID Periode SKP"},
                "bukti_eviden": {"type": "string", "description": "URL link bukti dukung (Google Drive, Zoom, dsb)"},
                "indikator_id": {"type": "string", "description": "ID Indikator terkait"},
            },
            "required": ["skp_id", "date", "kegiatan", "start", "end"],
        },
    },
    {
        "name": "ekinerja_delete_daily_activity",
        "description": "Menghapus progres kegiatan harian yang keliru.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "activity_id": {
                    "type": "string",
                    "description": "ID aktivitas harian yang ingin dihapus",
                }
            },
            "required": ["activity_id"],
        },
    },
]

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TIME_RE = re.compile(r"^\d{2}:\d{2}$")


def text_result(text, is_error=False):
    result = {"content": [{"type": "text", "text": text}]}
    if is_error:
        result["isError"] = True
    return result


def json_result(status, data):
    text = data if isinstance(data, str) else json.dumps(data, indent=2, ensure_ascii=False)
    if status >= 400:
        return text_result(f"Status {status}.\n{text}", is_error=True)
    return text_result(text)


def require(args, *names):
    missing = [name for name in names if not str(args.get(name, "")).strip()]
    if missing:
        raise ValueError("argumen wajib kosong: " + ", ".join(missing))


def valid_date(value):
    if not DATE_RE.match(value):
        raise ValueError("tanggal harus YYYY-MM-DD")
    datetime.date.fromisoformat(value)
    return value


def q(value):
    return urllib.parse.quote(str(value), safe="")


def handle_tool(name, args):
    if not isinstance(args, dict):
        raise ValueError("arguments harus object")

    if name == "ekinerja_set_token":
        return text_result(
            "Token VM tidak diterima lewat argumen tool. "
            "Masukkan token segar lewat kartu aman Muse, lalu panggil ekinerja_status.",
            is_error=True,
        )

    if name == "ekinerja_status":
        status, data = vault_api.request("GET", "/api/pegawai/profil_singkat")
        if status == 200:
            return text_result(
                "Autentikasi Aktif.\nData Profil:\n"
                + json.dumps(data, indent=2, ensure_ascii=False)
            )
        detail = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
        return text_result(
            f"Autentikasi Belum Aktif (Status {status}).\n"
            "Perbarui token lewat kartu aman Muse.\n"
            f"Detail: {detail}",
            is_error=True,
        )

    if name == "ekinerja_list_skp":
        date = valid_date(args.get("date") or datetime.date.today().isoformat())
        return json_result(*vault_api.request("GET", f"/api/daily_activity/list_skp?date={q(date)}"))

    if name == "ekinerja_list_rhk":
        require(args, "skp_id")
        return json_result(*vault_api.request("GET", f"/api/daily_activity/{q(args['skp_id'])}/rhk"))

    if name == "ekinerja_list_renaksi":
        require(args, "skp_id", "periode_id")
        path = (
            f"/api/daily_activity/{q(args['skp_id'])}/renaksi"
            f"?periode_id={q(args['periode_id'])}"
        )
        return json_result(*vault_api.request("GET", path))

    if name == "ekinerja_get_daily_activities":
        require(args, "skp_id", "date")
        date = valid_date(args["date"])
        path = f"/api/daily_activity/harian?date={q(date)}&skp_id={q(args['skp_id'])}"
        return json_result(*vault_api.request("GET", path))

    if name == "ekinerja_add_daily_activity":
        require(args, "skp_id", "date", "kegiatan", "start", "end")
        date = valid_date(args["date"])
        if not TIME_RE.match(args["start"]) or not TIME_RE.match(args["end"]):
            raise ValueError("jam harus HH:mm")
        if str(args.get("is_selesai", "0")) != "0":
            raise ValueError("is_selesai wajib 0 di adapter VM")
        if len(args["kegiatan"]) > 250:
            raise ValueError("kegiatan maksimal 250 karakter")

        payload = {
            "skp_id": args["skp_id"],
            "periode_id": args.get("periode_id"),
            "renaksi_id": args.get("renaksi_id"),
            "renaksi_organisasi_id": None,
            "rhk_id": args.get("rhk_id"),
            "rhk_organisasi_id": None,
            "kegiatan": args["kegiatan"],
            "ref_kegiatan_id": None,
            "bukti_eviden": args.get("bukti_eviden"),
            "start": args["start"],
            "end": args["end"],
            "date": date,
            "date_formatted": date,
            "realisasi": None,
            "realisasi_activity": args.get("realisasi_activity", 1),
            "satuan_activity": args.get("satuan_activity") or "Kegiatan",
            "is_selesai": "0",
            "timezone": "Asia/Jakarta",
        }
        if args.get("rhk_id"):
            payload["rhk"] = {"id": args["rhk_id"], "bagian": args.get("rhk_bagian") or "utama"}
        if args.get("renaksi_id"):
            payload["renaksi"] = {"id": args["renaksi_id"], "is_trajectory": "0"}
        if args.get("indikator_id"):
            payload["indikator"] = {"id": args["indikator_id"]}
        return json_result(*vault_api.request("POST", "/api/daily_activity", payload))

    if name == "ekinerja_delete_daily_activity":
        require(args, "activity_id")
        return json_result(
            *vault_api.request("DELETE", f"/api/daily_activity/{q(args['activity_id'])}")
        )

    raise ValueError(f"Tool unknown: {name}")


def send(message):
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        msg_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "ekinerja-bkn-mcp-vm", "version": "1.0.0"},
                },
            })
        elif method == "notifications/initialized":
            continue
        elif method == "ping":
            send({"jsonrpc": "2.0", "id": msg_id, "result": {}})
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            try:
                result = handle_tool(params.get("name"), params.get("arguments") or {})
                send({"jsonrpc": "2.0", "id": msg_id, "result": result})
            except Exception as exc:
                send({
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": text_result(f"Gagal: {exc}", is_error=True),
                })
        elif msg_id is not None:
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            })


if __name__ == "__main__":
    main()
