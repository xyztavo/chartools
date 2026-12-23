'use strict';

// ============================================================
// osu! beatmap parser (focus: osu!mania / Mode 3)
// Pure JavaScript, no DOM or Node APIs — shared by browser & tests.
// ============================================================

export class OsuParseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OsuParseError';
    this.code = code;
  }
}

const IMAGE_EXT = /\.(png|jpe?g|bmp|webp|gif)$/i;

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Minimal CSV line parser that understands double-quoted fields. */
export function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields.map(field => field.trim());
}

function parseInteger(value) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(n) ? n : null;
}

function parseNumber(value, fallback = NaN) {
  const n = Number(String(value ?? '').trim());
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parse the text of an `.osu` file (osu!mania only).
 *
 * @param {string} text
 * @returns {object} parsed chart
 * @throws {OsuParseError}
 */
export function parseOsu(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new OsuParseError('EMPTY_FILE', 'O arquivo .osu está vazio.');
  }

  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';
  const generalRaw = new Map();
  const metadata = new Map();
  const difficultyRaw = new Map();
  const timingLines = [];
  const hitLines = [];
  let backgroundFile = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;

    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1].trim();
      continue;
    }

    if (section === 'Events') {
      if (backgroundFile) continue;
      // 0,0,"background.jpg",0,0 — also accepts unquoted names.
      if (!/^0\s*,\s*0\s*,/.test(line)) continue;
      const fields = parseCsvLine(line);
      const ref = (fields[2] || '').trim();
      if (ref && IMAGE_EXT.test(ref)) backgroundFile = ref;
      continue;
    }

    if (section === 'HitObjects') {
      hitLines.push(line);
      continue;
    }

    if (section === 'TimingPoints') {
      timingLines.push(line);
      continue;
    }

    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (section === 'General') generalRaw.set(key, value);
    else if (section === 'Metadata') metadata.set(key, value);
    else if (section === 'Difficulty') difficultyRaw.set(key, value);
  }

  const modeRaw = (generalRaw.get('Mode') || '0').trim();
  if (parseInteger(modeRaw) !== 3) {
    throw new OsuParseError(
      'NOT_MANIA',
      'Este arquivo não é um beatmap osu!mania (Mode diferente de 3).'
    );
  }

  const rawKeys = parseNumber(difficultyRaw.get('CircleSize'), 4);
  const keyCount = Math.max(1, Math.min(18, Math.round(rawKeys || 4)));

  // ---- Timing points ------------------------------------------------
  // Red (uninherited) lines define BPM. Green (inherited) lines define SV.
  const bpmByTime = new Map();
  const svByTime = new Map();

  for (const line of timingLines) {
    const fields = parseCsvLine(line);
    if (fields.length < 2) continue;
    const time = parseNumber(fields[0]);
    const beatLength = parseNumber(fields[1]);
    if (!Number.isFinite(time) || !Number.isFinite(beatLength)) continue;

    const hasFlag = fields.length >= 7 && fields[6] !== '';
    const isRed = hasFlag ? fields[6] !== '0' : beatLength > 0;

    if (isRed) {
      if (beatLength <= 0) continue;
      const bpm = 60000 / beatLength;
      if (!Number.isFinite(bpm) || bpm <= 0) continue;
      bpmByTime.set(round(time, 3), { time: round(time, 3), bpm });
    } else if (beatLength < 0) {
      // In osu!, SV multiplier = -100 / beatLength (e.g. -50 => 2x).
      const multiplier = -100 / beatLength;
      if (!Number.isFinite(multiplier) || multiplier <= 0) continue;
      svByTime.set(round(time, 3), { time: round(time, 3), multiplier });
    }
  }

  const timingPoints = [...bpmByTime.values()].sort((a, b) => a.time - b.time);
  const svPoints = [...svByTime.values()].sort((a, b) => a.time - b.time);

  // BPM active at t <= 0; if the first point is later, it still defines the base.
  let baseBpm = timingPoints.length ? timingPoints[0].bpm : 0;
  for (const tp of timingPoints) {
    if (tp.time <= 0) baseBpm = tp.bpm;
    else break;
  }
  const bpms = timingPoints.map(tp => tp.bpm);
  const bpmMin = bpms.length ? Math.min(...bpms) : 0;
  const bpmMax = bpms.length ? Math.max(...bpms) : 0;

  // ---- Hit objects --------------------------------------------------
  const notes = [];

  for (const line of hitLines) {
    const fields = line.split(',');
    if (fields.length < 4) continue;
    const x = parseNumber(fields[0]);
    const start = parseNumber(fields[2]);
    const type = Number.parseInt(fields[3], 10);
    if (!Number.isFinite(x) || !Number.isFinite(start) || !Number.isFinite(type)) continue;

    const isHold = (type & 128) !== 0;
    if (!isHold && (type & 1) === 0) continue; // sliders/spinners are not mania objects

    const lane = Math.max(0, Math.min(keyCount - 1, Math.floor((x * keyCount) / 512)));
    const startMs = Math.round(start);
    let endMs = startMs;

    if (isHold) {
      const endRaw = fields[5] == null ? NaN : parseNumber(String(fields[5]).split(':')[0]);
      if (Number.isFinite(endRaw) && Math.round(endRaw) > startMs) endMs = Math.round(endRaw);
    }

    notes.push({ start: startMs, end: endMs, lane });
  }

  notes.sort((a, b) => a.start - b.start || a.lane - b.lane || a.end - b.end);

  if (!notes.length) {
    throw new OsuParseError('NO_NOTES', 'Nenhuma nota foi encontrada em [HitObjects].');
  }

  const noteCount = notes.length;
  const lnCount = notes.reduce((total, note) => total + (note.end > note.start ? 1 : 0), 0);
  const firstTime = notes[0].start;
  const lastTime = notes.reduce((max, note) => Math.max(max, note.end), 0);

  const title = metadata.get('Title') || metadata.get('TitleUnicode') || 'Sem título';
  const artist = metadata.get('Artist') || metadata.get('ArtistUnicode') || 'Artista desconhecido';
  const previewTimeRaw = parseNumber(generalRaw.get('PreviewTime'), -1);

  return {
    title,
    titleUnicode: metadata.get('TitleUnicode') || '',
    artist,
    artistUnicode: metadata.get('ArtistUnicode') || '',
    creator: metadata.get('Creator') || 'Desconhecido',
    version: metadata.get('Version') || 'Normal',
    source: metadata.get('Source') || '',
    tags: metadata.get('Tags') || '',
    beatmapId: parseInteger(metadata.get('BeatmapID')),
    beatmapSetId: parseInteger(metadata.get('BeatmapSetID')),
    audioFilename: generalRaw.get('AudioFilename') || '',
    previewTime: previewTimeRaw >= 0 ? Math.round(previewTimeRaw) : -1,
    backgroundFile,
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
    }
  };
}
