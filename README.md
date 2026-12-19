# e-Kinerja MCP Server

[![CI](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/ci.yml)
[![Release](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/release.yml/badge.svg)](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/release.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](#design-notes)

A dependency-free [Model Context Protocol](https://modelcontextprotocol.io) server for **e-Kinerja BKN** (`kinerja.bkn.go.id`). It exposes the SKP, RHK, Renaksi, and daily-activity endpoints as MCP tools over stdio, so any MCP-capable assistant can read and file your daily performance report without leaving the chat.

> Official government service, unofficial client. This project is not affiliated with or endorsed by BKN.

---

## Features

- **12 tools** covering the daily-activity workflow end to end: profile check, SKP, RHK, Renaksi, read/add/delete daily progress.
- **Zero runtime dependencies** — plain Node.js standard library, one file, no build step.
- **JSON-RPC 2.0 over stdio** (`protocolVersion: 2024-11-05`), compatible with any MCP client.
- **Automatic token & cookie acquisition** on macOS: extracts fresh Keycloak SSO Bearer tokens directly from Dia browser's LevelDB storage, reads and decrypts session cookies from the Dia SQLite profile, and automatically refreshes expired credentials without manual interaction.
- **Local-only credential storage** in `~/.ekinerja_config.json`; nothing is sent anywhere except the e-Kinerja API.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js **18+** | Uses global `fetch`. |
| macOS *(optional)* | Only for auto-cookie extraction from Dia; other platforms can use a Bearer token instead. |
| `sqlite3` CLI | Only for the Dia cookie path. Preinstalled on macOS. |
| An e-Kinerja BKN account | You must be able to log in at `kinerja.bkn.go.id`. |

## Quick start

No install needed once the package is on npm — point your MCP client
at `npx`:

```json
{
  "mcpServers": {
    "ekinerja-bkn": {
      "command": "npx",
      "args": ["-y", "ekinerja-bkn-mcp"]
    }
  }
}
```

A ready-to-copy version is in `.mcp.json.example`. Per client:

- **Claude Code:** `claude mcp add ekinerja-bkn -- npx -y ekinerja-bkn-mcp`
- **Codex:** add the `mcpServers` block above to `~/.codex/config.toml` as `[mcp_servers.ekinerja-bkn]` with `command = "npx"` and `args = ["-y", "ekinerja-bkn-mcp"]`.
- **Cursor / Claude Desktop / other stdio clients:** paste the `mcpServers` block into the client's MCP settings.
- **Muse (Meta):** use the adapter in `muse/` — see `muse/README.md`. It authenticates through Muse's Secure Vault instead of a local config file.

From source instead:

```bash
git clone https://github.com/dendyadinirwana/ekinerja-mcp.git
cd ekinerja-mcp
node --check index.js
npm test          # offline protocol handshake, no API calls
```

There is nothing to install — the server has no dependencies.
Maintainers publish with `npm publish` (the package is publish-ready:
`bin`, `files`, and `publishConfig` are set in `package.json`).

## Configuration

### Register the server with an MCP client

With the npm package, `npx` is enough (see Quick start). From a source checkout, point your client at the absolute path of `index.js`:

```json
{
  "mcpServers": {
    "ekinerja-bkn": {
      "command": "node",
      "args": ["/absolute/path/to/ekinerja-mcp/index.js"]
    }
  }
}
```

For a repo-local install, `args` can be `["./index.js"]` with `cwd` set to the checkout. The same block works for Claude Desktop, Claude Code, Codex, OpenCode, and other stdio MCP clients.

### Authenticate

Three paths, in order of priority:

1. **Automatic token extraction (macOS).** With an active session on `kinerja.bkn.go.id` in Dia, Ardia, Arc, Chrome, Brave or Edge, the server reads the `si-kinerja` Keycloak Bearer token from that browser's Local Storage (LevelDB) whenever the stored token is missing or expired. Another Chromium profile can be set with `browser_profile` in the config or `EKINERJA_BROWSER_PROFILE`. Chromium writes Local Storage to disk with a delay: if a fresh login is not picked up, quit the browser once (Cmd+Q).
2. **Dia cookies (macOS).** With an active Dia session, the server copies the Cookies SQLite DB to a temp file, unlocks the `Dia Safe Storage` Keychain item, decrypts the AES-128-CBC values, and reuses the session cookies.
3. **Manual Bearer token (all platforms, verified 18 Dec 2026).** The web app no longer stores the token in `localStorage`, `sessionStorage`, IndexedDB, or a JavaScript-readable cookie, and the web session cookie alone is not enough: API calls with only cookies return `401`. The token only travels in the `Authorization` header of the app's own requests after sign-in, so take it from DevTools Network:
   1. Open DevTools, tab **Network**, enable **Keep log**.
   2. Sign out, then sign in again at `kinerja.bkn.go.id` until the SKP page loads.
   3. Right-click the `profil_awal` request with status `200`, choose **Copy**, then **Copy as cURL**.
   4. Open `tools/token-helper.html` from this repo in your browser, paste the copied cURL text, and click the button. It extracts just the Bearer token and copies it to your clipboard, entirely locally; nothing is sent anywhere.
   5. Pass the token to `ekinerja_set_token` (or your client's secure credential entry, if it has one). Never paste the token into a chat, an issue, or a commit.

   The token is short-lived, roughly 20-30 minutes, so file several dates in one session instead of one date per sign-in.

**Easiest: the token script (macOS and Windows).** From a checkout:

```bash
node tools/get-token.mjs          # or: npm run token
```

Or just double-click: `tools/Ambil Token e-Kinerja.app` on macOS
(first time: right-click, Open, Open again, since it is unsigned),
`tools/Ambil Token e-Kinerja.bat` on Windows. See `tools/BACA-DULU.txt`. The script first scans your Chromium browser
profiles (Dia, Ardia, Arc, Chrome, Brave, Edge) for a still-valid
`si-kinerja` token. If none is found, it opens Chrome or Edge with a
dedicated profile, waits for you to sign in to e-Kinerja, and captures
the `Authorization` header automatically, no DevTools needed. The
token lands on your clipboard; `--save` also writes it to
`~/.ekinerja_config.json`, `--print` shows it, `--no-browser` only
scans profiles. The browser-capture path needs Node 22+.

Verify with `ekinerja_status`. A `200` returns your short profile; anything else means the session is missing or expired.

`~/.ekinerja_config.json` is plain text. Keep it readable by you only:

```bash
chmod 600 ~/.ekinerja_config.json
```

## Tools

| Tool | Arguments | What it does |
|---|---|---|
| `ekinerja_status` | — | Checks the session and returns the logged-in employee's short profile. |
| `ekinerja_set_token` | `token` | Stores a Bearer JWT taken from the `Authorization` header of a signed-in request (see Authenticate). |
| `ekinerja_form_context` | `date` | One call before filling the form: active SKP, the RHK of each, and the activities already filed that day. |
| `ekinerja_list_skp` | `date` | Lists active SKP for a date (`YYYY-MM-DD`, defaults to today). |
| `ekinerja_list_rhk` | `skp_id` | Lists the RHK belonging to one SKP. |
| `ekinerja_list_renaksi` | `skp_id`, `periode_id` | Lists Renaksi for a SKP and period. |
| `ekinerja_get_daily_activities` | `skp_id`, `date` | Reads existing daily activity logs for a date. |
| `ekinerja_add_daily_activity` | `skp_id`, `date`, `kegiatan`, `start`, `end` + optional `rhk_id`, `rhk_bagian`, `renaksi_id`, `periode_id`, `indikator_id`, `satuan_activity`, `realisasi_activity`, `is_selesai`, `bukti_eviden` | Files a daily progress entry. Defaults: `realisasi_activity: 1`, `satuan_activity: "Kegiatan"`, `is_selesai: "0"`. `dry_run: true` validates and shows the payload without sending. |
| `ekinerja_add_daily_activities` | `items[]` + shared defaults (`skp_id`, `date`, `rhk_id`, ...), `dry_run` | Files a whole day at once. Every item is validated first (time format, end after start, overlapping hours); if any fails, nothing is sent. Stops early on 401/403. |
| `ekinerja_draft_from_evidence` | `date`, optional `max_kegiatan`, `skp_id` | Builds a day's draft from `Rekap-Evidence-*.xlsx` in your evidence folder: descriptions, 08:00-12:00 / 13:00-17:00 slots, `renaksi_id`, `rhk_id` and a `bukti_eviden` link per item, plus warnings for anything to check. Sends nothing. |
| `ekinerja_set_evidence_dir` | `path` | Saves the path of the evidence folder. Optional: the server looks for a `05-Evidence` folder under Google Drive for desktop on its own. |
| `ekinerja_delete_daily_activity` | `activity_id` | Deletes a daily entry filed by mistake. |

### Example session

```text
user      > Cek SKP aktif hari ini, lalu tampilkan RHK-nya.
assistant > ekinerja_list_skp { "date": "2026-11-11" }
          > ekinerja_list_rhk { "skp_id": "<skp_id from ekinerja_list_skp>" }
          > ...
```

For a report, the shortest flow is `ekinerja_form_context` → `ekinerja_add_daily_activities` (try it with `dry_run: true` first). The step-by-step flow `ekinerja_list_skp` → `ekinerja_list_rhk` → `ekinerja_list_renaksi` → `ekinerja_add_daily_activity` still works.

Failed API calls (401, 422, 5xx, timeouts) come back with `isError: true` and a short hint, so the assistant can tell a rejected entry from a saved one. Dates default to today in WIB (Asia/Jakarta).

### Filing from your evidence folder

If you keep a daily recap of evidence (`Rekap-Evidence-YYYYMMDD.xlsx` in `<month>/<YYYYMMDD>/`, or `Rekap-Evidence-YYYYMM-gabungan.xlsx` in the month folder, e.g. `11 November/`), the whole day takes two calls:

```text
user      > Isi e-Kinerja tanggal 2 November dari evidence, dry run dulu.
assistant > ekinerja_draft_from_evidence { "date": "2026-11-02" }
          > ekinerja_add_daily_activities { ...draft, "skp_id": "<skp_id>", "dry_run": true }
```

- The recap's first sheet needs at least `Tanggal` and `Isi Pesan`. `Jam Pesan (WIB)`, `Jenis Kegiatan`, `Jenis Evidence`, `Nama File` and `Link Drive` are used when present.
- The evidence link is the first `Link Drive` URL. Without one, on macOS the Google Drive file id of the file named in `Nama File` (under `dokumen/` or `media/`) is used. Folder links built from a date name are ignored and reported, never filed.
- Renaksi are matched by keywords from a catalog: `renaksi_catalog` in `~/.ekinerja_config.json`, else `renaksi_catalog.json` in the evidence folder, else `RENAKSI_CATALOG` in an `ekin_processor.py` there. Each entry is `{ "id", "rhk_id", "deskripsi", "satuan", "keywords": [...] }`. Rows with no keyword match fall back to `renaksi_default_id`, an entry with `"default": true`, or the processor's own default, and are flagged.

### Offline simulation

```bash
npm run simulate
```

Starts a local mock of the e-Kinerja API and runs the full workflow against it: login, form context, single and batch input, dry run, validation errors, a 422 from the server, delete, and an expired token. Nothing is sent to `kinerja.bkn.go.id`.

| Environment variable | Purpose |
|---|---|
| `EKINERJA_BASE_URL` | API base URL (default `https://kinerja.bkn.go.id`). |
| `EKINERJA_CONFIG_PATH` | Config file path (default `~/.ekinerja_config.json`). |
| `EKINERJA_DISABLE_BROWSER=1` | Skip Dia token and cookie extraction. |
| `EKINERJA_TIMEOUT_MS` | Request timeout (default `30000`). |
| `EKINERJA_EVIDENCE_DIR` | Evidence folder (overrides `evidence_dir` in the config). |

`npm test` also runs `test/evidence.mjs`, which builds a made-up evidence folder with `.xlsx` recaps and checks the draft.

### Filing guidance (verified in production use, 18 Dec 2026)

- **30-day hard limit.** The API rejects a daily activity older than 30 days with `Batas pengisian kinerja harian adalah 30 hari`. Exactly 30 days old still passes; 31 days fails. File a date no later than 30 days after it, and work oldest-first when clearing a backlog.
- **Check before filing.** Always read the date first with `ekinerja_get_daily_activities` to avoid duplicates, and read it back after filing to confirm the entry count and IDs.
- **8 net hours per day.** A full day is 8 working hours, typically `08:00-12:00` plus `13:00-17:00` with the `12:00-13:00` break excluded. One activity fills both blocks, two activities split 4+4, and more activities split so the day still totals 8 hours. When an activity has a real scheduled time, keep it and extend the last entry to reach 8 hours.
- **Keep `is_selesai: "0"`.** Marking an entry finished locks its Rencana Aksi; leave it open unless you mean to close it.
- **Description limit.** Keep `kegiatan` at or under 250 characters.
- **Evidence.** Put a real evidence link in `bukti_eviden` (Drive file, document, or meeting link) instead of leaving it empty.
- **CSRF.** For Bearer requests the Sanctum handshake may not return an `XSRF-TOKEN` cookie; that is fine, proceed without CSRF headers and keep the `Referer`.

## How it works

```mermaid
flowchart LR
    A[MCP client] -- JSON-RPC 2.0 / stdio --> B[index.js]
    B --> C{Auth resolution}
    C -->|GET + saved cookie| D[~/.ekinerja_config.json]
    C -->|write or no cookie| E[Sanctum /sanctum/csrf-cookie]
    E -->|fails| F[Dia Cookies SQLite + Keychain]
    D --> G[fetch kinerja.bkn.go.id/api/...]
    E --> G
    F --> G
    G --> H[JSON result back to the client]
```

Endpoints used:

```text
GET    /api/pegawai/profil_singkat
GET    /api/daily_activity/list_skp?date=YYYY-MM-DD
GET    /api/daily_activity/{skp_id}/rhk
GET    /api/daily_activity/{skp_id}/renaksi?periode_id=...
GET    /api/daily_activity/harian?date=YYYY-MM-DD&skp_id=...
POST   /api/daily_activity
DELETE /api/daily_activity/{activity_id}
GET    /sanctum/csrf-cookie
```

Responses are passed through verbatim as pretty-printed JSON, so the assistant sees exactly what the API returned.

## Security

- Credentials live only in `~/.ekinerja_config.json` and the OS Keychain. They are never logged, printed, or committed; `.gitignore` blocks the config file and CI fails the build if it ever appears in git.
- The Dia cookie path reads a **copy** of the browser database in the temp directory and deletes it immediately after the query.
- The server writes to your real e-Kinerja record. `ekinerja_add_daily_activity` and `ekinerja_delete_daily_activity` change live data — review the entry before approving it in your client.
- Read-only by preference: grant the assistant read tools first (`status`, `list_*`, `get_*`) and enable the write tools deliberately.
- Do not commit `~/.ekinerja_config.json`, HAR captures, or screenshots containing a token. Revoke by logging out of e-Kinerja and clearing the file.

## CI and releases

| Workflow | Trigger | What it does |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | push / PR to `main`, manual | Syntax check plus the stdio protocol smoke test on Node 18, 20 and 22; a hygiene job that rejects committed credentials and unexpected dependencies. |
| [`release.yml`](.github/workflows/release.yml) | tag `v*.*.*`, manual | Re-runs the smoke test, checks the tag against `package.json`, builds a zip bundle and publishes a GitHub release. |

Cut a release:

```bash
npm version 1.0.1 --no-git-tag-version
git commit -am "chore: release 1.0.1"
git tag v1.0.1
git push origin main --tags
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Autentikasi Belum Aktif (Status 401)` | Session expired. Call `ekinerja_set_token` with a fresh JWT, or sign in again in Dia. |
| `Status 419` on write | CSRF mismatch. The server refreshes Sanctum cookies on every write; retry once, then re-authenticate. |
| Dia cookies not found | Dia is not signed in to `kinerja.bkn.go.id`, or the Keychain prompt was declined. Use the token path instead. |
| `sqlite3: command not found` | Install the SQLite CLI, or use the token path. |
| Tool list empty in the client | The client cannot execute `node`, or the path in `args` is relative. Use an absolute path. |
| CI hygiene job fails | A credential or a dependency crept into the repo. Check `git ls-files` for `.ekinerja_config.json`. |

## Project layout

```text
.
├── index.js                 # server: tools, auth, JSON-RPC loop
├── package.json
├── test/smoke.mjs           # offline handshake + tools/list test
└── .github/workflows/
    ├── ci.yml
    └── release.yml
```

## Design notes

- **No dependencies, single file.** The server is meant to be copied into an MCP client config and left running; a lockfile and a `node_modules` tree would only add supply-chain surface.
- **No HTTP transport.** stdio keeps the session local and needs no port, tunnel, or auth shim in front of the server.
- **Pass-through responses.** Raw API JSON is returned instead of a normalized schema, so upstream field changes stay visible instead of being silently dropped.

## License

MIT. Free and open source — use it, fork it, ship it. See [LICENSE](LICENSE).

### Login otomatis (safecard)

`tools/auto-login.mjs` login sendiri pakai NIP + password + OTP TOTP lokal,
lalu menyimpan Bearer token ke `~/.ekinerja_config.json`. Kredensial dibaca
dari env `EKINERJA_NIP`, `EKINERJA_PASSWORD`, `EKINERJA_TOTP_SECRET`, atau
file `~/.ekinerja_safecard.json` (`{"nip","password","otp_secret"}`, chmod
600). Secret boleh base32 polos atau `otpauth://` URI. OTP dihitung lokal
(RFC 6238), tidak ada panggilan ke 2fa.live. Kredensial tidak pernah
dicetak dan tidak diekspos sebagai tool MCP. Butuh Node 22+ dan Chrome/Edge.

```bash
node tools/auto-login.mjs
```

### Login Playwright (jalur utama)

`tools/login-ekinerja.mjs` adalah jalur login yang terbukti jalan:
Playwright membuka ASN Digital, klik `#btn-login`, isi `#username` dan
`#password`, klik `#kc-login`, isi OTP dari secret TOTP lokal ke
`input[name="otp"]`, lalu menangkap Bearer token dari header
`Authorization` request API e-Kinerja (mis. `profil_awal` status 200).
Token tidak dicari di localStorage. Kredensial dibaca dari
`~/.ekinerja_safecard.json` (chmod 600) atau `.env` lokal, lihat
`.env.example`. File `.env` dan safecard tidak pernah di-commit.

### Cara mendapatkan secret OTP 32 karakter

Script login membuat kode MFA sendiri dari secret TOTP 32 karakter.
Secret itu hanya ditampilkan **sekali**, waktu MFA pertama kali
diaktifkan atau di-reset di ASN Digital. Kalau dulu kamu langsung scan
QR tanpa menyimpan secret-nya, kamu harus reset MFA untuk mendapatkan
secret baru.

Langkahnya:

1. Login ASN Digital seperti biasa, buka pengaturan keamanan / MFA
   akun kamu, pilih aktifkan atau reset MFA (authenticator app).
2. Halaman setup menampilkan QR code dan, di bawah atau di sampingnya,
   teks secret 32 karakter (huruf A-Z dan angka 2-7), kadang di balik
   tautan "tidak bisa scan" / "masukkan kunci secara manual".
3. **Simpan secret 32 karakter itu sekarang juga** di tempat aman,
   misalnya password manager. Ini satu-satunya kesempatan melihatnya.
   Siapa pun yang memegang secret ini bisa membuat kode OTP kamu
   selamanya, jadi jangan kirim ke chat, email, atau situs generator
   OTP pihak ketiga seperti 2fa.live.
4. Daftarkan secret yang sama ke Google Authenticator seperti biasa:
   scan QR-nya, atau pilih "Masukkan kunci penyiapan" lalu tempel
   secret 32 karakter itu. Dengan begitu HP kamu dan script memakai
   kunci yang sama dan menghasilkan kode yang sama.
5. Selesaikan verifikasi MFA di halaman setup dengan kode 6 digit dari
   Google Authenticator supaya MFA-nya aktif.
6. Isi secret yang sama ke safecard lokal kamu
   (`~/.ekinerja_safecard.json`, chmod 600) atau `.env` lokal
   (`EKINERJA_TOTP_SECRET`), lihat `.env.example`. File itu jangan
   pernah di-commit.
7. Uji: jalankan `node tools/login-ekinerja.mjs`. Kalau OTP ditolak,
   biasanya secret di safecard tidak sama dengan yang terdaftar, atau
   jam komputer tidak sinkron. Samakan dulu, baru coba lagi.

Ingat: reset MFA mengganti secret lama. Sesudah reset, Google
Authenticator dan safecard harus sama-sama memakai secret baru,
kalau tidak salah satunya akan selalu ditolak.
