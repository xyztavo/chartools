// ============================================================
// Chartools — deterministic 4K draft generator from analyzed audio
// Shared by the Cloudflare Worker (/api/chart) and local dev-server.
// No LLM, no external services. Mostly taps, with long notes only in
// vocal-only / percussion-free stretches (intro vocals, breakdowns, bridges).
//
// v4: same onset-anchored patterns as v3, plus sparse long notes in stretches
// where the drums stop and only vocals/melody remain. Every other section
// stays tap-only, so LNs never pile on top of the rhythmic patterns.
//
// Targets (notes per beat, so NPS follows the song's BPM):
//   Beginner 1.15 (with kick doubles) · Easy 1.15 · Normal 1.45 · Dense 2.15 · Insane 3.05
// Normal now sits around 4 notes/s at 160 BPM (quarter anchors + two 8th
// offbeats per bar); Insane keeps 16th pickups without becoming a full stream
// on every beat (~9-10 notes/s at 160 BPM).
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
    label: 'Beginner',
    tier: 0,
    targetNotesPerBeat: 1.15,
    snapEvery: 4,                  // only quarter-note positions
    threshold: 0.44,
    highOnlyThreshold: Infinity,   // hi-hat-only hits are ignored
    activeEnergy: 0.33,
    quarterBeats: [0, 2],          // half-note anchors on beats 1 and 3
    eighths: [],                   // no offbeats yet
    eighthEnergy: 0.55,
    sixteenths: [],
    sixteenthEnergy: Infinity,
    kickChordMin: 0.62,
    kickGrooveEnergy: Infinity,    // only detected kicks become doubles
    kickGrooveBeats: [],
    maxStairRun: 2,
    stairLimits: [2],
    vocalHoldGap: 8,               // at most one hold every 2 beats in vocal-only parts
    triple: null
  }),
  easy: Object.freeze({
    label: 'Easy',
    tier: 1,
    targetNotesPerBeat: 1.15,
    snapEvery: 4,                  // quarter + the profile's 8th offbeats
    threshold: 0.38,
    highOnlyThreshold: Infinity,
    activeEnergy: 0.33,
    quarterBeats: [0, 1, 2, 3],
    eighths: [3],                  // one 8th offbeat at the end of the bar
    eighthEnergy: 0.50,
    sixteenths: [],
    sixteenthEnergy: Infinity,
    kickChordMin: 0.55,
    kickGrooveEnergy: Infinity,    // only detected kicks become doubles
    kickGrooveBeats: [],
    maxStairRun: 3,
    stairLimits: [2, 3],
    vocalHoldGap: 8,
    triple: null
  }),
  normal: Object.freeze({
    label: 'Normal',
    tier: 2,
    targetNotesPerBeat: 1.45,
    snapEvery: 4,                  // quarter anchors + two 8th offbeats per bar
    threshold: 0.38,
    highOnlyThreshold: Infinity,
    activeEnergy: 0.33,
    quarterBeats: [0, 1, 2, 3],
    eighths: [1, 3],               // sparse 8th backbone (no 16th flood)
    eighthEnergy: 0.42,
    sixteenths: [],
    sixteenthEnergy: Infinity,
    kickChordMin: 0.68,            // only strong kicks become doubles
    kickGrooveEnergy: Infinity,
    kickGrooveBeats: [],
    maxStairRun: 3,
    stairLimits: [2, 3],
    vocalHoldGap: 4,
    triple: { minStrength: 0.80, minKick: 0.65, minGroove: 0.24, beats: [0] }
  }),
  hard: Object.freeze({
    label: 'Dense',
    tier: 3,
    targetNotesPerBeat: 2.15,
    snapEvery: 4,
    threshold: 0.38,
    highOnlyThreshold: Infinity,
    activeEnergy: 0.33,
    quarterBeats: [0, 1, 2, 3],
    eighths: [0, 1, 2, 3],         // continuous 8th offbeats
    eighthEnergy: 0.40,
    sixteenths: [],                // 16th bursts reserved for Insane
    sixteenthEnergy: Infinity,
    kickChordMin: 0.55,
    kickGrooveEnergy: 0.20,
    kickGrooveBeats: [0, 2],
    maxStairRun: 4,
    stairLimits: [2, 3, 2, 4, 3, 2, 4],
    vocalHoldGap: 4,
    triple: { minStrength: 0.78, minKick: 0.55, minGroove: 0.24, beats: [0, 2] },
    accentDouble: { minStrength: 0.86, minSnare: 0.62, beats: [2] }
  }),
  expert: Object.freeze({
    label: 'Insane',
    tier: 4,
    targetNotesPerBeat: 3.05,
    snapEvery: 4,
    threshold: 0.22,
    highOnlyThreshold: 0.45,
    activeEnergy: 0.30,
    quarterBeats: [0, 1, 2, 3],
    eighths: [0, 1, 2, 3],
    eighthEnergy: 0.34,
    sixteenths: [3, 11],           // two 16th pickups per bar (not a continuous stream)
    sixteenthEnergy: 0.42,
    kickChordMin: 0.50,
    kickGrooveEnergy: 0.16,
    kickGrooveBeats: [0, 1, 2, 3], // every beat is a kick chord in a kick groove
    maxStairRun: 4,
    stairLimits: [2, 3, 2, 4, 3, 2, 4],
    vocalHoldGap: 4,
    triple: { minStrength: 0.78, minKick: 0.58, minGroove: 0.22, beats: [0, 2] },
    accentDouble: { minStrength: 0.80, minSnare: 0.55, beats: [0, 2] }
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
  if (!Array.isArray(onsets)) throw new ChartGenerationError('Missing onsets list.');
  if (onsets.length > 8000) throw new ChartGenerationError('Too many onsets for a draft (max 8000).');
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
const DOUBLE_PAIRS = [[0, 3], [1, 2], [0, 2], [1, 3]];
const TRIPLE_SETS = [[0, 1, 3], [0, 2, 3], [0, 1, 2], [1, 2, 3]];

function leastUsedExcept(counts, exclude, order) {
  let best = null;
  let bestCount = Infinity;
  for (const lane of order) {
    if (exclude && exclude.includes(lane)) continue;
    if (counts[lane] < bestCount) { best = lane; bestCount = counts[lane]; }
  }
  return best;
}

/**
 * Pick lanes for an event. Reference charts (Bass Slut, R4V3 B0Y, Pika Girl,
 * Feel The Melody) never keep a stair going for more than 4 notes: runs are
 * 2-4 steps and then break with a chord, a jump (±2/±3 columns) or a short
 * jack. We follow the same rule.
 */
function assignLanes(size, slot, state, profile) {
  const counts = state.laneCounts;
  let lanes;

  if (size > 1) {
    // Chord events are deliberate jumps: pick a balanced double/triple pair
    // instead of continuing the stair through the chord.
    const combos = size === 3 ? TRIPLE_SETS : DOUBLE_PAIRS;
    const rot = state.chordCursor++ % combos.length;
    let best = combos[rot];
    let bestScore = Infinity;
    for (let i = 0; i < combos.length; i++) {
      const combo = combos[i];
      const load = combo.reduce((sum, lane) => sum + counts[lane], 0);
      const orderPenalty = ((i - rot + combos.length) % combos.length) * 0.4;
      if (load + orderPenalty < bestScore) { bestScore = load + orderPenalty; best = combo; }
    }
    lanes = [...best];
    // Leave the chord on alternating sides so the next fill does not snake
    // straight through every chord.
    const goDown = (state.chordToggle++ % 2) === 0;
    state.streamLane = goDown ? lanes[lanes.length - 1] : lanes[0];
    state.streamDir = goDown ? -1 : 1;
    state.stairRun = 0;
  } else {
    let anchor = null;
    const contiguous = state.lastSlot != null && slot - state.lastSlot <= 2;
    const limits = profile.stairLimits || [profile.maxStairRun || 3];
    const stairLimit = limits[state.stairLimitIndex % limits.length];
    if (contiguous && state.streamLane != null && state.stairRun < stairLimit) {
      // Short stair run; bounce at the lane edges.
      let dir = state.streamDir || 1;
      let next = state.streamLane + dir;
      if (next < 0 || next > 3) {
        dir = -dir;
        next = state.streamLane + dir;
      }
      anchor = clamp(next, 0, 3);
      state.streamDir = dir;
      state.stairRun++;
    } else if (contiguous && state.streamLane != null) {
      // Stair run hit its current limit: break it with a jump (±2 usually,
      // ±3 sometimes), an occasional jack, then start a fresh run.
      const last = state.streamLane;
      const move = state.breakCursor++ % 8;
      if (move === 2 || move === 5) {
        anchor = last; // short jack (~25% of breaks, like reference maps)
        let dir = state.streamDir || 1;
        if (last + dir < 0 || last + dir > 3) dir = -dir;
        state.streamDir = dir;
      } else {
        const preferLong = move === 3 || move === 7;
        const distances = preferLong ? [3, 2] : [2, 3];
        const baseDir = state.streamDir || 1;
        const dir = (move & 1) === 1 ? -baseDir : baseDir;
        outer: for (const dist of distances) {
          for (const d of [dir, -dir]) {
            const candidate = last + dist * d;
            if (candidate >= 0 && candidate <= 3) { anchor = candidate; break outer; }
          }
        }
        if (anchor == null) anchor = last === 0 ? 3 : last === 3 ? 0 : last < 2 ? last + 2 : last - 2;
        state.streamDir = anchor <= 1 ? 1 : -1;
      }
      state.stairRun = 1;
      state.stairLimitIndex++;
    } else {
      // Isolated event (no stream neighbour): least used column.
      const order = [[0, 1, 2, 3], [3, 2, 1, 0], [1, 2, 0, 3], [2, 1, 3, 0]][state.isoCursor++ % 4];
      const picked = leastUsedExcept(counts, [state.lastLane], order);
      anchor = picked == null ? leastUsedExcept(counts, [], order) : picked;
      state.streamDir = anchor <= 1 ? 1 : -1;
      state.stairRun = 1;
    }
    lanes = [anchor];
    state.streamLane = anchor;
  }

  for (const lane of lanes) counts[lane]++;
  state.lastLane = lanes[lanes.length - 1];
  state.lastSlot = slot;
  return lanes;
}

/**
 * Turn analyzed audio features into a 4K draft chart (taps, plus long
 * notes only in vocal-only / percussion-free stretches).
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
    throw new ChartGenerationError('Invalid payload.');
  }
  const density = String(payload.density || 'normal');
  const profile = DRAFT_PROFILES[density];
  if (!profile) throw new ChartGenerationError(`Invalid density: "${density}". Use beginner, easy, normal, hard or expert.`);

  const rawBpm = Number(payload.bpm);
  if (!Number.isFinite(rawBpm) || rawBpm < 40 || rawBpm > 300) {
    throw new ChartGenerationError('Invalid BPM (expected between 40 and 300).');
  }
  const bpm = Math.round(clamp(rawBpm, 40, 300) * 100) / 100;
  const beatMs = 60000 / bpm;

  const rawOffset = Number(payload.offsetMs);
  const baseOffset = Number.isFinite(rawOffset) ? ((rawOffset % beatMs) + beatMs) % beatMs : 0;

  const allOnsets = validateOnsets(payload.onsets);
  if (!allOnsets.length) throw new ChartGenerationError('No onsets to generate the draft.');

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
  if (lastSlot < firstSlot) throw new ChartGenerationError('Audio is too short to generate the draft.');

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

  // Kick groove: mean kick-band strength around each slot (±2 beats). When a
  // track keeps kicking (hardstyle/hardtekk/pop four-on-the-floor), beats get
  // chord hits even if the onset detector missed an individual kick.
  const kickPulse = new Float64Array(lastSlot + 1);
  for (const [slot, event] of observed) kickPulse[slot] = clamp(event.kick, 0, 1);
  const kickPrefix = new Float64Array(lastSlot + 2);
  for (let i = 0; i <= lastSlot; i++) kickPrefix[i + 1] = kickPrefix[i] + kickPulse[i];
  const kickEnergyAt = slot => {
    const a = Math.max(0, slot - radius);
    const b = Math.min(lastSlot, slot + radius);
    return (kickPrefix[b + 1] - kickPrefix[a]) / (b - a + 1);
  };

  // Vocal-only stretches: runs of at least two beats with no kick/snare
  // (hi-hats and mid-band vocal/melodic hits are not percussion) that contain
  // at least one vocal/mid onset. Reference charts (Tell Me What You Want)
  // chart these vocal intros/breakdowns as long notes, not tap streams.
  const PERC_GAP_SLOTS = 8;
  const percussiveSlots = new Set();
  const vocalSlots = new Set();
  for (const [slot, event] of observed) {
    // Weak low/high-band bleed from a vocal can still win classifyPrimary;
    // require a real drum-strength peak before treating it as percussion.
    if ((event.primary === 'kick' || event.primary === 'snare') &&
        Math.max(event.kick, event.snare) >= 0.30) percussiveSlots.add(slot);
    const vocalLike = event.primary === 'mid' ||
      (event.mid >= 0.40 && event.kick < 0.30 && event.snare < 0.35);
    if (vocalLike && event.strength >= 0.18) vocalSlots.add(slot);
  }
  const vocalRegion = new Uint8Array(lastSlot + 1);
  const vocalRegionEnd = new Int32Array(lastSlot + 1);
  const vocalCandidates = [];
  let runStart = firstSlot;
  for (let slot = firstSlot; slot <= lastSlot + 1; slot++) {
    const isPercussive = slot <= lastSlot && percussiveSlots.has(slot);
    if (!isPercussive && slot !== lastSlot + 1) continue;
    const runEnd = slot;
    if (runEnd - runStart >= PERC_GAP_SLOTS) {
      for (let s = runStart; s < runEnd; s++) if (vocalSlots.has(s)) {
        for (let r = runStart; r < runEnd; r++) { vocalRegion[r] = 1; vocalRegionEnd[r] = runEnd; }
        for (const v of vocalSlots) if (v >= runStart && v < runEnd) vocalCandidates.push(v);
        break;
      }
    }
    runStart = slot + 1;
  }

  // Select sparse holds inside those stretches (snapped to the profile grid
  // and spaced by vocalHoldGap so the vocal part stays easier than the
  // rhythmic sections). Hold length is half the gap, capped at 3/16 note
  // (≈281 ms at 160 BPM, matching the reference vocal-intro LNs).
  const holdBySlot = new Map();
  if (vocalCandidates.length) {
    const snap = Math.max(1, profile.snapEvery || 1);
    const snapped = new Set();
    for (const slot of vocalCandidates) {
      const target = Math.round(slot / snap) * snap;
      if (target < firstSlot || target > lastSlot) continue;
      if (!vocalRegion[target]) continue;
      snapped.add(target);
    }
    const sorted = [...snapped].sort((a, b) => a - b);
    const selected = [];
    let previous = -Infinity;
    for (const slot of sorted) {
      if (slot - previous < profile.vocalHoldGap) continue;
      selected.push(slot);
      previous = slot;
    }
    for (let i = 0; i < selected.length; i++) {
      const slot = selected[i];
      const next = i + 1 < selected.length ? selected[i + 1] : null;
      const room = vocalRegionEnd[slot] - slot;
      const durSlots = next == null
        ? clamp(Math.min(3, room - 1), 1, 3)
        : clamp(Math.floor((next - slot) / 2), 1, 3);
      holdBySlot.set(slot, durSlots);
    }
  }

  const usableAccents = allOnsets.filter(o => o.strength >= 0.25 && classifyPrimary(o) !== 'high').length;
  const fallback = usableAccents === 0;

  const state = {
    laneCounts: [0, 0, 0, 0],
    streamLane: null,
    streamDir: 1,
    lastLane: null,
    lastSlot: null,
    isoCursor: 0,
    breakCursor: 0,
    chordCursor: 0,
    chordToggle: 0,
    stairRun: 0,
    stairLimitIndex: 0,
    tripleBars: new Set()
  };
  const notes = [];
  let eventCount = 0;
  let chordCount = 0;
  let kickDoubles = 0;
  let kickTriples = 0;
  let kickGrooves = 0;
  let skipFillSlot = -1;

  for (let slot = firstSlot; slot <= lastSlot; slot++) {
    if (vocalRegion[slot]) {
      const holdSlots = holdBySlot.get(slot);
      if (holdSlots != null) {
        const lanes = assignLanes(1, slot, state, profile);
        const start = Math.round(offsetMs + slot * gridMs);
        const end = start + Math.round(holdSlots * gridMs);
        notes.push({ start, end, lane: lanes[0] });
        eventCount++;
      }
      // No pattern taps, chords or isolated fillers in a vocal-only stretch.
      continue;
    }
    const pos = ((slot % 4) + 4) % 4;
    const slotInBar = ((slot % 16) + 16) % 16;
    const beatInBar = Math.floor(slotInBar / 4);
    const barIndex = Math.floor(slot / 16);
    const energy = energyAt(slot);
    const obs = observed.get(slot);
    // Observed hits only snap to the profile's grid; quiet parts chart nothing
    // unless there is a real strong hit.
    const obsAccepted = acceptsObserved(obs, profile) && slotInBar % profile.snapEvery === 0;

    let patternEvent = false;
    if (energy >= profile.activeEnergy) {
      if (pos === 0) {
        if ((profile.quarterBeats || [0, 1, 2, 3]).includes(beatInBar)) patternEvent = true; // quarter-note anchors
      } else if (pos === 2) {
        if (profile.eighths.includes(beatInBar) && energy >= profile.eighthEnergy) patternEvent = true;
      } else if (profile.sixteenths.includes(slotInBar) && energy >= profile.sixteenthEnergy) {
        patternEvent = true;
      }
    }
    let isEvent = patternEvent || obsAccepted;
    if (slot === skipFillSlot && !obsAccepted) isEvent = false; // a chord just landed: thin the run
    if (!isEvent) continue;

    // Chords: all detected kicks and every beat inside a continuous kick
    // groove become doubles; strong kicks on heavy beats become triples (at
    // most one triple per bar).
    const kickEnergy = kickEnergyAt(slot);
    const inKickGroove = pos === 0 && kickEnergy >= profile.kickGrooveEnergy && profile.kickGrooveBeats.includes(beatInBar);
    const observedKick = Boolean(obs && (obs.primary === 'kick' ||
      ((pos === 0 || pos === 2) && obs.kick >= profile.kickChordMin)));
    const kickEvent = inKickGroove || observedKick;
    let size = 1;

    if (kickEvent) {
      size = 2;
      if (inKickGroove) kickGrooves++;
      const triple = profile.triple;
      // Insane may triple both heavy beats of a bar (one per heavy beat);
      // the other profiles cap triples at one per bar.
      const tripleKey = profile.tier >= 4 ? barIndex * 4 + beatInBar : barIndex;
      if (triple && pos === 0 && triple.beats.includes(beatInBar) && !state.tripleBars.has(tripleKey)) {
        const observedStrong = Boolean(obs && obsAccepted &&
          obs.strength >= triple.minStrength && obs.kick >= triple.minKick);
        const grooveStrong = inKickGroove && kickEnergy >= triple.minGroove;
        if (observedStrong || grooveStrong) {
          size = 3;
          state.tripleBars.add(tripleKey);
        }
      }
      if (size === 3) kickTriples++;
      else kickDoubles++;
    } else if (obs && profile.accentDouble &&
        pos === 0 && profile.accentDouble.beats.includes(beatInBar) &&
        obs.strength >= profile.accentDouble.minStrength && obs.snare >= profile.accentDouble.minSnare) {
      // Strong snare/backbeat accents also become doubles (never triples).
      size = 2;
    }

    const lanes = assignLanes(size, slot, state, profile);
    const start = Math.round(offsetMs + slot * gridMs);
    for (const lane of lanes) notes.push({ start, end: start, lane });
    chordCount += lanes.length - 1;
    eventCount++;
    // A chord on a beat/8th replaces the next 16th filler so density stays
    // controlled (chords interleave with the stair instead of bloating it).
    if (size >= 2 && (pos === 0 || pos === 2)) skipFillSlot = slot + 1;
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
    const fbState = {
      laneCounts: [0, 0, 0, 0], lastLane: null, lastSlot: null, streamLane: null, streamDir: 1,
      isoCursor: 0, breakCursor: 0, chordCursor: 0, chordToggle: 0, stairRun: 0, stairLimitIndex: 0, tripleBars: new Set()
    };
    for (const item of strongest) {
      const lanes = assignLanes(1, item.slot, fbState, profile);
      const start = Math.round(offsetMs + item.slot * gridMs);
      notes.push({ start, end: start, lane: lanes[0] });
      eventCount++;
    }
  }
  if (!notes.length) throw new ChartGenerationError('Could not generate notes from the onsets.');

  notes.sort((a, b) => a.start - b.start || a.lane - b.lane);
  // A hold must never run into the next note on the same lane.
  const nextStartByLane = [Infinity, Infinity, Infinity, Infinity];
  for (let i = notes.length - 1; i >= 0; i--) {
    const note = notes[i];
    if (note.end > note.start) {
      const limit = Math.min(durationMs, nextStartByLane[note.lane] - 1);
      note.end = limit > note.start ? Math.min(note.end, limit) : note.start;
    }
    nextStartByLane[note.lane] = note.start;
  }
  const lnCount = notes.reduce((total, note) => total + (note.end > note.start ? 1 : 0), 0);
  const laneCounts = [0, 0, 0, 0];
  for (const note of notes) laneCounts[note.lane]++;

  const title = cleanText(payload.title, 'Untitled track');
  const artist = cleanText(payload.artist, 'Unknown');
  const version = cleanText(payload.version, `4K Draft · ${profile.label}`);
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
    source: cleanText(payload.source, 'Generated from MP3'),
    tags: 'mp3 auto-generated draft chartools',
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
      lnCount,
      totalObjects: notes.length + lnCount,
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
      kickGrooves,
      holdCount: lnCount,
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
      kickGrooves,
      lnCount,
      onsetCount: allOnsets.length,
      laneCounts,
      durationMs: Math.round(durationMs),
      fallback,
      targetNotesPerBeat: profile.targetNotesPerBeat,
      notesPerSecond,
      generator: 'chartools-rulebased-v5'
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
    throw new ChartGenerationError('Invalid payload.');
  }
  if (!Array.isArray(payload.densities)) return generateChartFromFeatures(payload);

  if (!payload.densities.length || payload.densities.length > 8) {
    throw new ChartGenerationError('Invalid density list (use 1 to 8 profiles).');
  }
  const seen = new Set();
  const charts = [];
  for (const density of payload.densities) {
    if (typeof density !== 'string' || !DRAFT_PROFILES[density]) {
      throw new ChartGenerationError(`Invalid density: "${density}". Use beginner, easy, normal, hard or expert.`);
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
