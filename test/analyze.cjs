// node test/analyze.cjs  - key, tempo and lyric-timing detection on music with known answers.
const A=require('../analyze.js'); const fs=require('fs');
const sr=44100;
function song(chords, bpm, secs){ const n=sr*secs, L=new Float32Array(n); let seed=3; const rnd=()=>((seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff)*2-1;
  const bar=60/bpm*4;
  for(let i=0;i<n;i++){ const t=i/sr, ch=chords[Math.floor(t/bar)%chords.length]; let v=0;
    for(const m of ch){ const f=440*Math.pow(2,(m-69)/12); v+=0.08*(Math.sin(2*Math.PI*f*t)+0.4*Math.sin(4*Math.PI*f*t)+0.2*Math.sin(6*Math.PI*f*t)); }
    v+=0.15*Math.sin(2*Math.PI*440*Math.pow(2,(ch[0]-12-69)/12)*t); L[i]=v; }
  const beat=60/bpm; for(let b=0;b*beat<secs;b++){ const s=Math.floor(b*beat*sr); for(let i=0;i<sr*0.12&&s+i<n;i++){ const e=Math.exp(-i/(sr*0.02)); L[s+i]+= b%2 ? 0.4*rnd()*e : 0.5*Math.sin(2*Math.PI*60*i/sr)*e; } }
  return [L, L]; }
const C=[60,64,67],F=[65,69,72],G=[67,71,74],Dm=[62,65,69],E=[64,68,71],Am=[57,60,64],D=[62,66,69],Eb=[63,67,70],Ab=[68,72,75],Bb=[70,74,77],Cm=[60,63,67];
for (const [name,ch,bpm] of [['C major',[C,F,G,C],120],['G major',[G,C,D,G],96],['A minor',[Am,Dm,E,Am],132],['Eb major',[Eb,Ab,Bb,Eb],84]]) {
  const [L,R]=song(ch,bpm,40); const k=A.detectKey(L,R), t=A.detectTempo(L,R);
  console.log((k.name===name.replace(' major','')?'PASS':'FAIL')+' key '+name+' -> '+k.name+' (conf '+k.confidence+')   '+(Math.abs(t-bpm)<=2?'PASS':'FAIL')+' tempo '+bpm+' -> '+t);
}
// lyric offset from the test song's real voice
const voice=new Float32Array(require('fs').readFileSync(__dirname+'/fixtures-made/voice.f32').buffer.slice(0));
const env=new Float32Array(Math.floor(voice.length/2205)); for(let f=0;f<env.length;f++){ let e=0; for(let i=f*2205;i<(f+1)*2205;i++) e+=voice[i]*voice[i]; env[f]=Math.sqrt(e/2205); }
const lines=[]; let on=false, quiet=0; for(let f=0;f<env.length;f++){ if(env[f]>0.02){ if(!on && (lines.length===0 || f/20-lines[lines.length-1].t>1.2)) lines.push({t:f/20}); on=true; quiet=0; } else if(++quiet>6) on=false; }
for (const shift of [0, 2.5, -4, 8.3]) { const r=A.lyricOffset(lines.map(l=>({t:l.t+shift})), env); console.log((Math.abs(r.offset+shift)<=0.15?'PASS':'FAIL')+' lyrics '+shift+' s off -> fix '+r.offset+' (sure '+r.sure+')'); }
console.log('lines found in the test voice:', lines.length);
