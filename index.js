#!/usr/bin/env node

/**
 * e-Kinerja BKN MCP Server
 * Standalone JSON-RPC 2.0 stdio MCP server for e-Kinerja BKN (kinerja.bkn.go.id)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const crypto = require('crypto');
const readline = require('readline');

// Both can be overridden, which the offline simulation uses to point the
// server at a mock API and a throwaway config file.
const CONFIG_PATH = process.env.EKINERJA_CONFIG_PATH || path.join(os.homedir(), '.ekinerja_config.json');
const BASE_URL = (process.env.EKINERJA_BASE_URL || 'https://kinerja.bkn.go.id').replace(/\/+$/, '');
const DISABLE_BROWSER = process.env.EKINERJA_DISABLE_BROWSER === '1';
const REQUEST_TIMEOUT_MS = Number(process.env.EKINERJA_TIMEOUT_MS) || 30000;
const TIMEZONE = 'Asia/Jakarta';

function loadConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      // ignore
    }
  }
  return {};
}

function saveConfig(cfg) {
  // The file holds a bearer token: keep it readable by the owner only.
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch (e) {
    // ignore (e.g. filesystems without POSIX permissions)
  }
}

/** Today's date in WIB as YYYY-MM-DD (toISOString would give UTC, i.e. yesterday before 07:00 WIB). */
function todayLocal() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

class ValidationError extends Error {}

function requireString(args, key) {
  const v = args[key];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw new ValidationError(`Argumen '${key}' wajib diisi.`);
  }
  return String(v).trim();
}

function validId(value, key) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new ValidationError(`Argumen '${key}' tidak valid: hanya huruf, angka, '-' dan '_' (dapat: ${JSON.stringify(value)}).`);
  }
  return value;
}

function validDate(value, key = 'date') {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (!m || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw new ValidationError(`Argumen '${key}' harus tanggal valid format YYYY-MM-DD (dapat: ${JSON.stringify(value)}).`);
  }
  return value;
}

function validTime(value, key) {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(value);
  if (!m || +m[1] > 23 || +m[2] > 59) {
    throw new ValidationError(`Argumen '${key}' harus jam format HH:mm, contoh 08:00 (dapat: ${JSON.stringify(value)}).`);
  }
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function minutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function qs(params) {
  return new URLSearchParams(params).toString();
}

/**
 * Automatically extracts e-Kinerja cookies from Dia browser's Cookies SQLite DB
 */
function getDiaCookies() {
  if (DISABLE_BROWSER || process.platform !== 'darwin') return null;
  try {
    const cookieDb = path.join(os.homedir(), 'Library/Application Support/Dia/User Data/Default/Cookies');
    if (!fs.existsSync(cookieDb)) return null;

    const tempDb = path.join(os.tmpdir(), `dia_cookies_${Date.now()}.db`);
    fs.copyFileSync(cookieDb, tempDb);

    const pw = execSync('security find-generic-password -s "Dia Safe Storage" -w 2>/dev/null').toString().trim();
    if (!pw) {
      if (fs.existsSync(tempDb)) fs.unlinkSync(tempDb);
      return null;
    }

    const key = crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1');
    const iv = Buffer.alloc(16, 0x20);

    const query = "SELECT host_key, name, hex(encrypted_value) FROM cookies WHERE host_key = 'kinerja.bkn.go.id';";
    const output = execSync(`sqlite3 "${tempDb}" "${query}" 2>/dev/null`).toString().trim();
    if (fs.existsSync(tempDb)) fs.unlinkSync(tempDb);

    if (!output) return null;

    const cookieParts = [];
    let xsrfToken = '';

    for (const line of output.split('\n')) {
      const [host, name, hexVal] = line.split('|');
      if (!hexVal) continue;
      const buf = Buffer.from(hexVal, 'hex');
      if (buf.subarray(0, 3).toString() === 'v10') {
        const encData = buf.subarray(3);
        const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
        decipher.setAutoPadding(false);
        const dec = Buffer.concat([decipher.update(encData), decipher.final()]);
        let raw = dec.subarray(32);
        const pad = raw[raw.length - 1];
        if (pad > 0 && pad <= 16) {
          raw = raw.subarray(0, raw.length - pad);
        }
        const val = raw.toString('utf8');
        if (name === 'XSRF-TOKEN') xsrfToken = val;
        cookieParts.push(`${name}=${encodeURIComponent(val)}`);
      }
    }

    return {
      cookieHeader: cookieParts.join('; '),
      xsrfToken
    };
  } catch (err) {
    return null;
  }
}

function isJwtValid(tok) {
  if (!tok || typeof tok !== 'string') return false;
  const parts = tok.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && payload.exp && payload.exp > Math.floor(Date.now() / 1000) + 30;
  } catch (e) {
    return false;
  }
}

/**
 * Automatically extracts fresh e-Kinerja Bearer token from Dia browser's LevelDB Local Storage
 */
function getDiaToken() {
  if (DISABLE_BROWSER || process.platform !== 'darwin') return null;
  try {
    const ldbDir = path.join(os.homedir(), 'Library/Application Support/Dia/User Data/Default/Local Storage/leveldb');
    if (!fs.existsSync(ldbDir)) return null;

    const files = fs.readdirSync(ldbDir)
      .filter(f => f.endsWith('.ldb') || f.endsWith('.log'))
      .map(f => ({ name: f, time: fs.statSync(path.join(ldbDir, f)).mtimeMs }))
      .sort((a, b) => b.time - a.time);

    const target = Buffer.from('_https://kinerja.bkn.go.id\x00\x01token');
    let bestToken = null;
    let bestExp = 0;

    for (const file of files) {
      const fullPath = path.join(ldbDir, file.name);
      const data = fs.readFileSync(fullPath);
      let idx = 0;
      while (true) {
        idx = data.indexOf(target, idx);
        if (idx === -1) break;
        const sub = data.subarray(idx, idx + 4000).toString('utf8');
        const match = sub.match(/eyJ[a-zA-Z0-9_\-]+\.eyJ[a-zA-Z0-9_\-]+\.[a-zA-Z0-9_\-]+/);
        if (match) {
          const jwt = match[0];
          try {
            const p = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
            if (p.azp === 'si-kinerja' && p.exp && p.exp > Math.floor(Date.now() / 1000)) {
              if (p.exp > bestExp) {
                bestExp = p.exp;
                bestToken = jwt;
              }
            }
          } catch (e) {}
        }
        idx += target.length;
      }
      if (bestToken && bestExp > Math.floor(Date.now() / 1000) + 3600) break;
    }
    return bestToken;
  } catch (err) {
    return null;
  }
}

async function getSanctumCookies() {
  try {
    const csrfRes = await fetch(`${BASE_URL}/sanctum/csrf-cookie`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const setCookies = csrfRes.headers.getSetCookie ? csrfRes.headers.getSetCookie() : [csrfRes.headers.get('set-cookie')].filter(Boolean);
    let xsrfToken = '';
    const cookieMap = {};

    for (const sc of setCookies) {
      const parts = sc.split(';');
      const [nameVal] = parts;
      const eqIdx = nameVal.indexOf('=');
      const k = nameVal.slice(0, eqIdx).trim();
      const v = nameVal.slice(eqIdx + 1).trim();
      cookieMap[k] = v;
      if (k === 'XSRF-TOKEN') {
        xsrfToken = decodeURIComponent(v);
      }
    }

    const cookieHeader = Object.entries(cookieMap).map(([k, v]) => `${k}=${v}`).join('; ');
    return { cookieHeader, xsrfToken };
  } catch (e) {
    return null;
  }
}

async function requestApi(endpoint, options = {}, retryOnAuth = true) {
  const config = loadConfig();
  let cookieHeader = config.cookieHeader;
  let xsrfToken = config.xsrfToken;
  let token = config.token;

  if (!isJwtValid(token)) {
    const diaTok = getDiaToken();
    if (diaTok) {
      token = diaTok;
      config.token = diaTok;
      saveConfig(config);
    }
  }

  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET' || !cookieHeader) {
    const sanctum = await getSanctumCookies();
    if (sanctum && sanctum.cookieHeader) {
      cookieHeader = sanctum.cookieHeader;
      xsrfToken = sanctum.xsrfToken;
    } else {
      const diaData = getDiaCookies();
      if (diaData) {
        cookieHeader = diaData.cookieHeader;
        xsrfToken = diaData.xsrfToken;
      }
    }
  }

  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ...(options.headers || {})
  };

  if (cookieHeader) headers['Cookie'] = cookieHeader;
  if (xsrfToken) headers['X-XSRF-TOKEN'] = xsrfToken;
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let res;
  try {
    res = await fetch(`${BASE_URL}${endpoint}`, {
      ...options,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? `timeout setelah ${REQUEST_TIMEOUT_MS / 1000} detik` : err.message;
    return { status: 0, data: { message: `Gagal menghubungi ${BASE_URL}: ${reason}` } };
  }

  const contentType = res.headers.get('content-type') || '';
  let data;
  const raw = await res.text();
  if (contentType.includes('application/json')) {
    try {
      data = JSON.parse(raw);
    } catch (e) {
      data = raw;
    }
  } else {
    data = raw;
  }

  // If token was rejected, auto-refresh from Dia and retry once
  if ((res.status === 401 || (res.status === 500 && endpoint.startsWith('/api/daily_activity'))) && retryOnAuth) {
    const freshDiaTok = getDiaToken();
    if (freshDiaTok && freshDiaTok !== token) {
      config.token = freshDiaTok;
      saveConfig(config);
      return requestApi(endpoint, options, false);
    }
  }

  return { status: res.status, data };
}

// Tool Definitions
const ACTIVITY_PROPERTIES = {
  skp_id: { type: 'string', description: 'ID SKP (ambil dari ekinerja_form_context atau ekinerja_list_skp)' },
  date: { type: 'string', description: 'Tanggal kegiatan (YYYY-MM-DD)' },
  kegiatan: { type: 'string', description: 'Uraian aktivitas/kegiatan yang dilaksanakan' },
  start: { type: 'string', description: 'Jam mulai (format HH:mm, contoh 08:00)' },
  end: { type: 'string', description: 'Jam selesai (format HH:mm, contoh 10:00)' },
  satuan_activity: { type: 'string', description: 'Satuan hasil (misal: Dokumen, Kegiatan, Laporan). Default: Kegiatan' },
  realisasi_activity: { type: 'number', description: 'Jumlah realisasi capaian. Default: 1' },
  is_selesai: { type: 'string', enum: ['0', '1'], description: 'Apakah kegiatan selesai (1) atau belum (0). Default: 0' },
  rhk_id: { type: 'string', description: 'ID RHK terkait' },
  rhk_bagian: { type: 'string', description: 'Bagian RHK (misal: utama / tambahan). Default: utama' },
  renaksi_id: { type: 'string', description: 'ID Rencana Aksi terkait' },
  periode_id: { type: 'string', description: 'ID Periode SKP' },
  bukti_eviden: { type: 'string', description: 'URL link bukti dukung (Google Drive, Zoom, dsb)' },
  indikator_id: { type: 'string', description: 'ID Indikator terkait' }
};

const DRY_RUN_PROPERTY = {
  type: 'boolean',
  description: 'Kalau true, hanya validasi dan tampilkan payload tanpa mengirim ke e-Kinerja. Default: false'
};

const TOOLS = [
  {
    name: 'ekinerja_status',
    description: 'Cek status autentikasi dan profil pegawai yang sedang login di e-Kinerja BKN.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'ekinerja_set_token',
    description: 'Set Bearer token autentikasi e-Kinerja BKN (diambil dari localStorage.token saat login di browser).',
    inputSchema: {
      type: 'object',
      properties: {
        token: {
          type: 'string',
          description: 'Nilai JWT access token dari localStorage.token di kinerja.bkn.go.id'
        }
      },
      required: ['token']
    }
  },
  {
    name: 'ekinerja_form_context',
    description: 'Langkah pertama sebelum input harian: dalam satu panggilan ambil SKP aktif, RHK tiap SKP, dan kegiatan harian yang sudah terisi pada tanggal tersebut. Pakai ID dari sini untuk ekinerja_add_daily_activity / ekinerja_add_daily_activities.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Format tanggal YYYY-MM-DD (default hari ini, WIB)' }
      }
    }
  },
  {
    name: 'ekinerja_list_skp',
    description: 'Ambil daftar Sasaran Kinerja Pegawai (SKP) aktif pada tanggal tertentu.',
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'Format tanggal YYYY-MM-DD (default hari ini, WIB)'
        }
      }
    }
  },
  {
    name: 'ekinerja_list_rhk',
    description: 'Ambil daftar Rencana Hasil Kerja (RHK) dari suatu SKP.',
    inputSchema: {
      type: 'object',
      properties: {
        skp_id: {
          type: 'string',
          description: 'ID SKP aktif, 32 karakter hex (ambil dari hasil ekinerja_list_skp)'
        }
      },
      required: ['skp_id']
    }
  },
  {
    name: 'ekinerja_list_renaksi',
    description: 'Ambil daftar Rencana Aksi (Renaksi) per SKP dan periode.',
    inputSchema: {
      type: 'object',
      properties: {
        skp_id: {
          type: 'string',
          description: 'ID SKP'
        },
        periode_id: {
          type: 'string',
          description: 'ID Periode SKP'
        }
      },
      required: ['skp_id', 'periode_id']
    }
  },
  {
    name: 'ekinerja_get_daily_activities',
    description: 'Melihat daftar log aktivitas kinerja harian pada tanggal tertentu.',
    inputSchema: {
      type: 'object',
      properties: {
        skp_id: {
          type: 'string',
          description: 'ID SKP'
        },
        date: {
          type: 'string',
          description: 'Format tanggal YYYY-MM-DD'
        }
      },
      required: ['skp_id', 'date']
    }
  },
  {
    name: 'ekinerja_add_daily_activity',
    description: 'Menambahkan satu laporan aktivitas/progres kinerja harian. Pakai dry_run: true untuk cek dulu tanpa mengirim.',
    inputSchema: {
      type: 'object',
      properties: { ...ACTIVITY_PROPERTIES, dry_run: DRY_RUN_PROPERTY },
      required: ['skp_id', 'date', 'kegiatan', 'start', 'end']
    }
  },
  {
    name: 'ekinerja_add_daily_activities',
    description: 'Input banyak kegiatan harian sekaligus (misal satu hari penuh). skp_id, date, rhk_id, dll. di level atas berlaku untuk semua item kecuali item mengisinya sendiri. Semua item divalidasi dulu (format jam, jam bentrok) sebelum ada yang dikirim.',
    inputSchema: {
      type: 'object',
      properties: {
        skp_id: { type: 'string', description: 'ID SKP default untuk semua item' },
        date: { type: 'string', description: 'Tanggal default untuk semua item (YYYY-MM-DD)' },
        rhk_id: { type: 'string', description: 'ID RHK default untuk semua item' },
        rhk_bagian: { type: 'string', description: 'Bagian RHK default' },
        renaksi_id: { type: 'string', description: 'ID Renaksi default' },
        periode_id: { type: 'string', description: 'ID Periode default' },
        satuan_activity: { type: 'string', description: 'Satuan default' },
        items: {
          type: 'array',
          description: 'Daftar kegiatan. Minimal tiap item berisi kegiatan, start, end.',
          items: {
            type: 'object',
            properties: ACTIVITY_PROPERTIES,
            required: ['kegiatan', 'start', 'end']
          }
        },
        dry_run: DRY_RUN_PROPERTY
      },
      required: ['items']
    }
  },
  {
    name: 'ekinerja_delete_daily_activity',
    description: 'Menghapus progres kegiatan harian yang keliru.',
    inputSchema: {
      type: 'object',
      properties: {
        activity_id: {
          type: 'string',
          description: 'ID aktivitas harian yang ingin dihapus'
        }
      },
      required: ['activity_id']
    }
  }
];

// Result helpers
function text(t, isError = false) {
  const result = { content: [{ type: 'text', text: t }] };
  if (isError) result.isError = true;
  return result;
}

function statusHint(status) {
  if (status === 401 || status === 403) return 'Sesi tidak valid atau kedaluwarsa. Login ulang di kinerja.bkn.go.id lalu jalankan ekinerja_set_token.';
  if (status === 422) return 'Data ditolak server (validasi). Cek field yang disebut di detail.';
  if (status === 0) return 'Tidak ada respons dari server.';
  if (status >= 500) return 'Server e-Kinerja error. Coba lagi beberapa saat.';
  return '';
}

/** Turns an API response into an MCP result; non-2xx is flagged with isError so the client sees the failure. */
function apiResult(res) {
  const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2);
  if (res.status >= 200 && res.status < 300) return text(body);
  const hint = statusHint(res.status);
  return text(`Gagal (HTTP ${res.status}).${hint ? ` ${hint}` : ''}\nDetail: ${body}`, true);
}

/** Finds the list in common Laravel response shapes: [..], {data: [..]}, {data: {data: [..]}}. */
function extractList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.data)) return data.data;
  if (data && data.data && Array.isArray(data.data.data)) return data.data.data;
  return null;
}

/** Validates one activity and builds the exact payload the e-Kinerja web form sends. */
function buildActivityPayload(args) {
  const skp_id = validId(requireString(args, 'skp_id'), 'skp_id');
  const date = validDate(requireString(args, 'date'));
  const kegiatan = requireString(args, 'kegiatan');
  const start = validTime(requireString(args, 'start'), 'start');
  const end = validTime(requireString(args, 'end'), 'end');
  if (minutes(end) <= minutes(start)) {
    throw new ValidationError(`Jam selesai (${end}) harus setelah jam mulai (${start}).`);
  }
  for (const key of ['rhk_id', 'renaksi_id', 'periode_id', 'indikator_id']) {
    if (args[key]) validId(String(args[key]), key);
  }
  let realisasi = 1;
  if (args.realisasi_activity !== undefined && args.realisasi_activity !== null) {
    realisasi = Number(args.realisasi_activity);
    if (!Number.isFinite(realisasi) || realisasi < 0) {
      throw new ValidationError(`realisasi_activity harus angka >= 0 (dapat: ${JSON.stringify(args.realisasi_activity)}).`);
    }
  }
  let isSelesai = '0';
  if (args.is_selesai !== undefined && args.is_selesai !== null) {
    isSelesai = String(args.is_selesai === true ? 1 : args.is_selesai === false ? 0 : args.is_selesai);
    if (isSelesai !== '0' && isSelesai !== '1') {
      throw new ValidationError(`is_selesai harus '0' atau '1' (dapat: ${JSON.stringify(args.is_selesai)}).`);
    }
  }
  if (args.bukti_eviden && !/^https?:\/\//i.test(String(args.bukti_eviden))) {
    throw new ValidationError('bukti_eviden harus URL yang diawali http:// atau https://');
  }

  const payload = {
    skp_id,
    periode_id: args.periode_id || null,
    renaksi_id: args.renaksi_id || null,
    renaksi_organisasi_id: null,
    rhk_id: args.rhk_id || null,
    rhk_organisasi_id: null,
    kegiatan,
    ref_kegiatan_id: null,
    bukti_eviden: args.bukti_eviden || null,
    start,
    end,
    date,
    date_formatted: date,
    realisasi: null,
    realisasi_activity: realisasi,
    satuan_activity: args.satuan_activity || 'Kegiatan',
    is_selesai: isSelesai,
    timezone: TIMEZONE
  };

  if (args.rhk_id) {
    payload.rhk = { id: args.rhk_id, bagian: args.rhk_bagian || 'utama' };
  }
  if (args.renaksi_id) {
    payload.renaksi = { id: args.renaksi_id, is_trajectory: '0' };
  }
  if (args.indikator_id) {
    payload.indikator = { id: args.indikator_id };
  }
  return payload;
}

function postActivity(payload) {
  return requestApi('/api/daily_activity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

const BATCH_DEFAULT_KEYS = ['skp_id', 'date', 'rhk_id', 'rhk_bagian', 'renaksi_id', 'periode_id', 'satuan_activity'];

// Tool Handlers
async function handleToolCall(name, args) {
  switch (name) {
    case 'ekinerja_status': {
      const res = await requestApi('/api/pegawai/profil_singkat');
      if (res.status === 200) {
        return text(`Autentikasi Aktif.\nData Profil:\n${JSON.stringify(res.data, null, 2)}`);
      }
      return text(`Autentikasi Belum Aktif (Status ${res.status}).\nSilakan set token menggunakan tool 'ekinerja_set_token'.\nDetail: ${JSON.stringify(res.data)}`, true);
    }

    case 'ekinerja_set_token': {
      let token = requireString(args, 'token').replace(/^Bearer\s+/i, '').replace(/^"|"$/g, '');
      if (token.split('.').length !== 3) {
        throw new ValidationError('Token harus berupa JWT (tiga bagian dipisah titik). Salin nilai localStorage.token dari DevTools.');
      }
      const cfg = loadConfig();
      cfg.token = token;
      saveConfig(cfg);
      const note = isJwtValid(token) ? '' : '\nPeringatan: token ini sudah kedaluwarsa atau exp-nya tidak terbaca.';
      return text(`Token berhasil disimpan ke ${CONFIG_PATH}. Silakan panggil ekinerja_status untuk verifikasi.${note}`);
    }

    case 'ekinerja_form_context': {
      const date = args.date ? validDate(String(args.date)) : todayLocal();
      const skpRes = await requestApi(`/api/daily_activity/list_skp?${qs({ date })}`);
      if (skpRes.status < 200 || skpRes.status >= 300) return apiResult(skpRes);
      const skpList = extractList(skpRes.data);
      if (!skpList) {
        return text(JSON.stringify({ date, skp_raw: skpRes.data, catatan: 'Format list SKP tidak dikenali, RHK tidak diambil otomatis.' }, null, 2));
      }
      const skp = [];
      for (const item of skpList) {
        const id = item && item.id !== undefined ? String(item.id) : null;
        const entry = { skp: item };
        if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) {
          const [rhkRes, harianRes] = await Promise.all([
            requestApi(`/api/daily_activity/${id}/rhk`),
            requestApi(`/api/daily_activity/harian?${qs({ date, skp_id: id })}`)
          ]);
          entry.rhk = rhkRes.status === 200 ? rhkRes.data : { error: `HTTP ${rhkRes.status}`, detail: rhkRes.data };
          entry.kegiatan_hari_ini = harianRes.status === 200 ? harianRes.data : { error: `HTTP ${harianRes.status}`, detail: harianRes.data };
        }
        skp.push(entry);
      }
      return text(JSON.stringify({ date, skp }, null, 2));
    }

    case 'ekinerja_list_skp': {
      const date = args.date ? validDate(String(args.date)) : todayLocal();
      return apiResult(await requestApi(`/api/daily_activity/list_skp?${qs({ date })}`));
    }

    case 'ekinerja_list_rhk': {
      const skpId = validId(requireString(args, 'skp_id'), 'skp_id');
      return apiResult(await requestApi(`/api/daily_activity/${skpId}/rhk`));
    }

    case 'ekinerja_list_renaksi': {
      const skpId = validId(requireString(args, 'skp_id'), 'skp_id');
      const periodeId = validId(requireString(args, 'periode_id'), 'periode_id');
      return apiResult(await requestApi(`/api/daily_activity/${skpId}/renaksi?${qs({ periode_id: periodeId })}`));
    }

    case 'ekinerja_get_daily_activities': {
      const skpId = validId(requireString(args, 'skp_id'), 'skp_id');
      const date = validDate(requireString(args, 'date'));
      return apiResult(await requestApi(`/api/daily_activity/harian?${qs({ date, skp_id: skpId })}`));
    }

    case 'ekinerja_add_daily_activity': {
      const payload = buildActivityPayload(args);
      if (args.dry_run) {
        return text(`DRY RUN, tidak dikirim. Payload valid:\n${JSON.stringify(payload, null, 2)}`);
      }
      return apiResult(await postActivity(payload));
    }

    case 'ekinerja_add_daily_activities': {
      if (!Array.isArray(args.items) || args.items.length === 0) {
        throw new ValidationError("Argumen 'items' wajib berupa array berisi minimal 1 kegiatan.");
      }
      if (args.items.length > 30) {
        throw new ValidationError('Maksimal 30 kegiatan per panggilan.');
      }
      const defaults = {};
      for (const key of BATCH_DEFAULT_KEYS) {
        if (args[key] !== undefined) defaults[key] = args[key];
      }

      // Validate everything first so a typo in item 5 doesn't leave items 1-4 half-filed.
      const errors = [];
      const payloads = args.items.map((item, i) => {
        try {
          return buildActivityPayload({ ...defaults, ...(item || {}) });
        } catch (err) {
          errors.push(`Item ${i + 1}: ${err.message}`);
          return null;
        }
      });
      if (!errors.length) {
        const byDate = {};
        payloads.forEach((p, i) => (byDate[p.date] = byDate[p.date] || []).push({ ...p, n: i + 1 }));
        for (const list of Object.values(byDate)) {
          list.sort((a, b) => minutes(a.start) - minutes(b.start));
          for (let i = 1; i < list.length; i++) {
            if (minutes(list[i].start) < minutes(list[i - 1].end)) {
              errors.push(`Item ${list[i - 1].n} (${list[i - 1].start}-${list[i - 1].end}) dan item ${list[i].n} (${list[i].start}-${list[i].end}) jamnya bentrok di ${list[i].date}.`);
            }
          }
        }
      }
      if (errors.length) {
        return text(`Tidak ada yang dikirim. Perbaiki dulu:\n- ${errors.join('\n- ')}`, true);
      }
      if (args.dry_run) {
        return text(`DRY RUN, tidak dikirim. ${payloads.length} kegiatan valid:\n${JSON.stringify(payloads, null, 2)}`);
      }

      const results = [];
      for (let i = 0; i < payloads.length; i++) {
        const p = payloads[i];
        const res = await postActivity(p);
        const ok = res.status >= 200 && res.status < 300;
        results.push({ item: i + 1, date: p.date, jam: `${p.start}-${p.end}`, kegiatan: p.kegiatan, ok, status: res.status, ...(ok ? {} : { detail: res.data }) });
        if (!ok && (res.status === 401 || res.status === 403)) {
          results.push({ catatan: `Berhenti di item ${i + 1}: sesi tidak valid. ${statusHint(res.status)}` });
          break;
        }
      }
      const okCount = results.filter((r) => r.ok).length;
      const summary = `${okCount} dari ${payloads.length} kegiatan berhasil dikirim.`;
      return text(`${summary}\n${JSON.stringify(results, null, 2)}`, okCount !== payloads.length);
    }

    case 'ekinerja_delete_daily_activity': {
      const activityId = validId(requireString(args, 'activity_id'), 'activity_id');
      return apiResult(await requestApi(`/api/daily_activity/${activityId}`, { method: 'DELETE' }));
    }

    default:
      throw new Error(`Tool unknown: ${name}`);
  }
}

// JSON-RPC 2.0 Handler
const rl = readline.createInterface({
  input: process.stdin,
  terminal: false
});

function sendResponse(id, result, error = null) {
  const resp = {
    jsonrpc: '2.0',
    id
  };
  if (error) {
    resp.error = error;
  } else {
    resp.result = result;
  }
  process.stdout.write(JSON.stringify(resp) + '\n');
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendResponse(null, null, { code: -32700, message: 'Parse error' });
    return;
  }
  const { id, method, params } = msg || {};

  if (method === 'initialize') {
    sendResponse(id, {
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: {}
      },
      serverInfo: {
        name: 'ekinerja-bkn-mcp',
        version: '1.1.0'
      }
    });
  } else if (typeof method === 'string' && method.startsWith('notifications/')) {
    // notifications get no response
  } else if (method === 'ping') {
    sendResponse(id, {});
  } else if (method === 'tools/list') {
    sendResponse(id, { tools: TOOLS });
  } else if (method === 'tools/call') {
    const toolName = params && params.name;
    try {
      const result = await handleToolCall(toolName, (params && params.arguments) || {});
      sendResponse(id, result);
    } catch (err) {
      if (err instanceof ValidationError) {
        // Bad input is a tool-level error the model can read and correct.
        sendResponse(id, text(`Input tidak valid: ${err.message}`, true));
      } else if (TOOLS.some((t) => t.name === toolName)) {
        sendResponse(id, text(`Error: ${err.message}`, true));
      } else {
        sendResponse(id, null, {
          code: -32603,
          message: err.message
        });
      }
    }
  } else if (id !== undefined) {
    sendResponse(id, null, {
      code: -32601,
      message: `Method not found: ${method}`
    });
  }
});
