'use strict';

// ============================================================
// Chart conversion core (canonical model -> osu!mania / Quaver / FNF)
//   buildOsuBeatmap()  -> .osu (format v14, Mode 3)
//   buildQuaverQua()   -> .qua (YAML)
//   buildFnfChart()    -> Psych Engine chart object/JSON
// Pure functions only: safe to import in the browser and in Node tests.
// ============================================================

// ---------- small helpers ------------------------------------------

export function roundTo(value, digits = 3) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Number for YAML/JSON output, without noisy floating point tails. */
export function num(value, digits = 3) {
  return String(roundTo(value, digits));
}

/**
 * JSON.stringify output is a valid YAML double-quoted scalar. YAML also treats
 * NEL/LINE SEPARATOR/PARAGRAPH SEPARATOR as line breaks, so escape those too.
 */
export function yamlString(value) {
  return JSON.stringify(String(value ?? ''))
    .replace(/\u0085/g, '\\u0085')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Basename that works for both / and \ references. */
export function baseName(ref) {
  const cleaned = String(ref ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const last = cleaned.split('/').pop() || '';
  return last.trim();
}

/** File name safe on Windows, macOS and Linux. */
export function safeFileName(name, fallback = 'file') {
  let out = String(name ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (out.length > 90) out = out.slice(0, 90).trim();
  return out || fallback;
}

/**
 * Mirrors Psych Engine's Paths.formatToSongPath() so chart/audio folders match
 * the song name Psych derives at runtime. Also strips slash characters.
 */
export function fnfSlug(name) {
  const cleaned = String(name ?? '')
    .replace(/[\\/]+/g, '-')
    .replace(/[~&;:<>#\s]/g, '-')
    .replace(/[.,'"%?!]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .toLowerCase();
  return cleaned || 'song';
}

/** Quaver only has Keys4 and Keys7. */
export function defaultQuaverKeys(sourceKeys) {
  if (sourceKeys === 4 || sourceKeys === 7) return sourceKeys;
  return sourceKeys > 5 ? 7 : 4;
}

// ---------- lane adaptation ----------------------------------------

/**
 * Merge notes that share lane + start time (the longest hold wins).
 * Used when mapping 8 FNF lanes (or two FNF sides) onto 4 columns and by
 * adaptLanes() whenever source and target key counts differ.
 */
export function mergeLaneCollisions(notes, { sort = true } = {}) {
  const merged = new Map();
  let collisions = 0;

  for (const note of notes) {
    const key = `${note.lane}:${note.start}`;
    const existing = merged.get(key);
    if (existing) {
      if (note.end > existing.end) existing.end = note.end;
      collisions++;
    } else {
      merged.set(key, { start: note.start, end: note.end, lane: note.lane });
    }
  }

  const mergedNotes = [...merged.values()];
  if (sort) mergedNotes.sort((a, b) => a.start - b.start || a.lane - b.lane || a.end - b.end);
  return { notes: mergedNotes, collisions };
}

/**
 * Map columns from sourceKeys to targetKeys by sending each source column's
 * center, p = (c + 0.5) / src, to the nearest target column center. Exact
 * half-way ties are broken away from the middle so mirror pairs stay
 * symmetric: left columns round down, right columns round up (7K->4K gives
 * [0,0,1,2,2,3,3]; 6K->4K gives [0,0,1,2,3,3]).
 *
 * When the count differs, notes that collide (same lane + same start time)
 * are merged into one: the longest hold wins.
 *
 * Exact 4K->4K and 7K->7K are copied untouched (no merging).
 *
 * @returns {{notes: Array<{start:number,end:number,lane:number}>, mapping:number[], collisions:number, adapted:boolean}}
 */
export function adaptLanes(notes, sourceKeys, targetKeys) {
  const src = Math.max(1, Math.round(sourceKeys || 4));
  const dst = Math.max(1, Math.round(targetKeys || 4));
  const mapping = [];
  for (let c = 0; c < src; c++) {
    const p = (c + 0.5) / src;
    const scaled = p * dst - 0.5; // target-lane coordinate; integer = column center
    const lo = Math.floor(scaled);
    const hi = Math.ceil(scaled);
    const fracLo = scaled - lo;
    const fracHi = hi - scaled;
    let mapped;
    if (fracLo < fracHi - 1e-9) mapped = lo;
    else if (fracHi < fracLo - 1e-9) mapped = hi;
    else mapped = p >= 0.5 ? hi : lo; // half-way tie -> away from center (mirror-safe)
    mapping.push(clamp(mapped, 0, dst - 1));
  }

  if (src === dst) {
    return {
      notes: notes.map(n => ({ start: n.start, end: n.end, lane: n.lane })),
      mapping,
      collisions: 0,
      adapted: false
    };
  }

  const mapped = notes.map(note => ({
    start: note.start,
    end: note.end,
    lane: mapping[clamp(note.lane, 0, src - 1)] ?? 0
  }));
  const merged = mergeLaneCollisions(mapped, { sort: true });

  return { notes: merged.notes, mapping, collisions: merged.collisions, adapted: true };
}

// ---------- Quaver .qua --------------------------------------------

/**
 * Build a Quaver `.qua` file (YAML text, same shape as maps shipped in
 * Quaver.Resources: flat metadata + TimingPoints + SliderVelocities + HitObjects).
 *
 * @param {object} chart parsed osu chart
 * @param {object} [options]
 * @param {4|7} [options.targetKeys]
 * @param {string} [options.audioFile]
 * @param {string} [options.backgroundFile]
 * @param {boolean} [options.includeScrollVelocity=true]
 * @param {string} [options.description]
 * @param {number} [options.songPreviewTime]
 */
export function buildQuaverQua(chart, options = {}) {
  const requested = Number(options.targetKeys);
  const targetKeys = requested === 4 || requested === 7 ? requested : defaultQuaverKeys(chart.keyCount);
  const adapted = adaptLanes(chart.notes, chart.keyCount, targetKeys);

  const audioFile = baseName(options.audioFile ?? chart.audioFilename ?? '') || 'audio.ogg';
  const backgroundFile = baseName(options.backgroundFile ?? chart.backgroundFile ?? '');
  const includeSv = options.includeScrollVelocity !== false;

  const timingPoints = (chart.timingPoints || []).filter(
    tp => tp && Number.isFinite(tp.time) && Number.isFinite(tp.bpm) && tp.bpm > 0
  );
  if (!timingPoints.length) timingPoints.push({ time: 0, bpm: chart.baseBpm || 120 });

  const svPoints = includeSv
    ? (chart.svPoints || []).filter(
        sv => sv && Number.isFinite(sv.time) && Number.isFinite(sv.multiplier) && sv.multiplier > 0
      )
    : [];

  const previewTime =
    options.songPreviewTime != null
      ? Math.max(0, Math.round(options.songPreviewTime))
      : chart.previewTime >= 0
        ? Math.round(chart.previewTime)
        : 0;

  const lines = [
    `AudioFile: ${yamlString(audioFile)}`,
    `SongPreviewTime: ${previewTime}`,
    `BackgroundFile: ${yamlString(backgroundFile)}`,
    'MapId: -1',
    'MapSetId: -1',
    `Mode: ${targetKeys === 7 ? 'Keys7' : 'Keys4'}`,
    `Title: ${yamlString(chart.title || 'Untitled')}`,
    `Artist: ${yamlString(chart.artist || 'Unknown artist')}`,
    `Source: ${yamlString(chart.source || '')}`,
    `Tags: ${yamlString(chart.tags || '')}`,
    `Creator: ${yamlString(chart.creator || 'Unknown')}`,
    `DifficultyName: ${yamlString(chart.version || 'Normal')}`,
    `Description: ${yamlString(options.description ?? 'Converted from osu!mania with Chartools')}`,
    'EditorLayers: []',
    'TimingPoints:'
  ];

  if (!timingPoints.length) {
    lines.push('[]');
  } else {
    for (const tp of timingPoints) {
      lines.push(`- StartTime: ${num(tp.time, 3)}`);
      lines.push(`  Bpm: ${num(tp.bpm, 4)}`);
    }
  }

  if (!svPoints.length) {
    lines.push('SliderVelocities: []');
  } else {
    lines.push('SliderVelocities:');
    for (const sv of svPoints) {
      lines.push(`- StartTime: ${num(sv.time, 3)}`);
      lines.push(`  Multiplier: ${num(sv.multiplier, 4)}`);
    }
  }

  lines.push('HitObjects:');
  for (const note of adapted.notes) {
    const start = Math.round(note.start);
    const end = Math.round(note.end);
    lines.push(`- StartTime: ${start}`);
    lines.push(`  Lane: ${note.lane + 1}`); // Quaver lanes are 1-indexed
    if (end > start) lines.push(`  EndTime: ${end}`);
  }

  return {
    text: lines.join('\n') + '\n',
    targetKeys,
    mode: targetKeys === 7 ? 'Keys7' : 'Keys4',
    adapted,
    noteCount: adapted.notes.length,
    collisionCount: adapted.collisions,
    timingPointCount: timingPoints.length,
    svCount: svPoints.length
  };
}

// ---------- FNF (Psych Engine) chart -------------------------------

export const FNF_DEFAULTS = Object.freeze({
  speed: 2.0,
  player1: 'bf',
  player2: 'dad',
  gfVersion: 'gf',
  stage: 'stage',
  needsVoices: false
});

/**
 * Build sections for a legacy-compatible Psych Engine chart.
 *
 * Section lengths are multiples of 16 steps (4 beats), except the last one
 * before a BPM change or the end of the chart. BPM changes start a new section,
 * so Conductor.mapBPMChanges() in Psych stays in sync with the section list.
 * Each section includes both `lengthInSteps` (legacy engines) and `sectionBeats`
 * (Psych 1.0+); both encode the same duration.
 *
 * Notes use noteData 0-3 + mustHitSection=true, which means "player" in every
 * engine from base FNF to Psych 1.0 (legacy conversion path).
 */
export function buildFnfSections(notes, timingPoints) {
  const points = (timingPoints || [])
    .filter(tp => tp && Number.isFinite(tp.time) && Number.isFinite(tp.bpm) && tp.bpm > 0)
    .map(tp => ({ time: roundTo(tp.time, 3), bpm: roundTo(tp.bpm, 4) }))
    .sort((a, b) => a.time - b.time);

  const deduped = [];
  for (const tp of points) {
    if (deduped.length && Math.abs(deduped[deduped.length - 1].time - tp.time) < 1e-6) {
      deduped[deduped.length - 1] = tp;
    } else {
      deduped.push(tp);
    }
  }

  // Base BPM is the last point at/before t=0, or the first point if all are later.
  let baseBpm = deduped.length ? deduped[0].bpm : 120;
  for (const tp of deduped) {
    if (tp.time <= 0) baseBpm = tp.bpm;
    else break;
  }

  // Only BPM changes after t=0 matter (sections begin at 0).
  let boundaries = [{ time: 0, bpm: baseBpm }];
  let lastBpm = baseBpm;
  for (const tp of deduped) {
    if (tp.time <= 0) continue;
    if (Math.abs(tp.bpm - lastBpm) < 1e-6) continue;
    boundaries.push({ time: tp.time, bpm: tp.bpm });
    lastBpm = tp.bpm;
  }

  // If the first BPM era is shorter than half a 16th step it cannot produce a
  // section. The engine never applies changeBPM to section 0, so make the
  // first era that does fit the base BPM from t=0 instead of silently shifting
  // every later section. (Such a change is inaudible within the first 1/32.)
  let startIndex = 0;
  while (startIndex < boundaries.length - 1) {
    const firstStepMs = 60000 / boundaries[startIndex].bpm / 4;
    const firstSteps = Math.round(boundaries[startIndex + 1].time / firstStepMs);
    if (firstSteps >= 1) break;
    startIndex++;
  }
  if (startIndex > 0) {
    baseBpm = boundaries[startIndex].bpm;
    boundaries = [{ time: 0, bpm: baseBpm }, ...boundaries.slice(startIndex + 1)];
  }

  const lastNoteEnd = notes.reduce((max, note) => Math.max(max, note.end), 0);
  const endTarget = Math.max(lastNoteEnd + 1, 1);

  const rawSections = [];
  let curTime = 0;
  let prevBpm = baseBpm;

  const pushSteps = (totalSteps, bpm) => {
    let remaining = Math.max(0, Math.round(totalSteps));
    const stepMs = 60000 / bpm / 4;
    while (remaining > 0) {
      const steps = Math.min(16, remaining);
      const startTime = curTime;
      const endTime = curTime + steps * stepMs;
      rawSections.push({
        startTime,
        endTime,
        steps,
        bpm,
        changeBPM: rawSections.length > 0 && Math.abs(bpm - prevBpm) > 1e-6,
        sectionNotes: []
      });
      curTime = endTime;
      prevBpm = bpm;
      remaining -= steps;
    }
  };

  for (let i = 0; i < boundaries.length; i++) {
    const boundary = boundaries[i];
    const stepMs = 60000 / boundary.bpm / 4;

    if (i + 1 < boundaries.length) {
      const nextTime = boundaries[i + 1].time;
      const steps = Math.round((nextTime - curTime) / stepMs);
      // BPM changes closer than half a step are absorbed by the next boundary.
      if (steps >= 1) pushSteps(steps, boundary.bpm);
    } else {
      const needSteps = Math.ceil((endTarget - curTime) / stepMs);
      const totalSteps = Math.max(16, Math.ceil(needSteps / 16) * 16);
      pushSteps(totalSteps, boundary.bpm);
    }
  }

  // Assign notes to sections. Notes never change strum time; sections only
  // carry camera focus and BPM changes.
  const ordered = notes
    .map(note => ({
      lane: note.lane,
      start: Math.max(0, Math.round(note.start)),
      end: Math.max(0, Math.round(note.end))
    }))
    .sort((a, b) => a.start - b.start || a.lane - b.lane || a.end - b.end);

  let sectionIndex = 0;
  for (const note of ordered) {
    while (
      sectionIndex < rawSections.length - 1 &&
      note.start >= rawSections[sectionIndex].endTime - 1e-6
    ) {
      sectionIndex++;
    }
    const sustain = note.end > note.start ? Math.max(1, note.end - note.start) : 0;
    rawSections[sectionIndex].sectionNotes.push([note.start, clamp(note.lane, 0, 3), sustain]);
  }

  const sections = rawSections.map(section => ({
    sectionNotes: section.sectionNotes,
    lengthInSteps: section.steps,
    sectionBeats: roundTo(section.steps / 4, 4),
    mustHitSection: true,
    altAnim: false,
    gfSection: false,
    changeBPM: section.changeBPM,
    bpm: roundTo(section.bpm, 4)
  }));

  return {
    sections,
    baseBpm: roundTo(baseBpm, 4),
    bpmChangeCount: sections.reduce((total, s) => total + (s.changeBPM ? 1 : 0), 0),
    rawSections
  };
}

function cleanText(value, fallback, maxLength = 80) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text ? text.slice(0, maxLength) : fallback;
}

/**
 * Build a Psych Engine chart object for FNF from any canonical chart.
 * All lanes go to the player side (4K, noteData 0-3, mustHitSection=true).
 *
 * @param {object} chart canonical chart (from osu, Quaver or FNF)
 * @param {object} [options] speed, songName, player1, player2, gfVersion, stage, needsVoices
 */
export function buildFnfChart(chart, options = {}) {
  const adapted = adaptLanes(chart.notes, chart.keyCount, 4);
  const built = buildFnfSections(adapted.notes, chart.timingPoints);

  const rawSpeed = Number(options.speed);
  const speed = Number.isFinite(rawSpeed) ? roundTo(clamp(rawSpeed, 0.5, 10), 2) : FNF_DEFAULTS.speed;

  const songName = cleanText(options.songName, '') || cleanText(chart.title, 'Untitled');
  const player1 = cleanText(options.player1, FNF_DEFAULTS.player1, 40);
  const player2 = cleanText(options.player2, FNF_DEFAULTS.player2, 40);
  const gfVersion = cleanText(options.gfVersion, FNF_DEFAULTS.gfVersion, 40);
  const stage = cleanText(options.stage, FNF_DEFAULTS.stage, 60);
  const needsVoices = Boolean(options.needsVoices);

  const song = {
    song: songName,
    notes: built.sections,
    events: [],
    bpm: built.baseBpm,
    needsVoices,
    speed,
    player1,
    player2,
    gfVersion,
    stage,
    // Optional credits kept by Chartools for round-trips; FNF engines ignore them.
    artist: cleanText(chart.artist, 'Desconhecido'),
    creator: cleanText(chart.creator, 'Desconhecido'),
    difficulty: cleanText(chart.version, 'Normal'),
    // Modern Psych format. Notes still use 0-3 + mustHitSection=true (player in
    // both the old and new conventions), so older engines can read it as-is.
    format: 'psych_v1'
  };

  const lnCount = adapted.notes.reduce((total, n) => total + (n.end > n.start ? 1 : 0), 0);

  return {
    object: { song },
    json: JSON.stringify({ song }, null, 2) + '\n',
    meta: {
      slug: fnfSlug(songName),
      songName,
      speed,
      baseBpm: built.baseBpm,
      sectionCount: built.sections.length,
      bpmChangeCount: built.bpmChangeCount,
      noteCount: adapted.notes.length,
      lnCount,
      collisionCount: adapted.collisions,
      adapted: adapted.adapted,
      sourceKeys: chart.keyCount,
      targetKeys: 4,
      firstNoteMs: adapted.notes.length ? adapted.notes[0].start : 0,
      lastNoteMs: adapted.notes.reduce((max, n) => Math.max(max, n.end), 0)
    }
  };
}


// ---------- osu!mania .osu writer ----------------------------------

function osuClean(value, fallback = '') {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text || fallback;
}

function osuCsv(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

// qua3osu-style SV handling constants.
const OSU_MIN_SV = 0.01;
const OSU_MAX_SV = 10;
const OSU_LARGE_METER = 1000;
const OSU_FLOAT_TOL = 1e-6;

function nearlyEqual(a, b) {
  return Math.abs(a - b) < OSU_FLOAT_TOL;
}

function osuRedEntry(time, bpm, meter = 4, omitFirstBarline = false) {
  // osu! can't handle 0 BPM; like qua3osu, write an extremely low BPM instead.
  const beatLength = bpm <= 0 ? 10e10 : 60000 / bpm;
  return { time, beatLength, meter, uninherited: 1, effects: omitFirstBarline ? 8 : 0 };
}

function osuGreenEntry(time, multiplier) {
  // osu! clamps inherited multipliers to 0.01x-10x; non-positive values become 0.01x.
  const beatLength = multiplier <= 0 ? -10000 : -100 / multiplier;
  return { time, beatLength, meter: 4, uninherited: 0, effects: 0 };
}

function formatOsuTiming(entry, audioOffset) {
  return `${num(entry.time + audioOffset, 3)},${num(entry.beatLength, 8)},${entry.meter},1,0,100,${entry.uninherited},${entry.effects}`;
}

function osuGetOutputTiming(bpm, scrollVelocity) {
  if (bpm <= 0 || scrollVelocity <= 0) {
    return { bpm: 1e-6, sv: OSU_MIN_SV };
  }
  // Keep BPM * SV constant while moving the excess into the BPM so that
  // osu!'s inherited-multiplier clamp (0.01x-10x) does not change the speed.
  if (scrollVelocity < OSU_MIN_SV) {
    return { bpm: (bpm * scrollVelocity) / OSU_MIN_SV, sv: OSU_MIN_SV };
  }
  if (scrollVelocity > OSU_MAX_SV) {
    return { bpm: (bpm * scrollVelocity) / OSU_MAX_SV, sv: OSU_MAX_SV };
  }
  return { bpm, sv: scrollVelocity };
}

function osuIsMeasureStart(time, timingPointStart, bpm, meter) {
  if (bpm <= 0 || meter <= 0) return false;
  const measureLength = (60000 / bpm) * meter;
  const measuresFromStart = (time - timingPointStart) / measureLength;
  return nearlyEqual(measuresFromStart, Math.round(measuresFromStart));
}

function osuNextMeasureStart(time, timingPointStart, bpm, meter, endTime) {
  if (bpm <= 0 || meter <= 0) return null;
  const measureLength = (60000 / bpm) * meter;
  const measuresFromStart = (time - timingPointStart) / measureLength;
  let nextMeasureIndex = Math.floor(measuresFromStart) + 1;
  // Guard against pathological BPMs producing an unbounded/zero-length loop.
  for (let guard = 0; guard < 100000; guard++) {
    const nextMeasureStart = timingPointStart + nextMeasureIndex * measureLength;
    if (nextMeasureStart > endTime) return null;
    const rounded = Math.round(nextMeasureStart);
    if (rounded > time) return rounded;
    nextMeasureIndex++;
  }
  return null;
}

/**
 * Build the osu! timing point list for the three SV modes:
 *  - 'nsv': only red lines (SVs ignored, normalized)
 *  - 'sv':  raw BPM + raw SVs (osu! clamps multipliers to 0.01x-10x)
 *  - 'bpm': compensated mode, ported from qua3osu's TimingPointsSection:
 *           extreme SVs are clamped to 0.01x-10x and the remainder is moved
 *           into temporary BPM timing points so BPM * SV stays unchanged.
 *           Synthetic compensation points use meter 1000 / omit-first-barline
 *           and resync barlines on the next real measure start.
 */
function buildOsuTimingEntries(timingPoints, svPoints, svMode, endTime, warnings) {
  const reds = timingPoints
    .map(tp => ({ time: tp.time, bpm: tp.bpm, meter: tp.meter > 0 ? tp.meter : 4 }))
    .sort((a, b) => a.time - b.time || 0);
  const svs = svPoints
    .map(sv => ({ time: sv.time, multiplier: sv.multiplier }))
    .sort((a, b) => a.time - b.time || 0);

  if (!reds.length) reds.push({ time: 0, bpm: 120, meter: 4 });

  if (svMode === 'nsv') {
    return reds.map(tp => osuRedEntry(tp.time, tp.bpm, tp.meter));
  }

  const firstNegative = svs.find(sv => sv.multiplier < 0);
  const firstZero = svs.find(sv => sv.multiplier === 0);

  if (svMode === 'sv') {
    if (firstNegative) {
      warnings.push(`SV negativo em ${num(firstNegative.time, 3)} ms não existe no osu!; será limitado a 0,01x.`);
    }
    if (firstZero) {
      warnings.push(`SV igual a 0 em ${num(firstZero.time, 3)} ms será limitado a 0,01x.`);
    }
    const entries = reds.map(tp => osuRedEntry(tp.time, tp.bpm, tp.meter))
      .concat(svs.map(sv => { const entry = osuGreenEntry(sv.time, sv.multiplier); entry.meter = 4; return entry; }));
    entries.sort((a, b) => a.time - b.time || 0);
    return entries;
  }

  // ---- compensated ('bpm') mode ----
  if (firstNegative) {
    warnings.push(`SV negativo em ${num(firstNegative.time, 3)} ms não existe no osu!; será tratado como velocidade quase parada (0,01x).`);
  }

  let entries = [];
  let timingIndex = 0;
  let svIndex = 0;

  let currentBpm = reds[0].bpm;
  let currentOutputBpm = currentBpm;
  let currentTimingPointStart = reds[0].time;
  let currentMeter = reds[0].meter;
  let currentSv = 1;
  let hasSv = false;
  let hasOutputTimingPoint = false;
  let nextBarlineResync = null;

  while (timingIndex < reds.length || svIndex < svs.length || nextBarlineResync != null) {
    const nextTimingTime = timingIndex < reds.length ? reds[timingIndex].time : Infinity;
    const nextSvTime = svIndex < svs.length ? svs[svIndex].time : Infinity;
    const nextResyncTime = nextBarlineResync != null ? nextBarlineResync : Infinity;
    const time = Math.min(nextTimingTime, nextSvTime, nextResyncTime);
    if (!Number.isFinite(time)) break;

    const barlineResyncDue = nextBarlineResync != null && nearlyEqual(time, nextBarlineResync);
    let sourceTimingChanged = false;

    while (timingIndex < reds.length && reds[timingIndex].time === time) {
      const tp = reds[timingIndex++];
      currentBpm = tp.bpm;
      currentOutputBpm = currentBpm;
      currentTimingPointStart = tp.time;
      currentMeter = tp.meter;
      entries.push(osuRedEntry(tp.time, tp.bpm, tp.meter));
      hasOutputTimingPoint = true;
      sourceTimingChanged = true;
    }

    // A source timing point already restores the correct barline phase.
    if (sourceTimingChanged) nextBarlineResync = null;

    let scrollVelocityChanged = false;
    while (svIndex < svs.length && svs[svIndex].time === time) {
      currentSv = svs[svIndex++].multiplier;
      hasSv = true;
      scrollVelocityChanged = true;
    }

    // Quaver renders objects using a denormalized version, matching osu!'s
    // behavior where a red line resets SV to 1.0x unless an SV sits on the
    // same timestamp.
    if (sourceTimingChanged && !scrollVelocityChanged) {
      hasSv = false;
      currentSv = 1;
    }
    if (!hasSv) continue;

    const target = osuGetOutputTiming(currentBpm, currentSv);

    if (!hasOutputTimingPoint || !nearlyEqual(currentOutputBpm, target.bpm)) {
      const measureStart = osuIsMeasureStart(time, currentTimingPointStart, currentBpm, currentMeter);
      const requiresBpmCompensation = !nearlyEqual(target.bpm, currentBpm);
      const meter = measureStart && !requiresBpmCompensation ? currentMeter : OSU_LARGE_METER;

      // osu! keeps only the first red timing point at a timestamp.
      entries = entries.filter(point => !(point.time === time && point.uninherited === 1));
      entries.push(osuRedEntry(time, target.bpm, meter, !measureStart));
      currentOutputBpm = target.bpm;
      hasOutputTimingPoint = true;

      if (!measureStart || requiresBpmCompensation) {
        nextBarlineResync = osuNextMeasureStart(
          time, currentTimingPointStart, currentBpm, currentMeter, endTime
        );
      } else if (barlineResyncDue) {
        nextBarlineResync = null;
      }
    }

    if (barlineResyncDue && nextBarlineResync != null && nearlyEqual(time, nextBarlineResync)) {
      const requiresBpmCompensation = !nearlyEqual(currentOutputBpm, currentBpm);
      const meter = requiresBpmCompensation ? OSU_LARGE_METER : currentMeter;
      entries.push(osuRedEntry(time, currentOutputBpm, meter, false));
      nextBarlineResync = requiresBpmCompensation
        ? osuNextMeasureStart(time, currentTimingPointStart, currentBpm, currentMeter, endTime)
        : null;
    }

    entries.push(osuGreenEntry(time, target.sv));
  }

  return entries;
}

/**
 * Build an osu!mania beatmap (osu file format v14, Mode 3) from a canonical
 * chart. Keeps the chart's columns; pass targetKeys to adapt (1-18 supported).
 *
 * SV handling follows qua3osu (https://github.com/IceDynamix/qua3osu):
 *  - svMode 'bpm' (default): compensates out-of-range SVs by adjusting BPM;
 *  - svMode 'sv': pass SVs through, letting osu! clamp them to 0.01x-10x;
 *  - svMode 'nsv': ignore SVs (normalized, red lines only).
 * audioOffset shifts notes, holds, timing points and preview time (in ms).
 *
 * @param {object} chart canonical chart (from osu, Quaver or FNF)
 * @param {object} [options]
 * @param {number} [options.targetKeys]
 * @param {string} [options.audioFile]
 * @param {string} [options.backgroundFile]
 * @param {boolean} [options.includeScrollVelocity] legacy alias: false => svMode 'nsv'
 * @param {'bpm'|'sv'|'nsv'} [options.svMode='bpm']
 * @param {number} [options.audioOffset=0]
 * @param {number} [options.overallDifficulty=8]
 * @param {number} [options.hpDrainRate=8]
 * @param {string} [options.creator] override mapper name
 */
export function buildOsuBeatmap(chart, options = {}) {
  const requestedKeys = Number(options.targetKeys);
  const keyCount = clamp(
    Math.round(Number.isFinite(requestedKeys) && requestedKeys > 0 ? requestedKeys : (chart.keyCount || 4)),
    1,
    18
  );
  const adapted = adaptLanes(chart.notes, chart.keyCount || 4, keyCount);

  const title = osuClean(options.title ?? chart.title, 'Untitled');
  const titleUnicode = osuClean(options.titleUnicode ?? chart.titleUnicode ?? title, title);
  const artist = osuClean(options.artist ?? chart.artist, 'Artista desconhecido');
  const artistUnicode = osuClean(options.artistUnicode ?? chart.artistUnicode ?? artist, artist);
  const creator = osuClean(options.creator ?? chart.creator, 'Desconhecido');
  const version = osuClean(options.version ?? chart.version, 'Normal');
  const source = osuClean(chart.source, '');
  const tags = osuClean(chart.tags, '');

  const audioFile = baseName(options.audioFile ?? chart.audioFilename ?? '') || 'audio.ogg';
  const backgroundFile = baseName(options.backgroundFile ?? chart.backgroundFile ?? '');

  const rawOffset = Number(options.audioOffset);
  const audioOffset = Number.isFinite(rawOffset) ? clamp(rawOffset, -5000, 5000) : 0;

  const rawOd = Number(options.overallDifficulty);
  const overallDifficulty = Number.isFinite(rawOd) ? clamp(rawOd, 0, 10) : 8;
  const rawHp = Number(options.hpDrainRate);
  const hpDrainRate = Number.isFinite(rawHp) ? clamp(rawHp, 0, 10) : 8;

  let svMode = options.svMode;
  if (svMode !== 'bpm' && svMode !== 'sv' && svMode !== 'nsv') {
    svMode = options.includeScrollVelocity === false ? 'nsv' : 'bpm';
  }

  const previewRaw = Number(options.previewTime ?? chart.previewTime);
  const previewTime = Number.isFinite(previewRaw) && previewRaw >= 0
    ? Math.round(previewRaw + audioOffset)
    : -1;

  const timingPoints = (chart.timingPoints || [])
    .filter(tp => tp && Number.isFinite(tp.time) && Number.isFinite(tp.bpm))
    .map(tp => ({ time: roundTo(tp.time, 3), bpm: tp.bpm, meter: tp.meter > 0 ? Math.round(tp.meter) : 4 }));

  const svPoints = (chart.svPoints || [])
    .filter(sv => sv && Number.isFinite(sv.time) && Number.isFinite(sv.multiplier))
    .map(sv => ({ time: roundTo(sv.time, 3), multiplier: sv.multiplier }));

  const lastNoteEnd = adapted.notes.reduce((max, note) => Math.max(max, note.end), 0);
  const endTime = Math.max(lastNoteEnd, timingPoints.reduce((max, tp) => Math.max(max, tp.time), 0));
  const warnings = [];
  const timingEntries = buildOsuTimingEntries(timingPoints, svPoints, svMode, endTime, warnings);
  const timingLines = timingEntries.map(entry => formatOsuTiming(entry, audioOffset));

  const hitLines = adapted.notes.map(note => {
    // Like qua3osu, the offset is applied directly (notes at 0 ms can become
    // slightly negative with a negative offset, which osu! accepts).
    const start = Math.round(note.start + audioOffset);
    const end = Math.max(start, Math.round(note.end + audioOffset));
    const x = Math.floor(((note.lane + 0.5) * 512) / keyCount);
    return end > start
      ? `${x},192,${start},128,0,${end}:0:0:0:0:`
      : `${x},192,${start},1,0,0:0:0:0:`;
  });

  const lines = [
    'osu file format v14',
    '',
    '[General]',
    `AudioFilename: ${audioFile}`,
    'AudioLeadIn: 0',
    `PreviewTime: ${previewTime}`,
    'Countdown: 0',
    'SampleSet: Soft',
    'StackLeniency: 0.7',
    'Mode: 3',
    'LetterboxInBreaks: 0',
    'SpecialStyle: 0',
    'WidescreenStoryboard: 0',
    '',
    '[Editor]',
    'DistanceSpacing: 1',
    'BeatDivisor: 4',
    'GridSize: 4',
    'TimelineZoom: 1',
    '',
    '[Metadata]',
    `Title:${title}`,
    `TitleUnicode:${titleUnicode}`,
    `Artist:${artist}`,
    `ArtistUnicode:${artistUnicode}`,
    `Creator:${creator}`,
    `Version:${version}`,
    `Source:${source}`,
    `Tags:${tags}`,
    'BeatmapID:0',
    'BeatmapSetID:-1',
    '',
    '[Difficulty]',
    `HPDrainRate:${num(hpDrainRate, 3)}`,
    `CircleSize:${keyCount}`,
    `OverallDifficulty:${num(overallDifficulty, 3)}`,
    'ApproachRate:5',
    'SliderMultiplier:1.4',
    'SliderTickRate:1',
    '',
    '[Events]',
    '//Background and Video events'
  ];
  if (backgroundFile) lines.push(`0,0,${osuCsv(backgroundFile)},0,0`);
  lines.push('', '[TimingPoints]');
  for (const line of timingLines) lines.push(line);
  lines.push('', '[HitObjects]');
  for (const line of hitLines) lines.push(line);

  return {
    text: lines.join('\n') + '\n',
    keyCount,
    adapted,
    noteCount: adapted.notes.length,
    holdCount: adapted.notes.reduce((total, n) => total + (n.end > n.start ? 1 : 0), 0),
    collisionCount: adapted.collisions,
    timingPointCount: timingPoints.length,
    timingLineCount: timingLines.length,
    svCount: svMode === 'nsv' ? 0 : svPoints.length,
    svMode,
    audioOffset,
    overallDifficulty,
    hpDrainRate,
    warnings,
    audioFile,
    backgroundFile
  };
}
