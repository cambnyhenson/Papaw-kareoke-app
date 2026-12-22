// "Add from YouTube": downloads a karaoke video into the song drive, using yt-dlp (open source,
// github.com/yt-dlp/yt-dlp). yt-dlp is fetched from its official GitHub release the first time
// (checked against the release's SHA-256 list) and refreshed weekly, because YouTube changes often.
// Video and sound are saved as two files with the same name ("Artist - Title.mp4" + ".m4a"); the app
// plays them together, so no extra converter (ffmpeg) is needed. YouTube needs a JavaScript engine for
// downloads; the app's own built-in one (Electron's Node) is handed to yt-dlp for that.
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
const binDir = () => path.join(app.getPath('userData'), 'bin');
const exe = () => process.env.KP_YTDLP || path.join(binDir(), process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const WEEK = 7 * 24 * 3600 * 1000;

let current = null;   // the running yt-dlp, so Cancel can stop it

async function fetchBytes(url) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error('download failed (' + r.status + ')');
  return Buffer.from(await r.arrayBuffer());
}

/** Make sure yt-dlp is here and not more than a week old. */
async function ensure(onStatus) {
  if (process.env.KP_YTDLP) return;
  const file = exe(); let st = null; try { st = await fsp.stat(file); } catch {}
  if (st && Date.now() - st.mtimeMs < WEEK) return;
  onStatus && onStatus(st ? 'Updating the YouTube downloader…' : 'Getting the YouTube downloader ready (first time only)…');
  try {
    const name = path.basename(file);
    const [bin, sums] = await Promise.all([fetchBytes(REL + name), fetchBytes(REL + 'SHA2-256SUMS')]);
    const want = sums.toString('utf8').split(/\r?\n/).map(l => l.trim().split(/\s+/)).find(p => p[1] === name);
    const got = crypto.createHash('sha256').update(bin).digest('hex');
    if (!want || want[0].toLowerCase() !== got) throw new Error('the downloaded copy did not match its checksum');
    await fsp.mkdir(binDir(), { recursive: true });
    const tmp = file + '.new'; await fsp.writeFile(tmp, bin, { mode: 0o755 }); await fsp.rename(tmp, file);
  } catch (e) {
    if (st) { const now = new Date(); await fsp.utimes(file, now, now).catch(() => {}); return; }   // keep using the old one; try again next week
    throw new Error('Could not get the YouTube downloader: ' + e.message + '. Check the internet connection.');
  }
}

let jsFlags = !process.env.KP_YTDLP;   // turned off if this yt-dlp doesn't know the JavaScript-engine options
async function run(args, onLine) {
  try { return await run1(args, onLine, jsFlags); }
  catch (e) { if (jsFlags && /no such option|unrecognized arguments/i.test(e.message)) { jsFlags = false; return run1(args, onLine, false); } throw e; }
}
function run1(args, onLine, withJs) {
  return new Promise((res, rej) => {
    const js = withJs ? ['--js-runtimes', 'node:' + process.execPath, '--remote-components', 'ejs:github'] : [];
    const p = spawn(exe(), [...js, '--no-playlist', '--no-warnings', '--newline', ...args], {
      windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });   // lets yt-dlp use the app itself as its JavaScript engine
    current = p;
    let out = '', err = '', buf = '';
    p.stdout.on('data', d => { out += d; buf += d; let i; while ((i = buf.search(/[\r\n]/)) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) onLine && onLine(l); } });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { current = null; rej(e); });
    p.on('close', code => {
      current = null;
      if (p.killed) return rej(Object.assign(new Error('Cancelled'), { cancelled: true }));
      if (code === 0) return res(out);
      const msg = (err.split(/\r?\n/).filter(l => /ERROR/.test(l)).pop() || err.trim().split(/\r?\n/).pop() || 'yt-dlp stopped (' + code + ')').replace(/^ERROR:\s*/, '');
      rej(new Error(msg));
    });
  });
}

const YT = /^https?:\/\/((www|m|music)\.)?(youtube\.com|youtu\.be)\//i;
function checkUrl(url) { url = String(url || '').trim(); if (!YT.test(url)) throw new Error('That doesn’t look like a YouTube link. It should start with https://www.youtube.com/ or https://youtu.be/'); return url; }

/** Title and length of the video. */
async function info(url, onStatus) {
  url = checkUrl(url); await ensure(onStatus);
  onStatus && onStatus('Looking up the video…');
  const j = JSON.parse(await run(['-J', '--skip-download', url]));
  return { title: j.title || '', channel: j.channel || j.uploader || '', duration: j.duration || 0, id: j.id };
}

const cleanName = s => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 120);
const exists = p => fsp.stat(p).then(() => true, () => false);

async function moveFile(from, to) {
  try { await fsp.rename(from, to); } catch (e) { if (e.code !== 'EXDEV') throw e; await fsp.copyFile(from, to); await fsp.unlink(from); }
}

/** Download into dir as "<name>.mp4" (+ "<name>.m4a"). Reports 0-100. Returns the saved video's full path. */
async function download(url, dir, name, onProgress) {
  url = checkUrl(url); name = cleanName(name); if (!name) throw new Error('Please type a name for the song');
  if (!path.isAbsolute(String(dir || ''))) throw new Error('No song folder to save into');
  await ensure();
  await fsp.mkdir(dir, { recursive: true });
  let base = name, n = 2; while (await exists(path.join(dir, base + '.mp4'))) base = `${name} (${n++})`;
  // work in a private folder, and only move finished files into the library (no half-downloaded songs)
  const work = await fsp.mkdtemp(path.join(app.getPath('temp'), 'bk-yt-'));
  const pct = (lo, hi) => l => { const m = l.match(/\[download\]\s+([\d.]+)%/); if (m) onProgress && onProgress(lo + (hi - lo) * Math.min(100, +m[1]) / 100); };
  try {
    let separate = true;
    try {   // up to 1080p H.264 video (plays everywhere) + the M4A sound track
      await run(['-f', 'bv[vcodec^=avc1][height<=1080][ext=mp4]/bv[ext=mp4][height<=1080]', '-o', path.join(work, 'v.%(ext)s'), url], pct(0, 80));
    } catch (e) {
      if (e.cancelled) throw e;
      separate = false;   // no separate video stream: take the best single file with sound
      await run(['-f', 'b[ext=mp4]/b', '-o', path.join(work, 'v.%(ext)s'), url], pct(0, 100));
    }
    if (separate) try { await run(['-f', 'ba[ext=m4a]', '-o', path.join(work, 'a.%(ext)s'), url], pct(80, 100)); }
    catch (e) {   // no M4A sound track: start over with a single file that has sound in it
      if (e.cancelled) throw e;
      for (const f of await fsp.readdir(work)) await fsp.unlink(path.join(work, f)).catch(() => {});
      await run(['-f', 'b[ext=mp4]/b', '-o', path.join(work, 'v.%(ext)s'), url], pct(0, 100));
    }
    const files = await fsp.readdir(work);
    const v = files.find(f => /^v\.(mp4|m4v|webm|mkv)$/i.test(f)), a = files.find(f => /^a\.m4a$/i.test(f));
    if (!v) throw new Error('The video didn’t download');
    const vOut = path.join(dir, base + path.extname(v).toLowerCase()), aOut = a ? path.join(dir, base + '.m4a') : null;
    if (a) await moveFile(path.join(work, a), aOut);
    await moveFile(path.join(work, v), vOut);
    onProgress && onProgress(100);
    return { video: vOut, audio: aOut };
  } finally { fsp.rm(work, { recursive: true, force: true }).catch(() => {}); }
}

/** Just the sound (for "make karaoke"): into a temp folder. Returns the file path. */
async function downloadAudio(url, onProgress) {
  url = checkUrl(url); await ensure();
  const work = await fsp.mkdtemp(path.join(app.getPath('temp'), 'bk-made-'));
  const pct = l => { const m = l.match(/\[download\]\s+([\d.]+)%/); if (m) onProgress && onProgress(Math.min(100, +m[1]) / 100); };
  await run(['-f', 'ba[ext=m4a]/ba', '-o', path.join(work, 'a.%(ext)s'), url], pct);
  const f = (await fsp.readdir(work)).find(n => /^a\./.test(n)); if (!f) throw new Error('The song didn’t download');
  return path.join(work, f);
}

function cancel() { if (current) { current.kill(); return true; } return false; }

module.exports = { info, download, downloadAudio, cancel };
