// node test/rec-trim.mjs  (Linux: xvfb-run; uses a fake microphone, so it doesn't run in CI)
// The fake mic is silent, so the take must also show the "no microphone was heard" warning.
// A song with 3 s of silence, 4 s of music, 4 s of silence must record as about 5.5 s:
// 0.5 s lead-in + 4 s + 1 s tail. Also checks the REC button states.
import { _electron as electron } from 'playwright-core'; import fs from 'fs'; import os from 'os'; import path from 'path'; import { execFileSync } from 'child_process';
const app = await electron.launch({ executablePath: (await import('electron')).default, args: ['--no-sandbox','--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+path.resolve('test/fake-mic-silence.wav'),'--user-data-dir='+fs.mkdtempSync(path.join(os.tmpdir(),'kp-')),'.'] });
const recDir = path.join(await app.evaluate(({app})=>app.getPath('documents')),'Karaoke Recordings');
const pg = await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(1500);
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
const id=await pg.evaluate(d=>window.api.libAdd(d), path.resolve('test/fixtures-trim')); await pg.evaluate(id=>__kp.rescan(id,true), id);
await pg.selectOption('#inDev',{index:1}); await pg.waitForTimeout(800);
await pg.evaluate(()=>{ __kp.recMix.mic=150; __kp.recMix.music=100; __kp.applyRecMix(); });   // mic is the silent file
await pg.click('#results .row button.add');
const btn=()=>pg.textContent('#btnRec');
await pg.click('#btnRec'); const armed=await btn();
await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]'); await pg.waitForTimeout(1500); const recording=await btn();
await pg.waitForTimeout(12500);
const f=fs.readdirSync(recDir).map(n=>[n,fs.statSync(path.join(recDir,n)).mtimeMs]).sort((a,b)=>b[1]-a[1])[0][0];
const secs=+execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',path.join(recDir,f)]).toString();
const take=await pg.textContent('#takeText'), warn=await pg.evaluate(()=>document.getElementById('takeBar').classList.contains('warn'));
const ok = /ARMED/.test(armed) && /RECORDING/.test(recording) && secs>5 && secs<6.2 && warn && /no microphone/.test(take);
console.log(ok?'PASS':'FAIL', JSON.stringify({armed, recording, file:f, secs, take}));
await pg.evaluate(()=>{ __kp.recMix.mic=150; __kp.recMix.music=60; __kp.applyRecMix(); });
await app.close(); process.exit(ok?0:1);
