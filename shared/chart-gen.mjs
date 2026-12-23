// ============================================================
// Chartools — deterministic 4K draft generator from analyzed audio
// Shared by the Cloudflare Worker (/api/chart) and local dev-server.
// No LLM, no external services. Tap-only (no long notes).
//
// v3: onset-anchored rhythmic patterns (fixed per difficulty, driven by the
// song's local hit energy), deterministic stair/balance lanes, and chords on
// kicks — every kick becomes a double; triples only on strong kicks that fall
// on musically strong beats. Difficulty scales the pattern fill and triples.
//
// Targets (notes per beat, so NPS follows the song's BPM):
//   Iniciante 1.20 · Leve 1.80 · Normal 2.65 · Denso 3.45 · Insano 4.20
// Insano is a full 16th stream where the music is energetic, with chords on
// kicks: at ~200 BPM that is ~14 notes/s (~900 notes in 1:04), at ~185 BPM
// ~13 notes/s (~1200 notes in 1:30).
// ============================================================

export class ChartGenerationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ChartGenerationError';
    this.status = status;
  }
}

// Pattern slots are positions inside a 4-beat bar (16 sixteenth-note slots):
// beat b quarter = 4b, eighth offbeat = 4b+2, sixteenths = 4b+1 / 4b+3.
export const DRAFT_PROFILES = Object.freeze({
  beginner: Object.freeze({
    label: 'Iniciante',
    tier: 0,
    targetNotesPerBeat: 1.20,
    snapEvery: 4,                  // only quarter-note positions
    threshold: 0.44,
    highOnlyThreshold: Infinity,   // hi-hat-only hits are ignored
    activeEnergy: 0.33,
    eighths: [2],                  // one light offbeat per bar
    eighthEnergy: 0.55,
    sixteenths: [],
    sixteenthEnergy: Infinity,
    triple: null
  }),
  easy: Object.freeze({
    label: 'Leve',
    tier: 1,
    targetNotesPerBeat: 1.80,
    snapEvery: 2,                  // quarter + 8th positions
    threshold: 0.38,
    highOnlyThreshold: Infinity,
    activeEnergy: 0.32,
    eighths: [1, 2, 3],            // 8th backbone on beats 2-4
    eighthEnergy: 0.40,
    sixteenths: [],
    sixteenthEnergy: Infinity,
    triple: null
  }),
  normal: Object.freeze({
    label: 'Normal',
    tier: 2,
    targetNotesPerBeat: 2.65,
    snapEvery: 1,                  // full 16th grid
    threshold: 0.26,
    highOnlyThreshold: 0.75,
    activeEnergy: 0.33,
    eighths: [1, 2, 3],
    eighthEnergy: 0.40,
    sixteenths: [7, 15],           // two 16th pickups per bar
    sixteenthEnergy: 0.68,
    triple: { minStrength: 0.80, minKick: 0.62, beats: [0] }
  }),
  hard: Object.freeze({
    label: 'Denso',
    tier: 3,
    targetNotesPerBeat: 3.45,
    snapEvery: 1,
    threshold: 0.17,
    highOnlyThreshold: 0.55,
    activeEnergy: 0.30,
    eighths: [0, 1, 2, 3],
    eighthEnergy: 0.38,
    sixteenths: [5, 7, 13, 15],     // 16th bursts on beats 2 and 4
    sixteenthEnergy: 0.55,
    triple: { minStrength: 0.72, minKick: 0.55, beats: [0, 2] },
    accentDouble: { minStrength: 0.86, minSnare: 0.62, beats: [2] }
  }),
  expert: Object.freeze({
    label: 'Insano',
    tier: 4,
    targetNotesPerBeat: 4.20,
    snapEvery: 1,
    threshold: 0.12,
    highOnlyThreshold: 0.42,
    activeEnergy: 0.26,
    eighths: [0, 1, 2, 3],
    eighthEnergy: 0.30,
    sixteenths: [1, 3, 5, 7, 9, 11, 13, 15], // full 16th streams
    sixteenthEnergy: 0.28,
    triple: { minStrength: 0.62, minKick: 0.45, beats: [0, 2] },
    accentDouble: { minStrength: 0.72, minSnare: 0.50, beats: [0, 2] }
  })
});

/** Default order for auto-generated difficulty sets (also used by the UI). */
export const DRAFT_DENSITIES = Object.freeze(['beginner', 'easy', 'normal', 'hard', 'expert']);

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function cleanText(value, fallback, maxLength = 90) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, maxLength) : fallback;
}

/**
 * Classify the dominant musical role of an onset from normalized band values.
 * Identification of hi-hat-only events matters: they are optional filler.
 */
export function classifyPrimary(event) {
  const kick = clamp(Number(event.kick) || 0, 0, 1.5);
  const body = clamp(Number(event.body) || 0, 0, 1.5);
  const high = clamp(Number(event.high) || 0, 0, 1.5);
  const mid = clamp(Number(event.mid) || 0, 0, 1.5);
  const snare = event.body != null && event.snare == null
    ? clamp(0.58 * body + 0.58 * high, 0, 1.5)
    : clamp(Number(event.snare) || 0, 0, 1.5);

  if (kick >= snare && kick >= mid && kick >= high * 0.8) return 'kick';
  if (snare >= kick * 1.05 && snare >= mid && high < snare * 1.35) return 'snare';
  if (high >= snare * 1.15 && high >= kick * 1.05 && high >= mid) return 'high';
  return 'mid';
}

function validateOnsets(onsets) {
  if (!Array.isArray(onsets)) throw new ChartGenerationError('Lista de onsets ausente.');
  if (onsets.length > 8000) throw new ChartGenerationError('Onsets demais para um rascunho (máx. 8000).');
  const out = [];
  for (const raw of onsets) {
    if (!raw || typeof raw !== 'object') continue;
    const t = Number(raw.t);
    if (!Number.isFinite(t) || t < 0) continue;
    out.push({
      t,
      strength: clamp(Number(raw.strength) || 0, 0, 1.5),
      kick: clamp(Number(raw.kick) || 0, 0, 1.5),
      snare: clamp(Number(raw.snare) || 0, 0, 1.5),
      high: clamp(Number(raw.high) || 0, 0, 1.5),
      mid: clamp(Number(raw.mid) || 0, 0, 1.5)
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * Snap the 16th-note grid phase to the detected onsets. The beat estimator
 * works on the smoothed flux envelope and can be off by tens of ms.
 * The returned phase stays modulo one beat so slot%4 keeps its beat meaning.
 */
function refineGridOffset(offsetMs, beatMs, onsets) {
  const wrapBeat = value => ((value % beatMs) + beatMs) % beatMs;
  const rawGrid = beatMs / 4;
  const tolerance = rawGrid * 0.3;
  const steps = 96;
  const residuals = [];
  let weightSum = 0;
  for (const onset of onsets) {
    const r = ((onset.t - offsetMs) % rawGrid + rawGrid) % rawGrid;
    const weight = Math.max(0.05, onset.strength) ** 2;
    residuals.push({ r, weight });
    weightSum += weight;
  }
  if (!residuals.length || weightSum <= 0) return wrapBeat(offsetMs);

  let bestD = 0;
  let bestScore = 0;
  for (let s = 0; s < steps; s++) {
    const d = (s / steps) * rawGrid;
    let score = 0;
    for (const { r, weight } of residuals) {
      let delta = Math.abs(r - d);
      if (delta > rawGrid / 2) delta = rawGrid - delta;
      if (delta < tolerance) score += weight * (1 - delta / tolerance);
    }
    if (score > bestScore) { bestScore = score; bestD = d; }
  }
  if (bestScore <= 0 || bestScore < weightSum * 0.22) return wrapBeat(offsetMs);
  return wrapBeat(offsetMs + bestD);
}

function acceptsObserved(obs, profile) {
  if (!obs) return false;
  if (obs.strength < profile.threshold) return false;
  if (obs.primary === 'high') {
    if (!Number.isFinite(profile.highOnlyThreshold)) return false;
    if (obs.high < profile.highOnlyThreshold) return false;
  }
  return true;
}

/**
 * Pick 1-3 lanes for an event:
 * - adjacent events (8th/16th streams) walk up/down the columns and bounce at
 *   the edges (stairs);
 * - isolated events go to the least used column, avoiding an immediate repeat;
 * - chord extras prefer complementary pairs and the least used columns.
 * Everything is deterministic (no random decisions).
 */
function assignLanes(size, slot, state) {
  const counts = state.laneCounts;
  let anchor;
  const contiguous = state.lastSlot != null && slot - state.lastSlot <= 2;

  if (contiguous && state.streamLane != null) {
    let dir = state.streamDir || 1;
    const bar = Math.floor(slot / 16);
    if (state.lastBar != null && bar !== state.lastBar && (bar & 1) === 0) dir = -dir;
    state.lastBar = bar;
    let next = state.streamLane + dir;
    if (next < 0 || next > 3) {
      dir = -dir;
      next = state.streamLane + dir;
    }
    anchor = clamp(next, 0, 3);
    state.streamDir = dir;
  } else {
    const order = [[0, 1, 2, 3], [3, 2, 1, 0], [1, 2, 0, 3], [2, 1, 3, 0]][state.isoCursor++ % 4];
    let best = order[0];
    let bestCount = Infinity;
    for (const lane of order) {
      if (lane === state.lastLane) continue;
      const count = counts[lane];
      if (count < bestCount) { best = lane; bestCount = count; }
    }
    if (!Number.isFinite(bestCount)) {
      best = order[0];
      for (const lane of order) if (counts[lane] < counts[best]) best = lane;
    }
    anchor = best;
    state.streamDir = anchor <= 1 ? 1 : -1;
  }
  state.streamLane = anchor;

  const lanes = [anchor];
  if (size > 1) {
    const rest = [0, 1, 2, 3].filter(lane => lane !== anchor);
    rest.sort((a, b) => {
      const bonusA = anchor + a === 3 ? 0 : Math.abs(anchor - a) === 2 ? 0.5 : 1;
      const bonusB = anchor + b === 3 ? 0 : Math.abs(anchor - b) === 2 ? 0.5 : 1;
      return (counts[a] + bonusA) - (counts[b] + bonusB) || a - b;
    });
    for (let i = 0; i < size - 1 && i < rest.length; i++) lanes.push(rest[i]);
  }
  for (const lane of lanes) counts[lane]++;
  state.lastLane = anchor;
  state.lastSlot = slot;
  return lanes;
}

/**
 * Turn analyzed audio features into a tap-only 4K draft chart.
 *
 * @param {object} payload
 * @param {string} payload.title
 * @param {number} payload.bpm detected BPM
 * @param {number} payload.offsetMs detected beat phase (ms)
 * @param {number} payload.durationMs
 * @param {'beginner'|'easy'|'normal'|'hard'|'expert'} payload.density
 * @param {Array<{t:number,strength:number,kick:number,snare:number,high:number,mid:number}>} payload.onsets
 * @param {string} [payload.audioFile]
 * @returns {{chart: object, meta: object}}
 */
export function generateChartFromFeatures(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ChartGenerationError('Payload inválido.');
  }
  const density = String(payload.density || 'normal');
  const profile = DRAFT_PROFILES[density];
  if (!profile) throw new ChartGenerationError(`Densidade inválida: "${density}". Use beginner, easy, normal, hard ou expert.`);

  const rawBpm = Number(payload.bpm);
  if (!Number.isFinite(rawBpm) || rawBpm < 40 || rawBpm > 300) {
    throw new ChartGenerationError('BPM inválido (esperado entre 40 e 300).');
  }
  const bpm = Math.round(clamp(rawBpm, 40, 300) * 100) / 100;
  const beatMs = 60000 / bpm;

  const rawOffset = Number(payload.offsetMs);
  const baseOffset = Number.isFinite(rawOffset) ? ((rawOffset % beatMs) + beatMs) % beatMs : 0;

  const allOnsets = validateOnsets(payload.onsets);
  if (!allOnsets.length) throw new ChartGenerationError('Nenhum onset para gerar o rascunho.');

  const lastOnsetT = allOnsets[allOnsets.length - 1].t;
  const rawDuration = Number(payload.durationMs);
  const durationMs = Number.isFinite(rawDuration) && rawDuration > lastOnsetT
    ? rawDuration
    : lastOnsetT + 1000;

  const gridMs = beatMs / 4;
  const offsetMs = refineGridOffset(baseOffset, beatMs, allOnsets);

  const maxSlot = Math.max(0, Math.floor((durationMs - offsetMs) / gridMs) - 1);
  const firstOnsetSlot = Math.max(0, Math.round((allOnsets[0].t - offsetMs) / gridMs));
  const lastOnsetSlot = Math.max(0, Math.round((lastOnsetT - offsetMs) / gridMs));
  const firstSlot = Math.min(maxSlot, firstOnsetSlot);
  const lastSlot = Math.min(maxSlot, lastOnsetSlot + 4);
  if (lastSlot < firstSlot) throw new ChartGenerationError('Áudio curto demais para gerar o rascunho.');

  // Aggregate onsets onto 16th slots; keep the strongest hit per slot.
  const observed = new Map();
  for (const onset of allOnsets) {
    const slot = Math.round((onset.t - offsetMs) / gridMs);
    if (slot < firstSlot || slot > lastSlot) continue;
    let event = observed.get(slot);
    if (!event) {
      event = { strength: 0, kick: 0, snare: 0, high: 0, mid: 0, primary: 'mid' };
      observed.set(slot, event);
    }
    event.strength = Math.max(event.strength, onset.strength);
    event.kick = Math.max(event.kick, onset.kick);
    event.snare = Math.max(event.snare, onset.snare);
    event.high = Math.max(event.high, onset.high);
    event.mid = Math.max(event.mid, onset.mid);
  }
  for (const event of observed.values()) event.primary = classifyPrimary(event);

  // Local hit energy over ±2 beats (17 sixteenth slots), normalized so the
  // busiest 20% of the chart sits around 1.0. Pattern fills only run where the
  // music is actually active; sparse / vocal parts keep just accepted onsets.
  const radius = 8;
  const pulse = new Float64Array(lastSlot + 1);
  for (const [slot, event] of observed) pulse[slot] = clamp(event.strength, 0.2, 1.2);
  const prefix = new Float64Array(lastSlot + 2);
  for (let i = 0; i <= lastSlot; i++) prefix[i + 1] = prefix[i] + pulse[i];
  const rawEnergy = new Float64Array(lastSlot - firstSlot + 1);
  for (let slot = firstSlot; slot <= lastSlot; slot++) {
    const a = Math.max(0, slot - radius);
    const b = Math.min(lastSlot, slot + radius);
    rawEnergy[slot - firstSlot] = (prefix[b + 1] - prefix[a]) / (b - a + 1);
  }
  const positive = [...rawEnergy].filter(v => v > 1e-6).sort((a, b) => a - b);
  const energyRef = positive.length ? positive[clamp(Math.floor(0.8 * (positive.length - 1)), 0, positive.length - 1)] : 0;
  const energyAt = slot => {
    if (!energyRef) return 0;
    return clamp(rawEnergy[slot - firstSlot] / energyRef, 0, 1.35);
  };

  const usableAccents = allOnsets.filter(o => o.strength >= 0.25 && classifyPrimary(o) !== 'high').length;
  const fallback = usableAccents === 0;

  const state = {
    laneCounts: [0, 0, 0, 0],
    streamLane: null,
    streamDir: 1,
    lastLane: null,
    lastSlot: null,
    lastBar: null,
    isoCursor: 0,
    lastTripleBar: null,
    tripleBars: new Set()
  };
  const notes = [];
  let eventCount = 0;
  let chordCount = 0;
  let kickCount = 0;
  let kickDoubles = 0;
  let kickTriples = 0;

  for (let slot = firstSlot; slot <= lastSlot; slot++) {
    const pos = ((slot % 4) + 4) % 4;
    const slotInBar = ((slot % 16) + 16) % 16;
    const beatInBar = Math.floor(slotInBar / 4);
    const barIndex = Math.floor(slot / 16);
    const energy = energyAt(slot);
    const obs = observed.get(slot);
    const obsAccepted = acceptsObserved(obs, profile);

    let isEvent = false;
    if (energy >= profile.activeEnergy) {
      if (pos === 0) {
        isEvent = true; // quarter-note anchors
      } else if (pos === 2) {
        if (profile.eighths.includes(beatInBar) && energy >= profile.eighthEnergy) isEvent = true;
      } else if (profile.sixteenths.includes(slotInBar) && energy >= profile.sixteenthEnergy) {
        isEvent = true;
      }
    }
    // Real hits make the chart, but only on the profile's snap grid
    // (Iniciante quarter notes, Leve 8ths, the rest 16ths).
    if (obsAccepted && slotInBar % profile.snapEvery === 0) isEvent = true;
    if (!isEvent) continue;

    // Chords: every kick that was detected becomes a double; strong kicks on
    // heavy beats can become a triple (at most one triple per bar).
    let size = 1;
    if (obs && obs.primary === 'kick') {
      kickCount++;
      size = 2;
      kickDoubles++;
      const triple = profile.triple;
      if (triple && obs.strength >= triple.minStrength && obs.kick >= triple.minKick &&
          pos === 0 && triple.beats.includes(beatInBar) && !state.tripleBars.has(barIndex)) {
        size = 3;
        kickTriples++;
        state.tripleBars.add(barIndex);
      }
    } else if (obs && profile.accentDouble &&
        pos === 0 && profile.accentDouble.beats.includes(beatInBar) &&
        obs.strength >= profile.accentDouble.minStrength && obs.snare >= profile.accentDouble.minSnare) {
      // Strong snare/backbeat accents also become doubles (never triples).
      size = 2;
    }

    const lanes = assignLanes(size, slot, state);
    const start = Math.round(offsetMs + slot * gridMs);
    for (const lane of lanes) notes.push({ start, end: start, lane });
    chordCount += lanes.length - 1;
    eventCount++;
  }

  // Never return an empty chart: loosely keep the strongest onsets.
  let usedFallback = false;
  if (!notes.length) {
    usedFallback = true;
    const fallbackSlots = new Map();
    for (const onset of allOnsets) {
      const slot = Math.max(0, Math.round((onset.t - offsetMs) / gridMs));
      const quantized = offsetMs + slot * gridMs;
      if (quantized > durationMs + gridMs * 0.5) continue;
      const prev = fallbackSlots.get(slot);
      if (!prev || onset.strength > prev.strength) fallbackSlots.set(slot, { ...onset, slot });
    }
    const strongest = [...fallbackSlots.values()].sort((a, b) => b.strength - a.strength).slice(0, 80);
    strongest.sort((a, b) => a.slot - b.slot);
    const fbState = { ...state, laneCounts: [0, 0, 0, 0], lastLane: null, lastSlot: null, streamLane: null, lastBar: null };
    for (const item of strongest) {
      const lanes = assignLanes(1, item.slot, fbState);
      const start = Math.round(offsetMs + item.slot * gridMs);
      notes.push({ start, end: start, lane: lanes[0] });
      eventCount++;
    }
  }
  if (!notes.length) throw new ChartGenerationError('Não foi possível gerar notas a partir dos onsets.');

  notes.sort((a, b) => a.start - b.start || a.lane - b.lane);
  const laneCounts = [0, 0, 0, 0];
  for (const note of notes) laneCounts[note.lane]++;

  const title = cleanText(payload.title, 'Faixa sem título');
  const artist = cleanText(payload.artist, 'Desconhecido');
  const version = cleanText(payload.version, `Rascunho 4K · ${profile.label}`);
  const audioFile = cleanText(payload.audioFile || payload.audioFilename, 'audio.mp3', 120);
  const firstTime = notes[0].start;
  const lastTime = notes[notes.length - 1].start;
  const activeMs = Math.max(1, lastOnsetT - allOnsets[0].t);
  const notesPerSecond = Math.round((notes.length / (activeMs / 1000)) * 100) / 100;

  const chart = {
    title,
    titleUnicode: title,
    artist,
    artistUnicode: artist,
    creator: cleanText(payload.creator, 'Chartools MP3'),
    version,
    source: cleanText(payload.source, 'Gerado de MP3'),
    tags: 'mp3 rascunho automático chartools',
    beatmapId: null,
    beatmapSetId: null,
    audioFilename: audioFile,
    previewTime: -1,
    backgroundFile: '',
    keyCount: 4,
    timingPoints: [{ time: roundTo(offsetMs, 3), bpm }],
    svPoints: [],
    baseBpm: bpm,
    bpmMin: bpm,
    bpmMax: bpm,
    notes,
    stats: {
      noteCount: notes.length,
      lnCount: 0,
      totalObjects: notes.length,
      firstTime,
      lastTime,
      duration: Math.max(0, lastTime - firstTime),
      lengthMs: lastTime,
      keyCount: 4,
      baseBpm: bpm,
      bpmMin: bpm,
      bpmMax: bpm
    },
    mp3: {
      density,
      densityLabel: profile.label,
      bpm,
      offsetMs: Math.round(offsetMs),
      onsetCount: allOnsets.length,
      gridBeats: 0.25,
      eventsUsed: eventCount,
      chordCount,
      kickDoubles,
      kickTriples,
      fallback
    }
  };

  return {
    chart,
    meta: {
      density,
      densityLabel: profile.label,
      bpm,
      offsetMs: Math.round(offsetMs),
      noteCount: notes.length,
      chordCount,
      kickDoubles,
      kickTriples,
      onsetCount: allOnsets.length,
      laneCounts,
      durationMs: Math.round(durationMs),
      fallback,
      targetNotesPerBeat: profile.targetNotesPerBeat,
      notesPerSecond,
      generator: 'chartools-rulebased-v3'
    }
  };
}

/**
 * Multi-difficulty entry point. Sends { density } for one draft or
 * { densities: ['beginner', ...] } to generate a whole set from the same
 * features in one request.
 */
export function generateChartsFromFeatures(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ChartGenerationError('Payload inválido.');
  }
  if (!Array.isArray(payload.densities)) return generateChartFromFeatures(payload);

  if (!payload.densities.length || payload.densities.length > 8) {
    throw new ChartGenerationError('Lista de densidades inválida (use de 1 a 8 perfis).');
  }
  const seen = new Set();
  const charts = [];
  for (const density of payload.densities) {
    if (typeof density !== 'string' || !DRAFT_PROFILES[density]) {
      throw new ChartGenerationError(`Densidade inválida: "${density}". Use beginner, easy, normal, hard ou expert.`);
    }
    if (seen.has(density)) continue;
    seen.add(density);
    charts.push(generateChartFromFeatures({ ...payload, density, densities: undefined }));
  }
  return {
    charts,
    meta: {
      count: charts.length,
      densities: charts.map(item => item.meta.density),
      bpm: charts[0].meta.bpm,
      offsetMs: charts[0].meta.offsetMs,
      noteCounts: charts.map(item => item.meta.noteCount)
    }
  };
}
