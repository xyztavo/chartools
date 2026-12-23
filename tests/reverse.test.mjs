import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseOsu, OsuParseError } from '../js/osu.js';
import { parseQua, QuaverParseError } from '../js/quaver.js';
import { parseFnfObject, parseFnfChart, inferFnfDifficulty, FnfParseError } from '../js/fnf.js';
import {
  adaptLanes,
  mergeLaneCollisions,
  buildOsuBeatmap,
  buildQuaverQua,
  buildFnfChart
} from '../js/convert.js';
import {
  openOsz,
  findZipEntry,
  findFnfInstEntry,
  planOsuMedia,
  createOsuOsz,
  createFnfZip
} from '../js/archive.js';
import { DEMO_OSU } from '../js/demo.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO_FILE = readFileSync(join(HERE, '../fixtures/demo.osu'), 'utf8');

function loadUmd(relPath) {
  const code = readFileSync(join(HERE, '..', relPath), 'utf8');
  const mod = { exports: {} };
  vm.runInThisContext(`(function (module, exports) {\n${code}\n})`, { filename: relPath })(mod, mod.exports);
  return mod.exports;
}

const JSZip = loadUmd('vendor/jszip.min.js');
const jsyaml = loadUmd('vendor/js-yaml.min.js');
assert.equal(typeof JSZip, 'function');
assert.equal(typeof jsyaml.load, 'function');

const OLD_QUA = `AudioFile: zetoban - Csikos Post.mp3
SongPreviewTime: 77756
BackgroundFile: csikos post bg.png
MapId: 1413
MapSetId: 536
Mode: Keys4
Title: Csikos Post
Artist: zetoban
Source: ''
Tags: J-Core Eurobeat Hermann Necke Quaver Featured Artist
Creator: PianoLuigi
DifficultyName: Insane
Description: Created at 1564247436000
EditorLayers: []
TimingPoints:
- Bpm: 185
SliderVelocities: []
HitObjects:
- Lane: 1
- Lane: 4
- StartTime: 162
  Lane: 1
- StartTime: 162
  Lane: 3
  EndTime: 324
- StartTime: 324
  Lane: 4
- StartTime: 400
  Lane: 99
`;

const SEVEN_K_QUA = `AudioFile: audio.ogg
SongPreviewTime: 2500
BackgroundFile: bg.png
MapId: -1
MapSetId: -1
Mode: Keys7
Title: "Seven: \\"Quoted\\""
Artist: Seven Artist
Source: Test
Tags: seven keys
Creator: Seven Mapper
DifficultyName: Hard
Description: ""
EditorLayers: []
TimingPoints:
- StartTime: -120
  Bpm: 160
- StartTime: 4000
  Bpm: 200
- StartTime: 4000
  Bpm: 210
SliderVelocities:
- StartTime: 1000
  Multiplier: 1.5
- StartTime: 2000
  Multiplier: 0.75
HitObjects:
- StartTime: 0
  Lane: 1
- StartTime: 0
  Lane: 7
  EndTime: 500
- StartTime: 750.4
  Lane: 4
  EndTime: 1000.2
- StartTime: 1500
  Lane: 8
- Lane: 2
`;

// ============================================================
// Quaver parser
// ============================================================

test('parseQua reads old-style Quaver YAML (implicit start times, single BPM)', () => {
  const chart = parseQua(OLD_QUA, jsyaml);
  assert.equal(chart.title, 'Csikos Post');
  assert.equal(chart.artist, 'zetoban');
  assert.equal(chart.creator, 'PianoLuigi');
  assert.equal(chart.version, 'Insane');
  assert.equal(chart.source, '');
  assert.equal(chart.tags, 'J-Core Eurobeat Hermann Necke Quaver Featured Artist');
  assert.equal(chart.audioFilename, 'zetoban - Csikos Post.mp3');
  assert.equal(chart.backgroundFile, 'csikos post bg.png');
  assert.equal(chart.previewTime, 77756);
  assert.equal(chart.keyCount, 4);

  assert.deepEqual(chart.timingPoints, [{ time: 0, bpm: 185 }]);
  assert.deepEqual(chart.svPoints, []);
  assert.equal(chart.baseBpm, 185);
  assert.equal(chart.bpmMin, 185);
  assert.equal(chart.bpmMax, 185);

  // Two zero-time taps, one tap + one hold at 162 ms; invalid lane 99 is dropped.
  assert.deepEqual(chart.notes, [
    { start: 0, end: 0, lane: 0 },
    { start: 0, end: 0, lane: 3 },
    { start: 162, end: 162, lane: 0 },
    { start: 162, end: 324, lane: 2 },
    { start: 324, end: 324, lane: 3 }
  ]);
  assert.equal(chart.stats.noteCount, 5);
  assert.equal(chart.stats.lnCount, 1);
  assert.equal(chart.stats.firstTime, 0);
  assert.equal(chart.stats.lastTime, 324);
  assert.equal(chart.quaver.mapId, 1413);
  assert.equal(chart.quaver.mapSetId, 536);
});

test('parseQua reads modern 7K YAML with quoted strings, BPM/SV changes and invalid lanes', () => {
  const chart = parseQua(SEVEN_K_QUA, jsyaml);
  assert.equal(chart.keyCount, 7);
  assert.equal(chart.title, 'Seven: "Quoted"');
  assert.equal(chart.artist, 'Seven Artist');
  assert.equal(chart.creator, 'Seven Mapper');
  assert.equal(chart.version, 'Hard');
  assert.equal(chart.previewTime, 2500);

  // Duplicate time points: the last one wins.
  assert.deepEqual(chart.timingPoints, [
    { time: -120, bpm: 160 },
    { time: 4000, bpm: 210 }
  ]);
  assert.equal(chart.baseBpm, 160);
  assert.equal(chart.bpmMin, 160);
  assert.equal(chart.bpmMax, 210);
  assert.deepEqual(chart.svPoints, [
    { time: 1000, multiplier: 1.5 },
    { time: 2000, multiplier: 0.75 }
  ]);

  // Lane 8 does not exist in Keys7 and is dropped; omitted StartTime defaults to 0.
  assert.deepEqual(chart.notes, [
    { start: 0, end: 0, lane: 0 },
    { start: 0, end: 500, lane: 6 },
    { start: 750, end: 1000, lane: 3 },
    { start: 0, end: 0, lane: 1 }
  ].sort((a, b) => a.start - b.start || a.lane - b.lane || a.end - b.end));
  assert.equal(chart.stats.noteCount, 4);
  assert.equal(chart.stats.lnCount, 2);
});

test('parseQua understands legacy numeric modes and infers mode from lanes when absent', () => {
  const base = OLD_QUA.replace('Mode: Keys4', 'Mode: 2'); // legacy Keys7
  const seven = parseQua(base, jsyaml);
  assert.equal(seven.keyCount, 7);
  assert.equal(seven.notes.length, 5);

  const noMode = OLD_QUA.replace('Mode: Keys4\n', '');
  assert.equal(parseQua(noMode, jsyaml).keyCount, 4);
});

test('parseQua reports clear errors', () => {
  assert.throws(() => parseQua('', jsyaml), err => err instanceof QuaverParseError && err.code === 'EMPTY_FILE');
  assert.throws(() => parseQua('Title: [unterminated', jsyaml), err => err instanceof QuaverParseError && err.code === 'INVALID_YAML');
  assert.throws(() => parseQua('just a string', jsyaml), err => err instanceof QuaverParseError && err.code === 'NOT_QUA');
  assert.throws(
    () => parseQua('Title: Empty\nMode: Keys4\nTimingPoints:\n- Bpm: 120\nHitObjects: []\n', jsyaml),
    err => err instanceof QuaverParseError && err.code === 'NO_NOTES'
  );
  assert.throws(() => parseQua(OLD_QUA, null), err => err instanceof QuaverParseError && err.code === 'NO_YAML');
});

test('buildQuaverQua -> parseQua roundtrip preserves metadata, timing, SV, lanes and holds', () => {
  const original = parseOsu(DEMO_FILE);
  const built = buildQuaverQua(original, { audioFile: 'Demo Audio.ogg', backgroundFile: 'bg image.png' });
  const parsed = parseQua(built.text, jsyaml);

  assert.equal(parsed.title, original.title);
  assert.equal(parsed.artist, original.artist);
  assert.equal(parsed.creator, original.creator);
  assert.equal(parsed.version, original.version);
  assert.equal(parsed.audioFilename, 'Demo Audio.ogg');
  assert.equal(parsed.backgroundFile, 'bg image.png');
  assert.equal(parsed.previewTime, original.previewTime);
  assert.equal(parsed.keyCount, 4);
  assert.deepEqual(parsed.notes, original.notes);
  assert.equal(parsed.stats.noteCount, 240);
  assert.equal(parsed.stats.lnCount, 9);
  assert.equal(parsed.baseBpm, 150);
  assert.ok(Math.abs(parsed.timingPoints[1].bpm - 180) < 1e-6);
  assert.equal(parsed.timingPoints[1].time, 19200);
  assert.deepEqual(parsed.svPoints, [
    { time: 6400, multiplier: 1.25 },
    { time: 9600, multiplier: 1 }
  ]);

  // 7K roundtrip too.
  const sevenText = OLD_QUA.replace('Mode: Keys4', 'Mode: Keys7').replace('Lane: 4', 'Lane: 7');
  const seven = parseQua(sevenText, jsyaml);
  const sevenBack = parseQua(buildQuaverQua(seven, { audioFile: 'audio.ogg' }).text, jsyaml);
  assert.equal(sevenBack.keyCount, 7);
  assert.deepEqual(sevenBack.notes, seven.notes);
});

// ============================================================
// osu!mania writer
// ============================================================

test('buildOsuBeatmap roundtrips the demo through parseOsu (notes, timing, SV, metadata, background)', () => {
  const original = parseOsu(DEMO_FILE);
  const built = buildOsuBeatmap(original, { audioFile: 'folder/audio.ogg', backgroundFile: 'bg image.png' });
  assert.equal(built.keyCount, 4);
  assert.equal(built.noteCount, 240);
  assert.equal(built.holdCount, 9);
  assert.equal(built.timingPointCount, 2);
  assert.equal(built.svCount, 2);
  assert.equal(built.audioFile, 'audio.ogg');
  assert.equal(built.backgroundFile, 'bg image.png');
  assert.ok(built.text.startsWith('osu file format v14\n'));
  assert.ok(!built.text.includes('\r'));
  assert.ok(built.text.endsWith('\n'));
  assert.match(built.text, /\[Difficulty\]\nHPDrainRate:8\nCircleSize:4\nOverallDifficulty:8/);
  assert.ok(built.text.includes('[Events]\n//Background and Video events\n0,0,"bg image.png",0,0'));
  assert.ok(built.text.includes('AudioFilename: audio.ogg'));
  assert.ok(built.text.includes('0,400,4,1,0,100,1,0')); // 150 BPM
  assert.ok(built.text.includes('19200,333.33333333,4,1,0,100,1,0')); // 180 BPM
  assert.ok(built.text.includes('6400,-80,4,1,0,100,0,0')); // SV 1.25x
  assert.ok(built.text.includes('9600,-100,4,1,0,100,0,0')); // SV 1.0x
  // A 4K tap column 0 and a hold in column 3 at 0 ms.
  assert.ok(built.text.includes('64,192,0,1,0,0:0:0:0:'));
  assert.ok(built.text.includes('320,192,6400,128,0,7900:0:0:0:0:'));

  const back = parseOsu(built.text);
  assert.equal(back.keyCount, 4);
  assert.equal(back.title, original.title);
  assert.equal(back.artist, original.artist);
  assert.equal(back.creator, original.creator);
  assert.equal(back.version, original.version);
  assert.equal(back.source, original.source);
  assert.equal(back.tags, original.tags);
  assert.equal(back.audioFilename, 'audio.ogg');
  assert.equal(back.backgroundFile, 'bg image.png');
  assert.equal(back.previewTime, original.previewTime);
  assert.deepEqual(back.notes, original.notes);
  assert.equal(back.timingPoints.length, 2);
  assert.ok(Math.abs(back.timingPoints[0].bpm - 150) < 1e-6);
  assert.ok(Math.abs(back.timingPoints[1].bpm - 180) < 1e-6);
  assert.deepEqual(back.svPoints, [
    { time: 6400, multiplier: 1.25 },
    { time: 9600, multiplier: 1 }
  ]);
});

test('buildOsuBeatmap supports 7K columns, disabling SV and sanitizing metadata', () => {
  const seven = parseQua(SEVEN_K_QUA, jsyaml);
  const built = buildOsuBeatmap(seven, { audioFile: 'audio.ogg', includeScrollVelocity: false });
  assert.equal(built.keyCount, 7);
  assert.equal(built.svCount, 0);
  assert.equal(built.collisionCount, 0);
  assert.ok(!built.text.includes('1000,-66.66666667')); // SV line would be here if enabled
  assert.equal(/^\d+(?:\.\d+)?,[^\n]*,100,0,0$/m.test(built.text), false); // no inherited lines

  // 7K column centers: floor((col + 0.5) * 512 / 7), for lanes used by the sample...
  for (const x of [36, 109, 256, 475]) {
    assert.ok(built.text.includes(`\n${x},192,`), `missing 7K x=${x}`);
  }
  const allLanes = buildOsuBeatmap({
    ...seven,
    notes: [0, 1, 2, 3, 4, 5, 6].map(lane => ({ start: lane * 100, end: lane * 100, lane }))
  }, { audioFile: 'audio.ogg' });
  assert.deepEqual(
    [...allLanes.text.matchAll(/^(\d+),192,(\d+),1,/gm)].map(m => Number(m[1])),
    [36, 109, 182, 256, 329, 402, 475]
  );

  const back = parseOsu(built.text);
  assert.equal(back.keyCount, 7);
  assert.deepEqual(back.notes, seven.notes);
  assert.equal(back.title, 'Seven: "Quoted"');
  assert.deepEqual(back.svPoints, []);
  assert.equal(back.timingPoints.length, 2);
  assert.ok(Math.abs(back.timingPoints[0].bpm - 160) < 1e-6);
  assert.ok(Math.abs(back.timingPoints[1].bpm - 210) < 1e-6);

  const dirty = {
    title: 'Line one\nLine two',
    artist: ' Artist ',
    creator: 'Mapper',
    version: 'Hard: Remix',
    source: '',
    tags: 'a b',
    audioFilename: 'a.ogg',
    previewTime: -1,
    keyCount: 4,
    timingPoints: [{ time: 0, bpm: 120 }],
    svPoints: [],
    notes: [{ start: 0, end: 0, lane: 0 }]
  };
  const clean = buildOsuBeatmap(dirty);
  assert.ok(clean.text.includes('Title:Line one Line two\n'));
  assert.ok(clean.text.includes('Artist:Artist\n'));
  assert.ok(clean.text.includes('Version:Hard: Remix\n'));
  assert.ok(clean.text.includes('PreviewTime: -1\n'));
  assert.ok(clean.text.includes('[Events]\n//Background and Video events\n\n[TimingPoints]\n'));
  const cleanBack = parseOsu(clean.text);
  assert.equal(cleanBack.title, 'Line one Line two');
  assert.equal(cleanBack.version, 'Hard: Remix');
});

// ============================================================
// FNF parser
// ============================================================

const LEGACY_FNF = {
  song: {
    song: 'Legacy Duet',
    bpm: 120,
    speed: 2.5,
    player1: 'bf',
    player2: 'dad',
    gfVersion: 'gf',
    stage: 'stage',
    notes: [
      {
        sectionNotes: [
          [0, 0, 0], // lane 0
          [0, 4, 0], // lane 0 -> merged
          [250, 4, 500], // lane 0 hold 250-750
          [500, 1, 200], // lane 1 hold 500-700
          [500, 5, 800] // lane 1 hold 500-1300 -> wins
        ],
        sectionBeats: 2,
        mustHitSection: false
      },
      {
        sectionNotes: [
          [1000, 2, 0], // lane 2
          [1500, 6, 250], // lane 2 hold 1500-1750
          [1000, 7, 0], // lane 3
          [1100, -1, [['event']]] // legacy event note, ignored
        ],
        lengthInSteps: 16,
        mustHitSection: true,
        changeBPM: true,
        bpm: 240
      }
    ]
  }
};

test('parseFnfObject reads legacy duet charts, merges both sides into 4K and rebuilds BPM changes', () => {
  const chart = parseFnfObject(LEGACY_FNF, { difficulty: 'Hard', audioFilename: 'song.ogg' });
  assert.equal(chart.title, 'Legacy Duet');
  assert.equal(chart.artist, 'Desconhecido');
  assert.equal(chart.creator, 'Desconhecido');
  assert.equal(chart.version, 'Hard');
  assert.equal(chart.keyCount, 4);
  assert.equal(chart.audioFilename, 'song.ogg');

  // 120 BPM for section 0 (2 beats = 1000 ms), then 240 BPM at t=1000.
  assert.deepEqual(chart.timingPoints, [
    { time: 0, bpm: 120 },
    { time: 1000, bpm: 240 }
  ]);
  assert.equal(chart.baseBpm, 120);
  assert.equal(chart.bpmMin, 120);
  assert.equal(chart.bpmMax, 240);
  assert.deepEqual(chart.svPoints, []);

  assert.deepEqual(chart.notes, [
    { start: 0, end: 0, lane: 0 },
    { start: 250, end: 750, lane: 0 },
    { start: 500, end: 1300, lane: 1 },
    { start: 1000, end: 1000, lane: 2 },
    { start: 1000, end: 1000, lane: 3 },
    { start: 1500, end: 1750, lane: 2 }
  ]);
  assert.equal(chart.stats.noteCount, 6);
  assert.equal(chart.stats.lnCount, 3);
  assert.equal(chart.stats.firstTime, 0);
  assert.equal(chart.stats.lastTime, 1750);
  assert.equal(chart.fnf.mergedCollisions, 2);
  assert.equal(chart.fnf.speed, 2.5);
  assert.equal(chart.fnf.originalFormat, 'legacy');
});

test('buildFnfChart -> parseFnfObject roundtrip keeps notes, timing and optional credits', () => {
  const original = parseOsu(DEMO_FILE);
  const built = buildFnfChart(original, { songName: 'Neon Circuit (Demo)', speed: 2.2 });
  const raw = JSON.parse(built.json);
  assert.equal(raw.song.artist, 'Chartools');
  assert.equal(raw.song.creator, 'Chartools');
  assert.equal(raw.song.difficulty, '4K Demo');

  const parsed = parseFnfObject(raw, {});
  assert.equal(parsed.title, 'Neon Circuit (Demo)');
  assert.equal(parsed.artist, 'Chartools');
  assert.equal(parsed.creator, 'Chartools');
  assert.equal(parsed.version, '4K Demo');
  assert.equal(parsed.keyCount, 4);
  assert.equal(parsed.stats.noteCount, 240);
  assert.equal(parsed.stats.lnCount, 9);
  assert.deepEqual(parsed.notes, original.notes);
  assert.equal(parsed.baseBpm, 150);
  assert.equal(parsed.timingPoints.length, 2);
  assert.equal(parsed.timingPoints[1].time, 19200);
  assert.ok(Math.abs(parsed.timingPoints[1].bpm - 180) < 1e-6);
  assert.equal(parsed.fnf.speed, 2.2);
  assert.equal(parsed.fnf.mergedCollisions, 0);
  assert.equal(parsed.fnf.originalFormat, 'psych_v1');
});

test('parseFnfChart accepts unwrapped base-game charts and reports clear errors', () => {
  const unwrapped = { song: 'Solo', bpm: 100, notes: [{ sectionNotes: [[200, 0, 0], [400, 3, 300]], mustHitSection: true }] };
  const chart = parseFnfChart(JSON.stringify(unwrapped), { fallbackTitle: 'Fallback', difficulty: 'Easy' });
  assert.equal(chart.title, 'Solo');
  assert.equal(chart.version, 'Easy');
  assert.deepEqual(chart.notes, [
    { start: 200, end: 200, lane: 0 },
    { start: 400, end: 700, lane: 3 }
  ]);
  assert.equal(chart.lastTime, undefined);
  assert.equal(chart.stats.lastTime, 700);

  assert.throws(() => parseFnfChart('', {}), err => err instanceof FnfParseError && err.code === 'EMPTY_FILE');
  assert.throws(() => parseFnfChart('{nope', {}), err => err instanceof FnfParseError && err.code === 'INVALID_JSON');
  assert.throws(() => parseFnfChart('[]', {}), err => err instanceof FnfParseError && err.code === 'NOT_FNF');
  assert.throws(() => parseFnfChart('{"song":{"song":"X","notes":[]}}', {}), err => err instanceof FnfParseError && err.code === 'NO_BPM');
  assert.throws(() => parseFnfChart('{"song":{"song":"X","bpm":120,"notes":[]}}', {}), err => err instanceof FnfParseError && err.code === 'NO_NOTES');

  // Official FNF ChartData v2 is detected and rejected with a useful message.
  const v2 = { version: '2.0.0', scrollSpeed: { default: 1 }, notes: { default: [{ t: 1000, d: 0, l: 0 }] }, events: [] };
  assert.throws(
    () => parseFnfChart(JSON.stringify(v2), {}),
    err => err instanceof FnfParseError && err.code === 'UNSUPPORTED_V2' && /ChartData v2/.test(err.message)
  );
});

test('inferFnfDifficulty handles classic and folder-per-difficulty layouts', () => {
  assert.equal(inferFnfDifficulty('neon-circuit-(demo).json', 'Neon Circuit (Demo)'), 'Normal');
  assert.equal(inferFnfDifficulty('neon-circuit-hard.json', 'Neon Circuit'), 'Hard');
  assert.equal(inferFnfDifficulty('data/neon-circuit/hard.json', 'Neon Circuit'), 'Hard');
  assert.equal(inferFnfDifficulty('data/neon-circuit/erect.json', 'Neon Circuit'), 'Erect');
  assert.equal(inferFnfDifficulty('data/neon-circuit/nightmare.json', 'Neon Circuit'), 'Nightmare');
  assert.equal(inferFnfDifficulty('my-song_alt.json', 'My Song'), 'Alt');
  assert.equal(inferFnfDifficulty('', 'My Song'), 'Normal');
});

// ============================================================
// Full bidirectional roundtrips
// ============================================================

test('Quaver -> FNF -> osu!mania -> Quaver roundtrip keeps notes, timing and credits', () => {
  const quaText = buildQuaverQua(parseOsu(DEMO_FILE), {
    audioFile: 'demo-audio.mp3',
    backgroundFile: 'cover.png',
    includeScrollVelocity: true
  }).text;
  const quaChart = parseQua(quaText, jsyaml);

  const fnfBuilt = buildFnfChart(quaChart, { songName: quaChart.title, speed: 2 });
  const fnfChart = parseFnfObject(fnfBuilt.object, {});
  assert.equal(fnfChart.stats.noteCount, 240);
  assert.equal(fnfChart.stats.lnCount, 9);
  assert.deepEqual(fnfChart.notes, quaChart.notes);
  assert.equal(fnfChart.artist, 'Chartools');
  assert.equal(fnfChart.creator, 'Chartools');
  assert.equal(fnfChart.version, '4K Demo');

  const osuBuilt = buildOsuBeatmap(fnfChart, { audioFile: 'demo-audio.mp3', backgroundFile: '' });
  const osuChart = parseOsu(osuBuilt.text);
  assert.equal(osuChart.keyCount, 4);
  assert.deepEqual(osuChart.notes, quaChart.notes);
  assert.equal(osuChart.audioFilename, 'demo-audio.mp3');
  assert.equal(osuChart.title, 'Neon Circuit (Demo)');
  assert.equal(osuChart.artist, 'Chartools');
  assert.equal(osuChart.creator, 'Chartools');
  assert.equal(osuChart.version, '4K Demo');
  assert.deepEqual(osuChart.svPoints, []); // FNF has no scroll velocity concept

  const quaBack = parseQua(buildQuaverQua(osuChart, { audioFile: 'demo-audio.mp3' }).text, jsyaml);
  assert.deepEqual(quaBack.notes, quaChart.notes);
  assert.equal(quaBack.stats.noteCount, 240);
  assert.equal(quaBack.timingPoints.length, 2);
});

test('7K Quaver -> FNF adapts/merges to 4K, then osu!mania and back to FNF', () => {
  const seven = parseQua(SEVEN_K_QUA, jsyaml);
  const expected = adaptLanes(seven.notes, 7, 4);
  const fnf = buildFnfChart(seven, { songName: 'Seven to Four', speed: 2 });
  assert.equal(fnf.meta.collisionCount, expected.collisions);
  assert.equal(fnf.meta.noteCount, expected.notes.length);

  const fnfChart = parseFnfObject(fnf.object, {});
  assert.equal(fnfChart.keyCount, 4);
  assert.deepEqual(fnfChart.notes, expected.notes);
  assert.equal(fnfChart.title, 'Seven to Four');
  assert.equal(fnfChart.artist, 'Seven Artist');
  assert.equal(fnfChart.version, 'Hard');

  const osuBuilt = buildOsuBeatmap(fnfChart, { audioFile: 'audio.ogg' });
  const osuChart = parseOsu(osuBuilt.text);
  assert.deepEqual(osuChart.notes, expected.notes);
  assert.equal(osuChart.timingPoints.length, 2);

  const fnfAgain = buildFnfChart(osuChart, { songName: 'Seven to Four' });
  const fnfChartAgain = parseFnfObject(fnfAgain.object, {});
  assert.deepEqual(fnfChartAgain.notes, expected.notes);
});

test('legacy FNF duet -> Quaver package -> FNF keeps merged 4K chart and BPM timeline', () => {
  const fnfChart = parseFnfObject(LEGACY_FNF, { audioFilename: 'song.ogg' });
  const qua = buildQuaverQua(fnfChart, {
    targetKeys: 4,
    audioFile: 'song.ogg',
    backgroundFile: 'bg.png'
  });
  assert.equal(qua.collisionCount, 0); // 4K -> 4K: already merged at import
  assert.equal(qua.noteCount, 6);
  assert.equal(qua.svCount, 0);
  assert.equal(qua.text.includes('Mode: Keys4'), true);

  const quaChart = parseQua(qua.text, jsyaml);
  assert.deepEqual(quaChart.notes, fnfChart.notes);
  assert.deepEqual(quaChart.timingPoints, [
    { time: 0, bpm: 120 },
    { time: 1000, bpm: 240 }
  ]);
  assert.equal(quaChart.title, 'Legacy Duet');
  assert.equal(quaChart.audioFilename, 'song.ogg');
  assert.equal(quaChart.backgroundFile, 'bg.png');
  assert.equal(quaChart.previewTime, 0); // unknown (-1) becomes 0 in Quaver

  const fnfBuilt = buildFnfChart(quaChart, { songName: quaChart.title });
  const fnfBack = parseFnfObject(fnfBuilt.object, {});
  assert.deepEqual(fnfBack.notes, fnfChart.notes);
  assert.equal(fnfBack.timingPoints.length, 2);
  assert.equal(fnfBack.baseBpm, 120);
  assert.equal(fnfBack.timingPoints[1].time, 1000);
});

test('mergeLaneCollisions keeps the longest hold and counts every removed note', () => {
  const merged = mergeLaneCollisions([
    { start: 100, end: 300, lane: 2 },
    { start: 100, end: 500, lane: 2 },
    { start: 100, end: 200, lane: 2 },
    { start: 100, end: 100, lane: 1 }
  ]);
  assert.equal(merged.collisions, 2);
  assert.deepEqual(merged.notes, [
    { start: 100, end: 100, lane: 1 },
    { start: 100, end: 500, lane: 2 }
  ]);
});

// ============================================================
// Archives for osu / FNF
// ============================================================

test('planOsuMedia and createOsuOsz build a flat .osz with .osu, audio and background', async () => {
  const fnfChart = parseFnfObject(LEGACY_FNF, { audioFilename: 'song.ogg' });
  const osuName = 'Artist - Legacy Duet (Mapper) [Hard].osu';
  const clash = planOsuMedia({
    osuName,
    audio: { name: 'folder/song.ogg', bytes: new Uint8Array([1]) },
    background: { name: 'art/song.ogg', bytes: new Uint8Array([2]) }
  });
  assert.equal(clash.audio.name, 'song.ogg');
  assert.equal(clash.background.name, 'song-2.ogg'); // collision handled

  const raw = {
    audio: { name: 'folder/song.ogg', bytes: new Uint8Array([1, 2, 3]) },
    background: { name: 'art/cover.jpg', bytes: new Uint8Array([4, 5]) }
  };
  const media = planOsuMedia({ osuName, ...raw });
  assert.equal(media.audio.name, 'song.ogg');
  assert.equal(media.background.name, 'cover.jpg');

  const built = buildOsuBeatmap(fnfChart, {
    audioFile: media.audio.name,
    backgroundFile: media.background.name
  });
  const zip = createOsuOsz(JSZip, {
    osuName,
    osuText: built.text,
    audio: media.audio,
    background: media.background
  });
  const loaded = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
  const files = Object.values(loaded.files).filter(f => !f.dir).map(f => f.name).sort();
  assert.deepEqual(files, ['cover.jpg', osuName, 'song.ogg'].sort());

  const osuText = await loaded.file(osuName).async('string');
  assert.equal(osuText, built.text);
  assert.ok(osuText.includes('AudioFilename: song.ogg'));
  assert.ok(osuText.includes('0,0,"cover.jpg",0,0'));
  const back = parseOsu(osuText);
  assert.deepEqual(back.notes, fnfChart.notes);
  assert.equal(back.backgroundFile, 'cover.jpg');
  assert.deepEqual(await loaded.file('song.ogg').async('uint8array'), raw.audio.bytes);
  assert.deepEqual(await loaded.file('cover.jpg').async('uint8array'), raw.background.bytes);
});

test('findFnfInstEntry picks the Inst file for the right song inside a zip', () => {
  const entries = [
    { path: 'songs/alpha/Inst.ogg', lower: 'songs/alpha/inst.ogg' },
    { path: 'songs/beta/Inst.mp3', lower: 'songs/beta/inst.mp3' },
    { path: 'assets/songs/gamma/Inst.wav', lower: 'assets/songs/gamma/inst.wav' },
    { path: 'data/delta/Inst.ogg', lower: 'data/delta/inst.ogg' },
    { path: 'songs/alpha/Voices.ogg', lower: 'songs/alpha/voices.ogg' },
    { path: 'songs/alpha/Inst.ogg.bak', lower: 'songs/alpha/inst.ogg.bak' }
  ];
  assert.equal(findFnfInstEntry(entries, 'Alpha').path, 'songs/alpha/Inst.ogg');
  assert.equal(findFnfInstEntry(entries, 'Beta').path, 'songs/beta/Inst.mp3');
  assert.equal(findFnfInstEntry(entries, 'Gamma').path, 'assets/songs/gamma/Inst.wav');
  assert.equal(findFnfInstEntry(entries, 'Delta').path, 'data/delta/Inst.ogg');
  assert.equal(findFnfInstEntry(entries, 'Delta', 'data/delta').path, 'data/delta/Inst.ogg');
  assert.equal(findFnfInstEntry(entries, 'Unknown'), null);
});

test('FNF zip end-to-end: createFnfZip with extras is readable by parseFnfChart and keeps audio ref', async () => {
  const original = parseOsu(DEMO_FILE);
  const built = buildFnfChart(original, { songName: 'Neon Circuit (Demo)', speed: 2 });
  const audio = { name: 'Inst.ogg', bytes: new Uint8Array([9, 8, 7]) };
  const pkg = createFnfZip(JSZip, { chartObject: built.object, meta: built.meta, audio });
  const loaded = await JSZip.loadAsync(await pkg.zip.generateAsync({ type: 'uint8array' }));
  const chartText = await loaded.file(pkg.chartPath).async('string');
  const parsed = parseFnfChart(chartText, { audioFilename: 'Inst.ogg' });
  assert.equal(parsed.stats.noteCount, 240);
  assert.equal(parsed.title, 'Neon Circuit (Demo)');
  assert.equal(parsed.artist, 'Chartools');
  assert.equal(parsed.creator, 'Chartools');
  assert.equal(parsed.version, '4K Demo');
  assert.equal(parsed.fnf.originalFormat, 'psych_v1');
  assert.deepEqual(parsed.notes, original.notes);
});

test('openOsz + parseQua end-to-end: .qp archive with multiple .qua and shared audio', async () => {
  const zip = new JSZip();
  zip.file('set/normal.qua', OLD_QUA.replace('DifficultyName: Insane', 'DifficultyName: Normal'));
  zip.file('set/insane.qua', OLD_QUA);
  zip.file('set/zetoban - Csikos Post.mp3', new Uint8Array([1, 2, 3]));
  zip.file('set/csikos post bg.png', new Uint8Array([4, 5]));
  const opened = await openOsz(JSZip, await zip.generateAsync({ type: 'uint8array' }));

  const quaEntries = opened.entries.filter(e => /\.qua$/i.test(e.path));
  assert.equal(quaEntries.length, 2);
  const charts = [];
  for (const item of quaEntries) {
    const chart = parseQua(await item.entry.async('string'), jsyaml);
    const slash = item.path.lastIndexOf('/');
    const baseDir = slash >= 0 ? item.path.slice(0, slash) : '';
    const audio = findZipEntry(opened.entries, chart.audioFilename, baseDir);
    const bg = findZipEntry(opened.entries, chart.backgroundFile, baseDir);
    assert.ok(audio && bg);
    charts.push({ chart, baseDir, audio, bg });
  }
  assert.deepEqual(charts.map(c => c.chart.version), ['Normal', 'Insane']);
  assert.ok(charts.every(c => c.chart.stats.noteCount === 5));

  // Build an osu!mania .osz from the first .qua, using the resolved media.
  const osuBuilt = buildOsuBeatmap(charts[0].chart, { audioFile: 'audio.mp3', backgroundFile: 'bg.png' });
  const out = new JSZip();
  out.file('Artist - Song (Mapper) [Normal].osu', osuBuilt.text);
  out.file('audio.mp3', await charts[0].audio.entry.async('uint8array'));
  out.file('bg.png', await charts[0].bg.entry.async('uint8array'));
  const outRead = await openOsz(JSZip, await out.generateAsync({ type: 'uint8array' }));
  assert.equal(outRead.entries.length, 3);
  const osuEntry = outRead.entries.find(e => e.path.endsWith('.osu'));
  const parsedOsu = parseOsu(await osuEntry.entry.async('string'));
  assert.equal(parsedOsu.version, 'Normal');
  assert.equal(parsedOsu.stats.noteCount, 5);
  assert.equal(parsedOsu.audioFilename, 'audio.mp3');
});

// ============================================================
// qua3osu-inspired osu! writer options: SV modes, offset, difficulty
// ============================================================

function timingBlockOf(text) {
  return text.split('[TimingPoints]\n')[1].split('\n\n[HitObjects]')[0].split('\n');
}

const SV_BASE = {
  title: 'SV Test',
  artist: 'Artist',
  creator: 'Mapper',
  version: 'Hard',
  source: '',
  tags: '',
  audioFilename: 'audio.ogg',
  previewTime: 1000,
  keyCount: 4,
  timingPoints: [{ time: 0, bpm: 120 }],
  svPoints: [],
  notes: [
    { start: 0, end: 0, lane: 0 },
    { start: 1500, end: 1500, lane: 1 }
  ]
};

test('compensated SV mode (bpm) clamps 20x to 10x and moves the rest into a synthetic BPM point', () => {
  const chart = { ...SV_BASE, svPoints: [{ time: 1000, multiplier: 20 }] };
  const built = buildOsuBeatmap(chart, { svMode: 'bpm' });
  assert.equal(built.svMode, 'bpm');
  assert.equal(built.audioOffset, 0);
  assert.deepEqual(built.warnings, []);
  assert.deepEqual(timingBlockOf(built.text), [
    '0,500,4,1,0,100,1,0', // source 120 BPM
    '1000,250,1000,1,0,100,1,8', // compensated 240 BPM, meter 1000, omit first barline
    '1000,-10,4,1,0,100,0,0' // clamped 10x SV: 120 * 20 = 240 * 10
  ]);

  // Shortening the chart before the next measure (2000 ms) removes the resync point.
  const longer = {
    ...chart,
    notes: [...chart.notes, { start: 3000, end: 3000, lane: 2 }]
  };
  assert.deepEqual(timingBlockOf(buildOsuBeatmap(longer, { svMode: 'bpm' }).text), [
    '0,500,4,1,0,100,1,0',
    '1000,250,1000,1,0,100,1,8',
    '1000,-10,4,1,0,100,0,0',
    '2000,250,1000,1,0,100,1,0', // barline resync while compensated BPM is active
    '2000,-10,4,1,0,100,0,0'
  ]);
});

test('compensated SV mode handles low, negative, zero and zero-BPM gimmicks like qua3osu', () => {
  const low = { ...SV_BASE, svPoints: [{ time: 1000, multiplier: 0.005 }], notes: [SV_BASE.notes[0], { start: 1200, end: 1200, lane: 1 }] };
  assert.deepEqual(timingBlockOf(buildOsuBeatmap(low, { svMode: 'bpm' }).text), [
    '0,500,4,1,0,100,1,0',
    '1000,1000,1000,1,0,100,1,8', // 60 BPM compensation: 120 * 0.005 = 60 * 0.01
    '1000,-10000,4,1,0,100,0,0' // clamped 0.01x SV
  ]);

  const negative = { ...low, svPoints: [{ time: 1000, multiplier: -2 }] };
  const negBuilt = buildOsuBeatmap(negative, { svMode: 'bpm' });
  assert.deepEqual(timingBlockOf(negBuilt.text), [
    '0,500,4,1,0,100,1,0',
    '1000,60000000000,1000,1,0,100,1,8', // 1e-6 BPM: osu! cannot handle a negative SV
    '1000,-10000,4,1,0,100,0,0'
  ]);
  assert.equal(negBuilt.warnings.length, 1);
  assert.match(negBuilt.warnings[0], /SV negativo/);

  const zeroBpm = {
    ...SV_BASE,
    timingPoints: [{ time: 0, bpm: 0 }],
    svPoints: [{ time: 1000, multiplier: 0 }],
    notes: [SV_BASE.notes[0], { start: 1200, end: 1200, lane: 1 }]
  };
  assert.deepEqual(timingBlockOf(buildOsuBeatmap(zeroBpm, { svMode: 'bpm' }).text), [
    '0,100000000000,4,1,0,100,1,0', // 0 BPM source -> extreme beat length
    '1000,60000000000,1000,1,0,100,1,8', // 1e-6 BPM compensation
    '1000,-10000,4,1,0,100,0,0'
  ]);
});

test('direct SV mode clamps non-positive multipliers with warnings; nsv ignores SVs', () => {
  const chart = {
    ...SV_BASE,
    svPoints: [
      { time: 1000, multiplier: 20 },
      { time: 1200, multiplier: 0 },
      { time: 1400, multiplier: -2 }
    ],
    notes: [SV_BASE.notes[0], { start: 1500, end: 1500, lane: 1 }]
  };

  const direct = buildOsuBeatmap(chart, { svMode: 'sv' });
  assert.deepEqual(timingBlockOf(direct.text), [
    '0,500,4,1,0,100,1,0',
    '1000,-5,4,1,0,100,0,0', // 20x passed through; osu! itself clamps it to 10x
    '1200,-10000,4,1,0,100,0,0', // 0x -> 0.01x
    '1400,-10000,4,1,0,100,0,0' // negative -> 0.01x
  ]);
  assert.equal(direct.svCount, 3);
  assert.equal(direct.warnings.length, 2);
  assert.ok(direct.warnings.some(w => /SV negativo/.test(w)));
  assert.ok(direct.warnings.some(w => /SV igual a 0/.test(w)));

  const none = buildOsuBeatmap(chart, { svMode: 'nsv' });
  assert.deepEqual(timingBlockOf(none.text), ['0,500,4,1,0,100,1,0']);
  assert.equal(none.svCount, 0);
  assert.deepEqual(none.warnings, []);

  // Legacy option includeScrollVelocity:false maps to nsv.
  const legacy = buildOsuBeatmap(chart, { includeScrollVelocity: false });
  assert.equal(legacy.svMode, 'nsv');
  assert.deepEqual(timingBlockOf(legacy.text), ['0,500,4,1,0,100,1,0']);
});

test('buildOsuBeatmap applies audio offset to notes, holds, timing, SV and preview, plus OD/HP/creator overrides', () => {
  const original = parseOsu(DEMO_FILE);
  const built = buildOsuBeatmap(original, {
    audioOffset: -23,
    overallDifficulty: 7.5,
    hpDrainRate: 6.25,
    creator: 'New Mapper',
    audioFile: 'audio.ogg'
  });
  assert.equal(built.audioOffset, -23);
  assert.equal(built.overallDifficulty, 7.5);
  assert.equal(built.hpDrainRate, 6.25);
  assert.ok(built.text.includes('HPDrainRate:6.25\nCircleSize:4\nOverallDifficulty:7.5\n'));
  assert.ok(built.text.includes('Creator:New Mapper\n'));
  assert.ok(built.text.includes('PreviewTime: 6377\n')); // 6400 - 23
  assert.ok(built.text.includes('\n-23,400,4,1,0,100,1,0\n')); // 150 BPM red line at 0 - 23
  assert.ok(built.text.includes('\n19177,333.33333333,4,1,0,100,1,0\n'));
  assert.ok(built.text.includes('\n6377,-80,4,1,0,100,0,0\n')); // SV 1.25x at 6400 - 23
  assert.ok(built.text.includes('\n9577,-100,4,1,0,100,0,0\n'));
  assert.ok(built.text.includes('64,192,-23,1,0,0:0:0:0:')); // note at 0 ms shifted
  assert.ok(built.text.includes('320,192,6377,128,0,7877:0:0:0:0:')); // hold 6400..7900 shifted

  const back = parseOsu(built.text);
  assert.equal(back.creator, 'New Mapper');
  assert.equal(back.previewTime, 6377);
  assert.deepEqual(
    back.notes,
    original.notes.map(note => ({ start: note.start - 23, end: note.end - 23, lane: note.lane }))
  );
  assert.equal(back.timingPoints[0].time, -23);
  assert.equal(back.timingPoints[1].time, 19177);
  assert.deepEqual(back.svPoints, [
    { time: 6377, multiplier: 1.25 },
    { time: 9577, multiplier: 1 }
  ]);

  // Unknown preview (-1) stays -1; OD/HP values are clamped to 0..10.
  const clamped = buildOsuBeatmap({ ...SV_BASE, previewTime: -1 }, { overallDifficulty: 99, hpDrainRate: -5 });
  assert.ok(clamped.text.includes('PreviewTime: -1\n'));
  assert.ok(clamped.text.includes('HPDrainRate:0\n'));
  assert.ok(clamped.text.includes('OverallDifficulty:10\n'));
  assert.equal(clamped.warnings.length, 0);
});

test('parseQua keeps zero BPM, zero SV and negative SV so the osu! writer can compensate them', () => {
  const text = `AudioFile: audio.ogg
Mode: Keys4
Title: Gimmick
Artist: A
Creator: C
DifficultyName: Hard
TimingPoints:
- StartTime: 0
  Bpm: 0
SliderVelocities:
- StartTime: 1000
  Multiplier: 0
- StartTime: 2000
  Multiplier: -2
HitObjects:
- StartTime: 0
  Lane: 1
- StartTime: 2500
  Lane: 2
`;
  const chart = parseQua(text, jsyaml);
  assert.deepEqual(chart.timingPoints, [{ time: 0, bpm: 0 }]);
  assert.deepEqual(chart.svPoints, [
    { time: 1000, multiplier: 0 },
    { time: 2000, multiplier: -2 }
  ]);
  assert.equal(chart.stats.noteCount, 2);

  const built = buildOsuBeatmap(chart, { svMode: 'bpm' });
  // First event at 1000: 0 BPM and 0 SV -> 1e-6 BPM / 0.01x; negative SV at 2000 is warned.
  assert.ok(built.text.includes('0,100000000000,4,1,0,100,1,0'));
  assert.ok(built.text.includes('1000,60000000000,1000,1,0,100,1,8'));
  assert.ok(built.text.includes('1000,-10000,4,1,0,100,0,0'));
  assert.ok(built.warnings.some(w => /SV negativo/.test(w)));
});
