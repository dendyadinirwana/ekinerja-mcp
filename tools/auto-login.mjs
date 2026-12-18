#!/usr/bin/env node
// Login otomatis e-Kinerja: NIP + password + TOTP lokal -> Bearer token.
// Kredensial TIDAK pernah dicetak dan TIDAK diekspos sebagai tool MCP.
// Sumber kredensial (pilih satu):
//   env: EKINERJA_NIP, EKINERJA_PASSWORD, EKINERJA_TOTP_SECRET
//   file: ~/.ekinerja_safecard.json {nip,password,otp_secret} chmod 600
// Secret boleh base32 polos atau otpauth:// URI. TOTP dihitung lokal
// (RFC 6238), tidak ada panggilan ke 2fa.live atau pihak ketiga mana pun.
// Butuh Node 22+ dan browser Chromium (Chrome/Edge/Brave/Arc).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const A='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(s){const clean=String(s).toUpperCase().replace(/[^A-Z2-7]/g,'');let bits=0,val=0;const out=[];for(const c of clean){val=(val<<5)|A.indexOf(c);bits+=5;if(bits>=8){out.push((val>>>(bits-8))&255);bits-=8;}}return Buffer.from(out);}
export function totp(secret,at=Date.now()){const raw=String(secret).startsWith('otpauth://')?new URL(secret).searchParams.get('secret'):secret;const counter=Math.floor(at/1000/30);const msg=Buffer.alloc(8);msg.writeBigUInt64BE(BigInt(counter));const h=crypto.createHmac('sha1',base32Decode(raw)).update(msg).digest();const o=h[h.length-1]&15;return String((((h[o]&127)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3])%1000000).padStart(6,'0');}

function loadDotEnv(){
  // Baca .env di folder repo / cwd / home. Nilai tidak pernah dicetak.
  const dirs=[process.cwd(),path.dirname(new URL(import.meta.url).pathname),path.join(path.dirname(new URL(import.meta.url).pathname),'..'),os.homedir()];
  for(const d of dirs){
    try{
      const txt=fs.readFileSync(path.join(d,'.env'),'utf8');
      const env={};
      for(const line of txt.split(/\r?\n/)){
        const m=line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if(m)env[m[1]]=m[2].replace(/^["']|["']$/g,'');
      }
      const nip=env.EKINERJA_NIP||env.NIP||env.USERNAME;
      const password=env.EKINERJA_PASSWORD||env.PASSWORD;
      const otp_secret=env.EKINERJA_TOTP_SECRET||env.TOTP_SECRET||env.OTP_SECRET||env.SECRET_2FA||env.TWO_FA_SECRET;
      if(nip&&password&&otp_secret)return {nip,password,otp_secret};
    }catch{}
  }
  return null;
}
function loadCreds(){
  if(process.env.EKINERJA_NIP&&process.env.EKINERJA_PASSWORD&&process.env.EKINERJA_TOTP_SECRET)
    return {nip:process.env.EKINERJA_NIP,password:process.env.EKINERJA_PASSWORD,otp_secret:process.env.EKINERJA_TOTP_SECRET};
  const fromEnv=loadDotEnv();
  if(fromEnv)return fromEnv;
  const p=process.env.EKINERJA_SAFECARD_PATH||path.join(os.homedir(),'.ekinerja_safecard.json');
  try{const c=JSON.parse(fs.readFileSync(p,'utf8'));if(c.nip&&c.password&&c.otp_secret)return c;}catch{}
  throw new Error('Kredensial belum ketemu. Script mencari env, file .env di folder repo, lalu ~/.ekinerja_safecard.json. Cek nama variabelnya: EKINERJA_NIP, EKINERJA_PASSWORD, EKINERJA_TOTP_SECRET.');
}
function browserBinary(){
  if(process.env.EKINERJA_BROWSER&&fs.existsSync(process.env.EKINERJA_BROWSER))return process.env.EKINERJA_BROWSER;
  const cands=process.platform==='darwin'
    ?['Google Chrome','Microsoft Edge','Brave Browser','Arc'].flatMap(n=>[`/Applications/${n}.app/Contents/MacOS/${n}`,path.join(os.homedir(),`Applications/${n}.app/Contents/MacOS/${n}`)])
    :process.platform==='win32'
    ?['Google\\Chrome\\Application\\chrome.exe','Microsoft\\Edge\\Application\\msedge.exe'].map(p=>path.join(process.env.LOCALAPPDATA||'',p))
    :['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/microsoft-edge'];
  return cands.find(p=>fs.existsSync(p))||null;
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function main(){
  const creds=loadCreds();
  const bin=browserBinary();
  if(!bin)throw new Error('Browser Chromium tidak ditemukan. Install Chrome/Edge atau set EKINERJA_BROWSER.');
  const port=9333, profile=path.join(os.homedir(),'.ekinerja-browser-profile');
  console.log('Membuka browser:',bin);
  spawn(bin,[`--remote-debugging-port=${port}`,`--user-data-dir=${profile}`,'--no-first-run','https://kinerja.bkn.go.id/skp'],{detached:true,stdio:'ignore'}).unref();
  const deadline=Date.now()+5*60*1000;let beat=0;console.log('Menunggu login dan token... browser harus terbuka, form terisi sendiri.');
  let captured=null, filledLogin=false, filledOtp=false;
  while(Date.now()<deadline&&!captured){
    let tabs=[];try{tabs=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();}catch{}
    for(const tab of tabs.filter(t=>t.type==='page'&&t.webSocketDebuggerUrl)){
      captured=await driveTab(tab,creds,{filledLogin,filledOtp}).catch(()=>null);
      if(captured)break;
    }
    if(!captured){if(Date.now()-beat>10000){beat=Date.now();console.log('...masih menunggu, sisa',Math.max(0,Math.round((deadline-Date.now())/1000)),'detik. Kalau form login tidak terisi sendiri, isi manual di browser itu, script tetap menangkap tokennya.');}await sleep(2000);}
  }
  if(!captured)throw new Error('Token tidak tertangkap. Login mungkin butuh captcha/langkah manual. Token TIDAK diambil.');
  const cfgPath=path.join(os.homedir(),'.ekinerja_config.json');
  fs.writeFileSync(cfgPath,JSON.stringify({token:captured},null,2)+'\n',{mode:0o600});
  try{fs.chmodSync(cfgPath,0o600);}catch{}
  console.log('BERHASIL. Token tersimpan di ~/.ekinerja_config.json, MCP siap dipakai.');
}
function driveTab(tab,creds,state){
  return new Promise(resolve=>{
    const ws=new WebSocket(tab.webSocketDebuggerUrl);let id=0;const pending=new Map();
    const send=(method,params={})=>new Promise(r=>{const i=++id;pending.set(i,r);ws.send(JSON.stringify({id:i,method,params}));});
    const timer=setTimeout(()=>{try{ws.close();}catch{}resolve(null);},15000);
    const done=v=>{clearTimeout(timer);try{ws.close();}catch{}resolve(v);};
    ws.onopen=async()=>{
      await send('Network.enable');await send('Runtime.enable');
      // Isi form generik: field teks pertama = NIP, password, lalu OTP.
      const expr=`(()=>{const set=(el,v)=>{if(!el)return false;el.focus();const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true;};
        const pw=document.querySelector('#password')||document.querySelector('input[type=password]');
        const texts=[...document.querySelectorAll('#username,input[type=text],input:not([type]),input[type=tel],input[type=number]')].filter(e=>e.offsetParent);
        const otp=document.querySelector('input[name="otp"], #otp')||texts.find(e=>/otp|kode|token|mfa|one-time/i.test((e.name||'')+(e.id||'')+(e.placeholder||'')+(e.getAttribute('aria-label')||'')+(e.labels?.[0]?.textContent||'')))||(texts.length===1&&/one-time code/i.test(document.body.innerText)?texts[0]:null);
        let acted='';
        const clickText=(re)=>{const el=[...document.querySelectorAll('button,a,[role=button],div,span')].filter(e=>e.offsetParent&&re.test((e.textContent||'').trim())).sort((a,b)=>a.textContent.length-b.textContent.length)[0];if(el){el.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));el.dispatchEvent(new MouseEvent('mouseenter',{bubbles:true}));el.click();return true;}return false;};
        // ASN Digital: hover lingkaran tengah dulu, baru lingkaran Login
        // bisa diklik, lalu tombol Masuk membuka form login.
        const hoverCenter=()=>{const imgs=[...document.querySelectorAll('img,div')].filter(e=>e.offsetParent);const c=imgs.find(e=>/bkn/i.test(e.alt||''))||imgs[Math.floor(imgs.length/2)];if(c){c.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));c.dispatchEvent(new MouseEvent('mouseenter',{bubbles:true}));c.dispatchEvent(new MouseEvent('mousemove',{bubbles:true}));}};
        if(!pw&&clickText(/^tutup$/i))acted='tutup-modal';
        else if(!pw&&clickText(/^masuk$/i))acted='klik-masuk';
        else if(!pw){hoverCenter();if(clickText(/^login$/i))acted='hover+klik-login';}
        else if(pw&&texts.length&&!${state.filledLogin}){set(texts[0],${JSON.stringify('__NIP__')});set(pw,${JSON.stringify('__PW__')});acted='login';}
        else if(otp&&!pw){set(otp,${JSON.stringify('__OTP__')});acted='otp';}
        if(acted){const btn=document.querySelector('button[type=submit],input[type=submit],button');const sb=document.querySelector('#kc-login')||[...document.querySelectorAll('button,input[type=submit]')].find(e=>/sign in|masuk|login/i.test(e.textContent||e.value||''))||btn;if(sb)setTimeout(()=>sb.click(),400);}
        return acted;})()`
        .replace('__NIP__',creds.nip).replace('__PW__',creds.password).replace('__OTP__',totp(creds.otp_secret));
      // Hover beneran pakai gerakan mouse CDP: ke lingkaran tengah dulu,
      // tahan sebentar, lalu naik ke lingkaran Login di atasnya.
      const rectExpr=`(()=>{const els=[...document.querySelectorAll('div,span,a,button')].filter(e=>e.offsetParent);
        const login=els.filter(e=>(e.textContent||'').trim()==='Login').sort((a,b)=>a.textContent.length-b.textContent.length)[0];
        const center=els.find(e=>/bkn/i.test(e.alt||''))||document.elementFromPoint(innerWidth/2,innerHeight/2);
        const rc=e=>{if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};};
        // Rekaman computer-use 19 Des 2026: lingkaran tengah ~47%x54%,
        // Login ~47%x22% viewport. Pakai itu bila elemen tidak ketemu.
        const btn=t=>t==='Masuk'?(document.querySelector('#btn-login')||[...document.querySelectorAll('button')].find(e=>e.offsetParent&&(e.textContent||'').trim()===t)):[...document.querySelectorAll('button')].find(e=>e.offsetParent&&(e.textContent||'').trim()===t);
        return {center:rc(center)||{x:innerWidth*0.47,y:innerHeight*0.54},login:rc(login)||{x:innerWidth*0.47,y:innerHeight*0.22},tutup:rc(btn('Tutup')),masuk:rc(btn('Masuk'))};})()`;
      const rr=await send('Runtime.evaluate',{expression:rectExpr,returnByValue:true});
      const pts=rr?.result?.result?.value;
      const realClick=async(pt,label)=>{if(!pt)return false;await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:pt.x,y:pt.y});await new Promise(r=>setTimeout(r,300));await send('Input.dispatchMouseEvent',{type:'mousePressed',x:pt.x,y:pt.y,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:pt.x,y:pt.y,button:'left',clickCount:1});console.log('Klik beneran:',label,Math.round(pt.x),Math.round(pt.y));return true;};
      // Modal peringatan menutupi panel Masuk: tutup dulu, baru Masuk.
      if(pts?.tutup)await realClick(pts.tutup,'Tutup');
      else if(pts?.masuk)await realClick(pts.masuk,'Masuk');
      else if(pts?.center&&pts?.login){
        const move=async(x,y)=>send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
        await move(pts.center.x,pts.center.y);
        await new Promise(r=>setTimeout(r,1500));
        for(let i=1;i<=10;i++){
          await move(pts.center.x+(pts.login.x-pts.center.x)*i/10,pts.center.y+(pts.login.y-pts.center.y)*i/10);
          await new Promise(r=>setTimeout(r,60));
        }
        await new Promise(r=>setTimeout(r,500));
        await send('Input.dispatchMouseEvent',{type:'mousePressed',x:pts.login.x,y:pts.login.y,button:'left',clickCount:1});
        await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:pts.login.x,y:pts.login.y,button:'left',clickCount:1});
        console.log('Hover tengah lalu klik Login di',Math.round(pts.login.x),Math.round(pts.login.y));
      }
      const r=await send('Runtime.evaluate',{expression:expr,returnByValue:true});
      const acted=r?.result?.result?.value;
      if(acted)console.log('Form terisi:',acted);if(acted==='login')state.filledLogin=true;
      if(acted==='otp')state.filledOtp=true;
    };
    ws.onmessage=ev=>{let m;try{m=JSON.parse(ev.data);}catch{return;}
      if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);return;}
      const headers=m.params?.request?.headers||m.params?.headers;const url=m.params?.request?.url||'';
      if(!headers||(url&&!String(url).includes('kinerja.bkn.go.id')))return;
      const auth=headers.Authorization||headers.authorization;
      if(auth?.startsWith('Bearer '))done(auth.slice(7));};
    ws.onerror=()=>done(null);
  });
}
if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error('Gagal:',e.message);process.exit(1);});
