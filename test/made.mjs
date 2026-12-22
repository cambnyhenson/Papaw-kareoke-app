// node test/made.mjs test/fixtures-made/voice-song.m4a <models dir>   (Linux: xvfb-run)
// voice-song.m4a: synthetic backing (drums, bass, chords) + a synthesized voice (espeak-ng), made for these tests.
// "Make karaoke from a regular song", end to end, with a stand-in downloader and a stand-in lyrics service.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path'; import http from 'http';
const [songFile, models] = process.argv.slice(2);
const results=[]; const check=(name, ok, info)=>{ results.push(ok); console.log((ok?'PASS ':'FAIL ')+name+(info!==undefined?'  '+JSON.stringify(info):'')); };
const LRC = '[00:01.00]Oh the morning light is shining on the river\n[00:05.50]I will walk along the old road\n[00:09.00]Back to the home I knew\n[00:12.00]Hold on, hold on, the night is nearly over\n[00:16.50]Sing it loud and sing it true';
const hits=[]; const srv=http.createServer((q,r)=>{ hits.push(q.url); r.setHeader('content-type','application/json');
  if (q.url.startsWith('/api/get')) { r.end(JSON.stringify({ trackName:'Morning Light', artistName:'Test Singer', duration:22, syncedLyrics:LRC })); } else r.end('[]'); });
await new Promise(r=>srv.listen(0,r)); const port=srv.address().port;
const lib=fs.mkdtempSync(path.join(os.tmpdir(),'kp-made-lib-')); fs.copyFileSync('test/fixtures/Test Artist - Zipped Song.zip', path.join(lib,'Test Artist - Zipped Song.zip'));
const app=await electron.launch({ executablePath:(await import('electron')).default, args:['--no-sandbox','--user-data-dir='+fs.mkdtempSync(path.join(os.tmpdir(),'kp-')),'.'],
  env:{...process.env, KP_YTDLP:path.resolve('test/fake-ytdlp/yt-dlp'), FAKE_YT_AUDIO:path.resolve(songFile), KP_MODELS:path.resolve(models), KP_LRCLIB:'http://127.0.0.1:'+port} });
const pg=await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(1500);
const errors=[]; pg.on('pageerror',e=>errors.push(e.message)); pg.on('dialog', d=>d.accept());
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
const id=await pg.evaluate(d=>window.api.libAdd(d), lib); await pg.evaluate(id=>__kp.rescan(id,true), id);
await pg.click('#btnYT'); await pg.check('input[name=ytMode][value=make]');
check('"Take out" choice appears for Make mode', await pg.isVisible('#ytModelRow'));
await pg.fill('#ytUrl','https://www.youtube.com/watch?v=abc'); await pg.click('#ytGo');
await pg.waitForFunction(()=>document.getElementById('ytNameRow').style.display!=='none', null, {timeout:15000});
check('button says Make Karaoke', (await pg.textContent('#ytGo'))==='Make Karaoke');
await pg.fill('#ytName','Test Singer - Morning Light');
const t0=Date.now(); const seen=new Set();
const watch=setInterval(async()=>{ try{ seen.add((await pg.textContent('#ytStatus')).replace(/\s*\d+%$/,'')); }catch{} },500);
await pg.click('#ytGo');
await pg.waitForFunction(()=>document.getElementById('ytAddTonight').style.display!=='none' || /Couldn’t/.test(document.getElementById('ytStatus').textContent), null, {timeout:300000});
clearInterval(watch);
const status=await pg.textContent('#ytStatus'), secs=(Date.now()-t0)/1000;
check('made it, with lyrics', /✓ Made “Test Singer - Morning Light” with lyrics/.test(status), {status, secs:+secs.toFixed(1)});
check('showed each step', [...seen].some(s=>/Taking out the singer/.test(s)) && [...seen].some(s=>/Downloading/.test(s)), [...seen]);
const dir=path.join(lib,'Made Karaoke'), files=fs.existsSync(dir)?fs.readdirSync(dir).sort():[];
check('saved music + lyrics in "Made Karaoke"', files.join('|')==='Test Singer - Morning Light.lrc|Test Singer - Morning Light.mp3', files);
check('lyrics service asked for the right song', hits.some(u=>/artist_name=Test%20Singer&track_name=Morning%20Light/.test(u)), hits);
const s=await pg.evaluate(()=>[...__kp.library().values()].filter(x=>/Morning Light/.test(x.name)).map(x=>({type:x.type, artist:x.artist, title:x.title})));
check('in the library once, as a Made song', s.length===1 && s[0].type==='lrc' && s[0].artist==='Test Singer', s);
await pg.click('#ytAddTonight');
await pg.click('#playlist .row:last-child button[title="Sing this song now"]'); await pg.waitForTimeout(600);
await pg.evaluate(()=>__kp.engine.seek(6.5)); await pg.waitForTimeout(700);
const st=await pg.evaluate(()=>({kind:__kp.song()?.kind, lines:__kp.song()?.lyrics?.lines.length, playing:__kp.engine.playing}));
await pg.click('#keyUp'); await pg.waitForTimeout(500);
const k=await pg.evaluate(()=>__kp.engine.semis);
fs.writeFileSync('/home/claude/made-preview.png', Buffer.from((await pg.evaluate(()=>document.getElementById('previewCanvas').toDataURL('image/png'))).split(',')[1],'base64'));
check('plays with 5 lyric lines and key change', st.kind==='lrc' && st.lines===5 && st.playing && k===1, {st,k});
check('no page errors', errors.length===0, errors);
await app.close(); srv.close();
console.log('saved:', path.join(dir,'Test Singer - Morning Light.mp3'));
process.exit(results.every(Boolean)?0:1);
