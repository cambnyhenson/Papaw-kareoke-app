// WMA songs: Chromium (what the app plays through) has no WMA decoder, so each WMA is converted once
// to a WAV file with Windows' own media engine (Media Foundation, the same one Windows Media Player and
// Show Presenter use) and kept in a small cache. Later plays use the cached copy straight away.
const { app } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { execFile } = require('child_process');

const CACHE_LIMIT = 400 * 1024 * 1024;   // about 10 songs as WAV; oldest are removed first
const cacheDir = () => path.join(app.getPath('userData'), 'wma-cache');

const PS = String.raw`
param([string]$In, [string]$Dir, [string]$Name)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Media.Transcoding.MediaTranscoder, Windows.Media.Transcoding, ContentType = WindowsRuntime]
  $null = [Windows.Media.MediaProperties.MediaEncodingProfile, Windows.Media.MediaProperties, ContentType = WindowsRuntime]
  $ext = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
  $asOp = $ext | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') } | Select-Object -First 1
  $asAct = $ext | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncActionWithProgress' + [char]96 + '1') } | Select-Object -First 1
  function Await($op, [Type]$t) { $task = $asOp.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(-1); $task.Result }
  $src = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($In)) ([Windows.Storage.StorageFile])
  $folder = Await ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync($Dir)) ([Windows.Storage.StorageFolder])
  $dst = Await ($folder.CreateFileAsync($Name, [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) ([Windows.Storage.StorageFile])
  $profile = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateWav([Windows.Media.MediaProperties.AudioEncodingQuality]::High)
  $tc = New-Object Windows.Media.Transcoding.MediaTranscoder
  $prep = Await ($tc.PrepareFileTranscodeAsync($src, $dst, $profile)) ([Windows.Media.Transcoding.PrepareTranscodeResult])
  if (-not $prep.CanTranscode) { throw ('Windows could not read this WMA file (' + $prep.FailureReason + ')') }
  $task = $asAct.MakeGenericMethod([double]).Invoke($null, @($prep.TranscodeAsync())); $null = $task.Wait(-1)
  [Console]::Out.WriteLine('ok')
} catch {
  $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
  [Console]::Error.WriteLine($e.Message); exit 1
}
`;

const busy = new Map();   // one conversion per file at a time (play + pre-load can ask together)

async function prune(keep) {
  let files = [];
  try { files = await Promise.all((await fsp.readdir(cacheDir())).filter(n => n.endsWith('.wav') && !n.endsWith('.part.wav')).map(async n => {
    const f = path.join(cacheDir(), n), st = await fsp.stat(f); return { f, size: st.size, used: st.atimeMs }; })); } catch { return; }
  files.sort((a, b) => b.used - a.used);
  let total = 0;
  for (const x of files) { total += x.size; if (total > CACHE_LIMIT && x.f !== keep) await fsp.unlink(x.f).catch(() => {}); }
}

/** Path of a playable WAV for this WMA file (converting it the first time). */
async function toWav(full) {
  if (process.platform !== 'win32') throw new Error('WMA files only play on the Windows computer');
  const st = await fsp.stat(full);
  const id = crypto.createHash('sha1').update(full.toLowerCase() + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 20);
  const out = path.join(cacheDir(), id + '.wav');
  try { const now = new Date(); await fsp.utimes(out, now, (await fsp.stat(out)).mtime); return out; } catch {}   // cached (mark as used)
  if (busy.has(out)) return busy.get(out);
  const job = (async () => {
    await fsp.mkdir(cacheDir(), { recursive: true });
    const script = path.join(app.getPath('temp'), 'butcher-karaoke-wma.ps1');
    await fsp.writeFile(script, '﻿' + PS, 'utf8');
    const tmp = id + '.part.wav';
    await new Promise((res, rej) => execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, full, cacheDir(), tmp],
      { windowsHide: true, timeout: 120000 },
      (err, _out, errOut) => err ? rej(new Error(String(errOut || '').trim() || 'Windows could not convert this WMA file')) : res()));
    await fsp.rename(path.join(cacheDir(), tmp), out);
    prune(out);
    return out;
  })().finally(() => busy.delete(out));
  busy.set(out, job);
  return job;
}

module.exports = { toWav };
