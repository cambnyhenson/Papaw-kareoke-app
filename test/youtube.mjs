// node test/youtube.mjs   (Linux: xvfb-run). The Add-from-YouTube flow with a stand-in downloader
// (test/fake-ytdlp/yt-dlp): link check, lookup, name cleanup, progress, saving as "<name>.mp4 + .m4a"
// in "YouTube Songs", library pairing, playback with key change, and a failed download.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path';
const results=[]; const check=(name, ok, info)=>{ results.push(ok); console.log((ok?'PASS ':'FAIL ')+name+(info!==undefined?'  '+JSON.stringify(info):'')); };
const lib=fs.mkdtempSync(path.join(os.tmpdir(),'kp-yt-lib-')); fs.copyFileSync('test/fixtures/Test Artist - Zipped Song.zip', path.join(lib,'Test Artist - Zipped Song.zip'));
// an MP3 that happens to share a name with a video must NOT be treated as that video's sound
fs.copyFileSync('test/fixtures/Test Artist - Video Song.mp4', path.join(lib,'Test Artist - Other.mp4')); fs.copyFileSync('test/fixtures/Test Artist - Loose Song.mp3', path.join(lib,'Test Artist - Other.mp3'));
const launch=env=>electron.launch({ executablePath:(await_e), args:['--no-sandbox','--user-data-dir='+fs.mkdtempSync(path.join(os.tmpdir(),'kp-')),'.'], env:{...process.env, KP_YTDLP:path.resolve('test/fake-ytdlp/yt-dlp'), ...env} });
const await_e=(await import('electron')).default;
const app=await launch({}); const pg=await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(1500);
const errors=[]; pg.on('pageerror',e=>errors.push(e.message));
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
const id=await pg.evaluate(d=>window.api.libAdd(d), lib); await pg.evaluate(id=>__kp.rescan(id,true), id);
const other=await pg.evaluate(()=>[...__kp.library().values()].filter(s=>/Other/.test(s.name)).map(s=>s.type+(s.audio&&s.video?'+own':'')).sort());
check('an MP3 next to a same-named video stays a separate song', other.join()==='audio,video', other);
await pg.click('#btnYT'); check('YouTube box opens', await pg.isVisible('#ytModal'));
await pg.fill('#ytUrl','https://example.com/watch?v=abc'); await pg.click('#ytGo'); await pg.waitForTimeout(500);
check('a non-YouTube link is refused', /doesn’t look like a YouTube link/.test(await pg.textContent('#ytStatus')), await pg.textContent('#ytStatus'));
await pg.fill('#ytUrl','https://www.youtube.com/watch?v=abc'); await pg.click('#ytGo');
await pg.waitForFunction(()=>document.getElementById('ytNameRow').style.display!=='none', null, {timeout:15000});
const name=await pg.inputValue('#ytName');
check('name cleaned from the YouTube title', name==='Test Artist - Tube Song', name);
let maxPct=0; const poll=setInterval(async()=>{ try{ const w=await pg.evaluate(()=>parseFloat(document.getElementById('ytFill').style.width)||0); maxPct=Math.max(maxPct,w); }catch{} },100);
await pg.click('#ytGo');
await pg.waitForFunction(()=>document.getElementById('ytAddTonight').style.display!=='none', null, {timeout:30000});
clearInterval(poll);
const status=await pg.textContent('#ytStatus');
const files=fs.readdirSync(path.join(lib,'YouTube Songs')).sort();
check('saved as video + sound in "YouTube Songs"', files.join('|')==='Test Artist - Tube Song.m4a|Test Artist - Tube Song.mp4', files);
check('progress bar reached 100% and says it is in the library', maxPct>=99 && /in the library/.test(status), {maxPct, status});
const lib2=await pg.evaluate(()=>[...__kp.library().values()].filter(s=>/Tube Song/.test(s.name)).map(s=>({type:s.type, hasAudio:!!s.audio})));
check('library shows it once, as a video with its own sound', lib2.length===1 && lib2[0].type==='video' && lib2[0].hasAudio, lib2);
await pg.click('#ytAddTonight');
await pg.click('#playlist .row:last-child button[title="Sing this song now"]'); await pg.waitForTimeout(1500);
const st=await pg.evaluate(()=>({kind:__kp.song()?.kind, el:__kp.song()?.videoAudio, playing:__kp.engine.playing, dur:+__kp.engine.duration.toFixed(1)}));
await pg.click('#keyUp'); await pg.waitForTimeout(600);
const k=await pg.evaluate(()=>({semis:__kp.engine.semis, playing:__kp.engine.playing}));
check('plays with key change (sound from its own file)', st.kind==='video' && st.el==='engine' && st.playing && k.semis===1 && k.playing, {st,k});
await pg.click('#btnStop');
// second download of the same name gets "(2)"
await pg.click('#btnYT'); await pg.fill('#ytUrl','https://youtu.be/abc'); await pg.click('#ytGo');
await pg.waitForFunction(()=>document.getElementById('ytNameRow').style.display!=='none', null, {timeout:15000});
await pg.click('#ytGo'); await pg.waitForFunction(()=>document.getElementById('ytAddTonight').style.display!=='none', null, {timeout:30000});
check('same name twice keeps both', fs.readdirSync(path.join(lib,'YouTube Songs')).includes('Test Artist - Tube Song (2).mp4'));
await pg.click('#ytCancel');
check('no page errors', errors.length===0, errors);
await app.close();
// failing download
const app2=await launch({FAKE_YT_FAIL:'1'}); const pg2=await app2.firstWindow(); await pg2.waitForLoadState('domcontentloaded'); await pg2.waitForTimeout(1500);
if (await pg2.isVisible('#foldersModal')) await pg2.click('#btnCloseFolders');
const id2=await pg2.evaluate(d=>window.api.libAdd(d), lib); await pg2.evaluate(id=>__kp.rescan(id,true), id2);
await pg2.click('#btnYT'); await pg2.fill('#ytUrl','https://www.youtube.com/watch?v=zzz'); await pg2.click('#ytGo'); await pg2.waitForTimeout(2000);
const fail=await pg2.textContent('#ytStatus');
check('a blocked video shows the reason, and the box stays usable', /Video unavailable/.test(fail) && await pg2.isEnabled('#ytGo'), fail);
await app2.close();
process.exit(results.every(Boolean)?0:1);
