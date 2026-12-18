#!/usr/bin/env node
/**
 * Offline end-to-end simulation: runs the MCP server against a local mock of
 * the e-Kinerja API and walks through the daily-report workflow, including the
 * failure cases. Nothing is sent to kinerja.bkn.go.id.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ekinerja-sim-'));
const configPath = path.join(tmpDir, 'config.json');

const SKP_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const RHK_ID = 'rhk0000000000000000000000000001';
const DATE = '2026-12-16';

function fakeJwt(expOffsetSec) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ azp: 'si-kinerja', exp: Math.floor(Date.now() / 1000) + expOffsetSec })}.sig`;
}
const GOOD_TOKEN = fakeJwt(3600);

// ---- Mock e-Kinerja API ----
const posted = [];
const deleted = [];
let requestCount = 0;
const activities = [{ id: 'act-existing-1', kegiatan: 'Apel pagi', start: '07:30', end: '08:00', date: DATE }];

const mock = http.createServer((req, res) => {
  requestCount++;
  const url = new URL(req.url, 'http://mock');
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/sanctum/csrf-cookie') {
    return send(204, {}, { 'Set-Cookie': ['XSRF-TOKEN=xsrf%3Dabc; Path=/', 'laravel_session=sess123; Path=/; HttpOnly'] });
  }
  if (req.headers.authorization !== `Bearer ${GOOD_TOKEN}`) {
    return send(401, { message: 'Unauthenticated.' });
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const p = url.pathname;
    if (p === '/api/pegawai/profil_singkat') return send(200, { data: { nama: 'PEGAWAI SIMULASI', nip: '199001012020121001' } });
    if (p === '/api/daily_activity/list_skp') {
      if (url.searchParams.get('date') !== DATE) return send(200, { data: [] });
      return send(200, { data: [{ id: SKP_ID, periode_id: 'per-2026-12', nama: 'SKP 2026' }] });
    }
    if (p === `/api/daily_activity/${SKP_ID}/rhk`) return send(200, { data: [{ id: RHK_ID, rhk: 'Tersusunnya laporan kinerja', bagian: 'utama' }] });
    if (p === `/api/daily_activity/${SKP_ID}/renaksi`) return send(200, { data: [{ id: 'ren-1', periode_id: url.searchParams.get('periode_id') }] });
    if (p === '/api/daily_activity/harian') return send(200, { data: activities.filter((a) => a.date === url.searchParams.get('date')) });
    if (p === '/api/daily_activity' && req.method === 'POST') {
      if (!req.headers['x-xsrf-token']) return send(419, { message: 'CSRF token mismatch.' });
      const payload = JSON.parse(body);
      if (payload.kegiatan.includes('TOLAK')) return send(422, { message: 'The given data was invalid.', errors: { kegiatan: ['Uraian tidak valid.'] } });
      posted.push(payload);
      const created = { id: `act-${posted.length}`, ...payload };
      activities.push(created);
      return send(201, { message: 'Berhasil disimpan', data: created });
    }
    if (p.startsWith('/api/daily_activity/') && req.method === 'DELETE') {
      deleted.push(p.split('/').pop());
      return send(200, { message: 'Berhasil dihapus' });
    }
    return send(404, { message: `Not found: ${req.method} ${p}` });
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${mock.address().port}`;

// ---- MCP client over stdio ----
const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, EKINERJA_BASE_URL: baseUrl, EKINERJA_CONFIG_PATH: configPath, EKINERJA_DISABLE_BROWSER: '1', EKINERJA_TIMEOUT_MS: '5000' }
});
let buffer = '';
const pending = new Map();
const orphans = [];
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    } else orphans.push(msg);
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 10000);
  });
}
const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const txt = (r) => r.content[0].text;

let passed = 0;
const failures = [];
function check(label, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${extra ? `\n       ${extra}` : ''}`);
  }
}

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sim', version: '1' } });

  console.log('\n1. Login');
  let r = await call('ekinerja_status');
  check('tanpa token -> status ditolak dan isError', r.isError === true && txt(r).includes('401'));
  r = await call('ekinerja_set_token', { token: 'bukan-jwt' });
  check('token bukan JWT ditolak', r.isError === true);
  r = await call('ekinerja_set_token', { token: `Bearer ${GOOD_TOKEN}` });
  check('token disimpan (prefix "Bearer " dibuang)', !r.isError && JSON.parse(fs.readFileSync(configPath, 'utf8')).token === GOOD_TOKEN);
  check('file config permission 600', (fs.statSync(configPath).mode & 0o777) === 0o600, `mode=${(fs.statSync(configPath).mode & 0o777).toString(8)}`);
  r = await call('ekinerja_status');
  check('status aktif setelah token diset', !r.isError && txt(r).includes('PEGAWAI SIMULASI'));

  console.log('\n2. Ambil konteks form dalam satu panggilan');
  r = await call('ekinerja_form_context', { date: DATE });
  const ctx = JSON.parse(txt(r));
  check('SKP, RHK dan kegiatan hari itu ikut terambil', ctx.skp[0].skp.id === SKP_ID && ctx.skp[0].rhk.data[0].id === RHK_ID && ctx.skp[0].kegiatan_hari_ini.data.length === 1);
  r = await call('ekinerja_list_renaksi', { skp_id: SKP_ID, periode_id: 'per-2026-12' });
  check('list renaksi jalan', !r.isError && txt(r).includes('ren-1'));

  console.log('\n3. Input satu kegiatan');
  const base = { skp_id: SKP_ID, date: DATE, rhk_id: RHK_ID };
  r = await call('ekinerja_add_daily_activity', { ...base, kegiatan: 'Rapat koordinasi', start: '8:00', end: '09.30', dry_run: true });
  check('dry_run tidak mengirim apa pun', !r.isError && posted.length === 0 && txt(r).includes('"start": "08:00"') && txt(r).includes('"end": "09:30"'));
  r = await call('ekinerja_add_daily_activity', { ...base, kegiatan: 'Rapat koordinasi', start: '08:00', end: '09:30', bukti_eviden: 'https://drive.google.com/x' });
  check('kegiatan terkirim dengan payload lengkap', !r.isError && posted.length === 1 && posted[0].rhk.id === RHK_ID && posted[0].timezone === 'Asia/Jakarta' && posted[0].realisasi_activity === 1);
  r = await call('ekinerja_add_daily_activity', { ...base, kegiatan: 'Salah jam', start: '10:00', end: '09:00' });
  check('jam selesai sebelum jam mulai ditolak tanpa request', r.isError === true && posted.length === 1);
  r = await call('ekinerja_add_daily_activity', { ...base, kegiatan: 'Tanggal ngawur', date: '2026-02-30', start: '10:00', end: '11:00' });
  check('tanggal tidak ada (30 Feb) ditolak', r.isError === true && txt(r).includes('date'));
  const before = requestCount;
  r = await call('ekinerja_list_rhk', { skp_id: '../pegawai/profil_singkat' });
  check('skp_id berisi path traversal ditolak tanpa request', r.isError === true && requestCount === before);
  r = await call('ekinerja_add_daily_activity', { ...base, kegiatan: 'TOLAK ini', start: '13:00', end: '14:00' });
  check('error 422 dari server muncul sebagai isError + detail', r.isError === true && txt(r).includes('HTTP 422') && txt(r).includes('Uraian tidak valid'));

  console.log('\n4. Input satu hari sekaligus (batch)');
  r = await call('ekinerja_add_daily_activities', {
    ...base,
    items: [
      { kegiatan: 'Menyusun laporan', start: '09:30', end: '11:00' },
      { kegiatan: 'Review dokumen', start: '10:30', end: '12:00' }
    ]
  });
  check('jam bentrok terdeteksi, tidak ada yang dikirim', r.isError === true && txt(r).includes('bentrok') && posted.length === 1);
  r = await call('ekinerja_add_daily_activities', {
    ...base,
    items: [
      { kegiatan: 'Menyusun laporan', start: '09:30', end: '11:00' },
      { kegiatan: 'Tanpa jam selesai', start: '13:00' }
    ]
  });
  check('satu item invalid, seluruh batch batal', r.isError === true && txt(r).includes('Item 2') && posted.length === 1);
  r = await call('ekinerja_add_daily_activities', {
    ...base,
    satuan_activity: 'Dokumen',
    items: [
      { kegiatan: 'Menyusun laporan', start: '09:30', end: '11:00' },
      { kegiatan: 'Review dokumen', start: '11:00', end: '12:00', is_selesai: '1' },
      { kegiatan: 'Input data', start: '13:00', end: '15:00', satuan_activity: 'Laporan' }
    ]
  });
  check('3 kegiatan terkirim berurutan', !r.isError && posted.length === 4 && txt(r).startsWith('3 dari 3'));
  check('default level atas dipakai, item bisa override', posted[1].satuan_activity === 'Dokumen' && posted[3].satuan_activity === 'Laporan' && posted[2].is_selesai === '1');
  r = await call('ekinerja_get_daily_activities', { skp_id: SKP_ID, date: DATE });
  check('kegiatan baru terbaca di daftar harian', JSON.parse(txt(r)).data.length === 5);

  console.log('\n5. Hapus dan error lain');
  r = await call('ekinerja_delete_daily_activity', { activity_id: 'act-1' });
  check('hapus kegiatan', !r.isError && deleted[0] === 'act-1');
  r = await call('ekinerja_list_rhk', {});
  check('argumen wajib kosong -> pesan jelas', r.isError === true && txt(r).includes("'skp_id' wajib"));
  const unknown = await rpc('tools/call', { name: 'nggak_ada', arguments: {} });
  check('tool tidak dikenal -> JSON-RPC -32603', unknown.error?.code === -32603);
  child.stdin.write('{ini bukan json\n');
  await new Promise((res) => setTimeout(res, 300));
  check('JSON rusak -> JSON-RPC -32700', orphans.some((m) => m.error?.code === -32700));

  console.log('\n6. Token kedaluwarsa');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  cfg.token = fakeJwt(-60);
  fs.writeFileSync(configPath, JSON.stringify(cfg));
  r = await call('ekinerja_add_daily_activities', { ...base, items: [{ kegiatan: 'A', start: '16:00', end: '16:30' }, { kegiatan: 'B', start: '16:30', end: '17:00' }] });
  check('401 menghentikan batch dan kasih petunjuk login ulang', r.isError === true && txt(r).includes('Berhenti di item 1') && posted.length === 4);
} catch (err) {
  failures.push(err.message);
  console.error(err);
} finally {
  child.kill('SIGTERM');
  mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${failures.length ? 'FAIL' : 'PASS'} simulasi: ${passed} lolos, ${failures.length} gagal`);
process.exit(failures.length ? 1 : 0);
