'use strict';

// ============================================================
// Friday Night Funkin' / Psych Engine chart parser
//   Supports the section-based JSON used by Psych Engine (0.6-1.x) and the
//   base game (wrapped in {"song": {...}} or unwrapped).
// ============================================================

import { baseName, fnfSlug, mergeLaneCollisions, roundTo } from './convert.js';

export class FnfParseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FnfParseError';
    this.code = code;
  }
}

function cleanMeta(value, fallback = '') {
  const text = value == null ? '' : String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text || fallback;
}

function unwrapSong(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FnfParseError('NOT_FNF', 'Este JSON não parece ser um chart do FNF.');
  }

  let song = raw;
  if (raw.song && typeof raw.song === 'object' && !Array.isArray(raw.song)) {
    song = raw.song;
  }

  if (!Array.isArray(song.notes)) {
    // Official FNF "ChartData v2" stores notes as {default:[{t,d,l,...}]}.
    if (song.notes && typeof song.notes === 'object' && (song.version || song.generatedBy || song.scrollSpeed)) {
      throw new FnfParseError(
        'UNSUPPORTED_V2',
        'Este é um chart ChartData v2 (FNF oficial 0.3+), que ainda não é suportado. Use um chart do Psych Engine.'
      );
    }
    throw new FnfParseError('NOT_FNF', 'JSON não parece ser um chart do FNF: esperado um objeto "song" com "notes" e "bpm".');
  }

  const bpm = Number(song.bpm);
  if (!Number.isFinite(bpm) || bpm <= 0) {
    throw new FnfParseError('NO_BPM', 'Chart FNF inválido: "bpm" ausente ou inválido.');
  }
  return song;
}

/**
 * Parse an already-parsed FNF chart object into the canonical chart model.
 * Both sides (noteData 0-7) are folded into 4 columns via noteData % 4, which
 * is how FNF encodes the left/down/up/right lanes for player and opponent.
 * Notes that collide after folding (same lane + same time) are merged, with
 * the longest hold winning.
 *
 * @param {any} raw parsed JSON
 * @param {object} [options] fallbackTitle, difficulty, audioFilename, backgroundFile
 */
export function parseFnfObject(raw, options = {}) {
  const song = unwrapSong(raw);

  let baseBpm = roundTo(Number(song.bpm), 4);
  let curBpm = baseBpm;
  const timingPoints = [{ time: 0, bpm: baseBpm }];
  const rawNotes = [];
  let curTime = 0;

  for (const section of song.notes) {
    if (!section || typeof section !== 'object') continue;

    if (section.changeBPM) {
      const nextBpm = Number(section.bpm);
      if (Number.isFinite(nextBpm) && nextBpm > 0) {
        const rounded = roundTo(nextBpm, 4);
        if (Math.abs(rounded - curBpm) > 1e-6) {
          curBpm = rounded;
          const time = Math.max(0, roundTo(curTime, 3));
          const last = timingPoints[timingPoints.length - 1];
          if (time <= last.time + 1e-6) {
            last.bpm = curBpm;
            if (timingPoints.length === 1) baseBpm = curBpm;
          } else {
            timingPoints.push({ time, bpm: curBpm });
          }
        }
      }
    }

    const sectionNotes = Array.isArray(section.sectionNotes) ? section.sectionNotes : [];
    for (const item of sectionNotes) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const time = Number(item[0]);
      const data = Number(item[1]);
      if (!Number.isFinite(time) || !Number.isFinite(data)) continue;
      if (data < 0) continue; // legacy Psych event notes

      const sustainRaw = Number(item[2]);
      const start = Math.max(0, Math.round(time));
      const sustain = Number.isFinite(sustainRaw) && sustainRaw > 0 ? Math.round(sustainRaw) : 0;
      const end = sustain > 0 ? start + sustain : start;
      const lane = ((Math.trunc(data) % 4) + 4) % 4;
      rawNotes.push({ start, end, lane });
    }

    let beats = Number(section.sectionBeats);
    if (!Number.isFinite(beats) || beats <= 0) {
      const steps = Number(section.lengthInSteps);
      beats = Number.isFinite(steps) && steps > 0 ? steps / 4 : 4;
    }
    let steps = Math.round(beats * 4);
    if (!(steps > 0)) steps = 16;
    curTime += (60000 / curBpm / 4) * steps;
  }

  if (!rawNotes.length) {
    throw new FnfParseError('NO_NOTES', 'Nenhuma nota foi encontrada no chart do FNF.');
  }

  rawNotes.sort((a, b) => a.start - b.start || a.lane - b.lane || a.end - b.end);
  const merged = mergeLaneCollisions(rawNotes, { sort: true });
  const notes = merged.notes;

  const bpms = timingPoints.map(tp => tp.bpm);
  const bpmMin = Math.min(...bpms);
  const bpmMax = Math.max(...bpms);
  const noteCount = notes.length;
  const lnCount = notes.reduce((total, note) => total + (note.end > note.start ? 1 : 0), 0);
  const firstTime = notes[0].start;
  const lastTime = notes.reduce((max, note) => Math.max(max, note.end), 0);

  const title = cleanMeta(song.song, options.fallbackTitle || 'Sem título');
  const artist = cleanMeta(song.artist ?? song.songArtist ?? song.songCredit, 'Desconhecido');
  const creator = cleanMeta(song.creator ?? song.mapper ?? song.chartAuthor, 'Desconhecido');
  const version = cleanMeta(song.difficulty, options.difficulty || 'Normal');

  const speedRaw = Number(song.speed);

  return {
    title,
    titleUnicode: title,
    artist,
    artistUnicode: artist,
    creator,
    version,
    source: '',
    tags: '',
    beatmapId: null,
    beatmapSetId: null,
    audioFilename: options.audioFilename || 'Inst.ogg',
    previewTime: -1,
    backgroundFile: options.backgroundFile || '',
    keyCount: 4,
    timingPoints,
    svPoints: [],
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
      keyCount: 4,
      baseBpm,
      bpmMin,
      bpmMax
    },
    fnf: {
      originalFormat: cleanMeta(song.format, 'legacy'),
      speed: Number.isFinite(speedRaw) && speedRaw > 0 ? speedRaw : 1,
      player1: cleanMeta(song.player1, 'bf'),
      player2: cleanMeta(song.player2, 'dad'),
      gfVersion: cleanMeta(song.gfVersion, 'gf'),
      stage: cleanMeta(song.stage, 'stage'),
      needsVoices: Boolean(song.needsVoices),
      mergedCollisions: merged.collisions
    }
  };
}

/** Parse the text of an FNF chart JSON file. */
export function parseFnfChart(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new FnfParseError('EMPTY_FILE', 'O arquivo JSON do FNF está vazio.');
  }
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new FnfParseError('INVALID_JSON', `JSON inválido no chart do FNF${err && err.message ? `: ${err.message}` : '.'}`);
  }
  return parseFnfObject(raw, options);
}

function titleCase(text) {
  return String(text ?? '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(^|\s)(\p{L})/gu, (_, space, letter) => space + letter.toUpperCase());
}

/**
 * Infer a difficulty name from an FNF chart path. Handles classic
 * "<slug>.json", "<slug>-hard.json" and folder-per-difficulty layouts such as
 * "data/<slug>/hard.json".
 */
export function inferFnfDifficulty(filePath, songName = '') {
  const noExt = baseName(filePath).replace(/\.json$/i, '');
  if (!noExt) return 'Normal';
  const lower = noExt.toLowerCase();
  const slug = fnfSlug(songName);
  if (songName) {
    if (lower === slug) return 'Normal';
    if (lower.startsWith(`${slug}-`)) return titleCase(noExt.slice(slug.length + 1)) || 'Normal';
    if (lower.startsWith(`${slug}_`)) return titleCase(noExt.slice(slug.length + 1)) || 'Normal';
  }
  return titleCase(noExt) || 'Normal';
}
