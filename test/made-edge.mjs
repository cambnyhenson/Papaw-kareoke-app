// node test/made-edge.mjs <models dir>   (Linux: xvfb-run). Edge cases for "Make karaoke":
// cancel mid-way, closing the app mid-way, a mono recording, and a song with no lyrics online.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path'; import http from 'http'; import { execSync } from 'child_process';
const models = process.argv[2]; const results=[]; const check=(name, ok, info)=>{ results.push(ok); console.log((ok?'PASS ':'FAIL ')+name+(info!==undefined?'  '+JSON.stringify(info):'')); };
const srv=http.createServer((q,r)=>{ r.statusCode=404; r.end('{}'); }); await new Promise(r=>srv.listen(0,r));   // lyrics service with nothing
const sepRunning = () => { try { return execSync("ps -eo args | grep '[s]eparator-host.js' || true").toString().trim().split('\n').filter(Boolean).length; } catch { return 0; } };
const tmpDirs = () => fs.readdirSync(os.tmpdir()).filter(n=>/^bk-(sep|made)-/.test(n)).length;
async function open(song) {
  const lib=fs.mkdtempSync(path.join(os.tmpdir(),'kp-edge-lib-')); fs.copyFileSync('test/fixtures/Test Artist - Zipped Song.zip', path.join(lib,'Test Artist - Zipped Song.zip'));
  const app=await electron.launch({ executablePath:(await import('electron')).default, args:['--no-sandbox','--user-data-dir='+fs.mkdtempSync(path.join(os.tmpdir(),'kp-')),'.'],
    env:{...process.env, KP_YTDLP:path.resolve('test/fake-ytdlp/yt-dlp'), FAKE_YT_AUDIO:path.resolve(song), KP_MODELS:path.resolve(models), KP_LRCLIB:'http://127.0.0.1:'+srv.address().port} });
  const pg=await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(1500); pg.on('dialog', d=>d.accept());
  if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
  const id=await pg.evaluate(d=>window.api.libAdd(d), lib); await pg.evaluate(id=>__kp.rescan(id,true), id);
  await pg.click('#btnYT'); await pg.check('input[name=ytMode][value=make]');
  await pg.fill('#ytUrl','https://www.youtube.com/watch?v=abc'); await pg.click('#ytGo');
  await pg.waitForFunction(()=>document.getElementById('ytNameRow').style.display!=='none', null, {timeout:15000});
  return {app, pg, lib};
}
const tmp0=tmpDirs();
// 1. cancel while the singer is being taken out
{ const {app,pg,lib}=await open('test/fixtures-made/voice-song.m4a'); await pg.fill('#ytName','Edge - Cancel Me'); await pg.click('#ytGo');
  await pg.waitForFunction(()=>/Taking out the singer/.test(document.getElementById('ytStatus').textContent), null, {timeout:60000});
  const waitRun=async()=>{ for(let i=0;i<40 && !sepRunning();i++) await pg.waitForTimeout(500); return sepRunning(); };
  const during=await waitRun();
  await pg.click('#ytCancel'); await pg.waitForTimeout(2500);
  const st=await pg.textContent('#ytStatus'), after=sepRunning(), made=fs.existsSync(path.join(lib,'Made Karaoke')) ? fs.readdirSync(path.join(lib,'Made Karaoke')) : [];
  check('cancel stops the vocal remover and saves nothing', during>=1 && after===0 && /Stopped/.test(st) && made.length===0 && await pg.isEnabled('#ytGo'), {during, after, st, made});
  await app.close(); }
// 2. close the app while it's working
{ const {app,pg}=await open('test/fixtures-made/voice-song.m4a'); await pg.fill('#ytName','Edge - Close App'); await pg.click('#ytGo');
  await pg.waitForFunction(()=>/Taking out the singer/.test(document.getElementById('ytStatus').textContent), null, {timeout:60000});
  let during=0; for(let i=0;i<40 && !(during=sepRunning());i++) await pg.waitForTimeout(500); await app.close(); await new Promise(r=>setTimeout(r,2500));
  check('closing the app stops the vocal remover', during>=1 && sepRunning()===0, {during, after:sepRunning()}); }
// 2b. cancel the moment the removal step starts (before its process is running): nothing may start later
{ const {app,pg,lib}=await open('test/fixtures-made/voice-song.m4a'); await pg.fill('#ytName','Edge - Early Cancel'); await pg.click('#ytGo');
  await pg.waitForFunction(()=>/Reading the song|Taking out/.test(document.getElementById('ytStatus').textContent), null, {timeout:60000});
  await pg.click('#ytCancel'); let seen=0; for(let i=0;i<16;i++){ await pg.waitForTimeout(500); seen=Math.max(seen, sepRunning()); }
  check('cancelling early: the vocal remover never starts', seen===0 && /Stopped/.test(await pg.textContent('#ytStatus')), {seen});
  await app.close(); }
// 3. mono recording + no lyrics online
{ const {app,pg,lib}=await open('/tmp/mono-song.m4a'); await pg.fill('#ytName','Edge - Mono No Words'); const t=Date.now(); await pg.click('#ytGo');
  await pg.waitForFunction(()=>document.getElementById('ytAddTonight').style.display!=='none' || /Couldn’t/.test(document.getElementById('ytStatus').textContent), null, {timeout:300000});
  const st=await pg.textContent('#ytStatus'); const lrc=fs.readFileSync(path.join(lib,'Made Karaoke','Edge - Mono No Words.lrc'),'utf8');
  check('mono song with no lyrics online still gets made', /✓ Made .*no timed lyrics were found/.test(st) && /\[key:[A-G]/.test(lrc) && !/\[\d\d:\d\d/.test(lrc), {st, secs:Math.round((Date.now()-t)/1000)});
  await pg.click('#ytAddTonight'); await pg.click('#playlist .row:last-child button[title="Sing this song now"]'); await pg.waitForTimeout(800);
  const png=await pg.evaluate(()=>document.getElementById('previewCanvas').toDataURL('image/png')); fs.writeFileSync('/home/claude/edge-nolyrics.png', Buffer.from(png.split(',')[1],'base64'));
  check('plays, title card instead of words', await pg.evaluate(()=>__kp.song()?.kind==='lrc' && __kp.song().lyrics.lines.length===0 && __kp.engine.playing));
  await app.close(); }
await new Promise(r=>setTimeout(r,1000));
check('temporary files cleaned up', tmpDirs()<=tmp0, {before:tmp0, after:tmpDirs()});
srv.close(); process.exit(results.every(Boolean)?0:1);
