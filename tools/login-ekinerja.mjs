#!/usr/bin/env node
/**
 * Login lokal ke e-Kinerja BKN lewat ASN Digital/SSO, memakai safecard lokal.
 * Script ini tidak mencetak NIP, password, OTP, atau token.
 * Token hasil login ditulis langsung ke ~/.ekinerja_config.json (chmod 600).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SAFECARD_PATH = process.env.EKINERJA_SAFECARD_PATH || path.join(os.homedir(), '.ekinerja_safecard.json');
const CONFIG_PATH = process.env.EKINERJA_CONFIG_PATH || path.join(os.homedir(), '.ekinerja_config.json');
const HEADED = process.argv.includes('--headed');

if (process.argv.includes('--help')) {
  console.log('Usage: node login-ekinerja.mjs [--headed]');
  console.log('Reads NIP/password/OTP secret from ~/.ekinerja_safecard.json and writes token to ~/.ekinerja_config.json.');
  process.exit(0);
}

function loadJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

const card = loadJson(SAFECARD_PATH);
if (!card || !card.nip || !card.password || !card.otp_secret) {
  console.error('Safecard belum lengkap. Jalankan setup-safecard.sh dulu.');
  process.exit(1);
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(input) {
  const clean = String(input).toUpperCase().replace(/=+$/, '').replace(/[^A-Z2-7]/g, '');
  if (!clean) throw new Error('Secret OTP kosong.');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error(`Karakter tidak valid dalam secret: "${ch}".`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totp(secret, digits = 6, period = 30) {
  const key = base32Decode(secret);
  const counter = Math.floor(Date.now() / 1000 / period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = h[h.length - 1] & 0x0f;
  const binary = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return (binary % 10 ** digits).toString().padStart(digits, '0');
}

function findPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  if (fs.existsSync(npxRoot)) {
    for (const d of fs.readdirSync(npxRoot)) {
      const p = path.join(npxRoot, d, 'node_modules', 'playwright');
      if (fs.existsSync(path.join(p, 'package.json'))) candidates.push(p);
    }
  }
  for (const p of candidates) {
    try { return require(p); } catch {}
  }
  try { return require('playwright'); } catch {}
  throw new Error('Playwright tidak ditemukan. Jalankan: npx playwright install chromium');
}

function findChromium({ headed = false } = {}) {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(cache)) return undefined;
  const dirs = fs.readdirSync(cache);
  if (!headed) {
    const shells = dirs.filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse();
    for (const d of shells) {
      const p = path.join(cache, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
      if (fs.existsSync(p)) return p;
    }
  }
  const full = dirs.filter(d => d.startsWith('chromium-')).sort().reverse();
  for (const d of full) {
    const p = path.join(cache, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function decodeJwt(v) {
  try {
    const parts = String(v).split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { return null; }
}

async function getEkinerjaToken(page) {
  return page.evaluate(() => {
    const isJwt = (v) => typeof v === 'string' && v.split('.').length === 3;
    const decode = (v) => { try { return JSON.parse(atob(v.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; } };
    const items = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k);
      if (isJwt(v)) items.push({ k, v, p: decode(v) });
    }
    const preferred =
      items.find(x => x.k === 'token' && x.p?.azp === 'si-kinerja') ||
      items.find(x => x.p?.azp === 'si-kinerja') ||
      items.find(x => x.k === 'token') ||
      items[0];
    return preferred ? preferred.v : null;
  });
}

let browser;
try {
  const { chromium } = findPlaywright();
  const executablePath = findChromium({ headed: HEADED });
  browser = await chromium.launch({ headless: !HEADED, executablePath });
  const context = await browser.newContext();
  const page = await context.newPage();
  // Token diambil dari header Authorization request API (mis. profil_awal
  // status 200), bukan localStorage yang sudah tidak menyimpan token.
  let capturedToken = null;
  page.on('request', (req) => {
    try {
      const url = req.url();
      if (!url.includes('kinerja.bkn.go.id')) return;
      const auth = req.headers()['authorization'] || req.headers()['Authorization'];
      if (auth && auth.startsWith('Bearer ')) capturedToken = auth.slice(7);
    } catch {}
  });
  page.on('response', async (res) => {
    try {
      if (!res.url().includes('kinerja.bkn.go.id')) return;
      const auth = res.request().headers()['authorization'];
      if (auth && auth.startsWith('Bearer ') && res.status() === 200) capturedToken = auth.slice(7);
    } catch {}
  });
  page.setDefaultTimeout(45000);

  console.log('1/4 Membuka ASN Digital...');
  await page.goto('https://asndigital.bkn.go.id', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('#btn-login').click();
  await page.waitForURL(/sso-siasn\.bkn\.go\.id\/auth\/realms\/.*\/protocol\/openid-connect\/auth/, { timeout: 45000 });

  console.log('2/4 Mengisi login SSO...');
  await page.locator('#username').fill(String(card.nip));
  await page.locator('#password').fill(String(card.password));
  await page.locator('#kc-login').click();

  // Kalau MFA diminta, Keycloak menampilkan field OTP.
  let otpSubmitted = false;
  try {
    const otpInput = page.locator('input[name="otp"], #otp').first();
    await otpInput.waitFor({ state: 'visible', timeout: 12000 });
    await otpInput.fill(totp(card.otp_secret, card.digits || 6, card.period || 30));
    await page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click();
    otpSubmitted = true;
  } catch {
    // Tidak ada prompt OTP; lanjut cek apakah sudah redirect.
  }
  if (otpSubmitted) console.log('3/4 OTP dikirim...');
  else console.log('3/4 Tidak ada prompt OTP; melanjutkan...');

  const loginError = await page.locator('#input-error, .alert-error, .kc-feedback-text').first().textContent().catch(() => null);
  if (loginError && loginError.trim()) throw new Error(`Login gagal: ${loginError.trim().slice(0, 160)}`);

  await page.waitForURL(/https:\/\/kinerja\.bkn\.go\.id\//, { timeout: 60000 }).catch(() => {});
  if (!page.url().includes('kinerja.bkn.go.id')) {
    await page.goto('https://kinerja.bkn.go.id', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForURL(/https:\/\/kinerja\.bkn\.go\.id\//, { timeout: 60000 }).catch(() => {});
  }

  let token = null;
  for (let i = 0; i < 45 && !token; i++) {
    token = capturedToken;
    token = await getEkinerjaToken(page);
    if (!token && i === 10) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    if (!token) await page.waitForTimeout(1000);
  }
  if (!token) throw new Error('Login selesai tetapi token e-Kinerja tidak ditemukan di halaman.');
  const payload = decodeJwt(token);
  if (!payload?.exp || payload.exp <= Math.floor(Date.now() / 1000) + 30) throw new Error('Token ditemukan tetapi sudah tidak berlaku.');

  const cfg = loadJson(CONFIG_PATH) || {};
  cfg.token = token;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}

  console.log('4/4 Token tersimpan ke ~/.ekinerja_config.json.');
  console.log(`Token berlaku sekitar ${Math.max(0, Math.round(payload.exp - Date.now() / 1000))} detik.`);

  const res = await fetch('https://kinerja.bkn.go.id/api/pegawai/profil_singkat', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
  console.log(`Verifikasi API e-Kinerja: status ${res.status}${res.ok ? ' (aktif)' : ' (belum aktif)'}`);
  if (!res.ok) process.exitCode = 1;
} catch (err) {
  console.error('Gagal login:', err.message);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
}
