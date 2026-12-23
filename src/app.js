

const $ = id => document.getElementById(id);
// Catch errors from the very start (the Report button shows them; see PROBLEM REPORTS below).
const earlyErrors=[];
function noteError(msg){
  earlyErrors.push(msg); try{ window.api.log('error', msg); }catch(e){}
  const b=$('btnReport'); if(b){ b.classList.add('alert'); b.textContent='⚠ Report a Problem ('+earlyErrors.length+')'; }
}
window.addEventListener('error', e=>noteError('page error: '+(e.error&&e.error.stack||e.message)+' @ '+e.filename+':'+e.lineno));
window.addEventListener('unhandledrejection', e=>noteError('page error (promise): '+(e.reason&&e.reason.stack||e.reason)));
// A file dropped on the window must never replace the app.
for(const ev of ['dragover','drop']) document.addEventListener(ev, e=>e.preventDefault());
const fmt = s => { s = Math.max(0, s|0); return (s/60|0) + ':' + String(s%60).padStart(2,'0'); };
let msgTimer;
function toast(t, ms=4000){ try{ window.api.log('ui', t); }catch(e){} const m=$('msg'); m.textContent=t; m.style.display='block'; clearTimeout(msgTimer); msgTimer=setTimeout(()=>m.style.display='none', ms); }
function busy(on, text='Loading…'){ $('busy').textContent=text; $('busy').style.display=on?'flex':'none'; }

/* ================= AUDIO ENGINE =================
   Plays through the normal Windows sound path (shared mode). Windows converts
   to whatever sample rate the mixer runs at, so 44.1k vs 48k never matters. */
class Engine {
  constructor(){ this.ctx=null; this.pre=null; this.gain=null; this.buffer=null; this.semis=0; this.tempo=1; this.level=1; this.playing=false;
    this.offset=0; this.node=null; this.shifter=null; this.gen=0; this.onended=null; this.volume=1; }
  ensure(){
    if(!this.ctx){
      this.ctx = new AudioContext({latencyHint:'playback'});
      // pre: the song itself (after key change). It goes to the speakers through the volume, and
      // separately into the recording mix, so the volume slider never changes the recording.
      this.pre = this.ctx.createGain(); this.pre.gain.value=this.level; this.gain = this.ctx.createGain(); this.gain.gain.value=this.volume;
      this.pre.connect(this.gain); this.gain.connect(this.ctx.destination);
      applyOutput();
    }
    if(this.ctx.state==='suspended') this.ctx.resume();
    return this.ctx;
  }
  setVolume(v){ this.volume=v; if(this.gain) this.gain.gain.value=v; }
  setLevel(g){ this.level=g; if(this.pre) this.pre.gain.value=g; }   // song leveling: before the room/recording split, so both get it
  load(buffer){ this.stopNodes(); this.buffer=buffer; this.offset=0; this.playing=false; }
  unload(){ this.stopNodes(); this.buffer=null; this.offset=0; this.playing=false; }
  get duration(){ return this.buffer ? this.buffer.duration : 0; }
  position(){
    if(!this.buffer) return 0;
    if(!this.playing) return this.offset;
    const now=this.ctx.currentTime;
    if(this.node) return Math.min(this.duration, this.offset + (now - this.startedAt));
    if(this.shifter){ const s=this.sh; return Math.max(0, Math.min(this.duration, s.pos + ((now - s.at) - s.lat)*this.tempo)); }
    return this.offset;
  }
  play(){ if(!this.buffer||this.playing) return; this.ensure(); if(this.offset>=this.duration-0.05) this.offset=0;
    this.startNodes(this.offset); this.playing=true; }
  pause(){ if(!this.playing) return; this.offset=this.position(); this.stopNodes(); this.playing=false; }
  seek(t){ t=Math.max(0,Math.min(this.duration-0.05,t)); const was=this.playing; if(was) this.stopNodes();
    this.offset=t; if(was) this.startNodes(t); }
  setKey(s){ const pos=this.position(); this.semis=s; if(this.playing){ this.stopNodes(); this.offset=pos; this.startNodes(pos); } }
  setTempo(t){ const pos=this.position(); this.tempo=t; if(this.playing){ this.stopNodes(); this.offset=pos; this.startNodes(pos); } }
  finish(gen){ if(gen!==this.gen || !this.playing) return; this.stopNodes(); this.playing=false; this.offset=this.duration; this.onended && this.onended(); }
  startNodes(off){
    const ctx=this.ctx, gen=++this.gen;
    if(this.semis===0 && this.tempo===1){
      // untouched original audio when no key or speed change
      const n=ctx.createBufferSource(); n.buffer=this.buffer; n.connect(this.pre);
      n.onended=()=>this.finish(gen);
      this.startedAt=ctx.currentTime; n.start(0, off); this.node=n;
    } else {
      let done=false;
      const sh=new PitchShifter(ctx, this.buffer, 4096, ()=>{ if(done) return; done=true; setTimeout(()=>this.finish(gen),0); });
      sh.pitchSemitones=this.semis; sh.tempo=this.tempo;
      sh.percentagePlayed = off/this.duration;
      const lat = 4096/ctx.sampleRate;
      this.sh={pos:off, at:ctx.currentTime+lat, lat:0};
      sh.on('play', d=>{ if(gen===this.gen) this.sh={pos:d.timePlayed, at:ctx.currentTime, lat}; });
      sh.connect(this.pre); this.shifter=sh;
    }
  }
  stopNodes(){
    this.gen++;
    if(this.node){ this.node.onended=null; try{this.node.stop();}catch(e){} this.node.disconnect(); this.node=null; }
    if(this.shifter){ try{ this.shifter.node.onaudioprocess=null; this.shifter.disconnect(); }catch(e){} this.shifter=null; }
  }
}
const engine = new Engine();
document.addEventListener('pointerdown', ()=>engine.ensure(), {capture:true});

/* Song leveling ("Even out song volumes"): every song is measured when it loads and brought to about the
   same loudness, so the room volume and the Rec Mix faders don't need touching between songs.
   Loudness = average power of the parts that aren't silent. Never boosted past its own peaks (no clipping). */
const NORM={ target:0.16 /* about -16 dB average */, maxBoost:2.8 /* +9 dB */, minCut:0.25 /* -12 dB */, ceiling:0.98 };
function songLevel(buf){
  const L=buf.getChannelData(0), R=buf.numberOfChannels>1?buf.getChannelData(1):L, block=Math.max(1,Math.round(buf.sampleRate*0.4));
  let sum=0, n=0, peak=0;
  for(let o=0;o<L.length;o+=block){ const end=Math.min(L.length,o+block); let e=0;
    for(let i=o;i<end;i++){ const a=L[i], b=R[i]; e+=a*a+b*b; const m=a<0?-a:a, k=b<0?-b:b; if(m>peak) peak=m; if(k>peak) peak=k; }
    e/=2*(end-o); if(e>1e-5){ sum+=e; n++; } }
  if(!n || !peak) return {gain:1, rms:0};
  const rms=Math.sqrt(sum/n);
  let g=Math.max(NORM.minCut, Math.min(NORM.maxBoost, NORM.target/rms));
  if(g>1) g=Math.max(1, Math.min(g, NORM.ceiling/peak));
  return {gain:g, rms};
}
let normOn = localStorage.getItem('kp.norm')!=='0';   // on unless turned off
const dB = g => (g>=1?'+':'')+(20*Math.log10(g)).toFixed(1)+' dB';

/* ================= CDG (CD+G lyrics) DECODER ================= */
class CDG {
  constructor(){ this.canvas=document.createElement('canvas'); this.canvas.width=300; this.canvas.height=216;
    this.c2=this.canvas.getContext('2d'); this.img=this.c2.createImageData(300,216); this.load(null); }
  load(bytes){ this.data=bytes; this.reset(); }
  reset(){ this.pix=new Uint8Array(300*216); this.pal=new Array(16).fill(0).map(()=>[0,0,0]);
    this.pos=0; this.hOff=0; this.vOff=0; this.dirty=true; }
  update(t){
    if(!this.data) return;
    const total=(this.data.length/24)|0, target=Math.max(0,Math.min(total, Math.floor(t*300)));
    if(target<this.pos) this.reset();
    while(this.pos<target){ this.packet(this.pos*24); this.pos++; }
    if(this.dirty) this.render();
  }
  packet(o){
    const d=this.data; if((d[o]&0x3F)!==9) return;
    const ins=d[o+1]&0x3F, p=o+4;
    switch(ins){
      case 1: this.pix.fill(d[p]&15); this.dirty=true; break;                       // memory preset
      case 2: { const c=d[p]&15; for(let y=0;y<216;y++) for(let x=0;x<300;x++)       // border preset
                  if(x<6||x>=294||y<12||y>=204) this.pix[y*300+x]=c; this.dirty=true; break; }
      case 6: this.tile(p,false); break;
      case 38: this.tile(p,true); break;
      case 20: this.scroll(p,false); break;
      case 24: this.scroll(p,true); break;
      case 30: case 31: { const base=ins===30?0:8;                                   // colour table
        for(let i=0;i<8;i++){ const hi=d[p+2*i], lo=d[p+2*i+1];
          this.pal[base+i]=[((hi&0x3C)>>2)*17, (((hi&3)<<2)|((lo&0x30)>>4))*17, (lo&15)*17]; }
        this.dirty=true; break; }
    }
  }
  tile(p,xor){
    const d=this.data, c0=d[p]&15, c1=d[p+1]&15, row=d[p+2]&0x1F, col=d[p+3]&0x3F;
    const x0=col*6, y0=row*12; if(x0+6>300||y0+12>216) return;
    for(let i=0;i<12;i++){ const bits=d[p+4+i]&0x3F;
      for(let j=0;j<6;j++){ const c=(bits>>(5-j))&1 ? c1 : c0, k=(y0+i)*300+x0+j;
        this.pix[k] = xor ? (this.pix[k]^c) : c; } }
    this.dirty=true;
  }
  scroll(p,copy){
    const d=this.data, color=d[p]&15, hs=d[p+1]&0x3F, vs=d[p+2]&0x3F;
    const hc=(hs&0x30)>>4, vc=(vs&0x30)>>4;
    this.hOff=Math.min(hs&7,5); this.vOff=Math.min(vs&15,11);
    const dx = hc===1?6 : hc===2?-6 : 0, dy = vc===1?12 : vc===2?-12 : 0;
    if(dx||dy){ const o=this.pix, n=new Uint8Array(300*216);
      for(let y=0;y<216;y++) for(let x=0;x<300;x++){
        let sx=x-dx, sy=y-dy;
        if(copy){ sx=(sx+300)%300; sy=(sy+216)%216; n[y*300+x]=o[sy*300+sx]; }
        else n[y*300+x] = (sx<0||sx>=300||sy<0||sy>=216) ? color : o[sy*300+sx]; }
      this.pix=n; }
    this.dirty=true;
  }
  render(){
    const a=this.img.data, pal=this.pal, pix=this.pix, ho=this.hOff, vo=this.vOff;
    for(let y=0;y<216;y++) for(let x=0;x<300;x++){
      let k;
      if(x<6||x>=294||y<12||y>=204) k=pix[y*300+x];
      else k=pix[Math.min(215,y+vo)*300+Math.min(299,x+ho)];
      const c=pal[k], i=(y*300+x)*4; a[i]=c[0]; a[i+1]=c[1]; a[i+2]=c[2]; a[i+3]=255; }
    this.c2.putImageData(this.img,0,0); this.dirty=false; this.version=(this.version||0)+1;
  }
}
const cdg = new CDG();

/* ================= ZIP READER (MP3+G zips) ================= */
async function readZip(bytes){
  const dv=new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n=bytes.byteLength;
  let eocd=-1; for(let i=n-22;i>=Math.max(0,n-65557);i--) if(dv.getUint32(i,true)===0x06054b50){ eocd=i; break; }
  if(eocd<0) throw new Error('Not a valid zip file');
  const cdOff=dv.getUint32(eocd+16,true), cdEnd=cdOff+dv.getUint32(eocd+12,true);
  const entries=[]; let p=cdOff;
  while(p+46<=cdEnd && dv.getUint32(p,true)===0x02014b50){
    const method=dv.getUint16(p+10,true), comp=dv.getUint32(p+20,true), size=dv.getUint32(p+24,true),
      nl=dv.getUint16(p+28,true), el=dv.getUint16(p+30,true), cl=dv.getUint16(p+32,true), lo=dv.getUint32(p+42,true);
    const name=new TextDecoder().decode(bytes.subarray(p+46, p+46+nl));
    entries.push({name, method, comp, size, lo}); p+=46+nl+el+cl;
  }
  async function extract(e){
    const start=e.lo+30+dv.getUint16(e.lo+26,true)+dv.getUint16(e.lo+28,true);
    const raw=bytes.slice(start, start+e.comp);
    if(e.method===0) return raw;
    if(e.method===8) return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    if(e.method===9) return window.inflateRaw(raw, new Uint8Array(e.size), true);   // Deflate64 (older karaoke zips)
    const kinds={12:'BZIP2',14:'LZMA',93:'Zstandard',95:'XZ',98:'PPMd',99:'password-protected (AES)'};
    throw new Error('This zip uses '+(kinds[e.method]||'compression type '+e.method)+', which isn’t supported yet');
  }
  const find = ext => entries.find(e=>e.name.toLowerCase().endsWith(ext) && !e.name.includes('__MACOSX'));
  return { find, extract };
}

/* ================= LIBRARY =================
   The app keeps a saved index of every song folder (in the main process), so it opens
   instantly, then rescans connected folders in the background. Songs stay where they are. */
const AUDIO=['mp3','m4a','wav','ogg','flac','wma'], VIDEO=['mp4','m4v','webm','mkv','mov'];
let library=new Map();   // key ("folderId|relative/path") -> song
let libList=[];
let folders=[];          // [{id,name,label,path,online,count}]
let rawFiles={};         // folderId -> [relative paths]
const ext = n => { const i=n.lastIndexOf('.'); return i<0?'':n.slice(i+1).toLowerCase(); };
const stripExt = n => { const i=n.lastIndexOf('.'); return i<0?n:n.slice(0,i); };
const readFile = key => window.api.read(key);
let nameOrder = localStorage.getItem('kp.nameOrder') || 'at';   // 'at' = Artist - Title, 'ta' = Title - Artist
let sortBy = localStorage.getItem('kp.sort') || 'artist';
const collator = new Intl.Collator(undefined,{sensitivity:'base',numeric:true});

/* "SC8123-05 - Patsy Cline - Crazy" -> {code:'SC8123-05', artist:'Patsy Cline', title:'Crazy'} */
const CODE_RE=/^[\[(]?([a-z]{1,8}[- ]?\d{2,}[a-z0-9]*(?:[-_. ]\d{1,3}[a-z]?)?)[\])]?\s*(?:[-_.]\s*)?/i;
function parseName(base){
  let s=base.replace(/_/g,' ').replace(/\s+/g,' ').trim(), code='';
  const m=s.match(CODE_RE);
  // only treat the start as a disc code if "Artist - Title" is still left after it (so "Matchbox 20 - Push" stays intact)
  if(m){ const rest=s.slice(m[0].length).trim(); if(rest.includes(' - ')){ code=m[1]; s=rest; } }
  const parts=s.split(/\s+-\s+/).map(x=>x.replace(/^-+\s*|\s*-+$/g,'').trim()).filter(Boolean);
  if(parts.length<2) return {code, artist:'', title:s};
  return nameOrder==='ta' ? {code, title:parts[0], artist:parts.slice(1).join(' - ')}
                          : {code, artist:parts[0], title:parts.slice(1).join(' - ')};
}
const displayName = s => s.artist ? s.artist+' - '+s.title : s.title;

let pathIndex=new Map();  // lower-case full path on disk -> library key
let songKeyIndex=new Map();
let vocab=null;              // every word in the library, for close-spelling search
let dupCache=null;           // Duplicates groups, rebuilt only when the library changes  // songKey (path without drive letter) -> library key
/* Favorites, hidden copies, Recent and remembered key/speed are kept by the path without the drive letter,
   because Windows can give a USB drive a different letter next time. */
const songKey = full => String(full||'').toLowerCase().replace(/^[a-z]:/,'');
let sppNames=null;        // Show Presenter's artist/title per full path, after an import
function buildLibrary(){
  library=new Map(); pathIndex=new Map(); songKeyIndex=new Map(); dupCache=null; vocab=null;
  for(const f of folders){
    const sep=(f.path||'').includes('\\')?'\\':'/', base=(f.path||'').replace(/[\\/]+$/,'');
    const groups=new Map();
    for(const rel of rawFiles[f.id]||[]){
      const e=ext(rel), base=stripExt(rel).toLowerCase(), key=f.id+'|'+rel;
      let g=groups.get(base); if(!g){ g={}; groups.set(base,g); }
      if(e==='zip') g.zip=key; else if(e==='cdg') g.cdg=key; else if(e==='lrc') g.lrc=key; else if(AUDIO.includes(e)) g.audio=key; else if(VIDEO.includes(e)) g.video=key;
    }
    const add=(key,type,parts)=>{
      const rel=key.slice(key.indexOf('|')+1), file=stripExt(rel.split('/').pop());
      const full=(base+sep+rel.split('/').join(sep)).toLowerCase(); pathIndex.set(full,key); songKeyIndex.set(songKey(full),key);
      let p=parseName(file); const ov=sppNames&&sppNames[full];
      if(ov && ov[1]) p={code:ov[2]||p.code, artist:ov[0], title:ov[1]};   // Show Presenter knew this song's artist/title
      const folder=f.name+(rel.includes('/')?' › '+rel.split('/').slice(0,-1).join(' › '):'');
      library.set(key,{path:key,full,k:songKey(full),type,...parts,...p,name:displayName(p),folder,online:f.online,
        search:searchText(p.artist+' '+p.title+' '+p.code+' '+rel)});
    };
    for(const g of groups.values()){
      if(g.zip) add(g.zip,'zip',{zip:g.zip});
      if(g.audio && g.cdg) add(g.audio,'mp3g',{audio:g.audio,cdg:g.cdg});
      else if(g.audio && g.lrc) add(g.audio,'lrc',{audio:g.audio,lrc:g.lrc});   // made karaoke: music + timed lyrics
      else if(g.audio && !g.zip && !(g.video && /\.m4a$/i.test(g.audio))) add(g.audio,'audio',{audio:g.audio});
      const own = g.audio && !g.cdg && /\.m4a$/i.test(g.audio);   // video + its own .m4a sound file (YouTube songs)
      if(g.video) add(g.video,'video', own ? {video:g.video, audio:g.audio} : {video:g.video});
    }
  }
  fixSwappedNames();
  sortLibrary();
  updateLibStatus(); doSearch(); renderPlaylist();
}
/* Some files (and some of Show Presenter's names) have artist and title the wrong way round, e.g.
   artist "Don't Take Her She's All I Got", title "Paycheck, Johnny". If the "title" is used as an artist
   by several other songs and the "artist" isn't, swap them back. */
function fixSwappedNames(){
  // Artist names repeat across many songs; song titles mostly don't.
  const asArtist=new Map(), any=new Map(), norm=s=>s.toLowerCase().replace(/\s+/g,' ').replace(/-vocals?$/,'').trim();
  const inc=(m,k)=>m.set(k,(m.get(k)||0)+1);
  for(const s of library.values()){ if(s.artist){ inc(asArtist,norm(s.artist)); inc(any,norm(s.artist)); } if(s.title) inc(any,norm(s.title)); }
  for(const s of library.values()){
    if(!s.artist||!s.title) continue;
    const t=norm(s.title), a=norm(s.artist);
    const at=asArtist.get(t)||0, aa=asArtist.get(a)||0;
    const titleIsArtist= at>=3 && at>3*aa && (any.get(t)||0) > 2*(any.get(a)||0);
    const plainSwap= at>=3 && aa<=1;
    if(titleIsArtist || plainSwap){
      [s.artist,s.title]=[s.title,s.artist]; s.name=displayName(s);
      s.search=searchText(s.artist+' '+s.title+' '+s.code+' '+s.path);
    }
  }
}
function sortLibrary(){
  const c=collator.compare;
  libList=[...library.values()].sort(sortBy==='title'
    ? (a,b)=>c(a.title,b.title)||c(a.artist,b.artist)
    : (a,b)=>c(a.artist||'￿',b.artist||'￿')||c(a.title,b.title));
  $('sortArtist').classList.toggle('active',sortBy==='artist'); $('sortTitle').classList.toggle('active',sortBy==='title');
}
$('sortArtist').onclick=()=>{ sortBy='artist'; localStorage.setItem('kp.sort',sortBy); sortLibrary(); doSearch(); };
$('sortTitle').onclick=()=>{ sortBy='title'; localStorage.setItem('kp.sort',sortBy); sortLibrary(); doSearch(); };

let scanNote='';
function updateLibStatus(){
  const off=folders.filter(f=>!f.online);
  let t=libList.length.toLocaleString()+(libList.length===1?' song':' songs');
  if(scanNote) t+=' · '+scanNote;
  $('status').textContent=t;
  $('offline').style.display=off.length?'':'none';
  $('offline').textContent=off.length ? '⚠ Not plugged in: '+off.map(f=>f.label||f.name).join(', ') : '';
}
window.api.onScanProgress((name,n)=>{ scanNote='checking '+name+'… '+n.toLocaleString()+' files'; updateLibStatus();
  if($('busy').style.display==='flex' && /^Reading songs/.test($('busy').textContent)) $('busy').textContent='Reading songs… '+n.toLocaleString()+' files found so far. The first time on a big drive takes a few minutes.'; });

async function loadIndex(){
  const r=await window.api.libGet(); folders=r.folders; rawFiles=r.files; buildLibrary(); renderFolders();
}
async function rescan(id, quietIfNoChange){
  scanNote='checking for new songs…'; updateLibStatus();
  try{
    const before=libList.length, {added,removed}=await window.api.libScan(id);
    if(added||removed) await loadIndex();   // rebuilding the list takes a couple of seconds on a big drive; skip it when nothing changed
    window.api.log('info','scan done: '+libList.length+' songs, +'+added+'/-'+removed+' files, folders: '+folders.map(f=>f.name+(f.online?'':' (offline)')).join(', '));
    const diff=libList.length-before;
    if(added||removed) toast(diff>0 ? 'Library updated: '+diff.toLocaleString()+' new songs' : diff<0 ? 'Library updated: '+(-diff).toLocaleString()+' songs no longer found' : 'Library updated',5000);
    else if(!quietIfNoChange) toast('Library is up to date',2500);
  }catch(e){ toast('Scan problem: '+e.message,6000); }
  scanNote=''; updateLibStatus();
}
// when a song drive gets plugged in later, notice it and bring its songs back
setInterval(async()=>{
  if(!folders.some(f=>!f.online)) return;
  let st; try{ st=await window.api.libStatus(); }catch(e){ return; }
  const back=st.filter(f=>f.online && !folders.find(x=>x.id===f.id&&x.online));
  if(back.length){ folders=st; toast('Song drive connected: '+back.map(f=>f.label||f.name).join(', '),4000); buildLibrary(); renderFolders(); rescan(null,true); }
}, 15000);

/* Song Folders window */
function renderFolders(){
  const box=$('folderList'); box.innerHTML='';
  if(!folders.length){ box.innerHTML='<div class="empty">No song folders yet. Click “+ Add Folder” and pick the karaoke drive (or a folder on it).</div>'; return; }
  for(const f of folders){
    const r=document.createElement('div'); r.className='row';
    r.innerHTML=`<span title="${f.online?'Connected':'Not plugged in'}">${f.online?'🟢':'⚪'}</span><div class="name"><div></div><div class="meta"></div></div><button class="btn-del">Remove</button>`;
    r.querySelector('.name div').textContent=f.name+(f.label&&f.label!==f.name?'  ('+f.label+')':'');
    r.querySelector('.meta').textContent=(f.online?f.path:'Not plugged in — last seen at '+f.path)+' · '+f.count.toLocaleString()+' files';
    r.querySelector('button').onclick=async()=>{ if(!confirm('Remove "'+f.name+'" from the library? (The song files are not deleted.)')) return;
      await window.api.libRemove(f.id); await loadIndex(); };
    box.appendChild(r);
  }
}
$('btnFolder').onclick=()=>{ renderFolders(); $('nameOrder').value=nameOrder; $('foldersModal').style.display='flex'; };
$('btnCloseFolders').onclick=()=>{ $('foldersModal').style.display='none'; };
$('btnAddFolder').onclick=async()=>{
  const dir=await window.api.pickFolder(); if(!dir) return;
  const id=await window.api.libAdd(dir);
  if(!id){ toast('That folder is already in the library.'); return; }
  await loadIndex(); busy(true,'Reading songs… The first time on a big drive takes a few minutes.');
  await rescan(id,true); busy(false);
};
$('btnRescan').onclick=()=>rescan(null,false);
$('nameOrder').onchange=e=>{ nameOrder=e.target.value; localStorage.setItem('kp.nameOrder',nameOrder); buildLibrary(); };

/* ================= SEARCH ================= */
const typeLabel={zip:'MP3+G',mp3g:'MP3+G',video:'Video',audio:'Audio only',lrc:'Made'};
/* Library views: All Songs, Favorites, Recently Sung, Duplicates. Favorites, hidden copies and the
   recently-sung list are kept by each song's full path on disk. */
const loadSet = k => { try{ return new Set(JSON.parse(localStorage.getItem(k)||'[]').map(songKey)); }catch(e){ return new Set(); } };
const favs=loadSet('kp.favs'), hidden=loadSet('kp.hidden');
const saveSet = (k,s) => { try{ localStorage.setItem(k, JSON.stringify([...s])); }catch(e){} };
let recent=[]; try{ recent=JSON.parse(localStorage.getItem('kp.recent')||'[]').map(r=>({k:songKey(r.k||r.full), t:r.t})); }catch(e){}
function noteSung(s){ if(!s) return; const k=songKey(s.full); recent=[{k,t:Date.now()}, ...recent.filter(r=>r.k!==k)].slice(0,200);
  try{ localStorage.setItem('kp.recent', JSON.stringify(recent)); }catch(e){} if(libMode==='recent') doSearch(); }
let libMode='all';
const songByKey = k => { const lk=songKeyIndex.get(k); return lk ? library.get(lk) : null; };
const dupKey = s => (s.artist+'|'+s.title).toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g,'').replace(/\b(karaoke|version|the)\b/g,'').replace(/[^a-z0-9|]/g,'');
function dupGroups(){
  if(dupCache) return dupCache;
  const g=new Map();
  for(const s of libList){ if(!s.title) continue; const k=dupKey(s); if(k.length<3) continue; (g.get(k)||g.set(k,[]).get(k)).push(s); }
  return dupCache=[...g.values()].filter(a=>a.length>1);
}
function updateHiddenCount(){ $('viewHidden').textContent='Hidden'+(hidden.size?' ('+hidden.size+')':''); }
function setLibMode(m){ libMode=m; for(const [id,v] of [['viewAll','all'],['viewFav','fav'],['viewRecent','recent'],['viewDup','dup'],['viewHidden','hidden']]) $(id).classList.toggle('active',m===v); doSearch(); }
$('viewAll').onclick=()=>setLibMode('all'); $('viewFav').onclick=()=>setLibMode('fav');
$('viewRecent').onclick=()=>setLibMode('recent'); $('viewDup').onclick=()=>setLibMode('dup'); $('viewHidden').onclick=()=>setLibMode('hidden'); updateHiddenCount();
const ago = t => { const d=(Date.now()-t)/86400000; return d<1 ? 'today' : d<2 ? 'yesterday' : Math.floor(d)+' days ago'; };
function songRow(s, extra){
  const k=s.k, r=document.createElement('div'); r.className='row'+(s.online?'':' missing')+(hidden.has(k)?' played':'');
  const fav=favs.has(k);
  r.innerHTML=`<button class="star${fav?' on':''}" title="${fav?'Take off Favorites':'Add to Favorites'}">${fav?'★':'☆'}</button><div class="name"><div class="t"></div><div class="folder"></div></div>${s.code?'<span class="tag code"></span>':''}<span class="tag">${typeLabel[s.type]}</span><button class="hide"></button><button class="pladd" title="Add to a saved playlist">📋+</button><button class="add">Add</button>`;
  r.querySelector('.t').textContent=s.title; r.title=s.name+'\n'+s.folder;
  r.querySelector('.folder').textContent=(s.artist||'')+(s.artist?'  ·  ':'')+s.folder+(extra&&extra.note?'  ·  '+extra.note:'');
  if(s.code) r.querySelector('.code').textContent=s.code;
  r.querySelector('button.star').onclick=()=>{ favs.has(k)?favs.delete(k):favs.add(k); saveSet('kp.favs',favs); doSearch(); };
  { const h=r.querySelector('button.hide'), isH=hidden.has(k);
    h.textContent=isH?'Show':'Hide'; h.className='hide '+(isH?'btn-add':'btn-del');
    h.title=isH?'Put this song back in the library':'Hide this song from the library (the file on the drive is not deleted)';
    h.onclick=()=>{ isH?hidden.delete(k):hidden.add(k); saveSet('kp.hidden',hidden); updateHiddenCount(); doSearch();
      if(!isH) toast('Hidden “'+s.name+'”. Find it again under Hidden.', 3500); }; }
  r.querySelector('button.add').onclick=()=>addToPlaylist(s);
  r.querySelector('button.pladd').onclick=()=>chooseSavedPlaylist(s);
  r.ondblclick=e=>{ if(e.target.tagName!=='BUTTON') addToPlaylist(s); };
  return r;
}
/* Search is spelling-tolerant: the same simplification is applied to the song names and to what's typed,
   so Eddie = Eddy, Johnnie = Johnny, Whiskey = Whisky, Don't = Dont, & = and, underscores = spaces.
   If nothing matches at all, words are also matched to close spellings (one letter off). */
function searchText(s){
  return ' '+String(s).toLowerCase().replace(/['’`]/g,'').replace(/[_]+/g,' ').replace(/\s&\s/g,' and ')
    .replace(/([a-z]{2,})(ie|ey)\b/g,'$1y')+' ';
}
function closeWords(w){
  if(w.length<4) return [];
  if(!vocab){ vocab=new Set(); for(const s of libList) for(const t of s.search.split(/[^a-z0-9]+/)) if(t.length>=3) vocab.add(t); }
  const max = w.length>=8 ? 2 : 1, out=[];
  for(const t of vocab){ if(Math.abs(t.length-w.length)>max || t===w) continue; if(editDist(w,t,max)<=max) out.push(t); if(out.length>=12) break; }
  return out;
}
function editDist(a,b,max){   // Levenshtein, gives up past max
  let prev=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){ const cur=[i]; let best=i;
    for(let j=1;j<=b.length;j++){ cur[j]=Math.min(prev[j]+1, cur[j-1]+1, prev[j-1]+(a[i-1]===b[j-1]?0:1)); if(cur[j]<best) best=cur[j]; }
    if(best>max) return max+1; prev=cur; }
  return prev[b.length];
}
function doSearch(){
  const typed=$('q').value;
  let words=searchText(typed).split(/\s+/).filter(Boolean);
  let match = s => words.every(w=>s.search.includes(w));
  let close=null;   // words swapped for close spellings, when nothing matched exactly
  if(words.length && libMode==='all' && libList.length && !libList.some(s=>!hidden.has(s.k) && match(s))){
    const alts=words.map(w=>[w, ...closeWords(w)]);
    if(alts.some(a=>a.length>1)){ close=alts; match = s => alts.every(a=>a.some(w=>s.search.includes(w))); }
  }
  const box=$('results');
  if(!libList.length){ $('count').textContent=''; return; }
  box.innerHTML=''; const frag=document.createDocumentFragment(); let n=0, shown=0;
  const empty={all:'No songs match that search', fav:'No favorites yet.<br>Click the ☆ next to a song to add it here.',
    recent:'No songs sung yet.<br>Songs show up here after they are played.', dup:'No duplicate songs found.',
    hidden:'No hidden songs.<br>Click Hide on a song to take it out of the library without deleting it.'};
  if(libMode==='dup'){
    for(const g of dupGroups()){ if(!g.some(match)) continue; n++; if(shown>=300) continue;
      const h=document.createElement('div'); h.className='grouphead'; h.textContent=g[0].name+'  —  '+g.length+' copies'; frag.appendChild(h);
      for(const s of g){ frag.appendChild(songRow(s,{dup:true})); shown++; } }
    $('count').textContent=n.toLocaleString()+(n===1?' song':' songs')+' with more than one copy. Hide the copies you don’t want; files are never deleted.';
  } else {
    const take = (s,note) => { if(!match(s)) return; n++; if(shown<300){ frag.appendChild(songRow(s, note&&{note})); shown++; } };
    if(libMode==='recent'){ for(const r of recent){ const s=songByKey(r.k); if(s) take(s,'sung '+ago(r.t)); } }
    else { const fav=libMode==='fav', hid=libMode==='hidden'; for(const s of libList){ if(fav ? favs.has(s.k) : hid ? hidden.has(s.k) : !hidden.has(s.k)) take(s); } }
    const what = libMode==='fav' ? (n===1?' favorite':' favorites') : libMode==='recent' ? ' recently sung' : libMode==='hidden' ? ' hidden (click Show to put one back)' : (n===1?' match':' matches');
    $('count').textContent = (close&&n ? 'No exact match for “'+typed.trim()+'”. Showing close spellings: ' : '') + n.toLocaleString()+what+(n>300?' — showing first 300, type more to narrow it down':'');
  }
  if(!n) box.innerHTML='<div class="empty">'+(words.length&&libMode!=='all'?'Nothing here matches that search':empty[libMode])+'</div>';
  else box.appendChild(frag);
}
let st; $('q').oninput=()=>{ clearTimeout(st); st=setTimeout(doSearch,150); };

/* ================= ADD FROM YOUTUBE =================
   Paste a link -> look it up -> confirm the name -> download into "<song drive>\YouTube Songs" -> in the library. */
const yt={ step:'url', url:'', out:null, busy:false };
function ytName(title){   // "Elvis Presley - How Great Thou Art (Karaoke Version) | KaraFun" -> "Elvis Presley - How Great Thou Art"
  let t=String(title||'').split(/\s+[|│｜]\s+/)[0];
  t=t.replace(/[(\[{][^)\]}]*\b(karaoke|instrumental|lyrics?|version|backing|hd|4k|official|minus ?one|no vocals?|sing ?along|kj|key)\b[^)\]}]*[)\]}]/gi,'');
  t=t.replace(/\b(karaoke version|karaoke|instrumental|with lyrics|lyrics|no vocals|backing track)\b/gi,'');
  return t.replace(/\s*[-–—:]\s*$/,'').replace(/^\s*[-–—:]\s*/,'').replace(/\s[-–—]\s/g,' - ').replace(/\s{2,}/g,' ').trim();
}
function ytFolders(){ return folders.filter(f=>f.online && f.path); }
function ytUI(status, pct){
  const s=yt.step;
  $('ytStatus').textContent=status||''; $('ytFill').style.width=(pct||0)+'%';
  $('ytUrl').disabled = s!=='url'; $('ytNameRow').style.display = s==='name'||s==='downloading'||s==='done' ? '' : 'none';
  const busyNow = s==='looking'||s==='downloading'||s==='making';
  $('ytName').disabled = s!=='name'; $('ytFolder').disabled = busyNow||s==='done';
  for(const r of document.querySelectorAll('input[name=ytMode]')) r.disabled = busyNow||s==='done'; $('ytModel').disabled = busyNow||s==='done';
  $('ytModelRow').style.display = ytMode()==='make' ? '' : 'none';
  $('ytGo').style.display = s==='done' ? 'none' : ''; $('ytGo').disabled = busyNow;
  $('ytGo').textContent = s==='url'||s==='looking' ? 'Look It Up' : ytMode()==='make' ? 'Make Karaoke' : 'Download';
  $('ytHide').style.display = s==='making' ? '' : 'none';
  $('ytAddTonight').style.display = s==='done' ? '' : 'none';
  $('ytCancel').textContent = busyNow ? 'Cancel' : 'Close';
}
function openYT(){
  if(yt.step==='making'){ $('ytModal').style.display='flex'; return; }   // still working on one: just show it
  const fs=ytFolders();
  if(!fs.length) return toast('Plug in the song drive first. YouTube songs are saved onto it.', 6000);
  const sel=$('ytFolder'); sel.innerHTML=''; const want=localStorage.getItem('kp.ytFolder');
  for(const f of fs){ const o=document.createElement('option'); o.value=f.id; o.textContent=(f.label||f.name)+' › YouTube Songs'; sel.appendChild(o); }
  if(fs.some(f=>f.id===want)) sel.value=want;
  $('ytRowFolder').style.display = fs.length>1 ? '' : 'none';
  Object.assign(yt,{step:'url', url:'', out:null}); $('ytUrl').value=''; $('ytName').value='';
  ytUI('');
  $('ytModal').style.display='flex'; $('ytUrl').focus();
}
$('btnYT').onclick=openYT;
$('ytFolder').onchange=e=>localStorage.setItem('kp.ytFolder', e.target.value);
window.api.onYtStatus(t=>{ if(yt.step==='looking') ytUI(t); });
window.api.onYtProgress(p=>{ if(yt.step==='downloading') ytUI('Downloading… '+Math.round(p)+'%', p); });
$('ytUrl').onkeydown=e=>{ if(e.key==='Enter') $('ytGo').click(); };
$('ytName').onkeydown=e=>{ if(e.key==='Enter') $('ytGo').click(); };
const ytMode=()=>document.querySelector('input[name=ytMode]:checked').value;
function splitName(n){ const i=n.indexOf(' - '); return i>0 ? {artist:n.slice(0,i).trim(), title:n.slice(i+3).trim()} : {artist:'', title:n.trim()}; }
async function decode44(bytes){   // MDX models work at 44.1 kHz
  const b=await new OfflineAudioContext(2,1,44100).decodeAudioData(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset+bytes.byteLength) : bytes);
  const L=b.getChannelData(0), R=b.numberOfChannels>1?b.getChannelData(1):L; return {L:Float32Array.from(L), R:Float32Array.from(R), secs:b.duration};
}
function encodeMp3(L,R){ return new Promise((res,rej)=>{ const w=new Worker('mp3-worker.js');
  w.onmessage=e=>{ w.terminate(); e.data&&e.data.error ? rej(new Error(e.data.error)) : res(e.data); };
  w.postMessage({type:'start', sampleRate:44100}); const step=44100*2;
  for(let o=0;o<L.length;o+=step){ const l=L.slice(o,o+step), r=R.slice(o,o+step); w.postMessage({type:'data', l, r},[l.buffer,r.buffer]); }
  w.postMessage({type:'stop'}); }); }
window.api.onMadeProgress(m=>{ if(yt.step!=='making') return;
  const map={download:[0,10,'Downloading the song…'], model:[10,15,'Getting the vocal remover ready (first time only, about 55 MB)…'], separate:[15,90,'Taking out the singer… this takes a few minutes']};
  const [a,b,label]=map[m.step]||[0,0,'']; const pct=a+(b-a)*m.p; ytUI(label+' '+Math.round(pct)+'%', pct); });
async function makeKaraoke(f, name){
  const ticket=yt.ticket=(yt.ticket||0)+1, alive=()=>ticket===yt.ticket;
  yt.step='making'; ytUI('Downloading the song…', 0);
  try{
    const file=await window.api.madeAudio(yt.url); if(!alive()) return;
    ytUI('Reading the song…', 10);
    let pcm=await decode44(await window.api.madeReadTemp(file)); if(!alive()) return;
    const secs=pcm.secs, sep=await window.api.madeSeparate(pcm.L.buffer, pcm.R.buffer, $('ytModel').value); pcm=null;   // let the original go before encoding
    if(!alive()) return;
    ytUI('Looking for the lyrics…', 90);
    const nm=splitName(name), ly=await window.api.madeLyrics(nm.artist, nm.title, secs).catch(()=>null);
    let body=ly&&ly.synced ? ly.synced : '', moved=0;
    if(body){ ytUI('Lining the words up with the singing…', 92); const al=await window.api.madeAlign(body, sep.env); body=al.lrc; moved=al.offset; }
    const head=`[ti:${nm.title}]\n[ar:${nm.artist}]\n[key:${sep.key||''}]\n[bpm:${sep.bpm||''}]\n[by:The Butcher Karaoke]\n`;
    const lrc=head+body;
    ytUI('Saving…', 94);
    const mp3=await encodeMp3(new Float32Array(sep.L), new Float32Array(sep.R)); if(!alive()) return;
    const out=await window.api.madeSave(f.id, name, mp3, lrc);
    await loadIndex();
    const s=library.get(pathIndex.get(out.toLowerCase()));
    yt.out=s||null; yt.step='done';
    const lyr = ly&&ly.synced ? 'with lyrics'+(moved?' (timing adjusted '+(moved>0?'+':'')+moved.toFixed(1)+' s to match this recording)':'') : 'but no timed lyrics were found for it (the title shows on the TV instead)';
    ytUI('✓ Made “'+name+'” '+lyr+'. Key of '+(sep.key||'?')+'. It’s in the library under Made Karaoke.', 100);
    if($('ytModal').style.display==='none') toast('Karaoke track ready: “'+name+'”', 6000);
  }catch(e){ if(!alive()) return; yt.step='name'; const m=errText(e); if(!/Cancelled/.test(m)) noteError('make karaoke: '+m); ytUI(/Cancelled/.test(m)?'Stopped.':'Couldn’t make it: '+m, 0); }
  finally{ window.api.madeDone().catch(()=>{}); }
}
$('ytGo').onclick=async()=>{
  if(yt.step==='url'){
    const url=$('ytUrl').value.trim(); if(!url) return ytUI('Paste a YouTube link in the box first.');
    yt.url=url; yt.step='looking'; ytUI('Looking up the video…'); const ticket=yt.ticket=(yt.ticket||0)+1;
    try{ const i=await window.api.ytInfo(url);
      if(ticket!==yt.ticket) return;   // cancelled while it was looking
      yt.step='name'; $('ytName').value=ytName(i.title);
      ytUI('Found: “'+i.title+'”'+(i.duration?' ('+fmt(i.duration)+')':'')+'. Check the name, then click '+(ytMode()==='make'?'Make Karaoke':'Download')+'.');
      $('ytName').focus(); $('ytName').select();
    }catch(e){ if(ticket!==yt.ticket) return; yt.step='url'; const m=errText(e); if(!/Cancelled/.test(m)) noteError('youtube lookup: '+m); ytUI(/Cancelled/.test(m)?'':'Couldn’t get that video: '+m); }
    return;
  }
  if(yt.step==='name'){
    const name=$('ytName').value.trim(); if(!name) return ytUI('Type a name for the song, like “Elvis Presley - How Great Thou Art”.');
    const f=ytFolders().find(x=>x.id===$('ytFolder').value) || ytFolders()[0];
    if(!f){ return ytUI('The song drive isn’t plugged in.'); }
    if(ytMode()==='make') return makeKaraoke(f, name);
    yt.step='downloading'; ytUI('Starting the download…', 0);
    try{
      const out=await window.api.ytDownload(yt.url, f.id, name);
      ytUI('Adding it to the library…', 100);
      await loadIndex();
      const s=library.get(pathIndex.get(out.toLowerCase()));
      yt.out=s||null; yt.step='done';
      ytUI(s ? '✓ “'+s.name+'” is in the library (in YouTube Songs).' : '✓ Downloaded. It will show up in the library in a moment.', 100);
    }catch(e){ yt.step='name'; const m=errText(e); if(!/Cancelled/.test(m)) noteError('youtube download: '+m); ytUI(/Cancelled/.test(m)?'Download cancelled.':'The download didn’t work: '+m, 0); }
  }
};
$('ytAddTonight').onclick=()=>{ if(yt.out) addToPlaylist(yt.out); $('ytModal').style.display='none'; };
$('ytCancel').onclick=()=>{
  if(yt.step==='looking'){ yt.ticket++; window.api.ytCancel(); yt.step='url'; ytUI(''); return; }   // also covers the first-time setup
  if(yt.step==='downloading'){ window.api.ytCancel(); return; }
  if(yt.step==='making'){ if(confirm('Stop making this karaoke track?')){ yt.ticket++; window.api.madeCancel(); yt.step='name'; ytUI('Stopped.'); } return; }
  $('ytModal').style.display='none'; };

/* ================= PLAYLIST (saved automatically) ================= */
let playlist=[]; try{ playlist=JSON.parse(localStorage.getItem('kp.playlist')||'[]'); }catch(e){}
let currentId=null;
const save=()=>{ try{ localStorage.setItem('kp.playlist', JSON.stringify(playlist)); }catch(e){} };
const uid=()=>Math.random().toString(36).slice(2,10);
/* Each song remembers the key and speed it was last sung in (by its full path on disk). */
let songPrefs={}; try{ for(const [k,v] of Object.entries(JSON.parse(localStorage.getItem('kp.songPrefs')||'{}'))) songPrefs[songKey(k)]=v; }catch(e){}
const prefOf = full => songPrefs[songKey(full)] || {};
function rememberSong(it){ const s=songOf(it), k=songKey(s?s.full:it.full); if(!k) return;
  const p={}; if(it.key) p.key=it.key; if(it.tempo && it.tempo!==100) p.tempo=it.tempo;
  if(Object.keys(p).length) songPrefs[k]=p; else delete songPrefs[k];
  try{ localStorage.setItem('kp.songPrefs', JSON.stringify(songPrefs)); }catch(e){} }
const tonightItem = (s, key=0) => { const p=prefOf(s.full); return {id:uid(), path:s.path, full:s.full, name:s.name, key:key||p.key||0, tempo:p.tempo||100, played:false}; };
function addToPlaylist(s, key=0){ playlist.push(tonightItem(s,key)); save(); renderPlaylist(); toast('Added: '+s.name,1500); }
const keyText = k => k===0 ? 'Original key' : (k>0?'+':'')+k;
function renderPlaylist(){
  const box=$('playlist'); box.innerHTML='';
  if(!playlist.length){ box.innerHTML='<div class="empty">Tonight’s Playlist is empty.<br>Search for a song on the left and click Add, or load a saved list from the Playlists tab.</div>'; return; }
  let renamed=false; const frag=document.createDocumentFragment();
  playlist.forEach((it,i)=>{
    const s = songOf(it), miss = libList.length && (!s || !s.online);
    if(s && (s.path!==it.path || s.name!==it.name)){ it.path=s.path; it.name=s.name; renamed=true; }   // follow folder re-adds / name fixes
    const r=document.createElement('div');
    r.className='row'+(it.id===currentId?' current':'')+(it.played?' played':'')+(miss?' missing':'');
    r.innerHTML=`<span class="num">${it.played?'✓':i+1}</span><button title="Sing this song now">▶</button>
      <div class="name"><div></div></div>${it.key?`<span class="keytag">Key ${keyText(it.key)}</span>`:''}${it.tempo&&it.tempo!==100?`<span class="keytag">Speed ${it.tempo}%</span>`:''}
      <button title="Move up">▲</button><button title="Move down">▼</button><button title="Remove">✕</button>`;
    r.querySelector('.name div').textContent=it.name+(miss?(s?'  (drive not plugged in)':'  (file not found)'):''); r.querySelector('.name').title=it.name;
    const b=r.querySelectorAll('button');
    b[0].onclick=()=>playItem(it);
    b[1].onclick=()=>{ if(i>0){ [playlist[i-1],playlist[i]]=[playlist[i],playlist[i-1]]; save(); renderPlaylist(); } };
    b[2].onclick=()=>{ if(i<playlist.length-1){ [playlist[i+1],playlist[i]]=[playlist[i],playlist[i+1]]; save(); renderPlaylist(); } };
    b[3].onclick=()=>{ if(it.id===currentId) stopSong(); playlist.splice(i,1); save(); renderPlaylist(); };
    frag.appendChild(r);
  });
  box.appendChild(frag);
  if(renamed) save();
}
$('btnClearPlayed').onclick=()=>{ playlist=playlist.filter(i=>!i.played||i.id===currentId); save(); renderPlaylist(); };
$('btnClearAll').onclick=()=>{ if(confirm('Remove every song from Tonight’s Playlist?')){ stopSong(); playlist=[]; save(); renderPlaylist(); } };

/* ================= SAVED PLAYLISTS =================
   Saved lists ("Elvis", "E Gospel"...) kept in the app's data folder. Each song is stored by its full
   path on disk plus artist/title, so it survives rescans and drive-letter changes. */
let saved={lists:[]}, openListId=null, sppAvailable=false;
const savePl=()=>window.api.plSave(saved).catch(e=>noteError('could not save playlists: '+e.message));
/* Find the library song for a list entry: by its library key first, then by its full path on disk
   (survives a song folder being removed and added again). Used by tonight's list and saved playlists. */
const songOf = it => (it.lib && library.get(it.lib)) || (it.path && library.get(it.path)) || (it.full && (library.get(pathIndex.get(it.full.toLowerCase())) || library.get(songKeyIndex.get(songKey(it.full))))) || null;
const itemFromSong = (s, key=0) => ({ lib:s.path, full:s.full, artist:s.artist, title:s.title, disc:s.code, key });
const itemName = it => { const s=songOf(it); return s ? s.name : (it.artist ? it.artist+' - '+it.title : it.title || it.full); };

function askName(title, value=''){
  return new Promise(res=>{
    $('nameTitle').textContent=title; $('nameInput').value=value; $('nameModal').style.display='flex'; $('nameInput').focus(); $('nameInput').select();
    const done=v=>{ $('nameModal').style.display='none'; $('nameOk').onclick=$('nameCancel').onclick=$('nameInput').onkeydown=null; res(v); };
    $('nameOk').onclick=()=>done($('nameInput').value.trim()||null);
    $('nameCancel').onclick=()=>done(null);
    $('nameInput').onkeydown=e=>{ if(e.key==='Enter') done($('nameInput').value.trim()||null); if(e.key==='Escape') done(null); };
  });
}
function uniqueName(name){ let n=name, i=2; while(saved.lists.some(l=>l.name.toLowerCase()===n.toLowerCase())) n=name+' ('+(i++)+')'; return n; }

function renderPlaylists(){
  const tools=$('plTools'), box=$('plList'); tools.innerHTML=''; box.innerHTML='';
  const L=saved.lists.find(l=>l.id===openListId);
  if(!L){
    openListId=null;
    tools.innerHTML=`<button class="primary" id="plNew">+ New Playlist</button>${sppAvailable?'<button id="plImport">Import from Show Presenter Pro</button>':''}`;
    $('plNew').onclick=async()=>{ const n=await askName('New playlist name'); if(!n) return;
      const l={id:uid(), name:uniqueName(n), items:[]}; saved.lists.push(l); await savePl(); openListId=l.id; renderPlaylists();
      toast('Playlist made. Add songs with 📋+ in the Song Library.',5000); };
    if(sppAvailable) $('plImport').onclick=importSpp;
    if(!saved.lists.length){ box.innerHTML='<div class="empty">No saved playlists yet.<br>Put songs on Tonight’s Playlist (on the right) and click 💾 Save as Playlist'+(sppAvailable?', or import them from Show Presenter Pro.':'.')+'</div>'; return; }
    for(const l of [...saved.lists].sort((a,b)=>collator.compare(a.name,b.name))){
      const r=document.createElement('div'); r.className='row';
      r.innerHTML=`<div class="name"><div class="t"></div><div class="meta"></div></div><button>Open</button><button class="btn-add">Add all to tonight</button><button title="Delete this playlist">🗑</button>`;
      r.querySelector('.t').textContent=l.name; r.querySelector('.meta').textContent=l.items.length+(l.items.length===1?' song':' songs');
      const b=r.querySelectorAll('button');
      b[0].onclick=()=>{ openListId=l.id; renderPlaylists(); };
      b[1].onclick=()=>addListToTonight(l);
      b[2].onclick=async()=>{ if(!confirm('Delete the playlist "'+l.name+'"? (The songs themselves are not deleted.)')) return;
        saved.lists=saved.lists.filter(x=>x!==l); await savePl(); renderPlaylists(); };
      r.ondblclick=e=>{ if(e.target.tagName!=='BUTTON'){ openListId=l.id; renderPlaylists(); } };
      box.appendChild(r);
    }
    return;
  }
  if(plSel.list!==L) plSel={list:L, on:false, picked:new Set()};
  tools.innerHTML=`<button id="plBack">‹ All Playlists</button><h3></h3><span class="sp"></span><button id="plRename">Rename</button><button class="primary" id="plAll">Add all to tonight</button>
    <span class="brk"></span><button class="btn-del" id="plDups" title="Take off extra copies of the same song (the first one stays)">Remove Duplicates</button>
    <button id="plSelect" title="Tick several songs, then take them all off at once">${plSel.on?'Done Selecting':'☑ Select Songs'}</button>
    ${plSel.on?`<button class="btn-del" id="plRemoveSel">Remove Selected (${plSel.picked.size})</button>`:''}
    <span class="brk"></span><b>Put in A–Z order by:</b><button id="plSortTitle">Song Title</button><button id="plSortArtist">Artist</button>`;
  tools.querySelector('h3').textContent=L.name+' ('+L.items.length+')';
  $('plDups').onclick=async()=>{
    const seen=new Set(), keep=[];
    for(const it of L.items){ const s=songOf(it), k = s&&s.title ? dupKey(s) : itemName(it).toLowerCase().replace(/[^a-z0-9]/g,''); if(seen.has(k)) continue; seen.add(k); keep.push(it); }
    const n=L.items.length-keep.length;
    if(!n) return toast('No duplicates in "'+L.name+'".');
    if(!confirm('Take '+n+' duplicate song'+(n===1?'':'s')+' off "'+L.name+'"? The first copy of each song stays. (Song files are not deleted.)')) return;
    L.items=keep; await savePl(); renderPlaylists(); toast('Removed '+n+' duplicate'+(n===1?'':'s')+' from "'+L.name+'".');
  };
  const parts = it => { const s=songOf(it); if(s && s.title) return {artist:s.artist||'', title:s.title};
    const n=itemName(it)||'', i=n.indexOf(' - '); return i>0 ? {artist:n.slice(0,i), title:n.slice(i+3)} : {artist:'', title:n}; };
  const sortList = async by => {   // saved order changes, like moving songs with ▲ ▼
    const c=collator.compare, keyed=L.items.map(it=>({it, p:parts(it)}));
    keyed.sort(by==='title' ? (a,b)=>c(a.p.title,b.p.title)||c(a.p.artist,b.p.artist) : (a,b)=>c(a.p.artist||'\uffff',b.p.artist||'\uffff')||c(a.p.title,b.p.title));
    L.items=keyed.map(x=>x.it); await savePl(); renderPlaylists();
    toast('“'+L.name+'” is now in A–Z order by '+(by==='title'?'song title':'artist')+'.', 3500); };
  $('plSortTitle').onclick=()=>sortList('title'); $('plSortArtist').onclick=()=>sortList('artist');
  $('plSelect').onclick=()=>{ plSel.on=!plSel.on; plSel.picked.clear(); renderPlaylists(); };
  if(plSel.on) $('plRemoveSel').onclick=async()=>{
    const n=plSel.picked.size; if(!n) return toast('Tick the songs to take off first.');
    if(!confirm('Take '+n+' song'+(n===1?'':'s')+' off "'+L.name+'"? (Song files are not deleted.)')) return;
    L.items=L.items.filter(it=>!plSel.picked.has(it)); plSel.on=false; plSel.picked.clear(); await savePl(); renderPlaylists();
  };
  $('plBack').onclick=()=>{ openListId=null; renderPlaylists(); };
  $('plRename').onclick=async()=>{ const n=await askName('Rename playlist', L.name); if(!n||n===L.name) return; L.name=uniqueName(n); await savePl(); renderPlaylists(); };
  $('plAll').onclick=()=>addListToTonight(L);
  if(!L.items.length){ box.innerHTML='<div class="empty">This playlist is empty.<br>Add songs with 📋+ in the Song Library, or put songs on Tonight’s Playlist and click 💾 Save as Playlist.</div>'; return; }
  L.items.forEach((it,i)=>{
    const s=songOf(it), r=document.createElement('div'); r.className='row'+(s&&s.online?'':' missing');
    r.innerHTML=`${plSel.on?`<input type="checkbox" class="pick"${plSel.picked.has(it)?' checked':''} aria-label="Select">`:''}<span class="num">${i+1}</span><div class="name"><div></div></div>${it.key?`<span class="keytag">Key ${(it.key>0?'+':'')+it.key}</span>`:''}<button title="Add to tonight's Playlist">Add</button><button title="Move up">▲</button><button title="Move down">▼</button><button title="Take off this playlist">✕</button>`;
    r.querySelector('.name div').textContent=itemName(it)+(s?(s.online?'':'  (drive not plugged in)'):'  (file not found)');
    const b=r.querySelectorAll('button');
    b[0].onclick=()=>{ if(!s) return toast('That song file was not found in the library.'); addToPlaylist(s, it.key); };
    b[1].onclick=async()=>{ if(i>0){ [L.items[i-1],L.items[i]]=[L.items[i],L.items[i-1]]; await savePl(); renderPlaylists(); } };
    b[2].onclick=async()=>{ if(i<L.items.length-1){ [L.items[i+1],L.items[i]]=[L.items[i],L.items[i+1]]; await savePl(); renderPlaylists(); } };
    b[3].onclick=async()=>{ L.items.splice(i,1); await savePl(); renderPlaylists(); };
    if(plSel.on){ const c=r.querySelector('.pick'), sync=()=>{ c.checked?plSel.picked.add(it):plSel.picked.delete(it); r.classList.toggle('picked',c.checked); $('plRemoveSel').textContent='Remove Selected ('+plSel.picked.size+')'; };
      r.classList.toggle('picked',c.checked); c.onchange=sync; r.onclick=e=>{ if(e.target.tagName!=='BUTTON' && e.target!==c){ c.checked=!c.checked; sync(); } }; }
    box.appendChild(r);
  });
}
let plSel={list:null, on:false, picked:new Set()};   // ticking songs to take off a saved playlist
function addListToTonight(L){
  let n=0, miss=0;
  for(const it of L.items){ const s=songOf(it); if(s){ playlist.push(tonightItem(s, it.key)); n++; } else miss++; }
  save(); renderPlaylist();   // one redraw for the whole list
  toast(n+' songs from "'+L.name+'" added to tonight'+(miss?' ('+miss+' not found on the drive)':''), 5000);
}
$('btnSavePl').onclick=async()=>{
  if(!playlist.length) return toast('Put some songs on Tonight’s Playlist first.');
  const n=await askName('Save this list as a playlist named:'); if(!n) return;
  const existing=saved.lists.find(l=>l.name.toLowerCase()===n.toLowerCase());
  const items=playlist.map(it=>{ const s=songOf(it); return s ? itemFromSong(s,it.key) : null; }).filter(Boolean);
  if(existing){ if(!confirm('Replace the songs in "'+existing.name+'" with this list?')) return; existing.items=items; }
  else saved.lists.push({id:uid(), name:n, items});
  await savePl(); toast('Saved playlist "'+n+'" ('+items.length+' songs)', 4000);
  if($('plView').style.display!=='none') renderPlaylists();
};
/** Pick one of several choices in a box. Resolves to the chosen value, '__new__', or null. */
function pickFrom(title, items, newLabel){
  return new Promise(res=>{
    $('chooseTitle').textContent=title; const box=$('chooseList'); box.innerHTML='';
    const done=v=>{ $('chooseModal').style.display='none'; $('chooseCancel').onclick=$('chooseNew').onclick=null; res(v); };
    if(!items.length) box.innerHTML='<div class="empty">Nothing here yet.'+(newLabel?' Click '+newLabel+'.':'')+'</div>';
    for(const it of items){ const r=document.createElement('div'); r.className='row';
      r.innerHTML='<div class="name"><div class="t"></div></div><button>Pick</button>'; r.querySelector('.t').textContent=it.label;
      r.onclick=()=>done(it.value); box.appendChild(r); }
    $('chooseNew').style.display=newLabel?'':'none'; $('chooseNew').textContent=newLabel||'';
    $('chooseNew').onclick=()=>done('__new__'); $('chooseCancel').onclick=()=>done(null);
    $('chooseModal').style.display='flex';
  });
}
async function chooseSavedPlaylist(s){
  const lists=[...saved.lists].sort((a,b)=>collator.compare(a.name,b.name));
  const v=await pickFrom('Add "'+s.name+'" to which playlist?', lists.map(l=>({label:l.name+'  ('+l.items.length+')', value:l.id})), '+ New Playlist');
  if(!v) return;
  let l;
  if(v==='__new__'){ const n=await askName('New playlist name'); if(!n) return; l={id:uid(), name:uniqueName(n), items:[]}; saved.lists.push(l); }
  else l=saved.lists.find(x=>x.id===v);
  if(l.items.some(it=>songOf(it)===s)) return toast('"'+s.name+'" is already on '+l.name+'.');
  l.items.push(itemFromSong(s)); await savePl(); toast('Added to '+l.name+': '+s.name, 3000);
  if($('plView').style.display!=='none') renderPlaylists();
}

async function importSpp(){
  if(!confirm('Bring in the lists from Show Presenter Pro? Each name used there (like "Elvis" or "E Gospel") becomes a playlist here. Nothing in Show Presenter is changed.')) return;
  busy(true,'Reading Show Presenter Pro…');
  try{
    const r=await window.api.sppImport();
    let added=0, merged=0;
    for(const p of r.playlists){
      const items=p.items.map(i=>({full:i.full, artist:i.artist, title:i.title, disc:i.disc, key:i.key}));
      const ex=saved.lists.find(l=>l.name.toLowerCase()===p.name.toLowerCase());
      if(ex){ const have=new Set(ex.items.map(i=>(i.full||'').toLowerCase())); const before=ex.items.length;
        for(const it of items) if(!have.has(it.full.toLowerCase())) ex.items.push(it); if(ex.items.length>before) merged++; }
      else { saved.lists.push({id:uid(), name:p.name, items}); added++; }
    }
    await savePl();
    sppNames=await window.api.sppNames(); buildLibrary();
    busy(false); renderPlaylists();
    toast('Imported '+added+' playlists'+(merged?' (and added to '+merged+' existing)':'')+' and Show Presenter’s song names.', 7000);
  }catch(e){ busy(false); noteError('Show Presenter import: '+(e.stack||e)); toast('Could not read Show Presenter Pro’s data: '+e.message, 8000); }
}

/* ================= PLAYBACK ================= */
const video=$('video'), pCanvas=$('previewCanvas');
let song=null;          // {item, kind:'cdg'|'video'|'audio', videoAudio:'engine'|'element'}
let loadToken=0;
let videoUrl=null;

function current(){ return playlist.find(i=>i.id===currentId); }
function nextItem(){ const i=playlist.findIndex(x=>x.id===currentId);
  return playlist.slice(i+1).find(x=>!x.played) || playlist.find(x=>!x.played && x.id!==currentId); }

async function decode(bytes){ const ctx=engine.ensure(); return await ctx.decodeAudioData(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset+bytes.byteLength) : bytes); }

async function playItem(it){
  const s=songOf(it); if(!s){ toast('That song file was not found in the library.'); return; }
  if(!s.online){ toast('That song is on a drive that isn’t plugged in.'); return; }
  stopSong(true);
  const token=++loadToken;
  const isWma=/\.wma$/i.test(s.audio||'');
  busy(true,'Loading '+s.name+'…'+(isWma?' (WMA songs take a few seconds the first time)':''));
  window.api.log('info', 'play: '+s.name+' ['+s.type+'] key '+it.key+' — '+s.path);
  try{
    let buf=null, cdgBytes=null, kind='cdg', videoAudio='engine', lyrics=null;
    if(s.type==='zip'){
      const z=await readZip(await readFile(s.zip));
      const a=z.find('.mp3')||z.find('.m4a')||z.find('.wav')||z.find('.ogg'), c=z.find('.cdg');
      if(!a) throw new Error('No audio file inside this zip');
      buf=await decode(await z.extract(a)); if(c) cdgBytes=await z.extract(c); else kind='audio';
    } else if(s.type==='mp3g'){
      const [a,c]=await Promise.all([readFile(s.audio), readFile(s.cdg)]);
      buf=await decode(a); cdgBytes=c;
    } else if(s.type==='audio'){
      buf=await decode(await readFile(s.audio)); kind='audio';
    } else if(s.type==='lrc'){
      const [a,l]=await Promise.all([readFile(s.audio), readFile(s.lrc)]);
      buf=await decode(a); kind='lrc'; lyrics=parseLrc(new TextDecoder().decode(l));
    } else {
      kind='video'; const bytes=await readFile(s.video);
      videoUrl=URL.createObjectURL(new Blob([bytes])); video.src=videoUrl;
      try{ buf=await decode(s.audio ? await readFile(s.audio) : bytes); video.muted=true; }   // sound from its own file (YouTube songs) or from the video
      catch(e){ if(s.audio) throw e; videoAudio='element'; video.muted=false; }
      if(video.readyState<1) await new Promise((res,rej)=>{ video.onloadedmetadata=res; video.onerror=()=>rej(new Error('This video format can’t be played')); });
    }
    if(token!==loadToken) return;   // another song was picked while this one loaded
    cdg.load(cdgBytes);
    if(buf) engine.load(buf); else engine.unload();
    const lv = buf ? songLevel(buf) : {gain:1, rms:0};
    engine.setLevel(normOn ? lv.gain : 1);
    if(buf) window.api.log('info', 'level: '+dB(lv.gain)+(normOn?'':' (leveling off)'));
    song={item:it, kind, videoAudio, level:lv.gain, lyrics, s};
    currentId=it.id; engine.semis = videoAudio==='element' ? 0 : it.key; engine.tempo = videoAudio==='element' ? 1 : (it.tempo||100)/100; video.playbackRate=engine.tempo;
    video.style.display = kind==='video' ? 'block':'none'; pCanvas.style.display = kind==='video' ? 'none':'block';
    $('np').textContent=it.name;
    $('btnPlay').disabled=false; $('btnStop').disabled=false;
    updateKeyUI(); renderPlaylist();
    busy(false);
    play();
    const n=nextItem(), ns=n&&songOf(n); if(ns && ns.online && /\.wma$/i.test(ns.audio||'')) window.api.prepare(ns.audio).catch(()=>{});   // get the next WMA ready
  }catch(e){
    if(token!==loadToken) return;
    busy(false); song=null; currentId=null; rec.redoOf=null; renderPlaylist();
    window.api.log('error', 'could not play '+s.path+': '+(e&&e.stack||e));
    toast('Could not play "'+s.name+'": '+errText(e), 6000);
  }
}
function usesElement(){ return song && song.kind==='video' && song.videoAudio==='element'; }
function isPlaying(){ return usesElement() ? !video.paused : engine.playing; }
function pos(){ return usesElement() ? video.currentTime : engine.position(); }
function dur(){ return usesElement() ? (video.duration||0) : engine.duration; }
function play(){ if(!song) return; engine.ensure();
  if(usesElement()) video.play(); else { engine.play(); if(song.kind==='video'){ video.currentTime=engine.position(); video.play().catch(()=>{}); } }
  const it=current(); if(it && !it.played){ it.played=true; save(); renderPlaylist(); noteSung(songOf(it)); }
  if(rec.active && rec.paused){ rec.paused=false; updateRecUI(); }          // resume after a pause
  else if(rec.armed && !rec.active && pos()<1) startRecording(song.item.name);  // songs are recorded from their start only
  recAudioStop();
  setText('btnPlay','❚❚'); }
function pause(){ if(usesElement()) video.pause(); else { engine.pause(); if(song&&song.kind==='video') video.pause(); } setText('btnPlay','▶');
  if(rec.active){ rec.paused=true; updateRecUI(); } }   // no dead air in the recording while paused
function stopSong(silent){
  stopRecording();
  engine.unload(); video.pause(); video.removeAttribute('src'); video.load();
  if(videoUrl){ URL.revokeObjectURL(videoUrl); videoUrl=null; }
  cdg.load(null); song=null; currentId=null;
  video.style.display='none'; pCanvas.style.display='block';
  $('np').textContent='Nothing playing'; setText('btnPlay','▶'); $('btnPlay').disabled=true; $('btnStop').disabled=true;
  updateKeyUI(); if(!silent) renderPlaylist();
}
function seek(t){ if(!song) return; if(usesElement()) video.currentTime=t; else { engine.seek(t); if(song.kind==='video') video.currentTime=engine.position(); } }
function songEnded(){
  const n=nextItem(); stopSong();
  if($('auto').checked && n) playItem(n);
}
engine.onended=songEnded;
video.onended=()=>{ if(usesElement()) songEnded(); };

$('btnPlay').onclick=()=>{ isPlaying()?pause():play(); };
$('btnStop').onclick=()=>stopSong();
$('btnNext').onclick=()=>{ const n=nextItem(); if(n) playItem(n); else toast('No more songs on Tonight’s Playlist'); };
$('bar').onclick=e=>{ if(!song) return; const r=e.currentTarget.getBoundingClientRect(); seek((e.clientX-r.left)/r.width*dur()); };
$('vol').oninput=e=>{ const v=e.target.value/100; engine.setVolume(v); video.volume=v; recAudio.volume=v; localStorage.setItem('kp.vol',e.target.value); };
$('vol').value=localStorage.getItem('kp.vol')||100; engine.setVolume($('vol').value/100); video.volume=$('vol').value/100;
$('norm').checked=normOn; $('norm').onchange=e=>{ normOn=e.target.checked; localStorage.setItem('kp.norm', normOn?'1':'0'); engine.setLevel(normOn && song ? song.level||1 : 1); };
$('auto').checked=localStorage.getItem('kp.auto')==='1'; $('auto').onchange=e=>localStorage.setItem('kp.auto',e.target.checked?'1':'0');

/* key change */
function updateKeyUI(){
  const it=current(); const k=it?it.key:0, t=it?(it.tempo||100):100; const disabled=!song||usesElement();
  $('keyVal').textContent = k===0?'0':(k>0?'+':'')+k;
  $('keyUp').disabled=disabled||k>=6; $('keyDown').disabled=disabled||k<=-6;
  const why = usesElement() ? ' isn’t available for this video file' : '';
  $('keyUp').title = why ? 'Key change'+why : 'Raise the key'; $('keyDown').title = why ? 'Key change'+why : 'Lower the key';
  $('tempoVal').textContent=t+'%';
  $('tempoUp').disabled=disabled||t>=120; $('tempoDown').disabled=disabled||t<=80;
  $('tempoUp').title = why ? 'Speed change'+why : 'Faster (the key stays the same)'; $('tempoDown').title = why ? 'Speed change'+why : 'Slower (the key stays the same)';
}
// key and speed changes are remembered for that song, so it comes up the same way next time
function changeKey(d){ const it=current(); if(!it||usesElement()) return; it.key=Math.max(-6,Math.min(6,it.key+d)); save(); rememberSong(it);
  engine.setKey(it.key); updateKeyUI(); renderPlaylist(); }
function changeTempo(d){ const it=current(); if(!it||usesElement()) return; it.tempo=Math.max(80,Math.min(120,(it.tempo||100)+d)); save(); rememberSong(it);
  engine.setTempo(it.tempo/100); updateKeyUI(); renderPlaylist(); }
$('keyUp').onclick=()=>changeKey(1); $('keyDown').onclick=()=>changeKey(-1);
$('tempoUp').onclick=()=>changeTempo(5); $('tempoDown').onclick=()=>changeTempo(-5);

const typing = t => t && (t.tagName==='TEXTAREA' || t.tagName==='SELECT' || t.isContentEditable || (t.tagName==='INPUT' && t.type==='text'));
const MODALS=['foldersModal','reportModal','guideModal','chooseModal','nameModal','burnModal','ytModal'];
const modalOpen = () => MODALS.some(id=>$(id).style.display!=='none');
const shown = id => $(id).style.display!=='none';
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){
    if(shown('nameModal')) return;                          // the name box handles Escape itself
    if(shown('chooseModal')) return $('chooseCancel').click(); // so the waiting choice is cancelled properly
    if(shown('burnModal')) return $('burnClose').click();      // refuses while a CD is being written
    if(shown('ytModal')) return $('ytCancel').click();         // cancels a download in progress first
    for(const id of ['foldersModal','reportModal','guideModal','mixPanel']) $(id).style.display='none'; return; }
  if(e.key==='F1'){ e.preventDefault(); openGuide(); return; }
  if(typing(e.target) || modalOpen()) return;
  if(e.code==='Space'){ e.preventDefault(); if(song) $('btnPlay').click(); }
});
// stop a focused button from also "clicking" when Space is let go
document.addEventListener('keyup',e=>{ if(e.code==='Space' && !typing(e.target) && e.target.tagName==='BUTTON') e.preventDefault(); });

/* ================= OUTPUT DEVICE (the mixer) ================= */
async function listOutputs(){
  const sel=$('outDev'), saved=localStorage.getItem('kp.outLabel')||'';
  let devs=[]; try{ devs=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='audiooutput' && d.deviceId!=='default' && d.deviceId!=='communications'); }catch(e){}
  sel.innerHTML='<option value="">Windows default</option>';
  for(const d of devs){ const o=document.createElement('option'); o.value=d.deviceId; o.textContent=d.label||'Sound device'; sel.appendChild(o); }
  const match=devs.find(d=>d.label===saved);
  sel.value = match ? match.deviceId : '';
  if(saved && !match) $('outDev').title='The saved device ('+saved+') is not plugged in — using Windows default';
  applyOutput();
}
async function applyOutput(){
  const id=$('outDev').value;
  try{ if(engine.ctx && engine.ctx.setSinkId) await engine.ctx.setSinkId(id); }catch(e){ toast('Could not switch sound output: '+e.message); }
  try{ if(video.setSinkId) await video.setSinkId(id); }catch(e){}
  try{ if(recAudio.setSinkId) await recAudio.setSinkId(id); }catch(e){}
}
$('outDev').onchange=()=>{ const o=$('outDev').selectedOptions[0]; window.api.log('info','sound to: '+o.textContent); localStorage.setItem('kp.outLabel', o.value? o.textContent : ''); $('outDev').title='Pick the mixer here'; applyOutput(); applyMonitor(); };
if(navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', ()=>{ listOutputs(); listInputs(); listMonitors(); });

/* ================= RECORDING =================
   The mixer sends only the mic over USB. The recording is mixed here: mic (Mic fader) + the song
   itself (Music fader), saved as an MP3 in Documents\Karaoke Recordings, or straight into a CD project. */
const rec = { stream:null, src:null, node:null, mute:null, analyser:null, worker:null, active:false, started:0,
  title:'', armed: localStorage.getItem('kp.rec')==='1', pending:[], workletReady:false, level:0 };
const recAudio = new Audio();
let recPlaying=null;

async function listInputs(){
  const sel=$('inDev'), saved=localStorage.getItem('kp.inLabel')||'', before=sel.value;
  let devs=[]; try{ devs=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='audioinput' && d.deviceId!=='default' && d.deviceId!=='communications'); }catch(e){}
  sel.innerHTML='<option value="">— none —</option>';
  for(const d of devs){ const o=document.createElement('option'); o.value=d.deviceId; o.textContent=d.label||'Recording device'; sel.appendChild(o); }
  const match=devs.find(d=>d.label===saved);
  sel.value = match ? match.deviceId : '';
  if(sel.value!==before || !rec.stream) openInput();
}
$('inDev').onchange=()=>{ const o=$('inDev').selectedOptions[0]; window.api.log('info','record from: '+o.textContent); localStorage.setItem('kp.inLabel', o.value? o.textContent : ''); openInput(); };

async function openInput(){
  closeInput();
  const id=$('inDev').value; if(!id) return;
  const ctx=engine.ensure();
  try{
    rec.stream=await navigator.mediaDevices.getUserMedia({audio:{deviceId:{exact:id}, echoCancellation:false,
      noiseSuppression:false, autoGainControl:false, channelCount:{ideal:2}}});
    if(!rec.workletReady){ await ctx.audioWorklet.addModule('recorder-worklet.js'); rec.workletReady=true; }
  }catch(e){ rec.stream=null; toast('Could not open the recording input: '+e.message, 6000); return; }
  rec.src=ctx.createMediaStreamSource(rec.stream);
  rec.analyser=ctx.createAnalyser(); rec.analyser.fftSize=1024; rec.src.connect(rec.analyser);
  rec.node=new AudioWorkletNode(ctx,'capture',{numberOfInputs:3,numberOfOutputs:1,outputChannelCount:[1],channelCount:2,channelCountMode:'explicit'});
  // The mixer sends only the mic over USB, so the recording is built here:
  //   mic x Mic fader  +  the song itself x Music fader (delayed to line up with the singer)  -> limiter -> MP3
  rec.micGain=ctx.createGain(); rec.src.connect(rec.micGain);
  rec.musicDelay=ctx.createDelay(1.0); rec.musicGain=ctx.createGain();
  engine.pre.connect(rec.musicDelay); rec.musicDelay.connect(rec.musicGain);
  rec.limiter=new DynamicsCompressorNode(ctx,{threshold:-6, knee:0, ratio:20, attack:0.002, release:0.15}); // no clipping if levels are pushed
  rec.micGain.connect(rec.limiter); rec.musicGain.connect(rec.limiter);
  rec.limiter.connect(rec.node, 0, 0);
  rec.musicDelay.connect(rec.node, 0, 1);   // the song alone, to trim silence by the music
  rec.src.connect(rec.node, 0, 2);          // the mic alone, to check a voice was recorded
  rec.mixAnalyser=ctx.createAnalyser(); rec.mixAnalyser.fftSize=1024; rec.limiter.connect(rec.mixAnalyser);
  rec.monDest=ctx.createMediaStreamDestination(); rec.limiter.connect(rec.monDest); applyMonitor();   // headphones (Rec Mix panel)
  try{ rec.inLatency=rec.stream.getAudioTracks()[0].getSettings().latency||0; }catch(e){ rec.inLatency=0; }
  applyRecMix();
  rec.mute=ctx.createGain(); rec.mute.gain.value=0; rec.node.connect(rec.mute); rec.mute.connect(ctx.destination); // keeps it running, silent
  rec.node.port.onmessage=e=>{ if(rec.active && !rec.paused) gateChunk(e.data[0], e.data[1], e.data[2], e.data[3]); };
  rec.probe=new AudioWorkletNode(ctx,'probe',{numberOfInputs:2,numberOfOutputs:1,outputChannelCount:[1],channelCount:2,channelCountMode:'explicit'});
  rec.src.connect(rec.probe,0,0); engine.pre.connect(rec.probe,0,1); rec.probe.connect(rec.mute);
  rec.probe.port.onmessage=e=>syncChunk(e.data[0], e.data[1]); syncProbe();
  rec.stream.getAudioTracks()[0].onended=()=>{ toast('The recording input was disconnected.', 6000); closeInput(); };
}
function closeInput(){
  stopRecording();
  try{ if(rec.probe){ rec.probe.port.postMessage('off'); try{ engine.pre.disconnect(rec.probe); }catch(e){} rec.probe.disconnect(); } rec.src&&rec.src.disconnect(); rec.node&&rec.node.disconnect(); rec.mute&&rec.mute.disconnect();
    rec.micGain&&rec.micGain.disconnect(); rec.musicGain&&rec.musicGain.disconnect(); rec.limiter&&rec.limiter.disconnect();
    if(rec.musicDelay){ try{ engine.pre.disconnect(rec.musicDelay); }catch(e){} rec.musicDelay.disconnect(); } }catch(e){}
  if(rec.stream) rec.stream.getTracks().forEach(t=>t.stop());
  rec.probe=null; rec.stream=rec.src=rec.node=rec.analyser=rec.mute=rec.micGain=rec.musicGain=rec.musicDelay=rec.limiter=rec.mixAnalyser=rec.monDest=null; applyMonitor();
}

/* Silence trimming: nothing is kept until the song (or a clearly heard voice) starts, plus a short
   lead-in, and silence at the end is cut after a short tail. Quiet parts in the middle are never cut.
   It goes by the music, not the whole mix, so room noise or hum on the mic can't stop the trim.
   Video files whose sound the app can't route (rare) have no music copy, so those go by the whole mix. */
const GATE={ music:0.003 /* about -50 dB */, voice:0.1 /* about -20 dB: singing, not room noise */, lead:0.5, tail:1.0, noMic:0.01 };
function gateReset(){ rec.gate={ started:false, pre:[], preFrames:0, hold:[], holdFrames:0, sent:0, micMax:0, wholeMix:usesElement() }; }
function gateSend(l,r){ rec.gate.sent+=l.length; rec.worker.postMessage({type:'data', l, r}, [l.buffer, r.buffer]); }
function gateChunk(l,r,musicPeak,micPeak){
  const g=rec.gate, sr=engine.ctx.sampleRate;
  if(micPeak>g.micMax) g.micMax=micPeak;
  let loud;
  if(g.wholeMix){ let p=0; for(let i=0;i<l.length;i++){ const a=l[i]<0?-l[i]:l[i], b=r[i]<0?-r[i]:r[i]; if(a>p) p=a; if(b>p) p=b; } loud=p>GATE.music; }
  else loud = musicPeak>GATE.music || micPeak>GATE.voice;
  if(!g.started){
    if(!loud){ g.pre.push([l,r]); g.preFrames+=l.length; while(g.pre.length && g.preFrames-g.pre[0][0].length>GATE.lead*sr) g.preFrames-=g.pre.shift()[0].length; return; }
    g.started=true; for(const [a,b] of g.pre) gateSend(a,b); g.pre=[]; g.preFrames=0;
  }
  if(loud){ for(const [a,b] of g.hold) gateSend(a,b); g.hold=[]; g.holdFrames=0; gateSend(l,r); }
  else { g.hold.push([l,r]); g.holdFrames+=l.length; }   // held back until we know it isn't the end
}
function gateFinish(){   // keep a short natural tail, drop the rest of any silence at the end
  const g=rec.gate, sr=engine.ctx?engine.ctx.sampleRate:48000; let kept=0;
  for(const [a,b] of g.hold){ if(kept>=GATE.tail*sr) break; const n=a.length; gateSend(a,b); kept+=n; }   // (length read before sending: sending hands the data to the encoder)
  g.hold=[]; return g.sent/sr;
}
const recSeconds=()=> rec.gate ? (rec.gate.sent+rec.gate.holdFrames)/(engine.ctx?engine.ctx.sampleRate:48000) : 0;

function startRecording(title){
  if(!rec.node){ toast('Recording is on, but no input is picked. Choose the mixer under "Record from".', 7000); return false; }
  if(!rec.worker){ rec.worker=new Worker('mp3-worker.js'); rec.worker.onmessage=e=>finishSave(e.data);
    rec.worker.onerror=e=>{ noteError('recording worker: '+e.message); while(rec.pending.length) finishSave({error:e.message}); }; }
  rec.worker.postMessage({type:'start', sampleRate:engine.ctx.sampleRate});
  rec.node.port.postMessage('start');
  gateReset(); rec.paused=false;
  rec.active=true; rec.started=performance.now(); rec.title=title; rec.item=song&&song.item; rec.takeRedo=rec.redoOf||null; rec.redoOf=null; rec.songTitle=(song&&library.get(song.item.path)||{}).title||title;
  updateRecUI(); return true;
}
function stopRecording(){
  if(!rec.active) return Promise.resolve();
  rec.active=false; rec.paused=false; if(autoSync.pending) applyRecMix(); const discard=rec.discard; rec.discard=false; if(rec.node) rec.node.port.postMessage('stop');
  const secs=gateFinish();   // seconds actually kept, after trimming silence
  // CD-project tracks are named by song title; loose ones by "Artist - Title - date". Takes under 3 s are thrown away.
  const job={title: recState.target ? rec.songTitle : rec.title, project:recState.target||null, keep:secs>=3 && !discard, secs, redoOf:rec.takeRedo,
    noMic: rec.gate.micMax<GATE.noMic, micOff: recMix.mic===0, item: rec.item};
  const done=new Promise(res=>{ job.done=res; });
  rec.pending.push(job);
  rec.worker.postMessage({type:'stop'});
  updateRecUI();
  return done;
}
/** Wait for every recording still being encoded/saved (used before closing or updating). */
function recordingsSettled(){ stopRecording(); return Promise.race([Promise.all(rec.pending.map(j=>j.done)), new Promise(r=>setTimeout(r,9000))]); }
async function finishSave(data){
  const job=rec.pending.shift(); if(!job) return;
  try{
    if(data && data.error){ noteError('recording encoder: '+data.error); toast('The recording could not be saved (encoder problem).', 8000); return; }
    if(!job.keep) return;
    let r=await window.api.recSave(job.title, data, job.project);
    if(job.redoOf && r.project && r.project===job.redoOf.project) try{   // a re-sung CD track goes back in the same place
      const names=(await window.api.recList(r.project)).map(x=>x.name), at=Math.min(job.redoOf.num, names.length)-1, from=names.indexOf(r.name);
      if(from>=0 && at>=0 && from!==at){ names.splice(from,1); names.splice(at,0,r.name); await window.api.recReorder(r.project, names);
        r={...r, name:(await window.api.recList(r.project))[at].name}; }
    }catch(e){ noteError('could not put the re-sung track back in place: '+errText(e)); }
    showTake({...r, title:job.title, secs:job.secs, item:job.item, noMic:job.noMic, micOff:job.micOff});
    if($('recView').style.display!=='none') showRecordings();
    autoBackup();
  }catch(e){ noteError('could not save recording: '+(e.stack||e)); toast('Could not save the recording: '+e.message, 8000); }
  finally{ job.done(); }
}
/* After each take: Keep it, throw it away, or throw it away and sing it again. Also warns when
   no voice was heard (mixer's USB send off, mic muted, or the Mic fader at 0). */
let lastTake=null;
function showTake(t){
  lastTake=t; const bar=$('takeBar');
  const where = t.project ? ' in “'+t.project+'”' : '';
  $('takeText').textContent = t.micOff ? '⚠ Saved “'+t.title+'”'+where+', but the Mic fader in Rec Mix is at 0, so there is no voice on it.'
    : t.noMic ? '⚠ Saved “'+t.title+'”'+where+', but no microphone was heard. Check the mic and the mixer’s USB, then sing it again.'
    : '✓ Saved “'+t.title+'”'+where+' ('+mmss(t.secs)+').';
  bar.classList.toggle('warn', !!(t.noMic||t.micOff)); bar.style.display='flex';
  $('takeAgain').style.display = t.item ? '' : 'none';
  window.api.log('info', 'take saved: '+t.name+(t.noMic?' (no mic heard)':'')+(t.micOff?' (mic fader 0)':''));
}
function hideTake(){ lastTake=null; $('takeBar').style.display='none'; }
async function discardTake(){ const t=lastTake; if(!t) return null; hideTake();
  if(recPlaying===t.name) recAudioStop();
  try{ await window.api.recDelete(t.project, t.name); toast('That take was moved to the Recycle Bin.', 3500); }
  catch(e){ toast('Could not throw that take away: '+errText(e), 6000); }
  if($('recView').style.display!=='none') showRecordings();
  return t; }
$('takeKeep').onclick=hideTake;
$('takeToss').onclick=()=>{ if(lastTake && confirm('Throw away “'+lastTake.title+'”? (It goes to the Recycle Bin.)')) discardTake(); };
$('takeAgain').onclick=async()=>{ const t=await discardTake(); if(!t||!t.item) return;
  if(!rec.armed){ rec.armed=true; localStorage.setItem('kp.rec','1'); updateRecUI(); }
  if(!playlist.includes(t.item)) return toast('That song is no longer on Tonight’s Playlist.');
  if(rec.active){ rec.discard=true; stopRecording(); }   // the next song had already started: don't keep that bit
  const num=t.project && /^(\d+) - /.test(t.name) ? +t.name.match(/^(\d+) - /)[1] : 0;
  rec.redoOf = num ? {project:t.project, num} : null;
  playItem(t.item); };

/* REC button: off -> ARMED (blinking, waits for a song to start) -> RECORDING (solid red) */
function updateRecUI(){
  const b=$('btnRec'), recording=rec.active&&!rec.paused, waiting=rec.armed&&!rec.active;
  b.classList.toggle('armed', waiting || (rec.active&&rec.paused));
  b.classList.toggle('recording', recording);
  b.textContent = recording ? '● RECORDING' : rec.active ? '❚❚ REC PAUSED' : rec.armed ? '● REC ARMED' : '● REC';
  b.title = rec.armed ? 'Click to turn recording off' : 'Click to arm: the next song is recorded from its start to its end';
  if(!rec.active) setText('recInfo','');
}
$('btnRec').onclick=()=>{
  rec.armed=!rec.armed; localStorage.setItem('kp.rec', rec.armed?'1':'0');
  if(rec.armed){
    if(song && isPlaying() && pos()<1) startRecording(song.item.name);   // the song has only just started: catch it
    else if(song && pos()>=1) toast('Armed. Recording starts when the next song starts.', 4000);
  } else stopRecording();
  updateRecUI();
};
const meterBuf=new Float32Array(1024);
function recTick(){
  if(rec.active) setText('recInfo', (rec.paused?'❚❚ REC ':'● REC ')+fmt(recSeconds()));
  let peak=0;
  if(rec.analyser){ rec.analyser.getFloatTimeDomainData(meterBuf); for(let i=0;i<meterBuf.length;i++){ const v=Math.abs(meterBuf[i]); if(v>peak) peak=v; } }
  rec.level=Math.max(peak, rec.level*0.9); if(rec.level<0.002) rec.level=0;
  setIf('meterFill','width', Math.min(100, rec.level*100).toFixed(1)+'%');
  if($('mixPanel').style.display!=='none'){
    let mp=0; if(rec.mixAnalyser){ rec.mixAnalyser.getFloatTimeDomainData(meterBuf); for(let i=0;i<meterBuf.length;i++){ const v=Math.abs(meterBuf[i]); if(v>mp) mp=v; } }
    rec.mixLevel=Math.max(mp,(rec.mixLevel||0)*0.9);
    const col=v=>v>0.9?'var(--red)':v>0.7?'#C19C00':'var(--green)';
    $('mixMeterFill').style.width=Math.min(100,rec.mixLevel*100)+'%'; $('mixMeterFill').style.background=col(rec.mixLevel);
    $('micMeterFill').style.width=Math.min(100, rec.level*100)+'%'; $('micMeterFill').style.background=col(rec.level);
  }
}

/* Headphones: hear the recording mix live (exactly what will be saved), on a second sound output such as
   the computer's own headphone jack, while the room keeps hearing the mixer. Off every time the app opens. */
const monAudio=new Audio(); monAudio.autoplay=true;
async function listMonitors(){
  const sel=$('monDev'), before=sel.value;
  let devs=[]; try{ devs=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='audiooutput' && d.deviceId!=='default' && d.deviceId!=='communications'); }catch(e){}
  sel.innerHTML='<option value="">Off</option>';
  for(const d of devs){ const o=document.createElement('option'); o.value=d.deviceId; o.textContent=d.label||'Sound device'; sel.appendChild(o); }
  sel.value = devs.some(d=>d.deviceId===before) ? before : '';
  if(before && !sel.value) applyMonitor();   // the headphones' device went away
}
async function applyMonitor(){
  const id=$('monDev').value;
  if(!id || !rec.monDest){ monAudio.pause(); monAudio.srcObject=null; $('monNote').textContent = id&&!rec.monDest ? 'Pick the mixer under “Record from” first.' : ''; return; }
  try{
    if(monAudio.sinkId!==id) await monAudio.setSinkId(id);
    if(monAudio.srcObject!==rec.monDest.stream) monAudio.srcObject=rec.monDest.stream;
    monAudio.volume=$('monVol').value/100; await monAudio.play();
    $('monNote').textContent = id===$('outDev').value ? '⚠ That’s where the room sound goes. Pick the headphones instead.' : 'You’re hearing exactly what a recording would sound like.';
  }catch(e){ $('monNote').textContent='Couldn’t play on that device: '+errText(e); }
}
$('monDev').onchange=()=>{ window.api.log('info','headphones: '+$('monDev').selectedOptions[0].textContent); applyMonitor(); };
$('monVol').value=localStorage.getItem('kp.monVol')||80; $('monVolVal').textContent=$('monVol').value+'%';
$('monVol').oninput=e=>{ monAudio.volume=e.target.value/100; $('monVolVal').textContent=e.target.value+'%'; localStorage.setItem('kp.monVol',e.target.value); };
listMonitors();

/* Auto-sync: the mic also hears the room speakers a split second late. If the app's clean copy of the song
   isn't delayed by exactly that much, every drum hit lands twice in the recording (a "flam"). While songs play,
   the mic and the clean song are compared (GCC-PHAT cross-correlation, sharp hits like snares dominate it) to
   measure that delay to the millisecond. Two measurements that agree lock it in; it keeps checking quietly. */
const autoSync={ lag:(()=>{ const v=parseFloat(localStorage.getItem('kp.recLag')); return isFinite(v)?v:null; })(),
  fs:16000, N:32768, mic:[], mus:[], have:0, acc:null, wins:0, last:null, status:'', pending:false };
function fft(re,im,inv){   // in-place radix-2
  const n=re.length;
  for(let i=1,j=0;i<n;i++){ let b=n>>1; for(;j&b;b>>=1) j^=b; j^=b; if(i<j){ [re[i],re[j]]=[re[j],re[i]]; [im[i],im[j]]=[im[j],im[i]]; } }
  for(let len=2;len<=n;len<<=1){ const a=(inv?2:-2)*Math.PI/len, wr=Math.cos(a), wi=Math.sin(a);
    for(let i=0;i<n;i+=len){ let cr=1, ci=0;
      for(let j=0;j<len/2;j++){ const p=i+j, q=p+len/2, tr=re[q]*cr-im[q]*ci, ti=re[q]*ci+im[q]*cr;
        re[q]=re[p]-tr; im[q]=im[p]-ti; re[p]+=tr; im[p]+=ti; const t=cr*wr-ci*wi; ci=cr*wi+ci*wr; cr=t; } } }
  if(inv) for(let i=0;i<n;i++){ re[i]/=n; im[i]/=n; }
}
/** Add one window's PHAT-weighted cross spectrum (mic vs song). Returns false if the song was silent. */
function syncAccumulate(acc, mic, mus){
  const N=mic.length; let e=0; for(let i=0;i<N;i++) e+=mus[i]*mus[i]; if(e/N<1e-6) return false;
  const ar=Float64Array.from(mic), ai=new Float64Array(N), br=Float64Array.from(mus), bi=new Float64Array(N);
  for(let i=0;i<N;i++){ const w=0.5-0.5*Math.cos(2*Math.PI*i/(N-1)); ar[i]*=w; br[i]*=w; }   // Hann window
  fft(ar,ai); fft(br,bi);
  for(let k=0;k<N;k++){ const xr=ar[k]*br[k]+ai[k]*bi[k], xi=ai[k]*br[k]-ar[k]*bi[k], m=Math.hypot(xr,xi)||1; acc.re[k]+=xr/m; acc.im[k]+=xi/m; }
  return true;
}
/** Delay (s) of the song inside the mic, and how sure (peak vs the rest), from an accumulated spectrum. */
function syncPeak(acc, fs, maxLag){
  const re=Float64Array.from(acc.re), im=Float64Array.from(acc.im); fft(re,im,true);
  const L=Math.min(re.length/2, Math.round(maxLag*fs)); let best=0, bi=0, sum=0;
  for(let i=0;i<L;i++){ const v=Math.abs(re[i]); sum+=v; if(v>best){ best=v; bi=i; } }
  let second=0; for(let i=0;i<L;i++) if(Math.abs(i-bi)>8){ const v=Math.abs(re[i]); if(v>second) second=v; }
  const y0=Math.abs(re[Math.max(0,bi-1)]), y2=Math.abs(re[bi+1]||0), d=(y0-y2)/(2*(y0-2*best+y2)||1);   // parabolic refine
  return { lag:(bi+(isFinite(d)?Math.max(-0.5,Math.min(0.5,d)):0))/fs, sure: best/((sum-best)/(L-1)||1e-9), clear: best/(second||1e-9) };
}
const SYNC={ windows:5, sure:20, clear:1.15, agree:0.002, maxLag:0.5 };   // tuned on simulated rooms: real bleed scores 30+, none stays under 15
function syncChunk(m, s){
  const A=autoSync; if(!engine.playing || rec.paused){ return; }
  A.mic.push(m); A.mus.push(s); A.have+=m.length;
  if(A.have<A.N) return;
  const mic=new Float32Array(A.N), mus=new Float32Array(A.N); let o=0;
  while(o<A.N){ const a=A.mic.shift(), b=A.mus.shift(), n=Math.min(a.length, A.N-o); mic.set(a.subarray(0,n),o); mus.set(b.subarray(0,n),o); o+=n; }
  A.mic=[]; A.mus=[]; A.have=0;
  if(!A.acc) A.acc={re:new Float64Array(A.N), im:new Float64Array(A.N)};
  if(syncAccumulate(A.acc, mic, mus)) A.wins++;
  if(A.wins<SYNC.windows) return;
  const r=syncPeak(A.acc, A.fs, SYNC.maxLag); A.acc=null; A.wins=0;
  if(r.sure<SYNC.sure || r.clear<SYNC.clear){ A.last=null; if(A.lag==null) A.status='weak'; syncNote(); return; }
  if(A.last!=null && Math.abs(r.lag-A.last)<=SYNC.agree){
    const lag=(r.lag+A.last)/2, first=A.lag==null;
    if(first || Math.abs(lag-A.lag)>SYNC.agree){
      A.lag=lag; localStorage.setItem('kp.recLag', lag.toFixed(4));
      if(first && recMix.sync){ recMix.sync=0; localStorage.setItem('kp.recSync','0'); }   // the guess-by-ear offset isn't needed any more
      window.api.log('info','auto-sync: speakers reach the mic after '+(lag*1000).toFixed(1)+' ms (sure '+r.sure.toFixed(0)+')');
      applyRecMix(); if(first) toast('Recording timing set automatically: '+Math.round(lag*1000)+' ms.', 4500);
    }
    A.status='ok';
  }
  A.last=r.lag; syncNote();
}
function syncProbe(){ if(rec.probe) rec.probe.port.postMessage('on'); }   // listens all the time; only song time is used
function syncNote(){
  const el=$('syncNote'); if(!el) return; const A=autoSync;
  el.textContent = A.lag!=null ? '✓ Timing measured: '+Math.round(A.lag*1000)+' ms from the speakers to the mic'+(A.pending?' (used from the next recording)':'')+'. Drum hits line up.'
    : A.status==='weak' ? 'Measuring… the mic needs to hear the speakers a little. Play a song with drums and let the mic hear the room.'
    : 'Timing is measured by itself while a song plays (the mic needs to hear the speakers).';
}
function syncReset(){ autoSync.lag=null; autoSync.last=null; autoSync.acc=null; autoSync.wins=0; autoSync.status=''; localStorage.removeItem('kp.recLag'); applyRecMix(); }

/* Recording mix panel: Mic and Music faders (recording only), plus timing */
const recMix={ mic:+(localStorage.getItem('kp.recMic')||150), music:+(localStorage.getItem('kp.recMusic')||60), sync:+(localStorage.getItem('kp.recSync')||0) };
function applyRecMix(){
  $('mixMic').value=recMix.mic; $('mixMicVal').textContent=recMix.mic+'%';
  $('mixMusic').value=recMix.music; $('mixMusicVal').textContent=recMix.music+'%';
  $('mixSync').value=recMix.sync; $('mixSyncVal').textContent=(recMix.sync>0?'+':'')+recMix.sync+' ms';
  if(!rec.micGain || !engine.ctx) return;
  rec.micGain.gain.value=recMix.mic/100; rec.musicGain.gain.value=recMix.music/100;
  // The singer hears the song after the speaker delay, and his voice reaches us after the input delay;
  // delay our copy of the song by the same amount so voice and music line up. Timing slider fine-tunes it.
  const auto = autoSync.lag!=null ? autoSync.lag : (engine.ctx.outputLatency||engine.ctx.baseLatency||0.04)+(rec.inLatency||0.02);
  const want=Math.max(0, Math.min(0.99, auto+recMix.sync/1000));
  if(rec.active) autoSync.pending=true;   // never jump the delay in the middle of a take (it would click); next take gets it
  else { rec.musicDelay.delayTime.value=want; autoSync.pending=false; }
  syncNote();
}
for(const [id,key,store] of [['mixMic','mic','kp.recMic'],['mixMusic','music','kp.recMusic'],['mixSync','sync','kp.recSync']])
  $(id).oninput=e=>{ recMix[key]=+e.target.value; localStorage.setItem(store,recMix[key]); applyRecMix(); };
$('btnMix').onclick=()=>{ const p=$('mixPanel'); p.style.display = p.style.display==='none' ? 'block' : 'none'; };
$('btnMixClose').onclick=()=>{ $('mixPanel').style.display='none'; };
$('btnMixReset').onclick=()=>{ Object.assign(recMix,{mic:150,music:60,sync:0}); for(const k of ['kp.recMic','kp.recMusic','kp.recSync']) localStorage.removeItem(k); applyRecMix(); };
applyRecMix();

/* Recordings tab */
function showTab(which){
  for(const [t,v] of [['lib','libView'],['pl','plView'],['rec','recView']]) $(v).style.display = which===t ? '' : 'none';
  $('tabLib').classList.toggle('active',which==='lib'); $('tabPl').classList.toggle('active',which==='pl'); $('tabRec').classList.toggle('active',which==='rec');
  $('btnRecFolder').style.display=which==='rec'?'':'none';
  if(which==='rec') showRecordings();
  if(which==='pl') renderPlaylists();
}
$('tabLib').onclick=()=>showTab('lib'); $('tabPl').onclick=()=>showTab('pl'); $('tabRec').onclick=()=>showTab('rec');
function recAudioStop(){ recAudio.pause(); if(recAudio.src){ URL.revokeObjectURL(recAudio.src); recAudio.removeAttribute('src'); } recPlaying=null; }
recAudio.onended=()=>{ recAudioStop(); showRecordings(); };
const recState={ project: localStorage.getItem('kp.recProject')||'', target: localStorage.getItem('kp.recTarget')||'', projects:[] };
const mmss = s => { s=Math.round(s); const h=s/3600|0, m=(s%3600)/60|0; return (h?h+':'+String(m).padStart(2,'0'):m)+':'+String(s%60).padStart(2,'0'); };
const errText = e => String(e && e.message || e).replace(/^.*Error: /,'');
async function refreshProjects(){
  try{ recState.projects=await window.api.recProjects(); }catch(e){ recState.projects=[]; }
  const names=recState.projects.map(p=>p.name);
  if(recState.project && !names.includes(recState.project)) recState.project='';
  if(recState.target && !names.includes(recState.target)) recState.target='';
  for(const [id,val,loose] of [['recProject',recState.project,'Not in a project yet'],['recTarget',recState.target,'Not in a project (sort later)']]){
    const sel=$(id); sel.innerHTML='';
    const o=document.createElement('option'); o.value=''; o.textContent=loose; sel.appendChild(o);
    for(const p of recState.projects){ const x=document.createElement('option'); x.value=p.name; x.textContent='💿 '+p.name+'  ('+p.tracks+')'; sel.appendChild(x); }
    sel.value=val;
  }
  const inProj=!!recState.project;
  for(const id of ['btnProjRename','btnProjBurn','btnProjDelete']) $(id).style.display=inProj?'':'none';
}
$('recProject').onchange=e=>{ recState.project=e.target.value; localStorage.setItem('kp.recProject',recState.project); recAudioStop(); showRecordings(); };
$('recTarget').onchange=e=>{ recState.target=e.target.value; localStorage.setItem('kp.recTarget',recState.target);
  toast(recState.target ? 'New recordings will go into "'+recState.target+'".' : 'New recordings will be kept loose (not in a project).', 3500); };
$('btnProjNew').onclick=async()=>{
  const n=await askName('Name of the new project (CD), e.g. Gospel CD'); if(!n) return;
  try{ const p=await window.api.projCreate(n); recState.project=p; localStorage.setItem('kp.recProject',p);
    if(confirm('Put new recordings straight into "'+p+'"?')){ recState.target=p; localStorage.setItem('kp.recTarget',p); }
    await showRecordings(); toast('Project "'+p+'" made.',3000); }
  catch(e){ toast(errText(e),5000); }
};
$('btnProjRename').onclick=async()=>{
  const old=recState.project; if(!old) return;
  const n=await askName('Rename project', old); if(!n||n===old) return;
  try{ const p=await window.api.projRename(old,n); if(recState.target===old){ recState.target=p; localStorage.setItem('kp.recTarget',p); }
    recState.project=p; localStorage.setItem('kp.recProject',p); recAudioStop(); await showRecordings(); }
  catch(e){ toast(errText(e),5000); }
};
$('btnProjDelete').onclick=async()=>{
  const p=recState.project; if(!p) return;
  const info=recState.projects.find(x=>x.name===p);
  if(!confirm('Delete the project "'+p+'"'+(info&&info.tracks?' and its '+info.tracks+' recordings':'')+'? It goes to the Recycle Bin, so it can be brought back.')) return;
  recAudioStop(); await window.api.projDelete(p); recState.project=''; localStorage.setItem('kp.recProject',''); await showRecordings();
};
/* ---- Burn CD, all inside the app (Windows' own burning engine does the writing) ---- */
const burn={ project:null, tracks:[], phase:'idle', timer:null, dir:null };
const SECTORS_PER_SEC=75, GAP_SECTORS=150;   // CD audio: 75 sectors a second, 2-second gap per track
function burnUI(status, detail, pct, canBurn){
  $('burnStatus').textContent=status; $('burnDetail').textContent=detail||'';
  $('burnFill').style.width=(pct||0)+'%'; $('burnGo').disabled=!canBurn;
  const busyNow=burn.phase==='preparing'||burn.phase==='burning';
  $('burnClose').disabled=busyNow; $('burnLevel').disabled=busyNow||burn.phase==='done'; $('burnCheck').style.display=busyNow||burn.phase==='done'?'none':'';
  $('burnGo').style.display=burn.phase==='done'?'none':'';
}
async function burnCheck(){
  if(burn.phase!=='checking'&&burn.phase!=='waiting') return;
  const secs=burn.tracks.reduce((s,t)=>s+t.secs,0), need=Math.ceil(secs*SECTORS_PER_SEC)+GAP_SECTORS*burn.tracks.length;
  const r=await window.api.burnCheck();
  if(burn.phase!=='checking'&&burn.phase!=='waiting') return;
  const plan=burn.tracks.length+(burn.tracks.length===1?' song':' songs')+' · '+mmss(secs);
  const msgs={
    'not-windows':['Burning only works on the Windows computer.',''],
    'no-burner':['No CD burner found.','Plug in the USB DVD burner, wait a few seconds, then click Check again.'],
    'cannot-burn-cds':['This drive can’t burn music CDs.','The drive '+(r.burner||'')+' can read discs but not write CDs.'],
    'no-blank-cd':['Put a blank CD-R in the burner.','Found the burner'+(r.burner?' ('+r.burner+')':'')+'. Press its button to open the tray, put in a blank CD-R, close it, and wait a few seconds. This CD will be '+plan+'.'],
  };
  // say exactly what's wrong with the disc that's in there (IMAPI media types: 1 CD-ROM, 2 CD-R, 3 CD-RW, 4+ DVD/Blu-ray)
  if(r.reason==='no-blank-cd' && r.media!=null && r.media!==0){
    const m=r.media, put=' Take it out and put in a blank CD-R. This CD will be '+plan+'.';
    msgs['no-blank-cd'] = m===1 ? ['That’s a finished CD, not a blank one.', 'Store-bought and already-burned CDs can’t be written to.'+put]
      : m===2 && r.blank===false ? ['This CD-R has already been used.', 'A CD-R can only be burned once.'+put]
      : m===3 && r.blank===false ? ['This is a CD-RW with something already on it.', 'Use a blank CD-R (CD-RWs don’t play in many car stereos).'+put]
      : m>=4 ? ['That’s a DVD, not a CD.', 'Music CDs have to be burned on a CD-R.'+put]
      : ['The burner can’t use this disc.', (r.detail?'Windows says: '+r.detail+'.':'')+put];
  }
  if(r.reason==='no-blank-cd') window.api.log('info','burn check: '+JSON.stringify(r));
  if(r.type==='error'){ burn.phase='waiting'; burnUI('Couldn’t talk to the burner.', r.message+'  Click Check again.', 0, false); return; }
  if(r.reason!=='ready'){ burn.phase='waiting'; const [s,d]=msgs[r.reason]||['Not ready.','']; burnUI(s,d,0,false); return; }
  if(r.freeSectors && need>r.freeSectors){ burn.phase='waiting';
    burnUI('Too long for this CD.', 'These songs need '+mmss(need/SECTORS_PER_SEC)+' but the CD has room for '+mmss(r.freeSectors/SECTORS_PER_SEC)+'. Take a few songs out of the project, or move them to a second project.',0,false); return; }
  burn.phase='ready';
  burnUI('Ready to burn.', 'Blank CD found'+(r.burner?' in '+r.burner:'')+'. This CD will be '+plan+(r.freeSectors?' of '+mmss(r.freeSectors/SECTORS_PER_SEC)+'.':'.')+' Click Burn CD.',0,true);
}
async function openBurn(project){
  const tracks=await window.api.recList(project);
  if(!tracks.length) return toast('This project has no songs yet.');
  if(tracks.length>99) return toast('A CD can hold at most 99 songs.');
  Object.assign(burn,{project, tracks, phase:'checking'});
  $('burnTitle').textContent='💿 Burn CD: '+project;
  $('burnModal').style.display='flex';
  burnUI('Looking for the burner…','',0,false);
  await burnCheck();
  clearInterval(burn.timer); burn.timer=setInterval(()=>{ if(burn.phase==='waiting') burnCheck(); }, 5000);
}
/** Volume leveling for a CD: every song is brought to about the same loudness, so nobody has to
 *  grab the volume knob between tracks. Loudness = average power of the parts that aren't silent.
 *  Loud peaks that would go past full scale are rounded off gently instead of clipping. */
const LEVEL={ target:0.15 /* about -16 dB average */, maxBoost:4, minCut:0.25, knee:0.89 };
function levelGain(L,R){
  const block=17640 /* 0.4 s */; let sum=0, n=0;
  for(let o=0;o+block<=L.length;o+=block){ let e=0; for(let i=o;i<o+block;i++) e+=L[i]*L[i]+R[i]*R[i]; e/=2*block;
    if(e>1e-5 /* quieter than -50 dB is silence */){ sum+=e; n++; } }
  if(!n) return 1;
  return Math.max(LEVEL.minCut, Math.min(LEVEL.maxBoost, LEVEL.target/Math.sqrt(sum/n)));
}
const softClip = (x,k) => { const a=x<0?-x:x; if(a<=k) return x; const y=k+(1-k)*Math.tanh((a-k)/(1-k)); return x<0?-y:y; };
/** MP3 -> CD audio: 44.1 kHz, 16-bit stereo, at least 4 s, padded to whole 2352-byte sectors. */
async function toCdAudio(bytes, level){
  const ac=new OfflineAudioContext(2, 44100, 44100);
  const buf=await ac.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset+bytes.byteLength));
  const L=buf.getChannelData(0), R=buf.numberOfChannels>1?buf.getChannelData(1):L;
  let frames=Math.max(buf.length, 4*44100); frames=Math.ceil(frames/588)*588;
  const out=new Int16Array(frames*2), g=level?levelGain(L,R):1, k=LEVEL.knee;
  for(let i=0;i<buf.length;i++){ const l=Math.max(-1,Math.min(1,softClip(L[i]*g,k))), r=Math.max(-1,Math.min(1,softClip(R[i]*g,k)));
    out[2*i]=l<0?l*0x8000:l*0x7FFF; out[2*i+1]=r<0?r*0x8000:r*0x7FFF; }
  return new Uint8Array(out.buffer);
}
$('burnGo').onclick=async()=>{
  if(burn.phase!=='ready') return;
  clearInterval(burn.timer);
  if(song && isPlaying()) pause();
  if(rec.active) stopRecording();
  recAudioStop();
  burn.phase='preparing';
  const n=burn.tracks.length;
  try{
    burn.dir=await window.api.burnPrepare();
    for(let i=0;i<n;i++){
      burnUI('Getting the songs ready… '+(i+1)+' of '+n, burn.tracks[i].title, Math.round(15*i/n), false);
      const pcm=await toCdAudio(await window.api.recRead(burn.project, burn.tracks[i].name), $('burnLevel').checked);
      await window.api.burnWrite(burn.dir, i+1, pcm);
    }
    burn.phase='burning';
    burnUI('Burning… please wait.', 'Don’t unplug the burner or close the app.', 15, false);
    const r=await window.api.burnStart(burn.dir, burn.project);
    if(r.type==='done'){ burn.phase='done'; burnUI('✓ Done! The CD is ready.', 'It popped out of the burner. It plays in any CD player.', 100, false); toast('CD finished: '+burn.project, 6000); }
    else if(r.type==='status'){ burn.phase='waiting';   // the disc or burner went away before writing started: nothing was written
      burnUI(r.reason==='no-burner'?'The burner was unplugged.':'The blank CD was taken out.', 'Nothing was written. Put it back and click Check again.', 0, false); }
    else { burn.phase='waiting'; noteError('CD burn failed: '+(r.message||r.reason));
      burnUI('The CD didn’t finish.', (r.message||'')+'  That disc may not be usable. Put in a new blank CD-R and click Check again. (A report was noted; you can send it with Report a Problem.)', 0, false); }
  }catch(e){
    burn.phase='waiting'; window.api.burnCleanup(burn.dir); noteError('CD prepare failed: '+errText(e));
    burnUI('Couldn’t get the songs ready.', errText(e), 0, false);
  }
};
window.api.onBurnEvent(ev=>{
  const n=burn.tracks.length;
  if(ev.type==='track') burnUI('Burning song '+ev.n+' of '+ev.of+'…', (burn.tracks[ev.n-1]||{}).title+'  ·  Don’t unplug the burner or close the app.', 15+Math.round(80*(ev.n-1)/ev.of), false);
  if(ev.type==='closing') burnUI('Finishing the CD…', 'This last step can take a minute or two.', 96, false);
});
$('burnCheck').onclick=()=>{ if(burn.phase==='waiting'||burn.phase==='ready'){ burn.phase='checking'; burnUI('Checking…','',0,false); burnCheck(); } };
$('burnClose').onclick=()=>{ if(burn.phase==='preparing'||burn.phase==='burning') return; clearInterval(burn.timer); burn.phase='idle'; $('burnModal').style.display='none'; };
$('btnProjBurn').onclick=()=>{ if(recState.project) openBurn(recState.project); };
$('btnRecFolder').onclick=()=>window.api.recFolder(recState.project||null);

async function showRecordings(){
  await refreshProjects();
  const proj=recState.project||null, box=$('recList');
  let list=[]; try{ list=await window.api.recList(proj); }catch(e){ noteError('list recordings: '+errText(e)); }
  const total=list.reduce((s,t)=>s+t.secs,0);
  $('recInfoLine').textContent=''; $('recInfoLine').style.color='';
  if(proj){ const over=total>80*60;
    $('recInfoLine').textContent=list.length+(list.length===1?' track':' tracks')+' · '+mmss(total)+(over?' — too long for one CD (80:00)':' of 80:00 on a CD');
    if(over) $('recInfoLine').style.color='var(--red)'; }
  box.innerHTML='';
  if(!list.length){ box.innerHTML = proj
      ? '<div class="empty">No songs in this project yet.<br>Pick it next to “New recordings go to” and record, or move recordings in with 💿.</div>'
      : '<div class="empty">No loose recordings.<br>Pick the mixer under "Record from", turn on ● REC, and sing a song.</div>'; return; }
  list.forEach((r,i)=>{
    const row=document.createElement('div'); row.className='row';
    const playing=recPlaying===r.name;
    row.innerHTML=(proj?`<span class="num">${i+1}</span>`:'')+`<button title="${playing?'Stop':'Listen'}">${playing?'■':'▶'}</button><div class="name"><div class="t"></div><div class="meta"></div></div>
      <button title="Rename">✏️</button>`+(proj?'<button title="Move up">▲</button><button title="Move down">▼</button>':'')+
      `<button title="Move into a CD project, or back out">💿</button><button title="Show in folder">📂</button><button title="Delete (moves it to the Recycle Bin)">🗑</button>`;
    row.querySelector('.t').textContent=r.title; row.title=r.name;
    row.querySelector('.meta').textContent=mmss(r.secs)+' · '+new Date(r.time).toLocaleString();
    const b=[...row.querySelectorAll('button')]; let k=0;
    const play=b[k++], ren=b[k++], up=proj?b[k++]:null, down=proj?b[k++]:null, mv=b[k++], show=b[k++], del=b[k++];
    play.onclick=async()=>{
      if(playing){ recAudioStop(); return showRecordings(); }
      if(song && isPlaying()) pause();
      recAudioStop();
      const bytes=await window.api.recRead(proj, r.name);
      recAudio.src=URL.createObjectURL(new Blob([bytes],{type:'audio/mpeg'})); recPlaying=r.name;
      recAudio.volume=$('vol').value/100; recAudio.play(); showRecordings();
    };
    ren.onclick=async()=>{ const n=await askName('New name for this recording', r.title); if(!n||n===r.title) return;
      if(recPlaying===r.name) recAudioStop();
      try{ await window.api.recRename(proj, r.name, n); }catch(e){ toast(errText(e),5000); } showRecordings(); };
    const swap=async j=>{ const order=list.map(x=>x.name); [order[i],order[j]]=[order[j],order[i]]; if(recPlaying) recAudioStop();
      await window.api.recReorder(proj, order); showRecordings(); };
    if(up) up.onclick=()=>{ if(i>0) swap(i-1); };
    if(down) down.onclick=()=>{ if(i<list.length-1) swap(i+1); };
    mv.onclick=async()=>{
      const items=recState.projects.filter(p=>p.name!==proj).map(p=>({label:'💿 '+p.name+'  ('+p.tracks+')', value:p.name}));
      if(proj) items.unshift({label:'Take it out of "'+proj+'" (not in a project)', value:'__loose__'});
      let v=await pickFrom('Move "'+r.title+'" to:', items, '+ New Project'); if(!v) return;
      if(v==='__new__'){ const n=await askName('Name of the new project (CD)'); if(!n) return; try{ v=await window.api.projCreate(n); }catch(e){ return toast(errText(e),5000); } }
      if(recPlaying===r.name) recAudioStop();
      try{ await window.api.recMove(proj, r.name, v==='__loose__'?null:v); }catch(e){ return toast(errText(e),5000); }
      toast(v==='__loose__' ? 'Moved out of the project.' : 'Moved to "'+v+'".', 3500);
      showRecordings();
    };
    show.onclick=()=>window.api.recShow(proj, r.name);
    del.onclick=async()=>{ if(!confirm('Move "'+r.title+'" to the Recycle Bin?')) return;
      if(recPlaying===r.name) recAudioStop(); await window.api.recDelete(proj, r.name); showRecordings(); };
    box.appendChild(row);
  });
}
refreshProjects();

/* Backup: every recording and project is copied to a second place (a USB stick or the big song drive),
   automatically after each take and every 10 minutes. Nothing is ever deleted from the backup. */
const backup={ dir: localStorage.getItem('kp.backupDir')||'', running:false, again:false, last:+(localStorage.getItem('kp.backupAt')||0), status:'' };
function backupLine(){   // the 💾 button shows the backup's state; its tooltip has the details
  const B=$('btnBackup'), t=backup.last?new Date(backup.last).toLocaleString([], {weekday:'short', hour:'numeric', minute:'2-digit'}):'';
  let text, tip, bad=false;
  if(!backup.dir){ text='💾 Set Up Backup'; tip='Your recordings are only on this computer. Click to pick a USB stick or the big drive to keep a copy on.'; bad=true; }
  else if(backup.status==='missing'){ text='💾 Backup drive not plugged in'; tip='Backup goes to '+backup.dir+'. Plug that drive in; it catches up by itself. Click to try now.'; bad=true; }
  else if(backup.status==='error'){ text='💾 Backup didn’t work'; tip='Click to try again.'; bad=true; }
  else { text='💾 Backed up'+(t?' '+t:''); tip='Copied to '+backup.dir+'. Click to back up right now.'; }
  B.textContent=text; B.title=tip; B.classList.toggle('bad',bad);
  $('btnBackupChange').style.display=backup.dir?'':'none';
}
async function runBackup(loud){
  if(!backup.dir) return;
  if(backup.running){ backup.again=true; return; }
  backup.running=true;
  try{
    do{ backup.again=false;
      const r=await window.api.backupRun(backup.dir);
      backup.status='ok'; backup.last=Date.now(); localStorage.setItem('kp.backupAt', backup.last);
      if(loud) toast(r.copied ? 'Backed up '+r.copied+' new or changed file'+(r.copied===1?'':'s')+'. Everything is in '+r.folder : 'Backup is up to date ('+r.total+' files).', 5000);
    } while(backup.again);
  }catch(e){ const missing=/isn’t plugged in/.test(errText(e));
    backup.status=missing?'missing':'error'; if(!missing) noteError('backup: '+errText(e));
    if(loud) toast(missing ? 'The backup drive isn’t plugged in. Plug it in and try again.' : 'Backup didn’t work: '+errText(e), 7000); }
  finally{ backup.running=false; backupLine(); }
}
const autoBackup=()=>runBackup(false);
async function pickBackup(){ const d=await window.api.backupPick(); if(!d) return false;
  backup.dir=d; backup.status=''; localStorage.setItem('kp.backupDir', d); backupLine(); return true; }
$('btnBackup').onclick=async()=>{ if(!backup.dir && !(await pickBackup())) return; runBackup(true); };
$('btnBackupChange').onclick=async()=>{ if(await pickBackup()) runBackup(true); };
backupLine(); setTimeout(autoBackup, 8000); setInterval(autoBackup, 10*60*1000);

/* ================= TV SCREEN ================= */
let tv=null, tvCanvas=null;
function openTV(){
  if(tv && !tv.closed){ tv.focus(); return; }
  tv=window.open('','karaoke_tv');
  if(!tv){ toast('Could not open the TV screen.'); return; }
  tv.document.open();
  tv.document.write(`<!DOCTYPE html><title>The Butcher Karaoke – TV Screen</title><style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
    canvas{width:100%;height:100%;display:block}</style><canvas id="c"></canvas>
    <div id="h" style="position:fixed;left:0;right:0;bottom:20px;text-align:center;color:#888;font:18px Segoe UI,sans-serif">Double-click to go full screen</div>`);
  tv.document.close();
  tvCanvas=tv.document.getElementById('c');
  const hint=tv.document.getElementById('h');
  const syncHint=()=>{ if(!tv || tv.closed) return; const fs=!!tv.document.fullscreenElement || (tv.innerHeight>=tv.screen.height-2 && tv.innerWidth>=tv.screen.width-2);
    hint.style.display=fs?'none':''; tv.document.body.style.cursor=fs?'none':''; };
  tv.document.addEventListener('dblclick',()=>window.api.tvFullscreen());
  tv.addEventListener('resize',syncHint); setTimeout(syncHint,300);
  const loop=()=>{ if(tv && !tv.closed){ tick(); tv.requestAnimationFrame(loop); } }; tv.requestAnimationFrame(loop);
}
$('btnTV').onclick=openTV;
window.api.onTvChanged(connected=>{
  if(connected){ if(tv && !tv.closed) tv.close(); setTimeout(openTV, 800); toast('TV connected: lyrics screen opened on it.'); }
  else toast('TV disconnected. Click 📺 TV Screen after plugging it back in.', 6000);
});

function fit(ctx, W, H, src, sw, sh, smooth){
  const s=Math.min(W/sw, H/sh), w=sw*s, h=sh*s;
  ctx.imageSmoothingEnabled=smooth; ctx.drawImage(src,(W-w)/2,(H-h)/2,w,h);
}
/* TV picture: "Fit" keeps the original shape (black bars on a wide TV); "Stretch" fills the whole screen.
   Stretched CD+G also leaves out the blank safety border every CD+G has, so the words come out bigger. */
let tvStretch = localStorage.getItem('kp.tvStretch')!=='0';   // on unless turned off
function tvStretchUI(){ $('btnStretch').classList.toggle('active',tvStretch);
  $('btnStretch').textContent = tvStretch ? '↔ Stretched' : '↔ Stretch';
  $('btnStretch').title = tvStretch ? 'The TV picture fills the whole screen. Click to keep the original shape instead.' : 'Fill the whole TV screen (no black bars on the sides)'; }
$('btnStretch').onclick=()=>{ tvStretch=!tvStretch; localStorage.setItem('kp.tvStretch', tvStretch?'1':'0'); tvStretchUI(); if(tvCanvas) tvCanvas._drawn=null; };
tvStretchUI();
function drawScreen(canvas, stretch){
  const W=canvas.width, H=canvas.height;
  // what would be drawn; skip the redraw when it's the same as last time (videos change every frame)
  const n0=!song&&nextItem();
  const key = song&&song.kind==='video' ? 'v'+video.currentTime : song&&song.kind==='cdg' ? 'c'+cdg.version : song&&song.kind==='lrc' ? 'l'+Math.round(engine.position()*30) : song ? 's'+song.item.name : 'i'+(n0?n0.name:'');
  if(canvas._drawn===key+W+'x'+H) return; canvas._drawn=key+W+'x'+H;   // (Stretch clears _drawn when it changes)
  const c=canvas.getContext('2d');
  c.fillStyle='#000'; c.fillRect(0,0,W,H);
  if(song && song.kind==='video' && video.videoWidth){
    if(stretch){ c.imageSmoothingEnabled=true; c.drawImage(video,0,0,W,H); } else fit(c,W,H,video,video.videoWidth,video.videoHeight,true); return; }
  if(song && song.kind==='cdg'){
    if(stretch){ c.imageSmoothingEnabled=false; c.drawImage(cdg.canvas,6,12,288,192,0,0,W,H); } else fit(c,W,H,cdg.canvas,300,216,false); return; }
  if(song && song.kind==='lrc'){ drawLyrics(c, W, H, song, engine.position()); return; }
  c.textAlign='center'; c.fillStyle='#fff';
  if(song){ c.font=`600 ${H/12|0}px Segoe UI,sans-serif`; wrapText(c, song.item.name, W/2, H/2, W*0.9, H/10); return; }
  const n=nextItem();
  c.fillStyle='#f2b134'; c.font=`600 ${H/10|0}px Segoe UI,sans-serif`; c.fillText('🎤 The Butcher Karaoke', W/2, H*0.38);
  if(n){ c.fillStyle='#fff'; c.font=`${H/18|0}px Segoe UI,sans-serif`; c.fillText('Up next', W/2, H*0.55);
    c.fillStyle='#fff'; c.font=`600 ${H/14|0}px Segoe UI,sans-serif`; wrapText(c, n.name, W/2, H*0.66, W*0.9, H/12); }
}
/* Made-karaoke lyrics: timed lines (LRC). The line being sung lights up gold from left to right;
   the next two lines wait below in white. Title and a count-in before the singing starts. */
function parseLrc(text){
  const lines=[]; let off=0, ti='', ar='', key='', bpm=0;
  for(const raw of String(text).replace(/^\ufeff/,'').split(/\r?\n/)){
    const m=raw.match(/^\[(ti|ar|offset|key|bpm):(.*)\]\s*$/i); if(m){ const k=m[1].toLowerCase(), v=m[2].trim();
      if(k==='offset') off=(+v||0)/1000; else if(k==='ti') ti=v; else if(k==='ar') ar=v; else if(k==='key') key=v; else bpm=+v||0; continue; }
    const stamps=[...raw.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)]; if(!stamps.length) continue;
    const words=raw.replace(/\[[^\]]*\]/g,'').trim();
    for(const s of stamps) lines.push({t:+s[1]*60 + parseFloat(s[2].replace(':','.')), text:words});
  }
  lines.sort((a,b)=>a.t-b.t); for(const l of lines) l.t=Math.max(0,l.t-off);
  return {lines:lines.filter(l=>l.text), ti, ar, key, bpm};
}
const KEYS=['C','C#','D','Eb','E','F','F#','G','Ab','A','Bb','B'];
function keyLine(key, shift){   // "Key of G", or "Key of G · singing in F" after a key change
  const m=String(key).match(/^([A-G][#b]?)(.*)$/), i=m?KEYS.indexOf(m[1]):-1;
  if(!shift || i<0) return 'Key of '+key;
  return 'Key of '+key+'  ·  singing in '+KEYS[((i+shift)%12+12)%12]+m[2];
}
// count-in pace: one block per beat, kept between 60 and 120 beats a minute (fast songs count every other beat)
function countBeat(bpm){ if(!bpm) return 1; while(bpm>120) bpm/=2; while(bpm<60) bpm*=2; return 60/bpm; }
function drawCountIn(c, W, H, left, beat){   // 4 blocks; one goes out each beat, the last one at the first word
  const n=4, on=Math.min(n, Math.ceil(left/beat)), size=H*0.09, gap=size*0.45, x0=W/2-(n*size+(n-1)*gap)/2, y=H*0.66;
  for(let i=0;i<n;i++){ const x=x0+i*(size+gap);
    c.lineWidth=Math.max(2,size/12); c.strokeStyle='#FFD23F'; c.fillStyle='#FFD23F';
    if(i<on) c.fillRect(x,y,size,size); else c.strokeRect(x,y,size,size); }
}
function drawLyrics(c, W, H, sg, pos){
  const g=c.createLinearGradient(0,0,0,H); g.addColorStop(0,'#0b1d5c'); g.addColorStop(1,'#050b26'); c.fillStyle=g; c.fillRect(0,0,W,H);
  const L=(sg.lyrics&&sg.lyrics.lines)||[], s=sg.s||{}, fontFor=px=>`700 ${px|0}px Segoe UI,Arial,sans-serif`;
  c.textAlign='center'; c.textBaseline='middle';
  let i=-1; for(let k=0;k<L.length;k++){ if(L[k].t<=pos) i=k; else break; }
  const next=L[i+1];
  // title card before the singing (and in long gaps), with a count-in for the last 3 seconds
  // title card: before the first line, and in long instrumental breaks (count-in blocks before the singing comes back)
  const lineDone = l => Math.max(3, l.text.length*0.12), beat=countBeat((sg.lyrics||{}).bpm);
  const inBreak = i>=0 && next && (next.t-L[i].t) > lineDone(L[i]) + 4*beat + 2 && pos > L[i].t + lineDone(L[i]);
  if(!L.length || i<0 || inBreak){
    const ly=sg.lyrics||{};
    c.fillStyle='#FFD23F'; c.font=fontFor(H/11); c.fillText(s.title||sg.item.name, W/2, H*0.30, W*0.92);
    c.fillStyle='#FFFFFF'; c.font=fontFor(H/16); c.fillText(s.artist||'', W/2, H*0.43, W*0.92);
    if(ly.key){ c.font=fontFor(H/20); c.fillText(keyLine(ly.key, sg.item.key), W/2, H*0.53, W*0.92); }
    if(!L.length){ c.font=fontFor(H/22); c.fillText('♪ No lyrics for this song yet ♪', W/2, H*0.70, W*0.92); return; }
    if(next){ const left=next.t-pos, beat=countBeat(ly.bpm), count=4*beat;
      if(left<=count){ drawCountIn(c, W, H, left, beat); }
      else { c.font=fontFor(H/18); c.fillStyle='#FFFFFF'; c.fillText(next.text, W/2, H*0.74, W*0.92); } }
    return;
  }
  const show=[L[i], L[i+1], L[i+2]].filter(Boolean);
  let px=H/9; c.font=fontFor(px); const widest=Math.max(...show.map(l=>c.measureText(l.text).width)); if(widest>W*0.92) px*=W*0.92/widest;
  const ys=[H*0.40, H*0.58, H*0.74];
  show.forEach((l,k)=>{
    c.font=fontFor(k===2?px*0.85:px); const y=ys[k], w=c.measureText(l.text).width, x0=W/2-w/2;
    c.lineWidth=Math.max(2,px/12); c.strokeStyle='#000'; c.strokeText(l.text, W/2, y);
    c.fillStyle='#FFFFFF'; c.fillText(l.text, W/2, y);
    if(k===0){   // sung part in gold, wiping across over the line's time
      const end=L[i+1]?L[i+1].t:l.t+Math.max(2,l.text.length*0.12), dur=Math.min(end-l.t, Math.max(1.2,l.text.length*0.11));
      const p=Math.max(0,Math.min(1,(pos-l.t)/dur));
      if(p>0){ c.save(); c.beginPath(); c.rect(x0-4,y-px,(w+8)*p,px*2); c.clip(); c.fillStyle='#FFD23F'; c.fillText(l.text, W/2, y); c.restore(); }
    }
  });
}
function wrapText(c, t, x, y, maxW, lh){
  const words=t.split(' '), lines=[]; let l='';
  for(const w of words){ const tl=l?l+' '+w:w; if(c.measureText(tl).width>maxW && l){ lines.push(l); l=w; } else l=tl; }
  lines.push(l); lines.slice(0,3).forEach((ln,i)=>c.fillText(ln,x,y+i*lh));
}

/* ================= MAIN LOOP ================= */
let lastTick=0, lastAwake=null;
const lastVals={};   // only touch the page when a value actually changes
function setText(id,v){ if(lastVals[id]!==v){ lastVals[id]=v; $(id).textContent=v; } }
function setIf(id,prop,v){ const k=id+'.'+prop; if(lastVals[k]!==v){ lastVals[k]=v; $(id).style[prop]=v; } }
function tick(){
  const now=performance.now(); if(now-lastTick<12) return; lastTick=now;
  const p=pos(), d=dur();
  if(song){
    if(song.kind==='cdg') cdg.update(p);
    if(song.kind==='video' && !usesElement()){
      if(video.playbackRate!==engine.tempo) video.playbackRate=engine.tempo;
      if(engine.playing){ if(video.paused) video.play().catch(()=>{}); if(Math.abs(video.currentTime-p)>0.3) video.currentTime=p; }
      else if(!video.paused) video.pause();
    }
  }
  setIf('fill','width', d? (p/d*100).toFixed(2)+'%' : '0');
  recTick();
  setText('tCur',fmt(p)); setText('tDur',fmt(d));
  if(song) setText('btnPlay', isPlaying()?'❚❚':'▶');
  const awake = !!((song && isPlaying()) || (tv && !tv.closed) || rec.active || burn.phase==='preparing' || burn.phase==='burning');
  if(awake!==lastAwake){ lastAwake=awake; window.api.keepAwake(awake); }
  if(pCanvas.style.display!=='none') drawScreen(pCanvas);
  if(tv && !tv.closed && tvCanvas){
    const dpr=tv.devicePixelRatio||1, W=Math.round(tv.innerWidth*dpr), H=Math.round(tv.innerHeight*dpr);
    if(tvCanvas.width!==W||tvCanvas.height!==H){ tvCanvas.width=W; tvCanvas.height=H; }
    drawScreen(tvCanvas, tvStretch);
  }
}
(function loop(){ tick(); requestAnimationFrame(loop); })();
setInterval(tick, 250); // keeps going even if this window is minimized
window.addEventListener('beforeunload', ()=>{ if(tv && !tv.closed) tv.close(); });

renderPlaylist(); updateKeyUI(); listOutputs(); listInputs(); updateRecUI();
(async()=>{
  try{ saved=await window.api.plGet(); if(!saved||!Array.isArray(saved.lists)) saved={lists:[]}; }catch(e){ saved={lists:[]}; }
  try{ sppNames=await window.api.sppNames(); }catch(e){}
  try{ sppAvailable=await window.api.sppFound(); }catch(e){}
  await loadIndex();
  if(!folders.length){ $('btnFolder').click(); } else rescan(null,true);   // opens instantly, then checks for new songs
  if(await window.api.hasTV()) openTV();   // TV plugged in: put lyrics screen on it right away
  document.title='The Butcher Karaoke '+(await window.api.version());
})();
/* ================= UPDATES =================
   New versions download in the background from GitHub. They install when the app is closed,
   so an update never interrupts a song. "Restart and update now" installs right away. */
window.api.onUpdateReady(v=>{
  $('updateText').textContent='A new version ('+v+') is ready. It installs automatically next time the app is closed.';
  $('update').style.display='flex';
});
$('btnUpdate').onclick=async()=>{
  if(burn.phase==='preparing'||burn.phase==='burning') return toast('Wait until the CD is finished, then update.', 5000);
  if(song && isPlaying() && !confirm('A song is playing. Stop it and restart to update now?')) return;
  stopSong(); busy(true,'Saving and restarting…'); await recordingsSettled(); window.api.installUpdate();
};
window.api.onAppClosing(async()=>{
  if(rec.active || rec.pending.length){ stopSong(); busy(true,'Saving the recording…'); await recordingsSettled(); }
  window.api.closeReady();
});

/* ================= PROBLEM REPORTS ================= */
window.__kpState=()=>({
  songs: libList.length,
  folders: folders.map(f=>({name:f.name, online:f.online, files:f.count})),
  playing: song ? {name:song.item.name, kind:song.kind, key:song.item.key, tempo:song.item.tempo, level:song.level&&dB(song.level), leveling:normOn, at:Math.round(pos())+'s of '+Math.round(dur())+'s'} : null,
  playlist: playlist.length, soundTo: $('outDev').selectedOptions[0]?.textContent, recordFrom: $('inDev').selectedOptions[0]?.textContent,
  recording: rec.active, recordArmed: rec.armed, outputRate: engine.ctx ? engine.ctx.sampleRate : null,
  tvOpen: !!(tv && !tv.closed), errorsThisSession: earlyErrors.length, recentErrors: earlyErrors.slice(-5),
});
$('btnReport').onclick=()=>{ $('reportText').value=''; $('reportStatus').textContent=''; $('btnReportSend').disabled=false; $('reportModal').style.display='flex'; $('reportText').focus(); };
$('btnReportCancel').onclick=()=>{ $('reportModal').style.display='none'; };
$('btnLogs').onclick=()=>window.api.openLogs();
$('btnReportSend').onclick=async()=>{
  $('btnReportSend').disabled=true; $('reportStatus').textContent='Sending…';
  const r=await window.api.sendReport({ description:$('reportText').value.trim(), state:window.__kpState(), kind:'report' });
  if(r.ok){ $('reportStatus').textContent='✓ Sent. Thank you!'; earlyErrors.length=0; $('btnReport').classList.remove('alert'); $('btnReport').textContent='⚠ Report a Problem';
    setTimeout(()=>{ $('reportModal').style.display='none'; },1500); }
  else { $('reportStatus').textContent = /not set up/.test(r.reason||'')
      ? 'Saved on this computer. (Sending isn’t set up in this version yet; it will go out after the next update.)'
      : 'Saved. It will send automatically next time there is internet.';
    $('btnReportSend').disabled=false; }
};

/* ================= USER GUIDE ================= */
function openGuide(section){
  $('guideModal').style.display='flex';
  const el = section && document.getElementById(section);
  if(el) el.scrollIntoView(); else $('guideBody').scrollTop=0;
}
$('btnGuide').onclick=()=>openGuide();
$('btnGuideClose').onclick=()=>{ $('guideModal').style.display='none'; };
// table of contents links scroll inside the guide (never navigate the window)
$('guideToc').addEventListener('click', e=>{ const a=e.target.closest('a'); if(!a) return; e.preventDefault();
  document.getElementById(a.getAttribute('href').slice(1)).scrollIntoView({behavior:'smooth'}); });
window.api.onOpenGuide && window.api.onOpenGuide(()=>openGuide());

window.__kp={parseLrc,drawLyrics,syncChunk,autoSync,syncAccumulate,syncPeak,syncReset,songLevel,engine,cdg,library:()=>library,playItem,playlist:()=>playlist,loadIndex,rescan,parseName,song:()=>song,tv:()=>tv,rec,recMix,applyRecMix,saved:()=>saved,recState,showRecordings,burn,toCdAudio,backup,runBackup,showTake,lastTake:()=>lastTake,songPrefs:()=>songPrefs,renderPlaylist};

$('burnLevel').checked=localStorage.getItem('kp.burnLevel')!=='0'; $('burnLevel').onchange=e=>localStorage.setItem('kp.burnLevel', e.target.checked?'1':'0');

$('syncRedo').onclick=()=>{ syncReset(); toast('Timing will be measured again during the next song.', 4000); };
syncNote();

for(const r of document.querySelectorAll('input[name=ytMode]')) r.onchange=()=>{ localStorage.setItem('kp.ytMode', r.value); ytUI($('ytStatus').textContent); };
{ const m=localStorage.getItem('kp.ytMode'); const r=m&&document.querySelector('input[name=ytMode][value='+m+']'); if(r) r.checked=true; }
$('ytModel').value=localStorage.getItem('kp.ytModel')||'karaoke'; $('ytModel').onchange=e=>localStorage.setItem('kp.ytModel', e.target.value);
$('ytHide').onclick=()=>{ $('ytModal').style.display='none'; toast('Still working on it. You’ll get a message when it’s ready.', 5000); };
