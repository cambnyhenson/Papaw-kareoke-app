// Vocal removal with an MDX-Net model (from Ultimate Vocal Remover, run with ONNX Runtime).
// Same processing as UVR: the song is cut into overlapping chunks, each chunk is turned into a
// spectrogram (STFT, Hann window), the model predicts the instrumental's spectrogram, and that is
// turned back into sound (inverse STFT) and joined up. 44.1 kHz stereo in, instrumental out.

/* ---------- FFT for sizes 2^a * 3^b * 5^c (MDX uses 5120 and 6144) ---------- */
function makeFFT(n) {
  const factors = []; let m = n;
  for (const p of [4, 2, 3, 5]) while (m % p === 0) { factors.push(p); m /= p; }
  if (m !== 1) throw new Error('FFT size ' + n + ' not supported');
  const cos = new Float64Array(n), sin = new Float64Array(n);
  for (let i = 0; i < n; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n); }
  // digit-reversal permutation for the mixed radix
  const perm = new Int32Array(n);
  for (let i = 0; i < n; i++) { let x = i, r = 0, w = n; for (const p of factors) { w /= p; r += (x % p) * w; x = Math.floor(x / p); } perm[i] = r; }
  const tr = new Float64Array(n), ti = new Float64Array(n);
  /** In-place forward FFT (inverse = conjugate trick by caller). */
  return function fft(re, im) {
    for (let i = 0; i < n; i++) { tr[perm[i]] = re[i]; ti[perm[i]] = im[i]; }
    let span = 1;
    for (let f = factors.length - 1; f >= 0; f--) {
      const p = factors[f], step = span * p, tw = n / step;
      for (let s = 0; s < n; s += step) {
        for (let k = 0; k < span; k++) {
          if (p === 2) {
            const a = s + k, b = a + span, wi = k * tw;
            const xr = tr[b] * cos[wi] - ti[b] * sin[wi], xi = tr[b] * sin[wi] + ti[b] * cos[wi];
            tr[b] = tr[a] - xr; ti[b] = ti[a] - xi; tr[a] += xr; ti[a] += xi;
          } else {
            // generic small DFT of size p on the twiddled inputs
            const ir = new Array(p), ii = new Array(p);
            for (let q = 0; q < p; q++) { const idx = s + k + q * span, wi = (q * k * tw) % n;
              ir[q] = tr[idx] * cos[wi] - ti[idx] * sin[wi]; ii[q] = tr[idx] * sin[wi] + ti[idx] * cos[wi]; }
            for (let q = 0; q < p; q++) { let sr = 0, si = 0;
              for (let j = 0; j < p; j++) { const wi = ((q * j) % p) * (n / p); sr += ir[j] * cos[wi] - ii[j] * sin[wi]; si += ir[j] * sin[wi] + ii[j] * cos[wi]; }
              const idx = s + k + q * span; tr[idx] = sr; ti[idx] = si; }
          }
        }
      }
      span = step;
    }
    re.set(tr); im.set(ti);
  };
}

/* ---------- the MDX separator ---------- */
// memory pool and pre-planned buffers off: same speed, ~250 MB less at the peak (he has 8 GB)
const MODEL_OPTS = { executionMode: 'sequential', graphOptimizationLevel: 'all', enableCpuMemArena: false, enableMemPattern: false };
/**
 * @param ort        onnxruntime-node
 * @param modelPath  .onnx file
 * @param cfg        { nFft, dimF, dimT (2^x), compensate, primary: 'Instrumental'|'Vocals' }
 * @param L, R       Float32Array at 44.1 kHz
 * @param onProgress 0..1
 * @param isCancelled () => boolean
 * @returns { L, R } instrumental
 */
async function separate(ort, modelPath, cfg, L, R, onProgress, isCancelled, shared) {
  const nFft = cfg.nFft, hop = 1024, dimF = cfg.dimF, dimT = cfg.dimT, nBins = nFft / 2 + 1;
  const chunk = hop * (dimT - 1), trim = nFft / 2, gen = chunk - 2 * trim;
  const n = L.length, pad = gen - (n % gen), total = trim + n + pad + trim;
  const mixL = new Float32Array(total), mixR = new Float32Array(total);
  mixL.set(L, trim); mixR.set(R, trim);
  const outL = new Float32Array(n + pad), outR = new Float32Array(n + pad);

  const opts = MODEL_OPTS;
  const session = shared || await ort.InferenceSession.create(modelPath, opts);   // a session can be shared between passes
  const inName = session.inputNames[0], outName = session.outputNames[0];

  const fft = makeFFT(nFft);
  const win = new Float64Array(nFft); for (let i = 0; i < nFft; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / nFft);   // periodic Hann (as torch)
  const re = new Float64Array(nFft), im = new Float64Array(nFft);
  const spec = new Float32Array(4 * dimF * dimT);   // [1, 4, dimF, dimT]: L.re, L.im, R.re, R.im
  const plane = dimF * dimT;
  const inT = new ort.Tensor('float32', spec, [1, 4, dimF, dimT]);
  // window-sum for the inverse STFT (center=True overlap-add normalisation)
  const olaLen = chunk + nFft, wsum = new Float64Array(olaLen);
  for (let t = 0; t < dimT; t++) for (let i = 0; i < nFft; i++) wsum[t * hop + i] += win[i] * win[i];
  const ola = [new Float64Array(olaLen), new Float64Array(olaLen)];

  const steps = Math.ceil((n + pad) / gen);
  for (let s = 0, pos = 0; pos < n + pad; s++, pos += gen) {
    if (isCancelled && isCancelled()) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    // STFT of each channel, center=True: reflect-pad by nFft/2 at both ends of the chunk
    for (let c = 0; c < 2; c++) {
      const src = c ? mixR : mixL;
      const at = i => { // chunk sample i (may be outside 0..chunk-1 -> reflect)
        if (i < 0) i = -i; else if (i >= chunk) i = 2 * (chunk - 1) - i;
        const k = pos + i; return k < total ? src[k] : 0; };
      for (let t = 0; t < dimT; t++) {
        const start = t * hop - nFft / 2;
        for (let i = 0; i < nFft; i++) { re[i] = at(start + i) * win[i]; im[i] = 0; }
        fft(re, im);
        for (let f = 0; f < dimF; f++) { spec[(c * 2) * plane + f * dimT + t] = re[f]; spec[(c * 2 + 1) * plane + f * dimT + t] = im[f]; }
      }
    }
    const res = await session.run({ [inName]: inT });
    const y = res[outName].data;
    // inverse STFT per channel (bins above dimF are zero, like UVR)
    for (let c = 0; c < 2; c++) {
      const o = ola[c]; o.fill(0);
      for (let t = 0; t < dimT; t++) {
        re.fill(0); im.fill(0);
        for (let f = 0; f < dimF; f++) { re[f] = y[(c * 2) * plane + f * dimT + t]; im[f] = y[(c * 2 + 1) * plane + f * dimT + t]; }
        for (let f = 1; f < nBins - 1; f++) { re[nFft - f] = re[f]; im[nFft - f] = -im[f]; }   // Hermitian
        for (let i = 0; i < nFft; i++) im[i] = -im[i]; fft(re, im);                          // inverse via conjugate
        for (let i = 0; i < nFft; i++) o[t * hop + i] += (re[i] / nFft) * win[i];
      }
      const dst = c ? outR : outL, k = cfg.compensate;
      for (let i = trim; i < chunk - trim; i++) { const j = i + nFft / 2, w = wsum[j]; dst[pos + i - trim] = w > 1e-8 ? (o[j] / w) * k : 0; }
    }
    onProgress && onProgress((s + 1) / steps);
  }
  if (!shared) await session.release();   // free the model's memory straight away
  const instL = outL.subarray(0, n), instR = outR.subarray(0, n);
  if (cfg.primary === 'Vocals') { const a = new Float32Array(n), b = new Float32Array(n); for (let i = 0; i < n; i++) { a[i] = L[i] - instL[i]; b[i] = R[i] - instR[i]; } return { L: a, R: b }; }
  return { L: Float32Array.from(instL), R: Float32Array.from(instR) };
}

/** Load a model once to use for several passes (release it when done). */
const openModel = (ort, modelPath) => ort.InferenceSession.create(modelPath, MODEL_OPTS);
module.exports = { separate, makeFFT, openModel };
