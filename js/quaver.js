'use strict';

// ============================================================
// Quaver .qua parser (YAML -> canonical chart model)
// ============================================================

import { roundTo } from './convert.js';

export class QuaverParseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'QuaverParseError';
    this.code = code;
  }
}

function clean(value) {
  if (value == null) return '';
  return String(value).trim();
}

function parseMode(raw) {
  const mode = clean(raw).toLowerCase();
  if (!mode) return 0;
  if (['keys4', 'key4', 'k4', '4', '1'].includes(mode)) return 4;
  if (['keys7', 'key7', 'k7', '7', '2'].includes(mode)) return 7;
  const keys = mode.match(/^keys?(\d{1,2})$/);
  if (keys) {
    const n = Number(keys[1]);
    if (n >= 1 && n <= 18) return n;
  }
  if (/^\d{1,2}$/.test(mode)) {
    const n = Number(mode);
    if (n >= 1 && n <= 18) return n;
  }
  return 0;
}

/**
 * Parse a `.qua` file into the canonical chart model.
 *
 * @param {string} text YAML text
 * @param {{load:Function, JSON_SCHEMA?:object}} [yamlLib] js-yaml-compatible loader;
 *   defaults to globalThis.jsyaml. Optional so the parser stays testable and
 *   usable outside the browser.
 */
export function parseQua(text, yamlLib = globalThis.jsyaml) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new QuaverParseError('EMPTY_FILE', 'O arquivo .qua está vazio.');
  }
  if (!yamlLib || typeof yamlLib.load !== 'function') {
    throw new QuaverParseError('NO_YAML', 'O leitor YAML (js-yaml) não foi carregado.');
  }

  let data;
  try {
    data = yamlLib.load(text.replace(/^\uFEFF/, ''), yamlLib.JSON_SCHEMA ? { schema: yamlLib.JSON_SCHEMA } : undefined);
  } catch (err) {
    throw new QuaverParseError(
      'INVALID_YAML',
      `YAML inválido no .qua${err && (err.reason || err.message) ? `: ${err.reason || err.message}` : '.'}`
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new QuaverParseError('NOT_QUA', 'Este arquivo não parece ser um chart .qua do Quaver.');
  }

  const rawObjects = Array.isArray(data.HitObjects) ? data.HitObjects : [];

  let maxLane = 0;
  for (const obj of rawObjects) {
    const lane = Number(obj && obj.Lane);
    if (Number.isFinite(lane) && lane > maxLane) maxLane = lane;
  }

  let keyCount = parseMode(data.Mode);
  if (!keyCount) {
    // Same inference as the Quaver web loader: old files without a usable Mode.
    if (maxLane >= 1 && maxLane <= 4) keyCount = 4;
    else if (maxLane >= 5 && maxLane <= 7) keyCount = 7;
    else if (maxLane > 7 && maxLane <= 18) keyCount = Math.round(maxLane);
    else keyCount = 4;
  }

  const notes = [];
  for (const obj of rawObjects) {
    if (!obj || typeof obj !== 'object') continue;
    const startRaw = Number(obj.StartTime == null ? 0 : obj.StartTime);
    const laneRaw = Number(obj.Lane);
    if (!Number.isFinite(startRaw) || !Number.isInteger(laneRaw) || laneRaw < 1 || laneRaw > keyCount) continue;

    const start = Math.round(startRaw);
    const endRaw = Number(obj.EndTime == null ? 0 : obj.EndTime);
    const end = Number.isFinite(endRaw) && Math.round(endRaw) > start ? Math.round(endRaw) : start;
    notes.push({ start, end, lane: laneRaw - 1 });
  }

  if (!notes.length) {
    throw new QuaverParseError('NO_NOTES', 'Nenhuma nota foi encontrada em HitObjects no .qua.');
  }
  notes.sort((a, b) => a.start - b.start || a.lane - b.lane || a.end - b.end);

  // ---- timing ------------------------------------------------------
  const timingMap = new Map();
  const rawTiming = Array.isArray(data.TimingPoints) ? data.TimingPoints : [];
  for (const tp of rawTiming) {
    if (!tp || typeof tp !== 'object') continue;
    const time = Number(tp.StartTime == null ? 0 : tp.StartTime);
    const bpm = Number(tp.Bpm ?? tp.BPM ?? tp.bpm);
    // Keep BPM 0 too: Quaver uses it for gimmicks and the osu! writer maps it
    // to an extreme beat length instead of dropping the point.
    if (!Number.isFinite(time) || !Number.isFinite(bpm)) continue;
    const t = roundTo(time, 3);
    timingMap.set(t, { time: t, bpm });
  }
  let timingPoints = [...timingMap.values()].sort((a, b) => a.time - b.time);
  if (!timingPoints.length) timingPoints = [{ time: 0, bpm: 120 }];

  const svMap = new Map();
  const rawSv = Array.isArray(data.SliderVelocities)
    ? data.SliderVelocities
    : Array.isArray(data.ScrollVelocities)
      ? data.ScrollVelocities
      : [];
  for (const sv of rawSv) {
    if (!sv || typeof sv !== 'object') continue;
    const time = Number(sv.StartTime == null ? 0 : sv.StartTime);
    const multiplier = Number(sv.Multiplier == null ? 1 : sv.Multiplier);
    // Negative/zero multipliers are kept for the osu! writer to clamp/compensate.
    if (!Number.isFinite(time) || !Number.isFinite(multiplier)) continue;
    const t = roundTo(time, 3);
    svMap.set(t, { time: t, multiplier });
  }
  const svPoints = [...svMap.values()].sort((a, b) => a.time - b.time);

  let baseBpm = timingPoints[0].bpm;
  for (const tp of timingPoints) {
    if (tp.time <= 0) baseBpm = tp.bpm;
    else break;
  }
  const bpms = timingPoints.map(tp => tp.bpm);
  const bpmMin = Math.min(...bpms);
  const bpmMax = Math.max(...bpms);

  const noteCount = notes.length;
  const lnCount = notes.reduce((total, note) => total + (note.end > note.start ? 1 : 0), 0);
  const firstTime = notes[0].start;
  const lastTime = notes.reduce((max, note) => Math.max(max, note.end), 0);

  const previewRaw = Number(data.SongPreviewTime);
  const previewTime = Number.isFinite(previewRaw) && previewRaw >= 0 ? Math.round(previewRaw) : -1;
  const mapIdRaw = Number(data.MapId);
  const mapSetIdRaw = Number(data.MapSetId);

  return {
    title: clean(data.Title) || 'Sem título',
    titleUnicode: clean(data.Title),
    artist: clean(data.Artist) || 'Artista desconhecido',
    artistUnicode: clean(data.Artist),
    creator: clean(data.Creator) || 'Desconhecido',
    version: clean(data.DifficultyName) || 'Normal',
    source: clean(data.Source),
    tags: clean(data.Tags),
    beatmapId: null,
    beatmapSetId: Number.isFinite(mapSetIdRaw) ? mapSetIdRaw : null,
    audioFilename: clean(data.AudioFile),
    previewTime,
    backgroundFile: clean(data.BackgroundFile),
    keyCount,
    timingPoints,
    svPoints,
    baseBpm,
    bpmMin,
    bpmMax,
    notes,
    stats: {
      noteCount,
      lnCount,
      totalObjects: noteCount + lnCount,
      firstTime,
      lastTime,
      duration: Math.max(0, lastTime - firstTime),
      lengthMs: lastTime,
      keyCount,
      baseBpm,
      bpmMin,
      bpmMax
    },
    quaver: {
      mapId: Number.isFinite(mapIdRaw) ? mapIdRaw : null,
      mapSetId: Number.isFinite(mapSetIdRaw) ? mapSetIdRaw : null,
      mode: clean(data.Mode),
      description: clean(data.Description),
      bpmDoesNotAffectScrollVelocity: Boolean(data.BPMDoesNotAffectScrollVelocity)
    }
  };
}
