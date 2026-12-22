// Music analysis for made karaoke tracks: the song's key, its tempo (for the count-in blocks),
// and how far the lyrics' timing is off from this particular recording.
const { makeFFT } = require('./mdx');

const NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
// Krumhansl–Kessler key profiles
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function mono22k(L, R) {   // 44.1 kHz stereo -> 22.05 kHz mono
  const n = Math.floor(L.length / 2), m = new Float32Array(n);
  for (let i = 0; i < n; i++) m[i] = (L[2 * i] + L[2 * i + 1] + R[2 * i] + R[2 * i + 1]) / 4;
  return m;
}
function corr(a, b) {
  const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n;
  let s = 0, sa = 0, sb = 0; for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; s += x * y; sa += x * x; sb += y * y; }
  return s / Math.sqrt(sa * sb || 1);
}

/** Key of the music: { name: 'G' or 'E minor', tonic, minor, confidence }. */
function detectKey(L, R) {
  const x = mono22k(L, R), sr = 22050, N = 8192, hop = 4096, fft = makeFFT(N);
  const re = new Float64Array(N), im = new Float64Array(N), chroma = new Float64Array(12);
  const win = new Float64Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const pc = new Int8Array(N / 2), wt = new Float64Array(N / 2);
  for (let k = 1; k < N / 2; k++) { const f = k * sr / N; if (f < 60 || f > 2000) { pc[k] = -1; continue; }
    const midi = 69 + 12 * Math.log2(f / 440); pc[k] = ((Math.round(midi) % 12) + 12) % 12; wt[k] = 1 - Math.abs(midi - Math.round(midi)); }
  for (let o = 0; o + N <= x.length; o += hop) {
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const frame = new Float64Array(12); let tot = 0;
    for (let k = 1; k < N / 2; k++) if (pc[k] >= 0) { const m = Math.sqrt(Math.hypot(re[k], im[k])) * wt[k]; frame[pc[k]] += m; tot += m; }
    if (tot > 1e-6) for (let p = 0; p < 12; p++) chroma[p] += frame[p] / tot;
  }
  const scores = [];
  for (let t = 0; t < 12; t++) for (const [prof, minor] of [[MAJOR, false], [MINOR, true]]) {
    const rot = prof.map((_, i) => prof[(i - t + 12) % 12]); scores.push({ tonic: t, minor, r: corr(chroma, rot) });
  }
  scores.sort((a, b) => b.r - a.r);
  const best = scores[0];
  return { name: NOTES[best.tonic] + (best.minor ? ' minor' : ''), tonic: best.tonic, minor: best.minor,
    confidence: +(best.r - scores[1].r).toFixed(3), r: +best.r.toFixed(3) };
}

/** Tempo in beats per minute (60-200), from how often the music's hits repeat. null if unclear. */
function detectTempo(L, R) {
  const x = mono22k(L, R), sr = 22050, N = 1024, hop = 256, fps = sr / hop, fft = makeFFT(N);
  const re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  let prev = null; const flux = [];
  for (let o = 0; o + N <= x.length; o += hop) {
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const mag = new Float64Array(N / 2); for (let k = 0; k < N / 2; k++) mag[k] = Math.log1p(100 * Math.hypot(re[k], im[k]));
    let f = 0; if (prev) for (let k = 0; k < N / 2; k++) { const d = mag[k] - prev[k]; if (d > 0) f += d; }
    flux.push(f); prev = mag;
  }
  if (flux.length < fps * 8) return null;
  // hits: local peaks clearly above the average, counted equally (a loud kick shouldn't outvote the snare),
  // smeared over +-1 frame so slightly uneven playing still lines up
  const mean = flux.reduce((a, b) => a + b, 0) / flux.length, sd = Math.sqrt(flux.reduce((a, b) => a + (b - mean) ** 2, 0) / flux.length);
  const o = new Float64Array(flux.length);
  for (let i = 2; i < flux.length - 2; i++) if (flux[i] > mean + 0.5 * sd && flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1] && flux[i] >= flux[i - 2] && flux[i] >= flux[i + 2]) { o[i] = 1; o[i - 1] = Math.max(o[i - 1], 0.5); o[i + 1] = Math.max(o[i + 1], 0.5); }
  const ac = bpm => { const lag = fps * 60 / bpm, li = Math.floor(lag), fr = lag - li; let s = 0, cnt = 0;
    for (let i = 0; i + li + 1 < o.length; i++) { s += o[i] * (o[i + li] * (1 - fr) + o[i + li + 1] * fr); cnt++; } return s / cnt; };
  let best = null;
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const s = ac(bpm);
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 0.7, 2));   // most songs are 80-150 bpm
    const score = s * prior;
    if (!best || score > best.score) best = { bpm, score, raw: s };
  }
  let zero = 0; for (let i = 0; i < o.length; i++) zero += o[i] * o[i]; zero /= o.length;
  if (!best || best.raw < zero * 0.15) return null;   // no steady beat
  // kick and snare alternating makes the pattern repeat every 2 beats: if hits also line up at double
  // speed (the snare/kick in between), that's the real beat
  let bpm = best.bpm;
  if (bpm * 2 <= 200) { let d = bpm * 2, dv = ac(d); for (const x of [d - 1, d - 0.5, d + 0.5, d + 1]) { const v = ac(x); if (v > dv) { dv = v; d = x; } } if (dv >= best.raw * 0.5) bpm = d; }
  return Math.round(bpm);
}

/** Energy of the lead voice, 20 values a second (input minus instrumental). */
function voiceEnvelope(inL, inR, outL, outR) {
  const step = 2205, n = Math.floor(inL.length / step), env = new Float32Array(n);
  for (let f = 0; f < n; f++) { let e = 0; for (let i = f * step, end = i + step; i < end; i++) { const v = (inL[i] - outL[i] + inR[i] - outR[i]) / 2; e += v * v; } env[f] = Math.sqrt(e / step); }
  return env;
}

/**
 * How many seconds to shift the lyric lines so they line up with the singing in this recording.
 * lines: [{t}] seconds. env: voice envelope at 20/s. Returns { offset, sure } (offset is added to every line).
 */
function lyricOffset(lines, env, fps = 20, range = 15) {
  if (!lines.length || !env.length) return { offset: 0, sure: 0 };
  const sorted = [...env].sort((a, b) => a - b), hi = sorted[Math.floor(sorted.length * 0.95)] || 1, lo = sorted[Math.floor(sorted.length * 0.2)];
  const v = Array.from(env, e => Math.max(0, Math.min(1, (e - lo) / ((hi - lo) || 1))));
  const mask = new Float32Array(env.length + range * fps * 2);   // where the lyrics say he's singing
  lines.forEach((l, i) => { const end = Math.min(i + 1 < lines.length ? lines[i + 1].t - 0.25 : l.t + 4, l.t + 7);
    for (let f = Math.round(l.t * fps); f < Math.round(end * fps); f++) if (f >= 0 && f < mask.length) mask[f] = 1; });
  const score = sh => { let s = 0, m = 0; for (let f = 0; f < v.length; f++) { const k = f - sh; if (k >= 0 && k < mask.length) { s += v[f] * (mask[k] ? 1 : -0.6); m++; } } return s / (m || 1); };
  let best = 0, bestS = -Infinity; const all = [];
  for (let sh = -range * fps; sh <= range * fps; sh++) { const s = score(sh); all.push(s); if (s > bestS) { bestS = s; best = sh; } }
  const mean = all.reduce((a, b) => a + b, 0) / all.length, sd = Math.sqrt(all.reduce((a, b) => a + (b - mean) ** 2, 0) / all.length) || 1;
  return { offset: best / fps, sure: +((bestS - mean) / sd).toFixed(2), gain: +(bestS - score(0)).toFixed(4) };
}

module.exports = { detectKey, detectTempo, voiceEnvelope, lyricOffset, NOTES };
