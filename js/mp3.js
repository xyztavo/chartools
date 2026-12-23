'use strict';

// ============================================================
// MP3 -> draft chart client pipeline
//   1. decode audio locally with Web Audio (nothing is uploaded)
//   2. analyze BPM / beat phase / onsets (audio-analysis.js)
//   3. POST only the compact feature payload to /api/chart
//      (Cloudflare Worker in production, dev-server locally)
// ============================================================

import {
  analyzeMono,
  downmixAndResample,
  ANALYSIS_SAMPLE_RATE
} from './audio-analysis.js';

const AUDIO_FILE_LIMIT_BYTES = 40 * 1024 * 1024;

export function titleFromAudioFileName(name) {
  const base = String(name || '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || 'Faixa sem título';
}

function decodeError(err) {
  const text = String((err && (err.message || err.name)) || err || '');
  return new Error('Não foi possível decodificar este áudio no navegador' + (text ? ` (${text})` : '') + '. Tente um MP3/OGG/WAV válido.');
}

/**
 * Decode an AudioFile and return mono PCM downsampled to 11025 Hz.
 * OfflineAudioContext does not need user gesture or audio output.
 */
export async function decodeAudioFileForAnalysis(file, onProgress) {
  if (!file) throw new Error('Nenhum arquivo de áudio.');
  if (file.size > AUDIO_FILE_LIMIT_BYTES) {
    throw new Error('Áudio muito grande para o teste (máximo de 40 MB).');
  }
  let bytes;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    throw new Error('Não foi possível ler o arquivo de áudio.');
  }

  if (onProgress) onProgress(0.03);
  const AudioCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AudioCtx) {
    throw new Error('Este navegador não suporta decodificação de áudio (OfflineAudioContext indisponível).');
  }

  let audioBuffer;
  try {
    const ctx = new AudioCtx(1, 1, 22050);
    // decodeAudioData detaches the input buffer, so pass a copy and keep bytes usable.
    audioBuffer = await ctx.decodeAudioData(bytes.slice(0));
  } catch (err) {
    throw decodeError(err);
  }
  if (!audioBuffer || !audioBuffer.length) throw decodeError('buffer vazio');

  const channelCount = Math.min(2, audioBuffer.numberOfChannels);
  const channels = [];
  for (let c = 0; c < channelCount; c++) channels.push(audioBuffer.getChannelData(c));

  const mono = downmixAndResample(channels, audioBuffer.sampleRate, ANALYSIS_SAMPLE_RATE);
  if (onProgress) onProgress(0.09);
  return {
    samples: mono,
    sampleRate: ANALYSIS_SAMPLE_RATE,
    durationMs: Math.round(audioBuffer.duration * 1000)
  };
}

/**
 * Decode + analyze an audio file locally.
 * @param {File} file
 * @param {{onProgress?: (fraction:number, label?:string)=>void}} [options]
 */
export async function analyzeAudioFile(file, options = {}) {
  const progress = options.onProgress || (() => {});
  progress(0.02, 'Decodificando áudio…');
  const decoded = await decodeAudioFileForAnalysis(file, fraction => progress(0.02 + fraction * 0.16, 'Decodificando áudio…'));

  progress(0.19, 'Medindo BPM e ataques…');
  const analysis = await analyzeMono(decoded.samples, ANALYSIS_SAMPLE_RATE, {
    onProgress: fraction => progress(0.19 + fraction * 0.66, 'Medindo BPM e ataques…')
  });
  // Prefer the container duration (includes trailing silence trimmed by DSP framing).
  if (decoded.durationMs > 0) analysis.durationMs = decoded.durationMs;

  progress(0.88, 'Desenhando o rascunho…');
  return analysis;
}

/** Send compact features to the chart generation API and get a canonical draft. */
export async function requestChartDraft(payload) {
  let response;
  try {
    response = await fetch('/api/chart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch {
    throw new Error('Não consegui falar com a API de geração de charts. Use o site publicado no Worker ou rode o dev-server local.');
  }

  let data = null;
  try {
    data = await response.json();
  } catch { /* handled below */ }

  if (!response.ok) {
    throw new Error((data && data.error) || `A API de geração respondeu ${response.status}.`);
  }
  const singleOk = Boolean(data && data.chart && Array.isArray(data.chart.notes));
  const setOk = Boolean(data && Array.isArray(data.charts) && data.charts.length > 0 &&
    data.charts.every(entry => entry && entry.chart && Array.isArray(entry.chart.notes)));
  if (!singleOk && !setOk) {
    throw new Error('A API de geração devolveu uma resposta inválida.');
  }
  return data;
}

/** Resolve a YouTube link into metadata + a same-origin audio proxy URL. */
export async function resolveYouTube(url) {
  let response;
  try {
    response = await fetch('/api/youtube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
  } catch {
    throw new Error('Não consegui falar com a API do YouTube. Use o site publicado no Worker ou rode o dev-server local.');
  }
  let data = null;
  try { data = await response.json(); } catch { /* handled below */ }
  if (!response.ok) throw new Error((data && data.error) || `A API do YouTube respondeu ${response.status}.`);
  if (!data || !data.audio || !data.audio.proxyUrl) throw new Error('A API do YouTube devolveu uma resposta inválida.');
  return data;
}

/** Fetch audio bytes with optional download progress (0..1). */
export async function fetchAudioBytes(url, onProgress) {
  let response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('Falha de rede ao baixar o áudio do YouTube.');
  }
  if (!response.ok) {
    let data = null;
    try { data = await response.json(); } catch { /* ignore */ }
    throw new Error((data && data.error) || `O download do áudio falhou (HTTP ${response.status}).`);
  }

  const total = Number(response.headers.get('content-length')) || 0;
  if (response.body && response.body.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (onProgress) onProgress(total > 0 ? Math.min(1, received / total) : 0);
    }
    const out = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
    return out;
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (onProgress) onProgress(1);
  return buffer;
}

/** Decode arbitrary audio bytes into stereo PCM at 44.1 kHz for OGG encoding. */
export async function decodeAudioForEncoding(bytes) {
  const AudioCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AudioCtx) throw new Error('Este navegador não suporta decodificação de áudio.');
  const copy = bytes instanceof ArrayBuffer
    ? bytes.slice(0)
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  let audioBuffer;
  try {
    const ctx = new AudioCtx(2, 1, 44100);
    audioBuffer = await ctx.decodeAudioData(copy);
  } catch (err) {
    throw decodeError(err);
  }
  if (!audioBuffer || !audioBuffer.length) throw decodeError('buffer vazio');
  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : left;
  return { left, right, sampleRate: audioBuffer.sampleRate, durationMs: Math.round(audioBuffer.duration * 1000) };
}

/**
 * Encode stereo PCM to Ogg Vorbis with the vendored wasm-media-encoders build.
 * Returns a Uint8Array (copy) ready to be wrapped in a File/Blob.
 */
export async function encodeOggFromChannels(left, right, sampleRate, onProgress) {
  const lib = window.WasmMediaEncoder;
  if (!lib) throw new Error('O codificador OGG (wasm-media-encoders) não foi carregado.');
  const wasmUrl = new URL('../vendor/ogg.wasm', import.meta.url).href;
  const encoder = await lib.createEncoder('audio/ogg', wasmUrl);
  encoder.configure({ sampleRate: sampleRate || 44100, channels: 2, vbrQuality: 3.5 });

  const total = left.length;
  const CHUNK = 65536;
  const chunks = [];
  let totalBytes = 0;
  let chunkIndex = 0;
  for (let offset = 0; offset < total; offset += CHUNK) {
    const end = Math.min(total, offset + CHUNK);
    const data = encoder.encode([left.subarray(offset, end), right.subarray(offset, end)]);
    if (data.length) {
      chunks.push(data.slice());
      totalBytes += data.length;
    }
    chunkIndex++;
    if (onProgress && chunkIndex % 6 === 0) {
      onProgress(Math.min(1, offset / total));
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  const tail = encoder.finalize();
  if (tail.length) {
    chunks.push(tail.slice());
    totalBytes += tail.length;
  }
  if (onProgress) onProgress(1);

  const out = new Uint8Array(totalBytes);
  let position = 0;
  for (const chunk of chunks) {
    out.set(chunk, position);
    position += chunk.length;
  }
  return out;
}

function syncsafeToInt(bytes, offset) {
  return ((bytes[offset] & 0x7f) << 21) | ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) | (bytes[offset + 3] & 0x7f);
}

function sniffImageBytes(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return { mime: 'image/gif', ext: 'gif' };
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return { mime: 'image/webp', ext: 'webp' };
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return { mime: 'image/bmp', ext: 'bmp' };
  return null;
}

/** Identify an image buffer (used for covers and YouTube thumbnails). */
export function sniffImageType(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const info = sniffImageBytes(bytes);
  return info ? { ...info } : null;
}

function parsePictureFrame(frame, isV22) {
  if (!frame || frame.length < 12) return null;
  const encoding = frame[0];
  let pos = 1;
  let declaredFormat = '';
  if (isV22) {
    if (pos + 3 > frame.length) return null;
    declaredFormat = String.fromCharCode(frame[pos], frame[pos + 1], frame[pos + 2]).toUpperCase();
    pos += 3;
  } else {
    const start = pos;
    while (pos < frame.length && frame[pos] !== 0) pos++;
    if (pos >= frame.length) return null;
    declaredFormat = String.fromCharCode(...frame.subarray(start, pos)).toLowerCase();
    pos++;
  }
  if (pos >= frame.length) return null;
  const pictureType = frame[pos++];
  // Description: terminated by 0x00, or by a UTF-16 NUL code unit for encodings 1/2.
  if (encoding === 1 || encoding === 2) {
    while (pos + 1 < frame.length && !(frame[pos] === 0 && frame[pos + 1] === 0)) pos += 2;
    pos += 2;
  } else {
    while (pos < frame.length && frame[pos] !== 0) pos++;
    pos += 1;
  }
  if (pos >= frame.length) return null;
  const data = frame.subarray(pos);
  const info = sniffImageBytes(data);
  if (!info) return null;
  // Copy out of the (possibly large) audio buffer so the cover can be released.
  const bytes = new Uint8Array(data);
  return { bytes, mime: info.mime, ext: info.ext, pictureType, declaredFormat };
}

/**
 * Extract the embedded cover image from an MP3 ID3v2 tag (APIC / PIC frames,
 * ID3v2.2/2.3/2.4). Prefers the front cover (picture type 3); returns null if
 * the file has no tag or no supported image.
 */
export function extractEmbeddedCover(input) {
  try {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null; // "ID3"
    const major = bytes[3];
    if (major < 2 || major > 4) return null;
    const flags = bytes[5];
    const tagSize = syncsafeToInt(bytes, 6);
    const limit = Math.min(bytes.length, 10 + tagSize);
    let pos = 10;
    if (major >= 3 && (flags & 0x40)) {
      if (pos + 4 > limit) return null;
      const extSize = major === 4
        ? syncsafeToInt(bytes, pos)
        : (((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0);
      pos += major === 4 ? extSize : extSize + 4;
    }
    const idLen = major === 2 ? 3 : 4;
    const headLen = major === 2 ? 6 : 10;
    let first = null;
    while (pos + headLen <= limit) {
      if (bytes[pos] === 0) break; // padding
      let id = '';
      for (let i = 0; i < idLen; i++) id += String.fromCharCode(bytes[pos + i]);
      if (!/^[A-Z0-9]+$/.test(id)) break;
      let frameSize;
      if (major === 2) frameSize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      else if (major === 4) frameSize = syncsafeToInt(bytes, pos + 4);
      else frameSize = ((bytes[pos + 4] << 24) | (bytes[pos + 5] << 16) | (bytes[pos + 6] << 8) | bytes[pos + 7]) >>> 0;
      if (frameSize <= 0) break;
      const dataStart = pos + headLen;
      const dataEnd = Math.min(limit, dataStart + frameSize);
      if (dataEnd <= dataStart) break;
      if (id === 'APIC' || id === 'PIC') {
        const pic = parsePictureFrame(bytes.subarray(dataStart, dataEnd), id === 'PIC');
        if (pic) {
          if (pic.pictureType === 3) return pic; // front cover
          if (!first) first = pic;
        }
      }
      pos = dataStart + frameSize;
    }
    return first;
  } catch {
    return null;
  }
}

/** Download a small image (e.g. the YouTube thumbnail proxy) as bytes. */
export async function fetchImageBytes(url) {
  let response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('Falha de rede ao baixar a imagem.');
  }
  if (!response.ok) throw new Error(`A imagem não pôde ser baixada (HTTP ${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Build the API payload from cached analysis results. Pass either `density`
 * for one draft or `densities: [...]` to generate a whole difficulty set.
 */
export function buildDraftPayload({
  analysis,
  title,
  artist = 'Desconhecido',
  audioFile,
  density,
  densities,
  creator = 'Chartools MP3',
  source = 'Gerado de MP3'
}) {
  const payload = {
    title,
    artist,
    creator,
    source,
    audioFile,
    durationMs: analysis.durationMs,
    bpm: analysis.bpm,
    offsetMs: analysis.offsetMs,
    onsets: analysis.onsets.map(o => ({
      t: o.t,
      strength: o.strength,
      kick: o.kick,
      snare: o.snare,
      high: o.high,
      mid: o.mid
    }))
  };
  if (Array.isArray(densities)) payload.densities = densities;
  else payload.density = density || 'normal';
  return payload;
}
