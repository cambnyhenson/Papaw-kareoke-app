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
