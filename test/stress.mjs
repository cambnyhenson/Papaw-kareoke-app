// node test/stress.mjs   (Linux: xvfb-run). Long session + abuse + edge cases. Builds its own library from the fixtures.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path';
const results=[]; const check=(name, ok, info)=>{ results.push(ok); console.log((ok?'PASS ':'FAIL ')+name+(info!==undefined?'  '+JSON.stringify(info):'')); };
const lib=fs.mkdtempSync(path.join(os.tmpdir(),'kp-stress-lib-'));
for (const f of fs.readdirSync('test/fixtures')) fs.copyFileSync(path.join('test/fixtures',f), path.join(lib,f));
// a made-karaoke song (music + timed lyrics) too
fs.copyFileSync('test/fixtures-made/voice-song.m4a', path.join(lib,'Test Singer - Morning Light.m4a'));
fs.writeFileSync(path.join(lib,'Test Singer - Morning Light.lrc'), '[ti:Morning Light]\n[ar:Test Singer]\n[key:D]\n[bpm:120]\n[00:02.00]Oh the morning light\n[00:05.50]I will walk along\n[00:14.00]Hold on hold on\n');
for (const d of ['DiscA','DiscB']) { fs.mkdirSync(path.join(lib,d)); for (const f of fs.readdirSync('test/fixtures-trim')) fs.copyFileSync(path.join('test/fixtures-trim',f), path.join(lib,d,f)); }
const userData=fs.mkdtempSync(path.join(os.tmpdir(),'kp-'));
const launch=()=>electron.launch({ executablePath: process.env.ELECTRON || undefined, args: ['--no-sandbox','--js-flags=--expose-gc','--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+path.resolve('test/fake-mic-silence.wav'),'--user-data-dir='+userData,'.'] });
const electronPath=(await import('electron')).default; process.env.ELECTRON=electronPath;
let app=await launch(); let pg=await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(1500);
const recDir=path.join(await app.evaluate(({app})=>app.getPath('documents')),'Karaoke Recordings');
fs.rmSync(path.join(recDir,'Stress CD'),{recursive:true,force:true});
const errors=[]; const watch=p=>p.on('pageerror',e=>errors.push(e.message)); watch(pg);
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
const fid=await pg.evaluate(d=>window.api.libAdd(d), lib); await pg.evaluate(id=>__kp.rescan(id,true), fid);
const heap=async()=>{ await pg.evaluate(()=>{ window.gc&&gc(); }); await pg.waitForTimeout(300); return pg.evaluate(()=>{ window.gc&&gc(); return performance.memory.usedJSHeapSize; }); };

// ---- 1. long session: 48 songs back to back with auto-play, recording armed into a project, controls abused mid-song
await pg.evaluate(async()=>{ await window.api.projCreate('Stress CD'); __kp.recState.target='Stress CD'; });
await pg.selectOption('#inDev',{index:1}); await pg.waitForTimeout(800);
await pg.evaluate(()=>{ const l=__kp.library(); const songs=[...l.values()]; for(let i=0;i<48;i++){ const s=songs[i%songs.length]; __kp.playlist().push({id:'s'+i, path:s.path, full:s.full, name:s.name, key:0, tempo:100, played:false}); } __kp.renderPlaylist(); });
await pg.evaluate(()=>{ document.getElementById('auto').checked=true; });
await pg.click('#btnRec');
const h0=await heap();
await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]');
let maxSources=0; const actions=['#keyUp','#keyDown','#tempoUp','#tempoDown','#btnPlay','#btnPlay'];
for (let i=0;i<48;i++){
  await pg.waitForFunction(()=>__kp.song() && __kp.engine.playing || (__kp.song()&&__kp.song().videoAudio==='element'), null, {timeout:20000});
  for (let j=0;j<3;j++){ const a=actions[(i*3+j)%actions.length]; if (await pg.isEnabled(a)) await pg.click(a); await pg.waitForTimeout(60); }
  if (!(await pg.evaluate(()=>__kp.engine.playing))) await pg.click('#btnPlay');
  maxSources=Math.max(maxSources, await pg.evaluate(()=>(__kp.engine.node?1:0)+(__kp.engine.shifter?1:0)));
  const id=await pg.evaluate(()=>__kp.song().item.id);
  await pg.evaluate(()=>{ const d=__kp.engine.duration; __kp.engine.seek(d-0.3); });   // jump to the end: next song auto-plays
  if (i<47) await pg.waitForFunction(id=>__kp.song() && __kp.song().item.id!==id, id, {timeout:20000});
}
await pg.waitForTimeout(2500);
const h1=await heap();
check('48 songs back to back with auto-play, no errors', errors.length===0, errors.slice(0,3));
check('never two audio sources at once', maxSources<=1, {maxSources});
check('memory stays flat over 48 songs (< 25 MB growth)', h1-h0 < 25e6, {startMB:+(h0/1e6).toFixed(1), endMB:+(h1/1e6).toFixed(1)});
check('no recordings stuck waiting to save', await pg.evaluate(()=>__kp.rec.pending.length)===0);
check('all songs marked sung', await pg.evaluate(()=>__kp.playlist().every(i=>i.played)));
check('made-karaoke song was in the session', await pg.evaluate(()=>__kp.playlist().some(i=>/Morning Light/.test(i.name))));
await pg.click('#btnRec');   // disarm
await pg.evaluate(()=>{ document.getElementById('auto').checked=false; });

// ---- 2. rapid-fire clicking on one song
await pg.evaluate(()=>{ __kp.playlist().length=0; __kp.renderPlaylist(); for(const k in __kp.songPrefs()) delete __kp.songPrefs()[k]; }); await pg.fill('#q','zipped'); await pg.waitForTimeout(300); await pg.click('#results .row button.add');
await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]'); await pg.waitForTimeout(800);
for (let i=0;i<36;i++) await pg.click(['#keyUp','#tempoDown','#btnPlay','#keyDown','#tempoUp','#btnPlay'][i%6], {force:true}).catch(()=>{});
await pg.click('#bar', {position:{x:30,y:3}}); await pg.waitForTimeout(500);
const st=await pg.evaluate(()=>({key:__kp.engine.semis, tempo:__kp.engine.tempo, playing:__kp.engine.playing, src:(__kp.engine.node?1:0)+(__kp.engine.shifter?1:0)}));
check('rapid clicks leave a sane state (36 clicks, net no change)', st.src===1 && Math.abs(st.tempo-1)<1e-9 && st.key===0 && st.playing, st);
// 10 quick song switches
for (let i=0;i<10;i++){ await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]'); await pg.waitForTimeout(i%3*60); }
await pg.waitForTimeout(1500);
check('10 quick reloads of a song: plays once, no errors', await pg.evaluate(()=>__kp.engine.playing && !!__kp.song()) && errors.length===0, errors.slice(0,3));
await pg.click('#btnStop');

// ---- 3. speed on a video song keeps picture and sound together
await pg.fill('#q','video'); await pg.waitForTimeout(300); await pg.click('#results .row button.add');
await pg.click('#playlist .row:last-child button[title="Sing this song now"]'); await pg.waitForTimeout(800);
await pg.click('#tempoDown'); await pg.click('#tempoDown'); await pg.waitForTimeout(2500);
const v=await pg.evaluate(()=>{ const el=document.getElementById('video'); return {rate:el.playbackRate, drift:Math.abs(el.currentTime-__kp.engine.position())}; });
check('video follows speed 90%', Math.abs(v.rate-0.9)<1e-6 && v.drift<0.35, v);
await pg.click('#tempoUp'); await pg.click('#tempoUp'); await pg.click('#btnStop');

// ---- 4. take bar edge cases
await pg.evaluate(()=>__kp.showTake({project:null, name:'Not There.mp3', title:'Not There', secs:5, item:null}));
pg.once('dialog', d=>d.accept()); await pg.click('#takeToss'); await pg.waitForTimeout(500);
check('throwing away a take that is already gone: message, no crash', errors.length===0 && !(await pg.isVisible('#takeBar')), errors.slice(0,2));
await pg.evaluate(()=>__kp.showTake({project:null, name:'Not There.mp3', title:'Gone Song', secs:5, item:{id:'zzz'}}));
await pg.click('#takeAgain'); await pg.waitForTimeout(500);
check('Sing It Again for a song no longer on the list: message, nothing plays', !(await pg.evaluate(()=>!!__kp.song())) && /no longer on/.test(await pg.textContent('#msg')), await pg.textContent('#msg'));

// ---- 5. backup edge cases
const r1=await pg.evaluate(()=>window.api.backupRun('/no/such/drive').then(()=>'ok',e=>e.message));
check('backup to a missing drive says "not plugged in"', /plugged in/.test(r1), r1);
const r2=await pg.evaluate(d=>window.api.backupRun(d).then(()=>'ok',e=>e.message), path.join(recDir,'Stress CD'));
check('backup into the recordings folder itself is refused', /outside/.test(r2), r2);
const bdir=fs.mkdtempSync(path.join(os.tmpdir(),'kp-bk-'));
const b1=await pg.evaluate(d=>window.api.backupRun(d), bdir), b2=await pg.evaluate(d=>window.api.backupRun(d), bdir);
check('second backup copies nothing new', b2.copied===0 && b1.total===b2.total, {first:b1.copied, second:b2.copied, total:b2.total});

// ---- 6. CD conversion edge cases: silence, and a very short clip
const cd=await pg.evaluate(async()=>{
  const wav=(secs,amp)=>{ const sr=44100,n=sr*secs, b=new ArrayBuffer(44+n*4), v=new DataView(b); const w=(o,s)=>{ for(let i=0;i<s.length;i++) v.setUint8(o+i,s.charCodeAt(i)); };
    w(0,'RIFF'); v.setUint32(4,36+n*4,true); w(8,'WAVEfmt '); v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,2,true); v.setUint32(24,sr,true); v.setUint32(28,sr*4,true); v.setUint16(32,4,true); v.setUint16(34,16,true); w(36,'data'); v.setUint32(40,n*4,true);
    for(let i=0;i<n;i++){ const s=Math.round(amp*32767*Math.sin(i/7)); v.setInt16(44+i*4,s,true); v.setInt16(46+i*4,s,true); } return new Uint8Array(b); };
  const silent=await __kp.toCdAudio(wav(3,0),true), short=await __kp.toCdAudio(wav(0.5,0.5),true);
  const peak=p=>{ const a=new Int16Array(p.buffer); let m=0; for(const x of a) m=Math.max(m,Math.abs(x)); return m; };
  return {silentBytes:silent.length, silentPeak:peak(silent), shortBytes:short.length, sector: silent.length%2352===0 && short.length%2352===0};
});
check('CD: silent track stays silent, short clip padded to 4 s, whole sectors', cd.silentPeak===0 && cd.shortBytes>=4*44100*4 && cd.sector, cd);

// ---- 7. drive letter change: favorites / hidden / recent / key memory saved with a letter still match
const full=await pg.evaluate(()=>[...__kp.library().values()].find(s=>/quiet ends/i.test(s.name)).full);
await pg.evaluate(f=>{ const k='e:'+f; localStorage.setItem('kp.favs',JSON.stringify([k])); localStorage.setItem('kp.songPrefs',JSON.stringify({[k]:{key:-3,tempo:95}}));
  localStorage.setItem('kp.recent',JSON.stringify([{full:k,t:Date.now()}])); }, full);
await pg.reload(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(2500); watch(pg);
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
await pg.click('#viewFav'); await pg.waitForTimeout(300); const favCount=await pg.textContent('#count');
await pg.click('#viewRecent'); await pg.waitForTimeout(300); const recCount=await pg.textContent('#count');
await pg.click('#viewAll'); await pg.fill('#q','quiet ends'); await pg.waitForTimeout(300); await pg.click('#results .row button.add');
const it=await pg.evaluate(()=>{ const p=__kp.playlist(); return p[p.length-1]; });
check('saved with an old drive letter: favorite, recent and key/speed still found', /^1 favorite/.test(favCount) && /^1 recently/.test(recCount) && it.key===-3 && it.tempo===95, {favCount, recCount, key:it.key, tempo:it.tempo});

check('no page errors overall', errors.length===0, errors.slice(0,3));
await app.close();
fs.rmSync(path.join(recDir,'Stress CD'),{recursive:true,force:true});
process.exit(results.every(Boolean)?0:1);
