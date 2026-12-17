// Copies the recording mix out to the page in small blocks.
// Input 0: the mix (mic + music, after the limiter) - this is what gets saved.
// Input 1: the song by itself, input 2: the mic by itself - only measured (loudest sample in the block),
// so the page can trim silence by the music and tell whether any voice was recorded.
const peak = ch => { let p = 0; if (ch) for (let i = 0; i < ch.length; i++) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > p) p = v; } return p; };
const peakOf = inp => inp && inp.length ? Math.max(peak(inp[0]), peak(inp[1])) : 0;
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.port.onmessage = e => { this.on = e.data === 'start'; }; }
  process(inputs) {
    const inp = inputs[0];
    if (this.on && inp && inp.length) {
      const l = inp[0].slice(0), r = (inp[1] || inp[0]).slice(0);
      this.port.postMessage([l, r, peakOf(inputs[1]), peakOf(inputs[2])], [l.buffer, r.buffer]);
    }
    return true;
  }
}
registerProcessor('capture', Capture);

// Sync probe: sends the mic (input 0) and the song before any delay (input 1) as mono, at 1/3 the
// rate (about 16 kHz, plenty for drum hits), so the page can measure how late the speakers reach the mic.
class Probe extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.n = 0; this.a = new Float32Array(2048); this.b = new Float32Array(2048);
    this.acc = [0, 0, 0]; this.port.onmessage = e => { this.on = e.data === 'on'; this.n = 0; this.k = 0; }; this.k = 0; }
  process(inputs) {
    if (!this.on) return true;
    const m = inputs[0], s = inputs[1]; if (!m || !m.length) return true;
    const m0 = m[0], m1 = m[1] || m0, s0 = s && s[0], s1 = s && (s[1] || s[0]);
    for (let i = 0; i < m0.length; i++) {
      this.acc[0] += m0[i] + m1[i]; this.acc[1] += s0 ? s0[i] + s1[i] : 0;
      if (++this.k === 3) { this.a[this.n] = this.acc[0] / 6; this.b[this.n] = this.acc[1] / 6; this.acc[0] = this.acc[1] = 0; this.k = 0;
        if (++this.n === this.a.length) { this.port.postMessage([this.a, this.b], [this.a.buffer, this.b.buffer]); this.a = new Float32Array(2048); this.b = new Float32Array(2048); this.n = 0; } }
    }
    return true;
  }
}
registerProcessor('probe', Probe);
