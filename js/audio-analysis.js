'use strict';

// ============================================================
// Audio analysis for MP3 -> chart drafts
// Pure JS DSP: STFT band flux, BPM (autocorrelation comb), beat phase
// and onset peak picking. Runs in the browser (after Web Audio decode)
// or in Node tests. No ML / no external services.
// ============================================================

export const ANALYSIS_SAMPLE_RATE = 11025;
const FRAME_SIZE = 1024;
const HOP_SIZE = 256;
const FRAME_CENTER_MS = (FRAME_SIZE / 2 / ANALYSIS_SAMPLE_RATE) * 1000;

function makeFft(n) {
  const levels = Math.round(Math.log2(n));
  if (2 ** levels !== n) throw new Error('FFT size must be a power of two');
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const rev = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < levels; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  return { n, cos, sin, rev };
}

function fft(re, im, f) {
  const n = f.n;
  for (let i = 0; i < n; i++) {
    const j = f.rev[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const l = i + j;
        const r = l + half;
        const tr = re[r] * f.cos[k] + im[r] * f.sin[k];
        const ti = im[r] * f.cos[k] - re[r] * f.sin[k];
        re[r] = re[l] - tr;
        im[r] = im[l] - ti;
        re[l] += tr;
        im[l] += ti;
      }
    }
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function linearAt(arr, pos) {
  if (pos < 0 || pos > arr.length - 1) return 0;
  const i = Math.floor(pos);
  const frac = pos - i;
  if (i >= arr.length - 1) return arr[arr.length - 1];
  return arr[i] * (1 - frac) + arr[i + 1] * frac;
}

function smooth3(arr) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const a = arr[i - 1] ?? arr[i];
    const b = arr[i];
    const c = arr[i + 1] ?? arr[i];
    out[i] = a * 0.25 + b * 0.5 + c * 0.25;
  }
  return out;
}

/** Normalized autocorrelation of the onset envelope (mean removed). */
function autocorrelation(env, maxLag) {
  const n = env.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i];
  mean /= n || 1;

  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = env[i] - mean;

  const acf = new Float64Array(maxLag + 1);
  acf[0] = 1;
  for (let lag = 1; lag <= maxLag; lag++) {
    let num = 0;
    let e1 = 0;
    let e2 = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      const a = x[i];
      const b = x[i + lag];
      num += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    acf[lag] = num / (Math.sqrt(e1 * e2) + 1e-12);
  }
  return acf;
}

function combScore(acf, lagFrames, maxLag) {
  let sum = 0;
  let weightSum = 0;
  for (let k = 1; k <= 12; k++) {
    const pos = lagFrames * k;
    if (pos > maxLag - 1) break;
    const weight = 1 / Math.pow(k, 0.65);
    sum += Math.max(0, linearAt(acf, pos)) * weight;
    weightSum += weight;
  }
  return weightSum > 0 ? sum / weightSum : 0;
}

/**
 * Estimate tempo from the onset envelope. Comb-scores every BPM from 65 to
 * 200 (0.1 BPM grid), refines locally, and returns octave-folded candidates
 * with a mild preference for typical 90-180 BPM ranges.
 */
export function estimateTempo(env, fps) {
  const frames = env.length;
  if (frames < fps * 4) throw new Error('Áudio curto demais para detectar o BPM.');
  const maxLag = Math.min(Math.floor(fps * 8), Math.floor(frames / 2));
  const acf = autocorrelation(env, maxLag);

  const scoreAt = bpm => combScore(acf, (60 / bpm) * fps, maxLag);
  const adjustedScore = bpm => {
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 125) / 0.85, 2));
    return scoreAt(bpm) * (0.9 + 0.1 * prior);
  };

  let bestBpm = 120;
  let bestScore = -1;
  for (let bpm = 65; bpm <= 200.001; bpm += 0.1) {
    const adjusted = adjustedScore(bpm);
    if (adjusted > bestScore) {
      bestScore = adjusted;
      bestBpm = bpm;
    }
  }

  // Octave disambiguation: if half or double tempo has a nearly identical
  // comb score, prefer the one with the better tempo prior (usual 90-180 range).
  const candidates = [bestBpm / 2, bestBpm, bestBpm * 2]
    .filter(b => b >= 65 && b <= 200)
    .map(b => ({ bpm: b, score: scoreAt(b), adjusted: adjustedScore(b) }))
    .sort((a, b) => b.adjusted - a.adjusted);
  let chosen = candidates.length ? candidates[0].bpm : bestBpm;

  // Kick/snare alternation and 8th-note hats often make the envelope repeat
  // every two beats, so autocorrelation can lock onto half-time. If the raw
  // winner is below 105 BPM and double-time is still a supported pulse up to
  // 196 BPM, use it (a 75 BPM winner with enough 8th-note energy becomes 150).
  if (chosen < 105) {
    const doubleBpm = chosen * 2;
    if (doubleBpm <= 196 && scoreAt(doubleBpm) >= scoreAt(chosen) * 0.5) {
      chosen = doubleBpm;
    }
  }

  // Refine locally: first +/-0.25 at 0.01 BPM, then +/-0.02 at 0.002 BPM.
  let localBpm = chosen;
  let localScore = scoreAt(chosen);
  for (let d = -0.25; d <= 0.2501; d += 0.01) {
    const s = scoreAt(chosen + d);
    if (s > localScore) { localScore = s; localBpm = chosen + d; }
  }
  const center = localBpm;
  for (let d = -0.02; d <= 0.0201; d += 0.002) {
    const s = scoreAt(center + d);
    if (s > localScore) { localScore = s; localBpm = center + d; }
  }

  return {
    bpm: Math.round(localBpm * 100) / 100,
    rawBpm: localBpm,
    score: localScore,
    candidates: candidates.map(c => ({ bpm: Math.round(c.bpm * 100) / 100, score: Number(c.score.toFixed(4)) }))
  };
}

/** Find the beat-grid phase (in ms) that best lines up with the onset envelope. */
export function estimateBeatPhase(env, fps, bpm) {
  const period = (60 / bpm) * fps;
  const smooth = smooth3(env);
  const steps = Math.max(32, Math.round(period * 6));
  const evaluate = phase => {
    let sum = 0;
    let count = 0;
    for (let pos = phase; pos < smooth.length - 1; pos += period) {
      sum += linearAt(smooth, pos);
      count++;
    }
    return count ? sum / count : 0;
  };

  let bestPhase = 0;
  let bestScore = -1;
  for (let i = 0; i < steps; i++) {
    const phase = (i * period) / steps;
    const score = evaluate(phase);
    if (score > bestScore) { bestScore = score; bestPhase = phase; }
  }
  const step = period / steps;
  for (let d = -step; d <= step + 1e-9; d += step / 8) {
    const phase = bestPhase + d;
    const score = evaluate(phase);
    if (score > bestScore) { bestScore = score; bestPhase = phase; }
  }
  const beatMs = 60000 / bpm;
  let offsetMs = (bestPhase / fps) * 1000 + FRAME_CENTER_MS;
  offsetMs = ((offsetMs % beatMs) + beatMs) % beatMs;
  return { offsetMs, phaseFrames: bestPhase, score: bestScore };
}

function pickOnsets(full, bands, fps) {
  const n = full.length;
  // Smooth just a little for peak prominence; raw flux stays for strengths.
  const env = smooth3(full);
  const radius = Math.max(3, Math.round(fps * 0.45));
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + env[i];
  let globalMean = 0;
  for (let i = 0; i < n; i++) globalMean += env[i];
  globalMean /= n || 1;
  let variance = 0;
  for (let i = 0; i < n; i++) variance += (env[i] - globalMean) ** 2;
  const globalStd = Math.sqrt(variance / (n || 1)) + 1e-9;

  const candidates = [];
  for (let i = 2; i < n - 2; i++) {
    const v = env[i];
    if (v <= env[i - 1] || v < env[i + 1] || v <= env[i - 2] || v < env[i + 2]) continue;
    const a = Math.max(0, i - radius);
    const b = Math.min(n, i + radius + 1);
    const localMean = (prefix[b] - prefix[a]) / (b - a);
    const prominence = v - localMean;
    if (prominence > Math.max(0.16 * globalStd, localMean * 0.14)) {
      candidates.push({ i, v, prominence, localMean });
    }
  }

  // Minimum 3 frames (~70 ms) apart: keep the stronger peak in each cluster.
  const minGap = 3;
  const accepted = [];
  for (const c of candidates) {
    const last = accepted[accepted.length - 1];
    if (last && c.i - last.i < minGap) {
      if (c.v > last.v) accepted[accepted.length - 1] = c;
    } else {
      accepted.push(c);
    }
  }

  if (!accepted.length) return [];

  // Normalize salience and each band's values across the chosen onsets.
  const peakRef = percentile(accepted.map(c => c.prominence), 0.9) || 1;
  const bandNames = Object.keys(bands);
  const bandPeak = {};
  for (const name of bandNames) {
    const arr = bands[name];
    const vals = accepted.map(c => Math.max(arr[c.i - 1] ?? 0, arr[c.i], arr[c.i + 1] ?? 0));
    bandPeak[name] = percentile(vals, 0.9) || 1;
  }

  const frameToMs = i => Math.round((FRAME_CENTER_MS + (i * HOP_SIZE * 1000) / ANALYSIS_SAMPLE_RATE));
  return accepted.map(c => {
    const bandNorm = name => {
      const arr = bands[name];
      const v = Math.max(arr[c.i - 1] ?? 0, arr[c.i], arr[c.i + 1] ?? 0);
      return Math.max(0, Math.min(1, v / bandPeak[name]));
    };
    const kick = bandNorm('kick');
    const body = bandNorm('body');
    const mid = bandNorm('mid');
    const high = bandNorm('high');
    return {
      t: frameToMs(c.i),
      strength: Math.max(0.05, Math.min(1, c.prominence / peakRef)),
      kick: +kick.toFixed(3),
      snare: +Math.min(1, 0.58 * body + 0.58 * high).toFixed(3),
      high: +high.toFixed(3),
      mid: +mid.toFixed(3)
    };
  });
}

/**
 * Fast tracks (hardtekk/hardstyle around 200-240 BPM) are often locked by the
 * autocorrelation at half-time (~100-120 BPM). When the half-time grid has
 * kick energy on the 8th offbeats just as strong as on the beats, those
 * offbeats are really beats, so double the tempo. Pop tracks at ~113 BPM fail
 * this check because their offbeats are hats, not kicks.
 */
function maybeDoubleKickTempo(bpm, offsetMs, onsets) {
  if (bpm >= 120 || bpm * 2 > 240) return { bpm, offsetMs, doubled: false };
  const beatMs = 60000 / bpm;
  let kickOn = 0, nOn = 0, kickOff = 0, nOff = 0;
  for (const onset of onsets) {
    const x = (((onset.t - offsetMs) % beatMs) + beatMs) % beatMs / beatMs;
    const q = Math.round(x * 2) / 2;
    if (q === 0 || q === 1) { kickOn += onset.kick; nOn++; }
    else if (q === 0.5) { kickOff += onset.kick; nOff++; }
  }
  if (nOn < 4 || nOff < 4) return { bpm, offsetMs, doubled: false };
  const onAvg = kickOn / nOn;
  const offAvg = kickOff / nOff;
  if (nOff >= nOn * 0.45 && onAvg >= 0.3 && offAvg >= onAvg * 0.75 && offAvg >= 0.4) {
    const doubledBeat = beatMs / 2;
    const newOffset = ((offsetMs % doubledBeat) + doubledBeat) % doubledBeat;
    return { bpm: bpm * 2, offsetMs: newOffset, doubled: true };
  }
  return { bpm, offsetMs, doubled: false };
}

/**
 * Analyze mono PCM at 11025 Hz into BPM, beat offset and onset features.
 *
 * @param {Float32Array} samples mono PCM
 * @param {number} sampleRate must be 11025
 * @param {{onProgress?: (fraction:number)=>void}} [options]
 */
export async function analyzeMono(samples, sampleRate = ANALYSIS_SAMPLE_RATE, options = {}) {
  if (!(samples instanceof Float32Array)) throw new Error('Amostras de áudio inválidas.');
  if (Math.abs(sampleRate - ANALYSIS_SAMPLE_RATE) > 1) {
    throw new Error(`Taxa de amostragem não suportada: ${sampleRate} Hz (esperado ${ANALYSIS_SAMPLE_RATE}).`);
  }
  const n = samples.length;
  if (n < sampleRate * 2) throw new Error('Áudio curto demais (mínimo de 2 segundos).');
  const frameCount = Math.floor((n - FRAME_SIZE) / HOP_SIZE) + 1;
  if (frameCount < 32) throw new Error('Áudio curto demais para analisar.');

  const window = new Float32Array(FRAME_SIZE);
  for (let i = 0; i < FRAME_SIZE; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME_SIZE - 1));
  }
  const fftCtx = makeFft(FRAME_SIZE);
  const re = new Float64Array(FRAME_SIZE);
  const im = new Float64Array(FRAME_SIZE);
  const mag = new Float32Array(FRAME_SIZE / 2);
  const prevMag = new Float32Array(FRAME_SIZE / 2);

  const binHz = sampleRate / FRAME_SIZE;
  const toBin = hz => Math.max(1, Math.min(FRAME_SIZE / 2 - 1, Math.round(hz / binHz)));
  const bandRanges = {
    kick: [toBin(28), toBin(170)],
    body: [toBin(170), toBin(620)],
    mid: [toBin(620), toBin(2300)],
    high: [toBin(2300), toBin(5450)]
  };
  const rangeCounts = {};
  for (const key of Object.keys(bandRanges)) rangeCounts[key] = bandRanges[key][1] - bandRanges[key][0] + 1;

  const fKick = new Float32Array(frameCount);
  const fBody = new Float32Array(frameCount);
  const fMid = new Float32Array(frameCount);
  const fHigh = new Float32Array(frameCount);
  const fFull = new Float32Array(frameCount);
  const fps = sampleRate / HOP_SIZE;

  const yieldEvery = 512;
  for (let f = 0; f < frameCount; f++) {
    const start = f * HOP_SIZE;
    for (let i = 0; i < FRAME_SIZE; i++) {
      re[i] = samples[start + i] * window[i];
      im[i] = 0;
    }
    fft(re, im, fftCtx);

    let fullFlux = 0;
    let kickFlux = 0;
    let bodyFlux = 0;
    let midFlux = 0;
    let highFlux = 0;
    for (let k = 1; k < FRAME_SIZE / 2; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      mag[k] = m;
      const d = m - prevMag[k];
      if (d > 0) {
        fullFlux += d;
        if (k >= bandRanges.kick[0] && k <= bandRanges.kick[1]) kickFlux += d;
        else if (k <= bandRanges.body[1]) bodyFlux += d;
        else if (k <= bandRanges.mid[1]) midFlux += d;
        else if (k <= bandRanges.high[1]) highFlux += d;
      }
    }
    fFull[f] = f > 0 ? fullFlux / (FRAME_SIZE / 2) : 0;
    fKick[f] = f > 0 ? kickFlux / rangeCounts.kick : 0;
    fBody[f] = f > 0 ? bodyFlux / rangeCounts.body : 0;
    fMid[f] = f > 0 ? midFlux / rangeCounts.mid : 0;
    fHigh[f] = f > 0 ? highFlux / rangeCounts.high : 0;
    prevMag.set(mag);

    if (f > 0 && f % yieldEvery === 0) {
      if (options.onProgress) options.onProgress(0.12 + 0.58 * (f / frameCount));
      // Yield to the UI thread in browsers; tests still await it cheaply.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  if (options.onProgress) options.onProgress(0.72);

  const tempo = estimateTempo(fFull, fps);
  const phase = estimateBeatPhase(fFull, fps, tempo.bpm);
  const bands = { kick: fKick, body: fBody, mid: fMid, high: fHigh };
  const onsets = pickOnsets(fFull, bands, fps);
  if (options.onProgress) options.onProgress(0.9);

  if (!onsets.length) throw new Error('Não encontrei ataques (onsets) suficientes neste áudio.');

  // Half-time correction for fast kick-driven tracks (see helper above).
  const doubled = maybeDoubleKickTempo(tempo.bpm, phase.offsetMs, onsets);
  const finalBpm = doubled.doubled ? Math.round(doubled.bpm * 100) / 100 : tempo.bpm;
  const finalOffsetMs = doubled.doubled ? doubled.offsetMs : phase.offsetMs;

  return {
    bpm: finalBpm,
    rawBpm: tempo.rawBpm,
    bpmScore: tempo.score,
    tempoCandidates: tempo.candidates,
    tempoDoubled: doubled.doubled,
    offsetMs: Math.round(finalOffsetMs),
    durationMs: Math.round((n / sampleRate) * 1000),
    frameRate: fps,
    frameCount,
    onsetCount: onsets.length,
    onsets,
    envelopeRange: { mean: globalMeanOf(fFull), max: arrayMax(fFull) }
  };
}

function globalMeanOf(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return sum / (arr.length || 1);
}

function arrayMax(arr) {
  let max = 0;
  for (let i = 0; i < arr.length; i++) if (arr[i] > max) max = arr[i];
  return max;
}

/**
 * Downmix + resample arbitrary decoded audio to mono at 11025 Hz.
 * Works on Float32Array channel arrays at any source sample rate.
 */
export function downmixAndResample(channels, sourceSampleRate, targetRate = ANALYSIS_SAMPLE_RATE) {
  const sourceLength = channels[0] ? channels[0].length : 0;
  if (!sourceLength) return new Float32Array(0);
  const ratio = sourceSampleRate / targetRate;
  const outLength = Math.max(1, Math.floor(sourceLength / ratio));
  const out = new Float32Array(outLength);
  const channelCount = channels.length;

  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(sourceLength, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let c = 0; c < channelCount; c++) {
      const data = channels[c];
      let part = 0;
      for (let s = start; s < end; s++) part += data[s];
      sum += part / (end - start);
    }
    out[i] = sum / channelCount;
  }
  return out;
}
