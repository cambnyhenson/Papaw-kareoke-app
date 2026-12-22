// Release check (Windows CI): the packaged app downloads the real vocal-remover model, verifies it, and
// removes vocals from 12 s of test audio (two passes) in its own Node.js process, and reports the key.
//   APP_EXE="dist/win-unpacked/The Butcher Karaoke.exe" node test/made-ci.mjs
import { _electron as electron } from 'playwright-core'; import path from 'path'; import fs from 'fs'; import os from 'os';
const exe = process.env.APP_EXE ? path.resolve(process.env.APP_EXE) : (await import('electron')).default;
const args = process.env.APP_EXE ? [] : ['.']; if (process.platform === 'linux') args.unshift('--no-sandbox');
args.push('--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'kp-madeci-')));
const app = await electron.launch({ executablePath: exe, args, timeout: 60000 });
const pg = await app.firstWindow(); await pg.waitForLoadState('domcontentloaded'); await pg.waitForTimeout(2000);
const r = await pg.evaluate(async () => {
  const sr = 44100, n = sr * 12, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / sr; L[i] = 0.2 * Math.sin(2 * Math.PI * 110 * t) + 0.2 * Math.sin(2 * Math.PI * (300 + 40 * Math.sin(5 * t)) * t); R[i] = L[i]; }
  const t0 = performance.now();
  try { const o = await window.api.madeSeparate(L.buffer, R.buffer, 'karaoke'); const a = new Float32Array(o.L);
    let finite = true, e = 0; for (const v of a) { if (!isFinite(v)) { finite = false; break; } e += v * v; }
    return { ok: a.length === n && finite && !!o.key, len: a.length, rms: Math.sqrt(e / a.length), key: o.key, bpm: o.bpm, secs: (performance.now() - t0) / 1000 };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
console.log((r.ok ? 'PASS' : 'FAIL') + ' vocal remover works in the built app', JSON.stringify(r));
await app.close(); process.exit(r.ok ? 0 : 1);
