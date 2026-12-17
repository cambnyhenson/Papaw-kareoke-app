// node test/sync.mjs   (Linux: xvfb-run). Checks the auto-sync delay measurement on simulated mic signals:
// a song with drums, the mic = loud voice + faint delayed speaker bleed + a room echo + noise.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path';
const app = await electron.launch({ executablePath: (await import('electron')).default, args: ['--no-sandbox','--user-data-dir='+fs.mkdtempSync(path.join(os.tmpdir(),'kp-')),'.'] });
const pg = await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(1200);
const out = await pg.evaluate(()=>{
  const fs=16000, N=32768, W=5, total=N*W+fs;   // 5 windows (~10 s) like the app
  let seed=7; const rnd=()=>((seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff)*2-1;
  const song=new Float32Array(total);
  for(let i=0;i<total;i++){ const t=i/fs;
    song[i]=0.15*Math.sin(2*Math.PI*55*t)+0.08*Math.sin(2*Math.PI*220*t)+0.05*Math.sin(2*Math.PI*277*t); }   // bass + chord
  for(let b=0;b<total;b+=fs/2){ const snare=(b/(fs/2))%2===1;   // kick on 1 & 3, snare on 2 & 4 (120 bpm)
    for(let i=0;i<fs*0.15 && b+i<total;i++){ const e=Math.exp(-i/(fs*(snare?0.03:0.06))); song[b+i]+= snare ? 0.5*rnd()*e : 0.6*Math.sin(2*Math.PI*60*i/fs)*e; } }
  const run=(delayMs, bleed, voice)=>{
    const d=delayMs/1000*fs, mic=new Float32Array(total);
    for(let i=0;i<total;i++){ const t=i/fs, j=i-d, j0=Math.floor(j), f=j-j0;
      const at=k=> (k>=0&&k+1<total) ? song[k]*(1-f)+song[k+1]*f : 0;
      const echo = (()=>{ const k=Math.floor(j-0.012*fs); return k>=0 ? song[k] : 0; })();
      const v = voice*(Math.sin(2*Math.PI*(196+4*Math.sin(2*Math.PI*5*t))*t)+0.5*Math.sin(2*Math.PI*392*t))*(0.6+0.4*Math.sin(2*Math.PI*0.3*t));
      mic[i]= v + bleed*(at(j0) + 0.4*echo) + 0.01*rnd(); }
    const acc={re:new Float64Array(N), im:new Float64Array(N)};
    for(let w=0;w<W;w++) __kp.syncAccumulate(acc, mic.subarray(w*N,(w+1)*N), song.subarray(w*N,(w+1)*N));
    const r=__kp.syncPeak(acc, fs, 0.5); return {want:delayMs, got:+(r.lag*1000).toFixed(2), sure:+r.sure.toFixed(1), clear:+r.clear.toFixed(2)};
  };
  const seeds=[]; for(const sd of [11,23,99,1234,4321,777]){ seed=sd; const w=run(60+sd%140,0.03,0.6); seed=sd+1; const wo=run(60,0,0.6); seeds.push({seed:sd, with:w, without:{sure:wo.sure, clear:wo.clear}}); }
  seed=7; return { seeds, d37:run(37,0.08,0.5), d83:run(83.4,0.08,0.5), d211:run(211,0.08,0.5), faint:run(83.4,0.02,0.6), none:run(83.4,0,0.6) };
});
const ok = r => Math.abs(r.got-r.want)<=1 && r.sure>=20 && r.clear>=1.15;
let pass=true; const check=(n,c,i)=>{ pass&&=c; console.log((c?'PASS ':'FAIL ')+n+'  '+JSON.stringify(i)); };
check('37 ms delay measured', ok(out.d37), out.d37);
check('83.4 ms delay measured', ok(out.d83), out.d83);
check('211 ms delay measured', ok(out.d211), out.d211);
check('very faint bleed (voice 30x louder) still measured', ok(out.faint), out.faint);
check('no bleed at all: not sure enough to change anything', !(out.none.sure>=20 && out.none.clear>=1.15), out.none);
for (const r of out.seeds) check('seed '+r.seed+': bleed found, no-bleed ignored', ok(r.with) && !(r.without.sure>=20 && r.without.clear>=1.15), r);
await app.close(); process.exit(pass?0:1);
