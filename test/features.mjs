// node test/features.mjs   (Linux: xvfb-run). Builds its own library from test/fixtures + test/fixtures-trim (copied into DiscA and DiscB).
// Checks: per-song key/speed memory, speed, favorites, recently sung, duplicates + hide, Keep/Redo of a CD track
// (keeps its place), backup, CD volume leveling, and the toolbar fitting a 1536x864 screen.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path';
const lib = fs.mkdtempSync(path.join(os.tmpdir(),'kp-feat-lib-'));
fs.copyFileSync('test/fixtures/Test Artist - Loose Song.mp3', path.join(lib,'Test Artist - Loose Song.mp3'));
fs.copyFileSync('test/fixtures/Test Artist - Loose Song.cdg', path.join(lib,'Test Artist - Loose Song.cdg'));
for (const d of ['DiscA','DiscB']) { fs.mkdirSync(path.join(lib,d)); for (const f of fs.readdirSync('test/fixtures-trim')) fs.copyFileSync(path.join('test/fixtures-trim',f), path.join(lib,d,f)); }
const results = []; const check = (name, ok, info) => { results.push(ok); console.log((ok?'PASS ':'FAIL ')+name+(info!==undefined?'  '+JSON.stringify(info):'')); };
const app = await electron.launch({ executablePath: (await import('electron')).default, args: ['--no-sandbox','--use-fake-device-for-media-stream','--user-data-dir='+fs.mkdtempSync(path.join(os.tmpdir(),'kp-')),'.'] });
const recDir = path.join(await app.evaluate(({app})=>app.getPath('documents')),'Karaoke Recordings');
fs.rmSync(path.join(recDir,'Test CD'), {recursive:true, force:true});   // left over from an earlier run
const pg = await app.firstWindow(); await pg.waitForLoadState('domcontentloaded');
await app.evaluate(({BrowserWindow})=>{ const w=BrowserWindow.getAllWindows()[0]; w.unmaximize(); w.setContentSize(1536,820); });
await pg.waitForTimeout(1500);
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
const id=await pg.evaluate(d=>window.api.libAdd(d), lib); await pg.evaluate(id=>__kp.rescan(id,true), id);
const errors=[]; pg.on('pageerror', e=>errors.push(e.message));
const search = async q => { await pg.fill('#q', q); await pg.waitForTimeout(300); };
const count = () => pg.textContent('#count');

// --- toolbar fits
const fits = await pg.evaluate(()=>{ const b=document.querySelector('.btns'); return b.scrollWidth<=b.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth; });
check('controls fit a 1536-wide screen', fits);

// --- key + speed memory
await search('loose song'); await pg.click('#results .row button.add');
await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]'); await pg.waitForTimeout(800);
await pg.click('#keyUp'); await pg.click('#keyUp'); await pg.click('#tempoUp'); await pg.click('#tempoUp');
await pg.waitForTimeout(300);
const p0 = await pg.evaluate(()=>__kp.engine.position()); await pg.waitForTimeout(3000); const p1 = await pg.evaluate(()=>__kp.engine.position());
check('speed 110% plays faster', Math.abs((p1-p0)/3 - 1.1) < 0.06, +((p1-p0)/3).toFixed(3));
check('key/speed shown', (await pg.textContent('#keyVal'))==='+2' && (await pg.textContent('#tempoVal'))==='110%');
await pg.click('#btnStop');
await search('loose song'); await pg.click('#results .row button.add');
const second = await pg.evaluate(()=>{ const p=__kp.playlist(); const it=p[p.length-1]; return {key:it.key, tempo:it.tempo}; });
check('song remembers key +2 and speed 110%', second.key===2 && second.tempo===110, second);
check('playlist shows key and speed tags', /Key \+2/.test(await pg.textContent('#playlist')) && /Speed 110%/.test(await pg.textContent('#playlist')));

// --- favorites, recently sung
await search('loose song'); await pg.click('#results .row button.star');
await pg.click('#viewFav'); await search('');
check('favorites view', /^1 favorite/.test(await count()) && /Loose Song/.test(await pg.textContent('#results')), await count());
await pg.click('#viewRecent');
check('recently sung view', /^1 recently sung/.test(await count()) && /sung today/.test(await pg.textContent('#results')), await count());
// --- duplicates + hide
await pg.click('#viewDup');
const dupRows = await pg.$$eval('#results .row', r=>r.length);
check('duplicates view finds the 2 copies', dupRows===2 && /2 copies/.test(await pg.textContent('#results')), {dupRows});
await pg.click('#results .row:nth-of-type(2) button.hide');   // hide the second copy
await pg.click('#viewAll'); await search('quiet ends');
check('hidden copy is gone from search', /^1 match/.test(await count()), await count());

// --- Keep / Redo in a CD project (re-sung track keeps its place)
await pg.evaluate(async()=>{ await window.api.projCreate('Test CD'); __kp.recState.target='Test CD'; __kp.recMix.mic=0; __kp.recMix.music=100; __kp.applyRecMix(); });
await pg.selectOption('#inDev',{index:1}); await pg.waitForTimeout(800);
pg.once('dialog', d=>d.accept()); await pg.click('#btnClearAll').catch(()=>{});
await pg.evaluate(()=>{ __kp.playlist().length=0; });
for (const q of ['quiet ends','loose song']) { await search(q); await pg.click('#results .row button.add'); }
await pg.click('#btnRec');
await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]'); await pg.waitForTimeout(12500);
const take1 = await pg.textContent('#takeText');
check('take bar after a song (mic fader 0 -> fader warning)', /Mic fader/.test(take1), take1);
await pg.click('#playlist .row:nth-child(2) button[title="Sing this song now"]'); await pg.waitForTimeout(13500);
const before = fs.readdirSync(path.join(recDir,'Test CD')).filter(n=>n.endsWith('.mp3')).sort();
// redo track 1: make the bar point at it, then Sing It Again
await pg.evaluate(()=>{ const p=__kp.playlist(); __kp.showTake({project:'Test CD', name:'01 - Quiet Ends.mp3', title:'Quiet Ends', secs:5, item:p[0]}); });
await pg.click('#takeAgain'); await pg.waitForTimeout(13000);
const after = fs.readdirSync(path.join(recDir,'Test CD')).filter(n=>n.endsWith('.mp3')).sort();
const newer = fs.statSync(path.join(recDir,'Test CD',after[0])).mtimeMs > fs.statSync(path.join(recDir,'Test CD',after[1])).mtimeMs;
check('Sing It Again replaces track 1 in place', after.length===2 && /^01 - Quiet Ends/.test(after[0]) && /^02 - Loose Song/.test(after[1]) && newer, {before, after});
await pg.click('#btnRec');   // disarm

// --- backup
const bdir = fs.mkdtempSync(path.join(os.tmpdir(),'kp-backup-'));
await pg.evaluate(d=>{ __kp.backup.dir=d; return __kp.runBackup(false); }, bdir);
const bfiles = fs.readdirSync(path.join(bdir,'Butcher Karaoke Backup','Test CD')).filter(n=>n.endsWith('.mp3'));
check('backup copies the project', bfiles.length===2, bfiles);
const btxt = await pg.textContent('#btnBackup');
check('backup button shows it ran', /Backed up/.test(btxt), btxt);

// --- CD leveling: a quiet and a loud copy of the same take come out about equally loud
const lv = await pg.evaluate(async()=>{
  const bytes = await window.api.recRead('Test CD', (await window.api.recList('Test CD'))[1].name);
  const rms = pcm => { const a=new Int16Array(pcm.buffer); let e=0,n=0; for(let i=0;i<a.length;i+=2){ const v=a[i]/32768; if(Math.abs(v)>0.003){ e+=v*v; n++; } } return Math.sqrt(e/n); };
  const off = rms(await __kp.toCdAudio(bytes,false)), on = rms(await __kp.toCdAudio(bytes,true));
  return {off:+off.toFixed(3), on:+on.toFixed(3)};
});
check('CD leveling brings the track to about 0.15', Math.abs(lv.on-0.15)<0.03, lv);
// --- song leveling
const lvl = await pg.evaluate(()=>{
  const ctx=__kp.engine.ensure(), sr=ctx.sampleRate;
  const mk=(amp,spike)=>{ const b=ctx.createBuffer(2,sr*6,sr); for(let c=0;c<2;c++){ const d=b.getChannelData(c); for(let i=0;i<d.length;i++) d[i]=amp*Math.sin(2*Math.PI*220*i/sr); if(spike) for(let i=0;i<d.length;i+=sr) d[i]=spike; } return b; };
  const out={}; for(const [name,amp,spike] of [['veryQuiet',0.02,0],['quiet',0.1,0],['normal',0.25,0],['loud',0.8,0],['quietWithPeaks',0.1,0.95]]){
    const r=__kp.songLevel(mk(amp,spike)); out[name]={gain:+r.gain.toFixed(2), after:+(r.rms*r.gain).toFixed(3), peakAfter:+(Math.max(amp,spike)*r.gain).toFixed(2)}; }
  return out; });
const near = v => Math.abs(v-0.16) < 0.02;
check('leveling: quiet, normal and loud songs come out about equally loud', near(lvl.quiet.after) && near(lvl.normal.after) && near(lvl.loud.after), lvl);
check('leveling: very quiet song gets the most boost allowed (+9 dB), nothing more', lvl.veryQuiet.gain===2.8, lvl.veryQuiet);
check('leveling: never pushed past full scale (no clipping)', Object.values(lvl).every(x=>x.peakAfter<=0.99), lvl.quietWithPeaks);
await search('loose song'); await pg.click('#results .row button.add');
await pg.click('#playlist .row:last-child button[title="Sing this song now"]'); await pg.waitForTimeout(800);
const on = await pg.evaluate(()=>({pre:__kp.engine.pre.gain.value, level:__kp.song().level}));
await pg.click('#norm'); const off = await pg.evaluate(()=>__kp.engine.pre.gain.value);
await pg.click('#norm'); const back = await pg.evaluate(()=>__kp.engine.pre.gain.value);
await pg.click('#btnStop');
check('leveling applies to the playing song, and the checkbox turns it off/on live', Math.abs(on.pre-on.level)<1e-6 && off===1 && Math.abs(back-on.level)<1e-6, {on, off, back});
// --- cleaning up a saved playlist
await pg.evaluate(()=>{ __kp.playlist().length=0; __kp.renderPlaylist(); });
for (const q of ['loose song','loose song','quiet ends']) { await search(q); await pg.click('#results .row button.add'); }
await pg.evaluate(()=>{ const s=[...__kp.library().values()].find(x=>/quiet ends/i.test(x.name) && /DiscB/.test(x.folder)); __kp.playlist().push({id:'qb',path:s.path,full:s.full,name:s.name,key:0,tempo:100,played:false}); __kp.renderPlaylist(); });
await pg.click('#btnSavePl'); await pg.fill('#nameInput','Cleanup Test'); await pg.click('#nameOk'); await pg.waitForTimeout(300);
await pg.click('#tabPl'); await pg.waitForTimeout(200);
await pg.click('#plView .row:has-text("Cleanup Test") button:has-text("Open")');
const before4 = await pg.$$eval('#plList .row', r=>r.length).catch(()=>-1);
pg.once('dialog', d=>d.accept()); await pg.click('#plDups'); await pg.waitForTimeout(400);
const afterDup = await pg.evaluate(()=>document.querySelector('#plView h3').textContent);
check('Remove Duplicates keeps one copy of each song (4 -> 2)', /\(2\)/.test(afterDup), afterDup);
await pg.click('#plSortTitle'); await pg.waitForTimeout(300);
const byTitle = await pg.$$eval('#plView .row .name', r=>r.map(x=>x.textContent.trim()));
check('playlist sorts A-Z by song title', byTitle.join('|')==='Test Artist - Loose Song|Test Artist - Quiet Ends', byTitle);
await pg.click('#plSelect'); await pg.click('#plView .row input.pick >> nth=0');
const label = await pg.textContent('#plRemoveSel');
pg.once('dialog', d=>d.accept()); await pg.click('#plRemoveSel'); await pg.waitForTimeout(400);
const afterSel = await pg.evaluate(()=>document.querySelector('#plView h3').textContent);
check('Select Songs + Remove Selected takes off the ticked song', label==='Remove Selected (1)' && /\(1\)/.test(afterSel), {label, afterSel});
// --- hiding songs from the library
await pg.click('#tabLib'); await pg.click('#viewAll'); await search('');
const c0 = parseInt(await count());
await pg.click('#results .row:has-text("Loose Song") button.hide'); await pg.waitForTimeout(200);
const c1 = parseInt(await count());
await pg.click('#viewHidden'); await pg.waitForTimeout(200);
const hidTxt = await pg.textContent('#results'), hidBtn = await pg.textContent('#viewHidden');
await pg.click('#results .row:has-text("Loose Song") button.hide'); await pg.click('#viewAll'); await pg.waitForTimeout(200);
const c2 = parseInt(await count());
check('Hide takes a song out of the library, Hidden shows it, Show puts it back', c1===c0-1 && /Loose Song/.test(hidTxt) && /Hidden \(2\)/.test(hidBtn) && c2===c0, {c0,c1,c2,hidBtn});
check('no page errors', errors.length===0, errors);
await pg.screenshot({path:'/home/claude/features.png'});
await app.close();
process.exit(results.every(Boolean)?0:1);
