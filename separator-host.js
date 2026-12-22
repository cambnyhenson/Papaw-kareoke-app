// Runs in its own process (Electron utilityProcess) so removing vocals never freezes the app.
// Message in: { modelPath, cfg, L, R } (Float32Array buffers). Messages out: {progress}, {done:{L,R}} or {error}.
const ort = require('onnxruntime-node');
const { separate } = require('./mdx');
process.parentPort.on('message', async ({ data }) => {
  try {
    const L = new Float32Array(data.L), R = new Float32Array(data.R);
    let last = 0;
    const out = await separate(ort, data.modelPath, data.cfg, L, R, p => { if (p - last >= 0.01 || p === 1) { last = p; process.parentPort.postMessage({ progress: p }); } });
    process.parentPort.postMessage({ done: { L: out.L.buffer, R: out.R.buffer } });
  } catch (e) { process.parentPort.postMessage({ error: String(e && e.message || e) }); }
});
