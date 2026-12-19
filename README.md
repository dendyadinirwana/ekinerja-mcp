# Server MCP e-Kinerja

[![CI](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/ci.yml)
[![Rilis](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/release.yml/badge.svg)](https://github.com/dendyadinirwana/ekinerja-mcp/actions/workflows/release.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![Dependensi](https://img.shields.io/badge/dependencies-0-blue.svg)](#catatan-desain)

Server [Model Context Protocol](https://modelcontextprotocol.io) tanpa dependensi untuk **e-Kinerja BKN** (`kinerja.bkn.go.id`). Endpoint SKP, RHK, Renaksi, dan kegiatan harian diekspos sebagai tool MCP lewat stdio, jadi asisten apa pun yang mendukung MCP bisa membaca dan mengisi laporan kinerja harian kamu tanpa keluar dari chat.

> Layanan pemerintah resmi, klien tidak resmi. Proyek ini tidak berafiliasi dengan BKN dan tidak didukung BKN.

---

## Fitur

- **12 tool** yang mencakup alur kegiatan harian dari ujung ke ujung: cek profil, SKP, RHK, Renaksi, baca, tambah, dan hapus progres harian.
- **Tanpa dependensi runtime.** Murni pustaka standar Node.js, satu file, tanpa langkah build.
- **JSON-RPC 2.0 lewat stdio** (`protocolVersion: 2024-11-05`), kompatibel dengan klien MCP apa pun.
- **Login otomatis yang terbukti jalan.** Script Playwright masuk lewat ASN Digital dan SSO, mengisi OTP dari secret TOTP lokal, lalu menangkap token Bearer dari header `Authorization` request API seperti `profil_awal` berstatus 200.
- **Kredensial hanya tersimpan lokal** di `~/.ekinerja_config.json` dan safecard lokal. Tidak ada yang dikirim ke mana pun selain API e-Kinerja.

## Syarat

| Syarat | Catatan |
|---|---|
| Node.js **18+** | Memakai `fetch` bawaan. Script tangkap token dan login otomatis butuh Node 22+. |
| Akun e-Kinerja BKN | Kamu harus bisa login di `kinerja.bkn.go.id`. |
| Chrome atau Edge | Untuk jalur tangkap token dan login otomatis. Browser WebKit seperti Ardia atau Dia tidak bisa jalur otomatis ini. |
| Playwright | Untuk `tools/login-ekinerja.mjs`, jalur login utama. |

## Mulai cepat

Dari source:

```bash
git clone https://github.com/dendyadinirwana/ekinerja-mcp.git
cd ekinerja-mcp
node --check index.js
npm test          # handshake protokol offline, tanpa panggilan API
```

Tidak ada yang perlu diinstal, servernya tanpa dependensi. Paket npm-nya sudah siap publish, tetapi untuk saat ini pakai dari source atau arahkan klien MCP ke file-nya langsung.

Daftarkan ke klien MCP:

```json
{
  "mcpServers": {
    "ekinerja-bkn": {
      "command": "node",
      "args": ["/path/absolut/ke/ekinerja-mcp/index.js"]
    }
  }
}
```

Versi siap salin ada di `.mcp.json.example`. Per klien:

- **Claude Code:** `claude mcp add ekinerja-bkn -- node /path/absolut/ke/ekinerja-mcp/index.js`
- **Codex:** tambahkan blok di atas ke `~/.codex/config.toml` sebagai `[mcp_servers.ekinerja-bkn]`.
- **Cursor, Claude Desktop, klien stdio lain:** tempel blok `mcpServers` ke pengaturan MCP kliennya.
- **Muse (Meta):** pakai adapter di `muse/`, lihat `muse/README.md`. Autentikasinya lewat Secure Vault Muse, bukan file config lokal.

## Autentikasi

Token e-Kinerja berumur pendek, sekitar 20 sampai 30 menit. Token tidak lagi disimpan di `localStorage`, `sessionStorage`, IndexedDB, atau cookie yang terbaca JavaScript, dan cookie sesi web saja tidak cukup: panggilan API hanya dengan cookie menghasilkan `401`. Token hanya lewat di header `Authorization` request aplikasi sendiri sesudah login.

### Jalur utama: login Playwright dengan safecard

`tools/login-ekinerja.mjs` adalah jalur yang terbukti jalan. Playwright membuka ASN Digital, klik `#btn-login`, isi `#username` dan `#password`, klik `#kc-login`, isi OTP dari secret TOTP lokal ke `input[name="otp"]`, lalu menangkap token Bearer dari header `Authorization` request API e-Kinerja, misalnya `profil_awal` berstatus 200. Token tidak dicari di localStorage.

Kredensial dibaca dari `~/.ekinerja_safecard.json` (chmod 600) atau `.env` lokal, lihat `.env.example`. File `.env` dan safecard tidak pernah di-commit.

```bash
node tools/login-ekinerja.mjs
```

### Cara mendapatkan secret OTP 32 karakter

Script login membuat kode MFA sendiri dari secret TOTP 32 karakter. Secret itu hanya ditampilkan **sekali**, waktu MFA pertama kali diaktifkan atau di-reset di ASN Digital. Kalau dulu kamu langsung scan QR tanpa menyimpan secret-nya, kamu harus reset MFA untuk mendapatkan secret baru.

1. Login ASN Digital seperti biasa, buka pengaturan keamanan atau MFA akun kamu, pilih aktifkan atau reset MFA (aplikasi authenticator).
2. Halaman penyiapan menampilkan QR code dan, di bawah atau di sampingnya, teks secret 32 karakter (huruf A-Z dan angka 2-7), kadang di balik tautan "tidak bisa scan" atau "masukkan kunci secara manual".
3. **Simpan secret 32 karakter itu sekarang juga** di tempat aman, misalnya pengelola kata sandi. Ini satu-satunya kesempatan melihatnya. Siapa pun yang memegang secret ini bisa membuat kode OTP kamu selamanya, jadi jangan kirim ke chat, email, atau situs generator OTP pihak ketiga seperti 2fa.live.
4. Daftarkan secret yang sama ke Google Authenticator seperti biasa: scan QR-nya, atau pilih "Masukkan kunci penyiapan" lalu tempel secret 32 karakter itu. Dengan begitu HP kamu dan script memakai kunci yang sama dan menghasilkan kode yang sama.
5. Selesaikan verifikasi MFA di halaman penyiapan dengan kode 6 digit dari Google Authenticator supaya MFA-nya aktif.
6. Isi secret yang sama ke safecard lokal kamu (`~/.ekinerja_safecard.json`, chmod 600) atau `.env` lokal (`EKINERJA_TOTP_SECRET`), lihat `.env.example`. File itu jangan pernah di-commit.
7. Uji dengan `node tools/login-ekinerja.mjs`. Kalau OTP ditolak, biasanya secret di safecard tidak sama dengan yang terdaftar, atau jam komputer tidak sinkron.

Ingat, reset MFA mengganti secret lama. Sesudah reset, Google Authenticator dan safecard harus sama-sama memakai secret baru, kalau tidak salah satunya akan selalu ditolak.

### Jalur cadangan: ambil token manual

1. Buka DevTools, tab **Network**, aktifkan **Keep log**.
2. Keluar, lalu masuk lagi di `kinerja.bkn.go.id` sampai halaman SKP termuat.
3. Klik kanan request `profil_awal` berstatus `200`, pilih **Copy**, lalu **Copy as cURL**.
4. Buka `tools/token-helper.html` dari repo ini di browser, tempel teks cURL-nya, klik tombolnya. Helper itu mengambil token Bearer-nya saja dan menyalinnya ke clipboard, sepenuhnya lokal.
5. Berikan tokennya ke `ekinerja_set_token` atau entri kredensial aman klien kamu. Jangan pernah tempel token ke chat, issue, atau commit.

### Script ambil token, tinggal double-click

```bash
node tools/get-token.mjs          # atau: npm run token
```

Atau double-click saja: `tools/Ambil Token e-Kinerja.app` di macOS (pertama kali klik kanan, Open, Open lagi, karena belum ditandatangani), `tools/Ambil Token e-Kinerja.bat` di Windows. Lihat `tools/BACA-DULU.txt`. Script ini memindai profil browser Chromium untuk token `si-kinerja` yang masih berlaku. Kalau tidak ketemu, dia membuka Chrome atau Edge dengan profil khusus, menunggu kamu login, dan menangkap header `Authorization` otomatis. Tokennya mendarat di clipboard. Opsi `--save` juga menulisnya ke `~/.ekinerja_config.json`, `--print` menampilkannya, `--no-browser` hanya memindai profil. Kalau browser tidak terdeteksi, script bertanya path browser-nya, dan dia selalu jujur soal berhasil atau gagal.

Ada juga `tools/auto-login.mjs` sebagai cadangan login otomatis tanpa Playwright, membaca kredensial dari env, `.env`, atau safecard yang sama. OTP dihitung lokal mengikuti RFC 6238, tidak ada panggilan ke 2fa.live, dan kredensial tidak pernah dicetak atau diekspos sebagai tool MCP.

Verifikasi dengan `ekinerja_status`. Status `200` mengembalikan profil singkat kamu. Selain itu berarti sesinya tidak ada atau sudah kedaluwarsa.

`~/.ekinerja_config.json` adalah teks biasa. Jaga supaya hanya kamu yang bisa membacanya:

```bash
chmod 600 ~/.ekinerja_config.json
```

## Tool

| Tool | Argumen | Fungsinya |
|---|---|---|
| `ekinerja_status` | - | Cek sesi dan kembalikan profil singkat pegawai yang login. |
| `ekinerja_set_token` | `token` | Simpan token Bearer dari header `Authorization` request yang sudah login. |
| `ekinerja_form_context` | `date` | Satu panggilan sebelum mengisi form: SKP aktif, RHK masing-masing, dan kegiatan yang sudah terisi hari itu. |
| `ekinerja_list_skp` | `date` | Daftar SKP aktif untuk satu tanggal (`YYYY-MM-DD`, bawaan hari ini). |
| `ekinerja_list_rhk` | `skp_id` | Daftar RHK milik satu SKP. |
| `ekinerja_list_renaksi` | `skp_id`, `periode_id` | Daftar Renaksi untuk SKP dan periode. |
| `ekinerja_get_daily_activities` | `skp_id`, `date` | Baca catatan kegiatan harian yang sudah ada untuk satu tanggal. |
| `ekinerja_add_daily_activity` | `skp_id`, `date`, `kegiatan`, `start`, `end` dan opsional `rhk_id`, `rhk_bagian`, `renaksi_id`, `periode_id`, `indikator_id`, `satuan_activity`, `realisasi_activity`, `is_selesai`, `bukti_eviden` | Isi satu entri progres harian. Bawaan: `realisasi_activity: 1`, `satuan_activity: "Kegiatan"`, `is_selesai: "0"`. `dry_run: true` memvalidasi dan menampilkan payload tanpa mengirim. |
| `ekinerja_add_daily_activities` | `items[]` dan bawaan bersama (`skp_id`, `date`, `rhk_id`, ...), `dry_run` | Isi satu hari sekaligus. Semua item divalidasi dulu, kalau ada yang gagal tidak ada yang dikirim. Berhenti lebih awal pada 401 atau 403. |
| `ekinerja_draft_from_evidence` | `date`, opsional `max_kegiatan`, `skp_id` | Susun draf satu hari dari `Rekap-Evidence-*.xlsx` di folder evidence kamu: uraian, slot 08:00-12:00 dan 13:00-17:00, `renaksi_id`, `rhk_id`, dan tautan `bukti_eviden` per item, plus peringatan yang perlu dicek. Tidak mengirim apa pun. |
| `ekinerja_set_evidence_dir` | `path` | Simpan path folder evidence. Opsional, server mencari folder `05-Evidence` di Google Drive desktop sendiri. |
| `ekinerja_delete_daily_activity` | `activity_id` | Hapus entri harian yang salah isi. |

### Contoh sesi

```text
user      > Cek SKP aktif hari ini, lalu tampilkan RHK-nya.
assistant > ekinerja_list_skp { "date": "2026-11-11" }
          > ekinerja_list_rhk { "skp_id": "<skp_id dari ekinerja_list_skp>" }
          > ...
```

Untuk laporan, alur terpendeknya `ekinerja_form_context` lalu `ekinerja_add_daily_activities`, coba `dry_run: true` dulu. Alur bertahap `ekinerja_list_skp`, `ekinerja_list_rhk`, `ekinerja_list_renaksi`, `ekinerja_add_daily_activity` tetap bisa dipakai.

Panggilan API yang gagal (401, 422, 5xx, timeout) kembali dengan `isError: true` dan petunjuk singkat, jadi asisten bisa membedakan entri yang ditolak dari yang tersimpan. Tanggal bawaan adalah hari ini di WIB (Asia/Jakarta).

### Mengisi dari folder evidence

Kalau kamu menyimpan rekap evidence harian (`Rekap-Evidence-YYYYMMDD.xlsx` di `<bulan>/<YYYYMMDD>/`, atau `Rekap-Evidence-YYYYMM-gabungan.xlsx` di folder bulan, misalnya `11 November/`), satu hari cukup dua panggilan:

```text
user      > Isi e-Kinerja tanggal 2 November dari evidence, dry run dulu.
assistant > ekinerja_draft_from_evidence { "date": "2026-11-02" }
          > ekinerja_add_daily_activities { ...draf, "skp_id": "<skp_id>", "dry_run": true }
```

- Sheet pertama rekap minimal butuh kolom `Tanggal` dan `Isi Pesan`. Kolom `Jam Pesan (WIB)`, `Jenis Kegiatan`, `Jenis Evidence`, `Nama File`, dan `Link Drive` dipakai kalau ada.
- Tautan evidence adalah URL `Link Drive` pertama. Tanpa itu, di macOS dipakai id file Google Drive dari file bernama di `Nama File` (di bawah `dokumen/` atau `media/`). Tautan folder dari nama tanggal diabaikan dan dilaporkan, tidak pernah diisi.
- Renaksi dicocokkan dari kata kunci katalog: `renaksi_catalog` di `~/.ekinerja_config.json`, atau `renaksi_catalog.json` di folder evidence, atau `RENAKSI_CATALOG` di `ekin_processor.py` di sana. Tiap entri berbentuk `{ "id", "rhk_id", "deskripsi", "satuan", "keywords": [...] }`. Baris tanpa kecocokan kata kunci jatuh ke `renaksi_default_id`, entri `"default": true`, atau bawaan processor-nya, dan ditandai.

### Simulasi offline

```bash
npm run simulate
```

Menjalankan mock lokal API e-Kinerja dan alur lengkapnya: login, konteks form, input tunggal dan batch, dry run, error validasi, 422 dari server, hapus, dan token kedaluwarsa. Tidak ada yang dikirim ke `kinerja.bkn.go.id`.

| Variabel env | Fungsinya |
|---|---|
| `EKINERJA_BASE_URL` | URL dasar API, bawaan `https://kinerja.bkn.go.id`. |
| `EKINERJA_CONFIG_PATH` | Path file config, bawaan `~/.ekinerja_config.json`. |
| `EKINERJA_DISABLE_BROWSER=1` | Lewati ekstraksi token dan cookie browser. |
| `EKINERJA_TIMEOUT_MS` | Timeout request, bawaan `30000`. |
| `EKINERJA_EVIDENCE_DIR` | Folder evidence, menimpa `evidence_dir` di config. |

`npm test` juga menjalankan `test/evidence.mjs`, yang membuat folder evidence contoh berisi rekap `.xlsx` dan memeriksa drafnya.

### Panduan pengisian, terverifikasi pemakaian nyata 18 Desember 2026

- **Batas keras 30 hari.** API menolak kegiatan harian yang lebih tua dari 30 hari dengan pesan `Batas pengisian kinerja harian adalah 30 hari`. Tepat 30 hari masih lolos, 31 hari gagal. Isi tanggal paling lambat 30 hari sesudahnya, dan kerjakan dari yang paling tua kalau membersihkan antrean.
- **Cek sebelum mengisi.** Selalu baca tanggalnya dulu dengan `ekinerja_get_daily_activities` supaya tidak duplikat, dan baca balik sesudah mengisi untuk memastikan jumlah entri dan ID-nya.
- **8 jam bersih per hari.** Satu hari penuh adalah 8 jam kerja, biasanya `08:00-12:00` plus `13:00-17:00` dengan istirahat `12:00-13:00` tidak dihitung. Satu kegiatan mengisi dua blok, dua kegiatan dibagi 4+4, lebih banyak kegiatan dibagi sampai totalnya tetap 8 jam. Kalau kegiatan punya jam terjadwal asli, pertahankan jam itu dan perpanjang entri terakhir sampai 8 jam.
- **Biarkan `is_selesai: "0"`.** Menandai entri selesai mengunci Rencana Aksi-nya. Biarkan terbuka kecuali memang mau ditutup.
- **Batas uraian.** Jaga `kegiatan` maksimal 250 karakter.
- **Evidence.** Taruh tautan evidence asli di `bukti_eviden`, file Drive, dokumen, atau tautan rapat, jangan dikosongkan.
- **CSRF.** Untuk request Bearer, handshake Sanctum mungkin tidak mengembalikan cookie `XSRF-TOKEN`. Itu tidak apa-apa, lanjut tanpa header CSRF dan pertahankan `Referer`.

## Cara kerjanya

```mermaid
flowchart LR
    A[Klien MCP] -- JSON-RPC 2.0 / stdio --> B[index.js]
    B --> C{Resolusi autentikasi}
    C -->|token tersimpan| D[~/.ekinerja_config.json]
    C -->|login Playwright| E[tools/login-ekinerja.mjs]
    D --> G[fetch kinerja.bkn.go.id/api/...]
    E --> G
    G --> H[Hasil JSON kembali ke klien]
```

Endpoint yang dipakai:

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

Respons diteruskan apa adanya sebagai JSON rapi, jadi asisten melihat persis apa yang API kembalikan.

## Keamanan

- Kredensial hanya ada di `~/.ekinerja_config.json`, safecard lokal, dan `.env` lokal. Tidak pernah dicatat, dicetak, atau di-commit. `.gitignore` memblokir file-file itu dan CI menggagalkan build kalau sampai muncul di git.
- Secret OTP 32 karakter setara kata sandi kedua. Jangan kirim ke chat, email, issue, atau situs generator OTP pihak ketiga.
- Server ini menulis ke catatan e-Kinerja asli kamu. `ekinerja_add_daily_activity` dan `ekinerja_delete_daily_activity` mengubah data langsung, periksa entrinya sebelum menyetujui di klien kamu.
- Utamakan baca saja: beri asisten tool baca dulu (`status`, `list_*`, `get_*`) dan aktifkan tool tulis dengan sengaja.
- Jangan commit `~/.ekinerja_config.json`, safecard, `.env`, tangkapan HAR, atau tangkapan layar yang memuat token. Cabut akses dengan keluar dari e-Kinerja dan mengosongkan file-nya.

## CI dan rilis

| Workflow | Pemicu | Fungsinya |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | push atau PR ke `main`, manual | Cek sintaks dan smoke test protokol stdio di Node 18, 20, dan 22, plus job kebersihan yang menolak kredensial ter-commit dan dependensi tak terduga. |
| [`release.yml`](.github/workflows/release.yml) | tag `v*.*.*`, manual | Jalankan ulang smoke test, cocokkan tag dengan `package.json`, buat bundle zip, dan terbitkan rilis GitHub. |

Membuat rilis:

```bash
npm version 1.0.1 --no-git-tag-version
git commit -am "chore: rilis 1.0.1"
git tag v1.0.1
git push origin main --tags
```

## Pemecahan masalah

| Gejala | Penyebab dan perbaikannya |
|---|---|
| `Autentikasi Belum Aktif (Status 401)` | Sesi kedaluwarsa. Jalankan login Playwright lagi atau panggil `ekinerja_set_token` dengan token segar. |
| `Status 419` waktu menulis | CSRF tidak cocok. Server menyegarkan cookie Sanctum tiap penulisan, coba sekali lagi, lalu autentikasi ulang. |
| Browser Chromium tidak ditemukan | Jalur otomatis butuh Chrome atau Edge. Browser WebKit seperti Ardia tidak bisa. Install salah satunya atau pakai jalur manual. |
| OTP ditolak | Secret di safecard tidak sama dengan yang terdaftar, atau jam komputer tidak sinkron. Reset MFA dan daftarkan secret yang sama ke authenticator dan safecard. |
| Daftar tool kosong di klien | Klien tidak bisa menjalankan `node`, atau path di `args` relatif. Pakai path absolut. |
| Job kebersihan CI gagal | Ada kredensial atau dependensi yang menyelinap ke repo. Cek `git ls-files` untuk file config dan `.env`. |

## Susunan proyek

```text
.
├── index.js                 # server: tool, autentikasi, loop JSON-RPC
├── package.json
├── .env.example             # contoh variabel, tanpa nilai
├── tools/
│   ├── login-ekinerja.mjs   # login Playwright, jalur utama
│   ├── auto-login.mjs       # login otomatis cadangan
│   ├── get-token.mjs        # ambil token, double-click tersedia
│   └── token-helper.html    # helper token manual, sepenuhnya lokal
├── muse/                    # adapter Muse lewat Secure Vault
├── test/smoke.mjs           # handshake offline dan tes tools/list
└── .github/workflows/
    ├── ci.yml
    └── release.yml
```

## Catatan desain

- **Tanpa dependensi, satu file.** Server ini dimaksudkan disalin ke config klien MCP dan dibiarkan berjalan. Lockfile dan pohon `node_modules` hanya menambah permukaan rantai pasok.
- **Tanpa transport HTTP.** Stdio menjaga sesi tetap lokal dan tidak butuh port, tunnel, atau lapisan autentikasi di depan server.
- **Respons diteruskan apa adanya.** JSON API mentah dikembalikan, bukan skema ternormalisasi, jadi perubahan field di hulu tetap terlihat, tidak diam-diam hilang.

## Lisensi

MIT. Gratis dan sumber terbuka, pakai, fork, kirim. Lihat [LICENSE](LICENSE).
