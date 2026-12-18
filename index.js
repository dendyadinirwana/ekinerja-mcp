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

// Chromium-based browser profiles (relative to ~/Library/Application Support) searched for a stored token.
const BROWSER_PROFILES = [
  'Dia/User Data/Default',
  'com.ardia.browser/Chromium/Default',
  'Arc/User Data/Default',
  'Google/Chrome/Default',
  'BraveSoftware/Brave-Browser/Default',
  'Microsoft Edge/Default'
];

const TOKEN_KEYS = [
  '_https://kinerja.bkn.go.id\x00\x01token',
  '_https://asndigital.bkn.go.id\x00\x01token',
  '_https://asndigital.bkn.go.id\x00\x01sso_token'
].map((k) => Buffer.from(k));

function browserProfileDirs() {
  const custom = process.env.EKINERJA_BROWSER_PROFILE || loadConfig().browser_profile;
  const support = path.join(os.homedir(), 'Library/Application Support');
  const dirs = BROWSER_PROFILES.map((p) => path.join(support, p));
  return custom ? [custom, ...dirs] : dirs;
}

/** Finds the freshest valid si-kinerja JWT in one profile's Local Storage LevelDB. */
function tokenFromProfile(profileDir) {
  const ldbDir = path.join(profileDir, 'Local Storage', 'leveldb');
  if (!fs.existsSync(ldbDir)) return null;
  const now = Math.floor(Date.now() / 1000);
  let best = null;
  for (const name of fs.readdirSync(ldbDir).filter((f) => f.endsWith('.ldb') || f.endsWith('.log'))) {
    let data;
    try {
      data = fs.readFileSync(path.join(ldbDir, name));
    } catch (e) {
      continue;
    }
    for (const target of TOKEN_KEYS) {
      let idx = 0;
      while ((idx = data.indexOf(target, idx)) !== -1) {
        const match = data.subarray(idx, idx + 4000).toString('utf8').match(/eyJ[a-zA-Z0-9_\-]+\.eyJ[a-zA-Z0-9_\-]+\.[a-zA-Z0-9_\-]+/);
        if (match) {
          try {
            const p = JSON.parse(Buffer.from(match[0].split('.')[1], 'base64url').toString('utf8'));
            if (p.azp === 'si-kinerja' && p.exp > now && (!best || p.exp > best.exp)) best = { token: match[0], exp: p.exp };
          } catch (e) {}
        }
        idx += target.length;
      }
    }
  }
  return best;
}

/**
 * Extracts a fresh e-Kinerja Bearer token from the Local Storage of a logged-in
 * Chromium browser (Dia, Ardia, Arc, Chrome, Brave, Edge, or `browser_profile`).
 */
function getDiaToken() {
  if (DISABLE_BROWSER || process.platform !== 'darwin') return null;
  let best = null;
  for (const dir of browserProfileDirs()) {
    try {
      const found = tokenFromProfile(dir);
      if (found && (!best || found.exp > best.exp)) best = found;
    } catch (err) {
      // unreadable profile: try the next one
    }
  }
  return best ? best.token : null;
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

// ---------------------------------------------------------------------------
// Evidence (Rekap-Evidence-*.xlsx in a Google Drive folder synced to disk)
// ---------------------------------------------------------------------------

const zlib = require('zlib');

/** Reads every entry of a zip file (stored or deflated) via the central directory. */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Bukan file xlsx/zip yang valid.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Central directory zip rusak.');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + compSize);
    if (method === 0) entries[name] = data;
    else if (method === 8) entries[name] = zlib.inflateRawSync(data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function xmlText(s) {
  return s
    .replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
    .replace(/<t\b[^>]*\/>/g, '')
    .replace(/[\s\S]*?<t\b[^>]*>([\s\S]*?)<\/t>/g, '$1\u0000')
    .split('\u0000')
    .slice(0, -1)
    .join('')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function colIndex(ref) {
  let n = 0;
  for (const ch of /^[A-Z]+/.exec(ref)[0]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Reads the first worksheet of an .xlsx into an array of row arrays (strings or numbers). */
function readXlsx(filePath) {
  const zip = readZip(fs.readFileSync(filePath));
  const str = (name) => (zip[name] ? zip[name].toString('utf8') : '');
  const shared = [];
  for (const m of str('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(xmlText(m[1]));

  let sheetPath = 'xl/worksheets/sheet1.xml';
  const firstSheet = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(str('xl/workbook.xml'));
  if (firstSheet) {
    const rel = new RegExp(`<Relationship\\b[^>]*Id="${firstSheet[1]}"[^>]*Target="([^"]+)"`).exec(str('xl/_rels/workbook.xml.rels'))
      || new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${firstSheet[1]}"`).exec(str('xl/_rels/workbook.xml.rels'));
    if (rel) sheetPath = rel[1].startsWith('/') ? rel[1].slice(1) : `xl/${rel[1].replace(/^\.\//, '')}`;
  }
  const sheet = str(sheetPath);
  if (!sheet) throw new Error(`Sheet tidak ditemukan di ${path.basename(filePath)}.`);

  const rows = [];
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const body = cm[2] || '';
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs);
      const idx = ref ? colIndex(ref[1]) : row.length;
      const type = (/\bt="([^"]+)"/.exec(attrs) || [])[1];
      const v = (/<v>([\s\S]*?)<\/v>/.exec(body) || [])[1];
      let val = '';
      if (type === 's') val = shared[+v] || '';
      else if (type === 'inlineStr') val = xmlText(body);
      else if (type === 'str' || type === 'e') val = v !== undefined ? xmlText(`<t>${v}</t>`) : '';
      else if (type === 'b') val = v === '1';
      else if (v !== undefined) val = Number(v);
      row[idx] = val;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
    rows.push(row);
  }
  return rows;
}

/** Excel serial date (1900 system) or text -> YYYY-MM-DD. */
function cellDate(v) {
  if (typeof v === 'number') {
    const d = new Date(Math.round((v - 25569) * 86400000));
    return d.toISOString().slice(0, 10);
  }
  const s = String(v || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s) || /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const id = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (id) return `${id[3]}-${id[2].padStart(2, '0')}-${id[1].padStart(2, '0')}`;
  return s.slice(0, 10);
}

/** Excel time fraction or text like "09:00–10:13" -> "09:00". */
function cellTime(v) {
  if (typeof v === 'number' && v < 1) {
    const mins = Math.round(v * 1440);
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  }
  const m = /(\d{1,2})[:.](\d{2})/.exec(String(v || ''));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}

const MONTH_FOLDERS = ['01 Januari', '02 Februari', '03 Maret', '04 April', '05 Mei', '06 Juni', '07 Juli', '08 Agustus', '09 September', '10 Oktober', '11 November', '12 Desember'];

/** Finds a folder called "05-Evidence" inside a Google Drive for desktop mount (macOS), a few levels deep. */
function findEvidenceDir() {
  const roots = [];
  const cloud = path.join(os.homedir(), 'Library', 'CloudStorage');
  try {
    for (const d of fs.readdirSync(cloud)) {
      if (d.startsWith('GoogleDrive-')) roots.push(path.join(cloud, d, 'My Drive'));
    }
  } catch (e) {
    // no CloudStorage folder
  }
  roots.push(path.join(os.homedir(), 'Google Drive', 'My Drive'), path.join(os.homedir(), 'My Drive'));
  const skip = new Set(['node_modules', '.git', 'media', 'dokumen', '.Trash']);
  for (const root of roots) {
    const queue = [[root, 0]];
    while (queue.length) {
      const [dir, depth] = queue.shift();
      let list;
      try {
        list = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        continue;
      }
      for (const ent of list) {
        if (!ent.isDirectory() || skip.has(ent.name) || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.name === '05-Evidence') return full;
        if (depth < 4) queue.push([full, depth + 1]);
      }
    }
  }
  return null;
}

function evidenceDir() {
  const dir = process.env.EKINERJA_EVIDENCE_DIR || loadConfig().evidence_dir;
  if (dir) {
    if (!fs.existsSync(dir)) throw new ValidationError(`Folder evidence tidak ditemukan: ${dir}. Set ulang dengan ekinerja_set_evidence_dir.`);
    return dir;
  }
  const found = findEvidenceDir();
  if (!found) {
    throw new ValidationError('Folder 05-Evidence tidak ketemu otomatis. Set path-nya dengan ekinerja_set_evidence_dir (folder Google Drive yang ke-sync di laptop).');
  }
  const cfg = loadConfig();
  cfg.evidence_dir = found;
  saveConfig(cfg);
  return found;
}

function findRekap(dir, date) {
  const [y, m, d] = date.split('-');
  const compact = `${y}${m}${d}`;
  const monthDir = path.join(dir, MONTH_FOLDERS[+m - 1]);
  const candidates = [
    path.join(monthDir, compact, `Rekap-Evidence-${compact}.xlsx`),
    path.join(monthDir, `Rekap-Evidence-${y}${m}-gabungan.xlsx`),
    path.join(dir, `Rekap-Evidence-${compact}.xlsx`),
    path.join(dir, `Rekap-Evidence-${y}${m}-gabungan.xlsx`)
  ];
  return { file: candidates.find((f) => fs.existsSync(f)) || null, dayDir: path.join(monthDir, compact), candidates };
}

/** A usable evidence link is a direct http(s) URL that is not a Drive folder link built from a date. */
function usableUrl(u) {
  if (!/^https?:\/\/\S+$/i.test(u)) return false;
  if (/drive\.google\.com\/drive\/folders\/\d{8}\b/.test(u)) return false;
  return true;
}

/** Google Drive for desktop stores the Drive file id in an xattr on macOS. */
function driveFileId(filePath) {
  if (process.platform !== 'darwin' || DISABLE_BROWSER || !fs.existsSync(filePath)) return null;
  for (const attr of ['com.google.drivefs.item-id#S', 'com.google.drivefs.item-id']) {
    try {
      const out = execSync(`xattr -p '${attr}' ${JSON.stringify(filePath)} 2>/dev/null`).toString().trim();
      if (out) return out;
    } catch (e) {
      // attribute missing
    }
  }
  return null;
}

/** Renaksi catalog: config `renaksi_catalog`, else renaksi_catalog.json or RENAKSI_CATALOG in ekin_processor.py inside the evidence folder. */
function loadRenaksiCatalog(dir) {
  const cfg = loadConfig();
  if (Array.isArray(cfg.renaksi_catalog) && cfg.renaksi_catalog.length) return withDefault(cfg.renaksi_catalog, 'config', cfg.renaksi_default_id);
  const jsonPath = path.join(dir, 'renaksi_catalog.json');
  if (fs.existsSync(jsonPath)) {
    try {
      const c = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      if (Array.isArray(c)) return withDefault(c, jsonPath, cfg.renaksi_default_id);
    } catch (e) {
      // fall through
    }
  }
  const pyPath = path.join(dir, 'ekin_processor.py');
  if (fs.existsSync(pyPath)) {
    const src = fs.readFileSync(pyPath, 'utf8');
    const start = src.indexOf('RENAKSI_CATALOG');
    const open = start >= 0 ? src.indexOf('[', start) : -1;
    if (open >= 0) {
      let depth = 0;
      for (let i = open; i < src.length; i++) {
        if (src[i] === '[') depth++;
        else if (src[i] === ']' && --depth === 0) {
          try {
            const text = src.slice(open, i + 1).replace(/#[^\n"]*$/gm, '').replace(/,(\s*[\]}])/g, '$1');
            const c = JSON.parse(text);
            const defIdx = /best_match\s*=\s*RENAKSI_CATALOG\[(\d+)\]/.exec(src);
            if (Array.isArray(c)) return withDefault(c, pyPath, cfg.renaksi_default_id, defIdx ? +defIdx[1] : undefined);
          } catch (e) {
            // not plain JSON
          }
          break;
        }
      }
    }
  }
  return { catalog: [], source: null, fallback: null };
}

/** Fallback renaksi for rows no keyword matches: config renaksi_default_id, an entry with default: true, or the processor's own default index. */
function withDefault(catalog, source, defaultId, defaultIndex) {
  const fallback = (defaultId && catalog.find((r) => r.id === defaultId))
    || catalog.find((r) => r.default === true)
    || (defaultIndex !== undefined ? catalog[defaultIndex] : null)
    || null;
  return { catalog, source, fallback };
}

function matchRenaksi(textLower, catalog) {
  let best = null;
  let bestScore = 0;
  for (const ren of catalog) {
    const score = (ren.keywords || []).filter((kw) => textLower.includes(String(kw).toLowerCase())).length;
    if (score > bestScore) {
      bestScore = score;
      best = ren;
    }
  }
  return { renaksi: best, score: bestScore };
}

function trimText(t, max = 245) {
  const clean = String(t || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3).trimEnd()}...` : clean;
}

/** Turns a chat-derived row into a short civil-service style activity description. */
function narrate(row) {
  let text = row.isi.replace(/\[\d{2}:\d{2}\]\s*[^:]+:\s*/g, '').replace(/https?:\/\/\S+/g, '').replace(/[*_]/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  const perihal = /Perihal\s*:\s*([^.]+?)(?=Tempat|Keterangan|\d+\.|$)/i.exec(text);
  const jenis = row.jenis_kegiatan.replace(/\s*\(gabungan \d+ pesan\)\s*/i, '').trim();
  if (perihal) return trimText(`Menyiapkan bahan dan mengikuti ${perihal[1].trim()} bersama tim kerja.`);
  if (/laporan/i.test(jenis)) return trimText(`Menyusun ${jenis.charAt(0).toLowerCase()}${jenis.slice(1)}.`);
  if (/notula/i.test(text + jenis)) return trimText(`Menyusun notula: ${jenis || text}.`);
  if (/rapat|forum|sosialisasi|webinar/i.test(text + jenis)) return trimText(`Mengikuti dan menindaklanjuti ${jenis || text}.`);
  return trimText(jenis ? `${jenis}: ${text}` : text);
}

function scoreRow(row) {
  let sc = 1;
  if (/agenda/i.test(row.isi)) sc += 5;
  if (/dokumen/i.test(row.jenis_evidence) || /notula/i.test(row.jenis_kegiatan)) sc += 4;
  if (/laporan/i.test(row.jenis_kegiatan)) sc += 3;
  if (/undangan/i.test(row.jenis_kegiatan)) sc += 2;
  if (row.bukti_eviden) sc += 2;
  if (row.renaksi && !row.renaksi.default) sc += 2;
  return sc;
}

/** Splits the working blocks into n consecutive slots. */
function planSlots(n, blocks) {
  const perBlock = blocks.map((_, i) => Math.floor(n / blocks.length) + (i < n % blocks.length ? 1 : 0));
  const slots = [];
  blocks.forEach((b, i) => {
    const k = perBlock[i];
    if (!k) return;
    const s = minutes(b.start);
    const len = (minutes(b.end) - s) / k;
    for (let j = 0; j < k; j++) {
      const a = Math.round(s + len * j);
      const e = Math.round(s + len * (j + 1));
      const fmt = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
      slots.push({ start: fmt(a), end: fmt(e) });
    }
  });
  return slots;
}

function draftFromEvidence(args) {
  const date = args.date ? validDate(String(args.date)) : todayLocal();
  const maxKegiatan = Math.min(Math.max(Number(args.max_kegiatan) || 2, 1), 8);
  const dir = evidenceDir();
  const { file, dayDir, candidates } = findRekap(dir, date);
  if (!file) {
    throw new ValidationError(`Rekap evidence untuk ${date} tidak ada. Dicari di:\n- ${candidates.join('\n- ')}`);
  }

  const rows = readXlsx(file);
  const headers = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
  const col = (...names) => headers.findIndex((h) => names.some((n) => h.startsWith(n)));
  const c = {
    tanggal: col('tanggal'),
    jam: col('jam'),
    grup: col('grup'),
    jenis_kegiatan: col('jenis kegiatan'),
    isi: col('isi pesan', 'isi'),
    jenis_evidence: col('jenis evidence'),
    nama_file: col('nama file'),
    link: col('link drive', 'link')
  };
  if (c.tanggal < 0 || c.isi < 0) throw new ValidationError(`Kolom 'Tanggal' / 'Isi Pesan' tidak ada di ${path.basename(file)}.`);
  const get = (r, k) => (c[k] >= 0 && r[c[k]] !== undefined ? r[c[k]] : '');

  const { catalog, source: catalogSource, fallback } = loadRenaksiCatalog(dir);
  const all = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (cellDate(get(r, 'tanggal')) !== date) continue;
    const isi = String(get(r, 'isi')).trim();
    const jenisKegiatan = String(get(r, 'jenis_kegiatan')).trim();
    if (!isi && !jenisKegiatan) continue;
    if (/ngobras/i.test(isi) && isi.length < 50) continue;

    const links = String(get(r, 'link')).split(/[;\s]+/).filter((u) => /^https?:\/\//i.test(u));
    const good = links.filter(usableUrl);
    let bukti = good[0] || null;
    let buktiSumber = bukti ? 'Link Drive' : null;
    if (!bukti) {
      const firstFile = String(get(r, 'nama_file')).split(';').map((f) => f.trim()).find((f) => f && f !== '—' && f !== '-');
      if (firstFile) {
        for (const sub of ['dokumen', 'media']) {
          const fid = driveFileId(path.join(dayDir, sub, firstFile));
          if (fid) {
            bukti = `https://drive.google.com/file/d/${fid}/view`;
            buktiSumber = `ID Drive dari ${sub}/${firstFile}`;
            break;
          }
        }
      }
    }
    const row = {
      baris: i + 1,
      jam: cellTime(get(r, 'jam')),
      grup: String(get(r, 'grup')).trim(),
      jenis_kegiatan: jenisKegiatan,
      isi,
      jenis_evidence: String(get(r, 'jenis_evidence')).trim(),
      bukti_eviden: bukti,
      bukti_sumber: buktiSumber,
      link_rusak: links.filter((u) => !usableUrl(u))
    };
    const { renaksi: matched, score } = matchRenaksi(`${isi} ${jenisKegiatan}`.toLowerCase(), catalog);
    const renaksi = matched || fallback;
    row.renaksi = renaksi ? { id: renaksi.id, rhk_id: renaksi.rhk_id, deskripsi: renaksi.deskripsi, cocok_kata_kunci: score, ...(matched ? {} : { default: true }) } : null;
    row.satuan = renaksi && renaksi.satuan ? renaksi.satuan : null;
    row.skor = scoreRow(row);
    all.push(row);
  }

  if (!all.length) throw new ValidationError(`Tidak ada baris untuk ${date} di ${path.basename(file)}.`);

  const picked = [...all].sort((a, b) => b.skor - a.skor || a.baris - b.baris).slice(0, maxKegiatan)
    .sort((a, b) => (a.jam || '99').localeCompare(b.jam || '99') || a.baris - b.baris);
  const blocks = [{ start: '08:00', end: '12:00' }, { start: '13:00', end: '17:00' }];
  const useRows = picked.length === 1 ? [picked[0], picked[0]] : picked;
  const slots = planSlots(useRows.length, blocks);

  const items = useRows.map((r, i) => {
    const item = {
      kegiatan: i === 1 && picked.length === 1 ? trimText(`Menindaklanjuti dan merumuskan hasil ${r.jenis_kegiatan || 'kegiatan'}.`) : narrate(r),
      start: slots[i].start,
      end: slots[i].end
    };
    if (r.bukti_eviden) item.bukti_eviden = r.bukti_eviden;
    if (r.renaksi) {
      item.renaksi_id = r.renaksi.id;
      if (r.renaksi.rhk_id) item.rhk_id = r.renaksi.rhk_id;
    }
    if (r.satuan) item.satuan_activity = r.satuan;
    return item;
  });

  const peringatan = [];
  for (const r of picked) {
    if (!r.bukti_eviden) peringatan.push(`Baris ${r.baris} (${r.jenis_kegiatan || r.isi.slice(0, 40)}) belum punya link bukti. Upload bukti atau isi bukti_eviden manual.`);
    if (!r.renaksi) peringatan.push(`Baris ${r.baris} tidak cocok dengan Renaksi mana pun. Pilih renaksi_id manual dari ekinerja_form_context.`);
    else if (r.renaksi.default) peringatan.push(`Baris ${r.baris} tidak cocok kata kunci, pakai Renaksi default: ${r.renaksi.deskripsi}. Cek apakah sudah tepat.`);
  }
  const rusak = all.filter((r) => r.link_rusak.length);
  if (rusak.length) peringatan.push(`${rusak.length} baris punya link Drive yang tidak valid (link folder dari nama tanggal), diabaikan: baris ${rusak.map((r) => r.baris).join(', ')}.`);
  if (!catalog.length) peringatan.push('Katalog Renaksi tidak ditemukan (config renaksi_catalog, renaksi_catalog.json, atau ekin_processor.py), jadi renaksi_id/rhk_id belum terisi.');

  const draft = { date, items };
  if (args.skp_id) draft.skp_id = validId(String(args.skp_id), 'skp_id');

  return {
    date,
    sumber_rekap: path.relative(dir, file),
    katalog_renaksi: catalogSource ? path.basename(catalogSource) : null,
    total_baris_hari_ini: all.length,
    draft_untuk_ekinerja_add_daily_activities: draft,
    peringatan,
    kandidat_lain: all
      .filter((r) => !picked.includes(r))
      .map((r) => ({ baris: r.baris, jam: r.jam, jenis_kegiatan: r.jenis_kegiatan, bukti_eviden: r.bukti_eviden, renaksi: r.renaksi && r.renaksi.deskripsi, skor: r.skor }))
  };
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
    name: 'ekinerja_draft_from_evidence',
    description: 'Susun draf kegiatan harian dari Rekap-Evidence-*.xlsx di folder 05-Evidence (Google Drive yang ke-sync di laptop). Hasilnya: kegiatan, jam 08-12/13-17, renaksi_id, rhk_id, dan link bukti_eviden, siap dipakai ekinerja_add_daily_activities (cek dulu dengan dry_run). Tidak mengirim apa pun ke e-Kinerja.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Tanggal YYYY-MM-DD (default hari ini, WIB)' },
        max_kegiatan: { type: 'number', description: 'Jumlah kegiatan yang dipilih untuk draf, 1-8. Default: 2' },
        skp_id: { type: 'string', description: 'Opsional: ID SKP untuk dimasukkan ke draf' }
      }
    }
  },
  {
    name: 'ekinerja_set_evidence_dir',
    description: 'Set path folder 05-Evidence di laptop (biasanya ~/Library/CloudStorage/GoogleDrive-<akun>/My Drive/.../05-Evidence). Kalau tidak diset, server mencarinya otomatis.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path absolut folder 05-Evidence' }
      },
      required: ['path']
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
      return text(`Autentikasi Belum Aktif (Status ${res.status}).\nLogin di kinerja.bkn.go.id lewat browser (Dia, Ardia, Arc, Chrome, Brave, Edge), lalu coba lagi. Kalau token tetap tidak terbaca, tutup browser sepenuhnya (Cmd+Q) supaya datanya tersimpan ke disk, atau set token manual dengan 'ekinerja_set_token'.\nDetail: ${JSON.stringify(res.data)}`, true);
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

    case 'ekinerja_draft_from_evidence': {
      return text(JSON.stringify(draftFromEvidence(args), null, 2));
    }

    case 'ekinerja_set_evidence_dir': {
      const dir = requireString(args, 'path').replace(/^~(?=\/|$)/, os.homedir());
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new ValidationError(`Folder tidak ditemukan: ${dir}`);
      }
      const cfg = loadConfig();
      cfg.evidence_dir = dir;
      saveConfig(cfg);
      const { source } = loadRenaksiCatalog(dir);
      return text(`Folder evidence disimpan: ${dir}\nKatalog Renaksi: ${source ? path.basename(source) : 'tidak ditemukan'}`);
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
