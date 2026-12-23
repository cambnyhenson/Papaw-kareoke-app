// Runs in its own plain Node.js process (shipped with the app as node.exe). Not inside Electron: ONNX Runtime's
// native results crash Electron's V8 memory sandbox when they're cleaned up, so the work is done in real Node.
// In: { mode: 'karaoke'|'all', models: {karaoke, all}, cfgs, dir, L, R } (L/R: raw float32 files). Out: {progress}, {done}, or {error}.
//  The chosen model is run twice: the 2nd pass catches what slipped through on loud or exposed notes
//  (on a real 1957 recording it took the one audible spot from -14 dB under the music to -35 dB).
// Also returns the key, the tempo and the lead-voice envelope (to line up the lyrics).
const ort = require('onnxruntime-node');
const fs = require('fs'), path = require('path');
const readF32 = f => { const b = fs.readFileSync(f); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const writeF32 = (dir, name, a) => { const f = path.join(dir, name); fs.writeFileSync(f, Buffer.from(a.buffer, a.byteOffset, a.byteLength)); return f; };
const { separate, openModel } = require('./mdx');
const A = require('./analyze');

const say = m => process.send(m);

async function job(d) {
  const inL = readF32(d.L), inR = readF32(d.R), sr = 44100, n = inL.length;
  const main = d.mode === 'all' ? 'all' : 'karaoke';
  const stage = (lo, hi) => p => say({ progress: lo + (hi - lo) * p });
  const session = await openModel(ort, d.models[main]);   // loaded once for both passes
  let p2;
  try { const p1 = await separate(ort, d.models[main], d.cfgs[main], inL, inR, stage(0, 0.48), null, session);
    p2 = await separate(ort, d.models[main], d.cfgs[main], p1.L, p1.R, stage(0.48, 0.97), null, session); }
  finally { await session.release(); }
  say({ progress: 0.98, stage: 'analyse' });
  const key = A.detectKey(p2.L, p2.R), bpm = A.detectTempo(p2.L, p2.R), env = A.voiceEnvelope(inL, inR, p2.L, p2.R);
  return { L: writeF32(d.dir, 'out-L.f32', p2.L), R: writeF32(d.dir, 'out-R.f32', p2.R), env: writeF32(d.dir, 'env.f32', env),
    key: key.name, keyConfidence: key.confidence, bpm };
}

process.on('message', async data => {
  try { say({ done: await job(data) }); }
  catch (e) { say({ error: String(e && e.message || e) }); }
});
process.on('disconnect', () => process.exit(0));   // the app closed
