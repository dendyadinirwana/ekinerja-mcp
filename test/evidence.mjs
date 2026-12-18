#!/usr/bin/env node
/**
 * Offline test for ekinerja_draft_from_evidence: builds a synthetic 05-Evidence
 * folder with Rekap-Evidence .xlsx files (written here, no dependencies) and
 * checks the draft the server produces. All data below is made up.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ekinerja-ev-'));
const evDir = path.join(root, '05-Evidence');

// ---- minimal xlsx writer ----
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function zip(files, deflate) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content, 'utf8');
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(deflate ? 8 : 0, 8);
    head.writeUInt32LE(crc32(raw), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(deflate ? 8 : 0, 10);
    cen.writeUInt32LE(crc32(raw), 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    locals.push(head, nameBuf, data);
    centrals.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colName = (i) => String.fromCharCode(65 + i);
/** rows: array of arrays; strings go to sharedStrings (or inline), numbers stay numeric. */
function xlsx(rows, { shared = true, deflate = true } = {}) {
  const sst = [];
  const sheetRows = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
    const ref = `${colName(ci)}${ri + 1}`;
    if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
    if (shared) {
      sst.push(v);
      return `<c r="${ref}" t="s"><v>${sst.length - 1}</v></c>`;
    }
    return `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`;
  }).join('')}</row>`).join('');
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rekap" sheetId="1" r:id="rId7"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId7" Type="worksheet" Target="worksheets/data.xml"/></Relationships>',
    'xl/worksheets/data.xml': `<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`
  };
  if (shared) files['xl/sharedStrings.xml'] = `<sst>${sst.map((s) => `<si><r><t>${esc(s.slice(0, 3))}</t></r><r><t xml:space="preserve">${esc(s.slice(3))}</t></r></si>`).join('')}</sst>`;
  return zip(files, deflate);
}

const HEAD = ['Tanggal', 'Jam Pesan (WIB)', 'Grup', 'Pengirim', 'Jenis Kegiatan', 'Isi Pesan', 'Konteks', 'Jenis Evidence', 'Nama File', 'Link Drive', 'Status Unduhan'];
const serial = (iso) => Date.UTC(...iso.split('-').map((x, i) => +x - (i === 1 ? 1 : 0))) / 86400000 + 25569;

fs.mkdirSync(path.join(evDir, '11 November', '20261103'), { recursive: true });
// Monthly combined file: shared strings, Excel serial dates, deflate.
fs.writeFileSync(path.join(evDir, '11 November', 'Rekap-Evidence-202611-gabungan.xlsx'), xlsx([
  HEAD,
  [serial('2026-11-02'), 0.2965, 'Grup A', 'x', 'Agenda Direktorat Senin', 'AGENDA hari ini: rapat koordinasi anggaran & evaluasi', '—', '— (teks pesan)', '—', '—', ''],
  [serial('2026-11-02'), '09:00–10:13', 'Grup B', 'x', 'Laporan output pemetaan (gabungan 4 pesan)', 'Notula & laporan pemetaan SPM terlampir', '—', 'Dokumen', 'a.docx', 'https://drive.google.com/file/d/FILE_LAPORAN/view; https://drive.google.com/file/d/FILE_2/view', ''],
  [serial('2026-11-02'), '13:30', 'Grup C', 'x', 'Undangan sinkronisasi K/L', 'Undangan rapat sinkronisasi matriks lintas K/L', '—', 'Dokumen', 'b.pdf', 'https://drive.google.com/drive/folders/20261102', ''],
  [serial('2026-11-02'), '15:00', 'Grup D', 'x', 'Obrolan', 'ngobras sore', '—', '—', '—', '—', ''],
  [serial('2026-11-04'), '10:00', 'Grup A', 'x', 'Diskusi santai', 'Tukar kabar soal jadwal', '—', '—', '—', '—', '']
]));
// Daily file with inline strings, stored (no compression): takes precedence over the combined file.
fs.writeFileSync(path.join(evDir, '11 November', '20261103', 'Rekap-Evidence-20261103.xlsx'), xlsx([
  HEAD,
  ['2026-11-03', '08:10', 'Grup A', 'x', 'Bahan katalog inovasi Papua', 'Draft katalog inovasi Papua Selatan & "Tengah" <final>', '—', 'Dokumen', 'k.docx', 'https://drive.google.com/file/d/FILE_KATALOG/view', '']
], { shared: false, deflate: false }));
const catalog = [
  { id: 'REN_DATA', rhk_id: 'RHK_DATA', deskripsi: 'Data dan analisis', satuan: 'Dokumen', keywords: ['data', 'analisis', 'pemetaan'] },
  { id: 'REN_KATALOG', rhk_id: 'RHK_KATALOG', deskripsi: 'Katalog inovasi', satuan: 'Dokumen', keywords: ['katalog', 'inovasi', 'papua'] },
  { id: 'REN_MATRIKS', rhk_id: 'RHK_MATRIKS', deskripsi: 'Matriks sinkronisasi', satuan: 'Dokumen', keywords: ['matriks', 'sinkronisasi'] },
  { id: 'REN_DIREKTIF', rhk_id: 'RHK_DIREKTIF', deskripsi: 'Direktif pimpinan', satuan: 'Kegiatan', keywords: ['direktif', 'anggaran', 'evaluasi'] }
];
// The catalog is read from ekin_processor.py, including its default index.
fs.writeFileSync(path.join(evDir, 'ekin_processor.py'), `import os\n# 4 Renaksi\nRENAKSI_CATALOG = ${JSON.stringify(catalog, null, 4)}\n\ndef match_renaksi(text):\n    best_match = RENAKSI_CATALOG[3]  # Default\n`);

// ---- run ----
const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, EKINERJA_CONFIG_PATH: path.join(root, 'cfg.json'), EKINERJA_DISABLE_BROWSER: '1', EKINERJA_EVIDENCE_DIR: '' }
});
let buffer = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\n')) !== -1) {
    const msg = JSON.parse(buffer.slice(0, i));
    buffer = buffer.slice(i + 1);
    pending.get(msg.id)?.(msg);
  }
});
let id = 0;
const call = (name, args) => new Promise((resolve, reject) => {
  const n = ++id;
  pending.set(n, (m) => resolve(m.result));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } })}\n`);
  setTimeout(() => reject(new Error(`timeout ${name}`)), 8000);
});

let passed = 0;
const failures = [];
const check = (label, cond) => {
  if (cond) passed++;
  else failures.push(label);
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}`);
};

try {
  let r = await call('ekinerja_set_evidence_dir', { path: path.join(root, 'tidak-ada') });
  check('folder yang tidak ada ditolak', r.isError === true);
  r = await call('ekinerja_set_evidence_dir', { path: evDir });
  check('folder evidence disimpan, katalog dari ekin_processor.py terbaca', !r.isError && r.content[0].text.includes('ekin_processor.py'));

  r = await call('ekinerja_draft_from_evidence', { date: '2026-11-02', skp_id: 'SKP_1' });
  const d = JSON.parse(r.content[0].text);
  const items = d.draft_untuk_ekinerja_add_daily_activities.items;
  check('rekap gabungan bulanan dipakai, tanggal serial Excel terbaca', d.sumber_rekap.endsWith('Rekap-Evidence-202611-gabungan.xlsx') && d.total_baris_hari_ini === 3);
  check('obrolan ngobras dibuang', !JSON.stringify(d).includes('ngobras sore'));
  check('2 kegiatan dibagi 08:00-12:00 dan 13:00-17:00', items.length === 2 && items[0].start === '08:00' && items[0].end === '12:00' && items[1].start === '13:00' && items[1].end === '17:00');
  check('draf membawa skp_id dan tanggal', d.draft_untuk_ekinerja_add_daily_activities.skp_id === 'SKP_1' && d.draft_untuk_ekinerja_add_daily_activities.date === '2026-11-02');
  const lap = items.find((i) => i.bukti_eviden && i.bukti_eviden.includes('FILE_LAPORAN'));
  check('link bukti pertama dari kolom Link Drive dipakai', !!lap);
  check('renaksi dan rhk dicocokkan dari kata kunci', lap && lap.renaksi_id === 'REN_DATA' && lap.rhk_id === 'RHK_DATA' && lap.satuan_activity === 'Dokumen');
  check('link folder dari nama tanggal tidak pernah dipakai', !JSON.stringify(items).includes('folders/20261102') && d.peringatan.some((w) => w.includes('tidak valid')));
  const undangan = items.find((i) => i.kegiatan.toLowerCase().includes('undangan'));
  check('kegiatan yang link-nya rusak jadi tanpa bukti dan ditandai', undangan && !undangan.bukti_eviden && undangan.renaksi_id === 'REN_MATRIKS' && d.peringatan.some((w) => w.includes('belum punya link bukti')));

  r = await call('ekinerja_draft_from_evidence', { date: '2026-11-04' });
  const d4 = JSON.parse(r.content[0].text);
  const it4 = d4.draft_untuk_ekinerja_add_daily_activities.items;
  check('1 kegiatan dipecah jadi pagi + tindak lanjut sore', it4.length === 2 && it4[1].kegiatan.startsWith('Menindaklanjuti'));
  check('tidak cocok kata kunci -> Renaksi default dari processor, ditandai', it4[0].renaksi_id === 'REN_DIREKTIF' && d4.peringatan.some((w) => w.includes('Renaksi default')));

  r = await call('ekinerja_draft_from_evidence', { date: '2026-11-03', max_kegiatan: 1 });
  const d3 = JSON.parse(r.content[0].text);
  check('rekap harian (inline string, tanpa kompresi) diutamakan', d3.sumber_rekap.includes('20261103') && d3.draft_untuk_ekinerja_add_daily_activities.items[0].renaksi_id === 'REN_KATALOG');
  check('entitas XML (&, ", <>) ter-decode', JSON.stringify(d3).includes('Papua Selatan & \\"Tengah\\" <final>'));

  r = await call('ekinerja_draft_from_evidence', { date: '2026-11-07' });
  check('tanggal tanpa data -> pesan jelas', r.isError === true && r.content[0].text.includes('Tidak ada baris'));
  r = await call('ekinerja_draft_from_evidence', { date: '2026-12-01' });
  check('bulan tanpa rekap -> daftar lokasi yang dicari', r.isError === true && r.content[0].text.includes('12 Desember'));

  r = await call('ekinerja_add_daily_activities', { ...d.draft_untuk_ekinerja_add_daily_activities, dry_run: true });
  check('draf langsung lolos validasi ekinerja_add_daily_activities (dry_run)', !r.isError && r.content[0].text.includes('2 kegiatan valid'));
} catch (err) {
  failures.push(err.message);
  console.error(err);
} finally {
  child.kill();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\n${failures.length ? 'FAIL' : 'PASS'} evidence: ${passed} lolos, ${failures.length} gagal`);
process.exit(failures.length ? 1 : 0);
