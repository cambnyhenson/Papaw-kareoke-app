// "Make karaoke from a regular song": vocal-removal models, the separator process, and lyrics.
// Models are from Ultimate Vocal Remover's public model list (github.com/TRvlvr/model_repo); each file is
// checked with UVR's own fingerprint (MD5 of its last 10,000 KB) before it's used.
const { app } = require('electron');
const { fork } = require('child_process');
const fs = require('fs');
const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');

const MODELS = {
  karaoke: { file: 'UVR_MDXNET_KARA_2.onnx', md5: '1d64a6d2c30f709b8c9b4ce1366d96ee', size: 52786726,
    cfg: { nFft: 5120, dimF: 2048, dimT: 256, compensate: 1.065, primary: 'Instrumental' } },   // takes out the lead singer, keeps backing singers
  all: { file: 'UVR-MDX-NET-Inst_HQ_3.onnx', md5: '55657dd70583b0fedfba5f67df11d711', size: 66759214,
    cfg: { nFft: 6144, dimF: 3072, dimT: 256, compensate: 1.022, primary: 'Instrumental' } },   // takes out all singing
};
const URL_BASE = 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/';
const modelDir = () => process.env.KP_MODELS || path.join(app.getPath('userData'), 'models');

async function uvrHash(file) {
  const fh = await fsp.open(file, 'r');
  try { const st = await fh.stat(), len = Math.min(st.size, 10000 * 1024), buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.size - len); return crypto.createHash('md5').update(buf).digest('hex'); }
  finally { await fh.close(); }
}

/** Path of the model, downloading it the first time. onProgress(0..1). */
async function ensureModel(name, onProgress) {
  const m = MODELS[name]; if (!m) throw new Error('Unknown model');
  const file = path.join(modelDir(), m.file);
  try { if ((await fsp.stat(file)).size === m.size) return file; } catch {}
  await fsp.mkdir(modelDir(), { recursive: true });
  const r = await fetch(URL_BASE + m.file, { redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error('Could not download the vocal remover (' + r.status + '). Check the internet connection.');
  const tmp = file + '.part', fh = await fsp.open(tmp, 'w'); let got = 0;
  try { for await (const chunk of r.body) { await fh.write(chunk); got += chunk.length; onProgress && onProgress(Math.min(1, got / m.size)); } }
  finally { await fh.close(); }
  if (got !== m.size || await uvrHash(tmp) !== m.md5) { await fsp.unlink(tmp).catch(() => {}); throw new Error('The downloaded vocal remover didn’t check out. Try again.'); }
  await fsp.rename(tmp, file);
  return file;
}

let proc = null, workDir = null, cancelGen = 0;   // cancelGen: bumped by Cancel, so a job that hasn't started its process yet stops too
/** The Node.js that runs the vocal remover: the node.exe shipped in the app's resources (KP_NODE for tests). */
function nodePath() {
  if (process.env.KP_NODE) return process.env.KP_NODE;
  const shipped = path.join(process.resourcesPath || '', 'node', process.platform === 'win32' ? 'node.exe' : 'node');
  if (fs.existsSync(shipped)) return shipped;
  return 'node';   // development
}
/** Remove the vocals. job: { mode, models:{karaoke,all} (paths), cfgs, L, R }. Resolves {L,R,key,bpm,env,...}.
 *  The audio goes to the Node process through temporary files (only small JSON messages are sent): Electron and
 *  Node use different versions of their internal message format. */
async function separate(jobData, onProgress, gen = cancelGen) {
  const stopped = () => gen !== cancelGen, bail = () => { throw Object.assign(new Error('Cancelled'), { cancelled: true }); };
  if (stopped()) bail();
  const dir = await fsp.mkdtemp(path.join(app.getPath('temp'), 'bk-sep-')); workDir = dir;
  const put = async (name, ab) => { const f = path.join(dir, name); await fsp.writeFile(f, Buffer.from(ab)); return f; };
  const take = async f => { const b = await fsp.readFile(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
  try {
    const job = { mode: jobData.mode, models: jobData.models, cfgs: jobData.cfgs, dir, L: await put('in-L.f32', jobData.L), R: await put('in-R.f32', jobData.R) };
    if (stopped()) bail();
    const out = await new Promise((res, rej) => {
      const script = path.join(__dirname, 'separator-host.js').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');   // plain Node can't read inside app.asar
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
      const p = fork(script, [], { execPath: nodePath(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, env });
      proc = p; let done = false, errOut = '';
      if (stopped()) { p.cancelled = true; p.kill(); }
      p.stderr && p.stderr.on('data', d => { errOut = (errOut + d).slice(-2000); });
      p.stdout && p.stdout.on('data', d => { errOut = (errOut + d).slice(-2000); });
      p.on('message', m => {
        if (m.progress != null) onProgress && onProgress(m.progress);
        else if (m.done) { done = true; res(m.done); p.kill(); }
        else if (m.error) { done = true; rej(new Error(m.error)); p.kill(); }
      });
      p.on('error', e => { if (!done) { done = true; rej(new Error('Could not start the vocal remover: ' + e.message)); } });
      p.on('exit', (code, sig) => { if (proc === p) proc = null;
        if (!done) rej(p.cancelled ? Object.assign(new Error('Cancelled'), { cancelled: true }) : Object.assign(new Error('The vocal remover stopped (' + (code ?? sig) + ')'), { detail: errOut.trim() })); });
      p.send(job);
    });
    return { ...out, L: await take(out.L), R: await take(out.R), env: await take(out.env) };
  } finally { if (workDir === dir) workDir = null; fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
function cancel() { cancelGen++; if (proc) { proc.cancelled = true; proc.kill(); return true; } return false; }
const generation = () => cancelGen;
/** App closing: stop and delete the scratch audio right away (async cleanup wouldn't finish). */
function shutdown() { cancel(); if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {} workDir = null; } }

/* Lyrics with line timings from LRCLIB (lrclib.net, a free open lyrics database). */
const LRC = process.env.KP_LRCLIB || 'https://lrclib.net';
const UA = { 'User-Agent': 'The Butcher Karaoke (github.com/cambnyhenson/Papaw-kareoke-app)' };
async function findLyrics(artist, title, duration) {
  const q = s => encodeURIComponent(String(s || '').trim());
  const tryGet = async url => { try { const r = await fetch(url, { headers: UA }); if (!r.ok) return null; return await r.json(); } catch { return null; } };
  if (artist && title) {
    const one = await tryGet(`${LRC}/api/get?artist_name=${q(artist)}&track_name=${q(title)}${duration ? '&duration=' + Math.round(duration) : ''}`);
    if (one && one.syncedLyrics) return { synced: one.syncedLyrics, source: 'lrclib' };
  }
  const list = await tryGet(`${LRC}/api/search?q=${q((artist ? artist + ' ' : '') + title)}`);
  if (Array.isArray(list)) {
    const ok = list.filter(x => x.syncedLyrics && (!duration || !x.duration || Math.abs(x.duration - duration) <= 8));
    if (ok.length) return { synced: ok[0].syncedLyrics, source: 'lrclib' };
    const plain = list.find(x => x.plainLyrics); if (plain) return { plain: plain.plainLyrics, source: 'lrclib' };
  }
  return null;
}

const cleanName = s => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 120);
/** Save "<name>.mp3" + "<name>.lrc" in dir; returns their paths. */
async function save(dir, name, mp3, lrc) {
  name = cleanName(name); if (!name) throw new Error('Please type a name for the song');
  await fsp.mkdir(dir, { recursive: true });
  let base = name, n = 2; const exists = p => fsp.stat(p).then(() => true, () => false);
  while (await exists(path.join(dir, base + '.mp3'))) base = `${name} (${n++})`;
  const a = path.join(dir, base + '.mp3'), l = path.join(dir, base + '.lrc');
  await fsp.writeFile(l, '\ufeff' + lrc, 'utf8'); await fsp.writeFile(a, Buffer.from(mp3));
  return { audio: a, lrc: l };
}

module.exports = { MODELS, ensureModel, separate, cancel, shutdown, generation, findLyrics, save };
