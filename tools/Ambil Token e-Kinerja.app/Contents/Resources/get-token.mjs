#!/usr/bin/env node
/**
 * get-token.mjs - ambil Bearer token e-Kinerja dengan cara paling gampang.
 *
 * Cara kerja, urut dari yang paling otomatis:
 * 1. Pindai profil browser Chromium (Dia, Ardia, Arc, Chrome, Brave, Edge)
 *    di macOS, Windows, dan Linux, cari JWT si-kinerja yang masih berlaku
 *    di Local Storage LevelDB.
 * 2. Kalau tidak ketemu, buka Chrome/Edge dengan profil khusus, tunggu
 *    kamu login e-Kinerja, lalu tangkap header Authorization dari request
 *    profil_awal lewat DevTools Protocol. Tidak perlu buka DevTools manual.
 *
 * Token disalin ke clipboard. Pakai --print untuk menampilkan token,
 * --save untuk menyimpannya ke ~/.ekinerja_config.json (chmod 600).
 * Token tidak pernah dikirim ke mana pun selain clipboard/config lokal.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const args = new Set(process.argv.slice(2));

// --- UI ASCII ---
const TTY = process.stdout.isTTY;
const FRAMES = ['[    ]', '[=   ]', '[==  ]', '[=== ]', '[====]', '[ ===]', '[  ==]', '[   =]'];
const SPIN = ['|', '/', '-', '\\'];
let spinTimer = null;
let spinStep = 0;
function banner() {
  if (!TTY) return;
  console.log(String.raw`
  +--------------------------------------------------+
  |   ___      _  __ _                              |
  |  | __|    | |/ /(_) _ _   ___  _ _  ___  __ _    |
  |  | _|  _  | ' < | || ' \ / -_)| '_|/ _ \/ _\` |   |
  |  |___|(_) |_|\_\|_||_||_|\___||_|  \___/\__,_|   |
  |        AMBIL TOKEN  ::  double-click edition     |
  +--------------------------------------------------+`);
}
function spinStart(label) {
  if (!TTY) { console.log(label); return; }
  spinStop();
  spinTimer = setInterval(() => {
    spinStep++;
    const bar = FRAMES[spinStep % FRAMES.length];
    const sp = SPIN[spinStep % SPIN.length];
    process.stdout.write(`\r  ${sp} ${bar} ${label}   `);
  }, 120);
}
function spinStop() {
  if (spinTimer) { clearInterval(spinTimer); spinTimer = null; }
  if (TTY) process.stdout.write('\r' + ' '.repeat(78) + '\r');
}
function artOk() {
  spinStop();
  console.log(String.raw`
        .-"""""-.
       /  _   _  \
      |  (o) (o)  |   TOKEN KETANGKAP
      |     _     |   clipboard siap ditempel
       \  \___/  /
        '-.....-'`);
}
function artFail() {
  spinStop();
  console.log(String.raw`
        .-"""""-.
       /  x   x  \
      |     _     |   GAGAL
      |    / \    |   token tidak diambil
       \  '---'  /
        '-.....-'`);
}

const PRINT = args.has('--print');
const SAVE = args.has('--save');
const NO_BROWSER = args.has('--no-browser');

function profileDirs() {
  const home = os.homedir();
  const custom = process.env.EKINERJA_BROWSER_PROFILE;
  let dirs = [];
  if (process.platform === 'darwin') {
    const base = path.join(home, 'Library/Application Support');
    dirs = ['Dia/User Data/Default', 'com.ardia.browser/Chromium/Default',
      'Arc/User Data/Default', 'Google/Chrome/Default',
      'BraveSoftware/Brave-Browser/Default', 'Microsoft Edge/Default']
      .map((p) => path.join(base, p));
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData/Local');
    dirs = ['Google/Chrome/User Data/Default', 'Microsoft/Edge/User Data/Default',
      'BraveSoftware/Brave-Browser/User Data/Default', 'Arc/User Data/Default']
      .map((p) => path.join(local, p));
  } else {
    dirs = ['.config/google-chrome/Default', '.config/microsoft-edge/Default',
      '.config/BraveSoftware/Brave-Browser/Default']
      .map((p) => path.join(home, p));
  }
  return custom ? [custom, ...dirs] : dirs;
}

const TOKEN_KEYS = [
  '_https://kinerja.bkn.go.id\x00\x01token',
  '_https://asndigital.bkn.go.id\x00\x01token',
  '_https://asndigital.bkn.go.id\x00\x01sso_token'
].map((k) => Buffer.from(k));

function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch { return null; }
}

function tokenFromProfile(profileDir) {
  const ldbDir = path.join(profileDir, 'Local Storage', 'leveldb');
  if (!fs.existsSync(ldbDir)) return null;
  const now = Math.floor(Date.now() / 1000);
  let best = null;
  for (const name of fs.readdirSync(ldbDir).filter((f) => f.endsWith('.ldb') || f.endsWith('.log'))) {
    let data;
    try { data = fs.readFileSync(path.join(ldbDir, name)); } catch { continue; }
    for (const target of TOKEN_KEYS) {
      let idx = 0;
      while ((idx = data.indexOf(target, idx)) !== -1) {
        const m = data.subarray(idx, idx + 4000).toString('utf8')
          .match(/eyJ[a-zA-Z0-9_\-]+\.eyJ[a-zA-Z0-9_\-]+\.[a-zA-Z0-9_\-]+/);
        if (m) {
          const p = jwtPayload(m[0]);
          if (p && p.azp === 'si-kinerja' && p.exp > now + 30 && (!best || p.exp > best.exp)) {
            best = { token: m[0], exp: p.exp };
          }
        }
        idx += target.length;
      }
    }
  }
  return best;
}

function scanProfiles() {
  let best = null;
  for (const dir of profileDirs()) {
    try {
      const found = tokenFromProfile(dir);
      if (found && (!best || found.exp > best.exp)) best = { ...found, source: dir };
    } catch { /* profil tidak terbaca, lanjut */ }
  }
  return best;
}

function browserBinary() {
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
       '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
       '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
       '/Applications/Arc.app/Contents/MacOS/Arc',
       '/Applications/Dia.app/Contents/MacOS/Dia',
       '/Applications/Ardia.app/Contents/MacOS/Ardia',
       '/Applications/Chromium.app/Contents/MacOS/Chromium',
       '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
       '/Applications/Opera.app/Contents/MacOS/Opera',
       path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
       path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
       path.join(os.homedir(), 'Applications/Arc.app/Contents/MacOS/Arc'),
       path.join(os.homedir(), 'Applications/Dia.app/Contents/MacOS/Dia'),
       path.join(os.homedir(), 'Applications/Ardia.app/Contents/MacOS/Ardia')]
    : process.platform === 'win32'
      ? [path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
         path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
         path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')]
      : ['google-chrome', 'chromium', 'microsoft-edge', 'brave-browser'];
  if (process.env.EKINERJA_BROWSER && fs.existsSync(process.env.EKINERJA_BROWSER)) {
    return process.env.EKINERJA_BROWSER;
  }
  for (const c of candidates) {
    if (c.includes('/') || c.includes('\\')) { if (fs.existsSync(c)) return c; }
    else if (spawnSync('which', [c]).status === 0) return c;
  }
  return null;
}

async function askBrowser() {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log('Browser Chromium tidak terdeteksi otomatis.');
  console.log('Ketik path aplikasi browser kamu, contoh macOS:');
  console.log('  /Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  console.log('Contoh Windows:');
  console.log('  C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  const answer = (await rl.question('Path browser (kosongkan untuk batal): ')).trim();
  rl.close();
  if (!answer) return null;
  // macOS: user may paste the .app folder; resolve its executable.
  if (answer.endsWith('.app')) {
    const macosDir = path.join(answer, 'Contents/MacOS');
    try {
      const exe = fs.readdirSync(macosDir)[0];
      if (exe) return path.join(macosDir, exe);
    } catch { /* fall through */ }
  }
  return fs.existsSync(answer) ? answer : null;
}

async function captureViaBrowser() {
  let bin = browserBinary();
  if (bin && /ardia|dia\.app/i.test(bin)) {
    // Ardia/Dia WebKit tidak bisa jalur tangkap otomatis. Jangan dipakai
    // diam-diam lalu gagal; tanya browser Chromium ke user.
    console.log('Browser terdeteksi:', bin);
    console.log('Ardia/Dia berbasis WebKit, tidak bisa tangkap otomatis. Butuh Chrome, Edge, Brave, atau Arc.');
    bin = await askBrowser();
  }
  if (!bin) bin = await askBrowser();
  if (!bin) throw new Error('Browser tidak dipilih atau path tidak ada. Token TIDAK diambil. Install Chrome/Edge, atau jalankan lagi dan isi path browser yang benar.');
  if (typeof WebSocket === 'undefined') {
    throw new Error('Node versi ini belum punya WebSocket bawaan. Pakai Node 22 ke atas, atau tools/token-helper.html.');
  }
  const port = 9333;
  const profile = path.join(os.homedir(), '.ekinerja-browser-profile');
  const child = spawn(bin, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    'https://kinerja.bkn.go.id/skp'
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  console.log('Membuka browser:', bin);
  console.log('Login e-Kinerja seperti biasa sampai masuk halaman SKP...');
  const deadline = Date.now() + 10 * 60 * 1000;
  const attached = new Set();
  let captured = null;
  let cdpSeen = false;
  const startedAt = Date.now();
  let lastBeat = 0;
  spinStart('memindai request e-Kinerja, login sampai SKP terbuka...');
  while (Date.now() < deadline) {
    if (Date.now() - lastBeat > 10000) {
      lastBeat = Date.now();
      const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      if (!TTY) console.log(`...masih memindai (sisa ${left} detik).`);
    }
    let tabs = [];
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      tabs = await res.json();
      cdpSeen = true;
    } catch { /* browser belum siap */ }
    if (!cdpSeen && Date.now() - startedAt > 20000) {
      throw new Error('Browser terbuka tapi tidak membuka jalur DevTools Protocol (port ' + port + ' diam). Browser ini kemungkinan bukan Chromium, misalnya Ardia/Dia WebKit. Token TIDAK diambil. Jalankan lagi dan pilih Chrome atau Edge.');
    }
    if (captured) { spinStop(); return captured; }
    for (const tab of tabs) {
      if (!tab.webSocketDebuggerUrl || attached.has(tab.id)) continue;
      if (!['page', 'service_worker', 'worker'].includes(tab.type)) continue;
      attached.add(tab.id);
      // Semua tab diawasi bersamaan, tidak saling menunggu.
      watchTarget(tab, deadline)
        .then((found) => { if (found && !captured) captured = found; })
        .catch(() => {})
        .finally(() => attached.delete(tab.id));
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error('Token tidak tertangkap dalam 10 menit. Token TIDAK diambil. Pastikan login sampai halaman SKP terbuka, lalu jalankan lagi.');
}

function watchTarget(tab, deadline) {
  return new Promise((resolve) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    const waitMs = Math.min(20000, Math.max(1000, deadline - Date.now()));
    const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(null); }, waitMs);
    const done = (v) => { clearTimeout(timer); try { ws.close(); } catch {} resolve(v); };
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: 'Network.enable' }));
      if (tab.type === 'page') {
        ws.send(JSON.stringify({ id: 2, method: 'Page.enable' }));
        // Muat ulang tab e-Kinerja supaya request ber-Authorization lewat lagi
        // setelah Network.enable aktif, termasuk sesudah login SSO.
        if (String(tab.url).includes('kinerja.bkn.go.id')) {
          ws.send(JSON.stringify({ id: 3, method: 'Page.reload' }));
        }
      }
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      // Authorization kadang hanya muncul di ExtraInfo, bukan request utama.
      const headers = msg.params?.request?.headers || msg.params?.headers;
      const url = msg.params?.request?.url || '';
      if (!headers) return;
      if (url && !String(url).includes('kinerja.bkn.go.id')) return;
      const auth = headers.Authorization || headers.authorization;
      if (auth && auth.startsWith('Bearer ')) {
        done({ token: auth.slice(7), source: 'header Authorization request e-Kinerja' });
      }
    };
    ws.onerror = () => done(null);
    ws.onclose = () => { clearTimeout(timer); resolve(null); };
  });
}

function copyClipboard(text) {
  const cmd = process.platform === 'darwin' ? ['pbcopy', []]
    : process.platform === 'win32' ? ['clip', []]
    : ['xclip', ['-selection', 'clipboard']];
  const r = spawnSync(cmd[0], cmd[1], { input: text });
  return r.status === 0;
}

function saveConfig(token) {
  const file = process.env.EKINERJA_CONFIG_PATH || path.join(os.homedir(), '.ekinerja_config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* file baru */ }
  cfg.token = token;
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  return file;
}

banner();
const found = scanProfiles() || (NO_BROWSER ? null : await captureViaBrowser().catch((e) => {
  artFail(); console.error('Gagal:', e.message);
  process.exit(1);
}));
if (!found) {
  console.error('Token tidak ditemukan di profil browser. Login e-Kinerja dulu di browser, tutup browser sepenuhnya, lalu jalankan lagi. Atau hilangkan --no-browser supaya script membuka browser dan menangkap token saat login.');
  process.exit(1);
}
artOk();
const p = jwtPayload(found.token);
const mins = p?.exp ? Math.max(0, Math.round((p.exp - Date.now() / 1000) / 60)) : null;
console.log(`Token ketemu dari: ${found.source}`);
if (mins !== null) console.log(`Sisa umur token: sekitar ${mins} menit. Segera pakai.`);
if (copyClipboard(found.token)) console.log('Token sudah disalin ke clipboard. Tempel ke kartu aman Muse atau ekinerja_set_token.');
else console.log('Clipboard tidak tersedia di sistem ini.');
if (SAVE) console.log('Token disimpan ke', saveConfig(found.token));
if (PRINT) console.log(found.token);
