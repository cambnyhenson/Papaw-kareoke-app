// WMA playback check (Windows only: uses Windows' own decoder). Run against the built app in CI:
//   APP_EXE="dist/win-unpacked/The Butcher Karaoke.exe" node test/wma.mjs
import { _electron as electron } from 'playwright-core'; import path from 'path'; import fs from 'fs'; import os from 'os';
const exe = process.env.APP_EXE ? path.resolve(process.env.APP_EXE) : (await import('electron')).default;
const args = process.env.APP_EXE ? [] : ['.']; if (process.platform === 'linux') args.unshift('--no-sandbox');
args.push('--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'kp-wma-')));
const app = await electron.launch({ executablePath: exe, args, timeout: 60000 });
const pg = await app.firstWindow(); pg.on('dialog', d => d.accept());
await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(2000);
if (await pg.isVisible('#foldersModal')) await pg.click('#btnCloseFolders');
const id = await pg.evaluate(d => window.api.libAdd(d), path.resolve('test/fixtures-wma')); await pg.evaluate(id => __kp.rescan(id, true), id);
const listed = await pg.evaluate(() => [...__kp.library().values()].map(s => s.name + ' [' + s.type + ']'));
console.log('library:', listed.join(', '));
await pg.click('#results .row button.add');
const t = Date.now();
await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]');
await pg.waitForFunction(() => document.getElementById('busy').style.display !== 'flex', null, { timeout: 120000 });
await pg.waitForTimeout(2000);
const s = await pg.evaluate(() => ({ kind: __kp.song()?.kind, playing: __kp.engine.playing, dur: __kp.engine.duration,
  msg: document.getElementById('msg').style.display === 'block' ? document.getElementById('msg').textContent : '' }));
const first = Date.now() - t;
const ok = s.kind === 'cdg' && s.playing && s.dur > 5 && !/Could not play/.test(s.msg);
let again = null;
if (ok) { await pg.click('#btnStop');   // second play should come from the cache
  const t2 = Date.now(); await pg.click('#playlist .row:nth-child(1) button[title="Sing this song now"]');
  await pg.waitForFunction(() => document.getElementById('busy').style.display !== 'flex', null, { timeout: 120000 }); again = Date.now() - t2; }
console.log((ok ? 'PASS' : 'FAIL') + ' WMA + CDG plays', JSON.stringify({ ...s, firstLoadMs: first, cachedLoadMs: again }));
await app.close(); process.exit(ok ? 0 : 1);
