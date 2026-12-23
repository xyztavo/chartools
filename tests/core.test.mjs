import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseOsu, OsuParseError, parseCsvLine } from '../js/osu.js';
import {
  adaptLanes,
  buildQuaverQua,
  buildFnfSections,
  buildFnfChart,
  fnfSlug,
  safeFileName,
  baseName,
  defaultQuaverKeys,
  FNF_DEFAULTS
} from '../js/convert.js';
import {
  openOsz,
  findZipEntry,
  planQuaverMedia,
  createQuaverQp,
  createFnfZip,
  normalizeZipPath,
  extOf
} from '../js/archive.js';
import { DEMO_OSU } from '../js/demo.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO_FILE = readFileSync(join(HERE, '../fixtures/demo.osu'), 'utf8');

// The vendored JSZip is a browser UMD bundle; package.json is "type": "module",
// so evaluate it as CommonJS inside a function wrapper for the Node tests.
const jszipCode = readFileSync(join(HERE, '../vendor/jszip.min.js'), 'utf8');
const jszipModule = { exports: {} };
vm.runInThisContext(`(function (module, exports) {\n${jszipCode}\n})`, { filename: 'jszip.min.js' })(jszipModule, jszipModule.exports);
const JSZip = jszipModule.exports;
assert.equal(typeof JSZip, 'function', 'vendored JSZip must export a constructor');

// ---------- helpers -------------------------------------------------

function makeOsu({
  mode = 3,
  keys = 4,
  title = 'Test Song',
  version = 'Hard',
  audio = 'audio.mp3',
  timing = ['0,500,4,1,0,100,1,0'],
  hits = [],
  background = ''
}) {
  const x = c => Math.floor(((c + 0.5) * 512) / keys);
  const eventLines = background ? `0,0,"${background}",0,0\n` : '';
  return `osu file format v14

[General]
AudioFilename: ${audio}
PreviewTime: 1200
Mode: ${mode}

[Metadata]
Title:${title}
Artist:Test Artist
Creator:Test Mapper
Version:${version}
Source:Test Source
Tags:tag1 tag2

[Difficulty]
CircleSize:${keys}
OverallDifficulty:8

[Events]
//Background and Video events
${eventLines}
[TimingPoints]
${timing.join('\n')}

[HitObjects]
${hits.join('\n')}
`;
}

function tap(col, time, keys = 4, type = 1) {
  const x = Math.floor(((col + 0.5) * 512) / keys);
  return `${x},192,${time},${type},0,0:0:0:0:`;
}

function hold(col, time, end, keys = 4) {
  const x = Math.floor(((col + 0.5) * 512) / keys);
  return `${x},192,${time},128,0,${end}:0:0:0:0:`;
}

/** Reproduce Psych's Conductor.mapBPMChanges() to know where BPM changes land. */
function zipFiles(zip) {
  return Object.values(zip.files).filter(f => !f.dir).map(f => f.name).sort();
}

function simulateSections(song) {
  const events = [];
  let curBPM = song.bpm;
  let totalSteps = 0;
  let totalPos = 0;
  const boundaries = [];
  for (const section of song.notes) {
    if (section.changeBPM && section.bpm !== curBPM) {
      curBPM = section.bpm;
      events.push({ stepTime: totalSteps, songTime: totalPos, bpm: curBPM });
    }
    boundaries.push({ start: totalPos, end: totalPos, steps: totalSteps, bpm: curBPM, section });
    const deltaSteps = Math.round(section.sectionBeats * 4);
    totalSteps += deltaSteps;
    totalPos += ((60 / curBPM) * 1000 / 4) * deltaSteps;
    boundaries[boundaries.length - 1].end = totalPos;
  }
  return { events, boundaries, totalPos, totalSteps };
}

// ---------- osu parser ---------------------------------------------

test('demo fixture is in sync with inline DEMO_OSU', () => {
  assert.equal(DEMO_OSU, DEMO_FILE);
});

test('parseOsu parses the demo chart', () => {
  const chart = parseOsu(DEMO_OSU);
  assert.equal(chart.keyCount, 4);
  assert.equal(chart.title, 'Neon Circuit (Demo)');
  assert.equal(chart.artist, 'Chartools');
  assert.equal(chart.creator, 'Chartools');
  assert.equal(chart.version, '4K Demo');
  assert.equal(chart.audioFilename, 'demo-audio.mp3');
  assert.equal(chart.previewTime, 6400);
  assert.equal(chart.backgroundFile, '');
  assert.equal(chart.stats.noteCount, 240);
  assert.equal(chart.stats.lnCount, 9);
  assert.equal(chart.stats.firstTime, 0);
  assert.equal(chart.stats.lastTime, 24450);
  assert.equal(chart.stats.duration, 24450);

  assert.deepEqual(chart.timingPoints.map(tp => tp.time), [0, 19200]);
  assert.ok(Math.abs(chart.timingPoints[0].bpm - 150) < 1e-9);
  assert.ok(Math.abs(chart.timingPoints[1].bpm - 180) < 1e-6);
  assert.equal(chart.bpmMin, 150);
  assert.ok(Math.abs(chart.bpmMax - 180) < 1e-6);

  assert.deepEqual(chart.svPoints.map(sv => sv.time), [6400, 9600]);
  assert.ok(Math.abs(chart.svPoints[0].multiplier - 1.25) < 1e-9);
  assert.ok(Math.abs(chart.svPoints[1].multiplier - 1.0) < 1e-9);

  assert.ok(chart.notes.every(n => n.lane >= 0 && n.lane < 4));
  assert.ok(chart.notes.every((n, i) => i === 0 || chart.notes[i - 1].start <= n.start));
  assert.equal(chart.notes.filter(n => n.end > n.start).length, 9);
});

test('parseOsu supports 7K, holds, combo bits, background and metadata', () => {
  const text = makeOsu({
    keys: 7,
    title: 'Seven Keys: "Quoted"',
    audio: 'folder/audio.ogg',
    background: 'bg image.png',
    timing: [
      '100,600,4,1,0,100,1,0', // 100 BPM
      '-500,400,4,1,0,100,1,0' // ignored for base? still a BPM point
    ],
    hits: [
      hold(0, 1000, 2500, 7),
      tap(6, 1000, 7, 5), // circle + new combo bits
      tap(3, 2000, 7)
    ]
  });
  const chart = parseOsu(text);
  assert.equal(chart.keyCount, 7);
  assert.equal(chart.backgroundFile, 'bg image.png');
  assert.equal(chart.audioFilename, 'folder/audio.ogg');
  assert.equal(chart.stats.noteCount, 3);
  assert.equal(chart.stats.lnCount, 1);
  assert.deepEqual(chart.notes, [
    { start: 1000, end: 2500, lane: 0 },
    { start: 1000, end: 1000, lane: 6 },
    { start: 2000, end: 2000, lane: 3 }
  ]);
  assert.equal(chart.timingPoints.length, 2);
  // At t=0 the latest red line at or before 0 (-500, 400 ms => 150 BPM) is active.
  assert.ok(Math.abs(chart.baseBpm - 150) < 1e-9);
  assert.equal(chart.timingPoints[0].time, -500);
});

test('parseOsu old timing points without the uninherited flag, x edges and invalid holds', () => {
  const text = makeOsu({
    keys: 4,
    timing: [
      '0,500,4,1,100', // old format: positive beatLength => BPM
      '1000,-50,4,1,100', // old format: negative => SV 2x
      '1500,-200,4,1,100' // SV 0.5x
    ],
    hits: [
      '0,192,500,1,0,0:0:0:0:', // x=0 -> lane 0
      '511,192,600,1,0,0:0:0:0:', // x=511 -> lane 3
      '512,192,700,1,0,0:0:0:0:', // clamped
      '-5,192,800,1,0,0:0:0:0:', // clamped
      '192,192,900,128,0,800:0:0:0:0:', // end before start => tap
      '128,192,1000,2,0,0:0:0:0:', // slider, ignored in mania
      'bad,line'
    ]
  });
  const chart = parseOsu(text);
  assert.equal(chart.keyCount, 4);
  assert.equal(chart.notes.length, 5);
  assert.deepEqual(chart.notes.map(n => n.lane), [0, 3, 3, 0, 1]);
  assert.deepEqual(chart.notes.map(n => n.end), chart.notes.map(n => n.start));
  assert.deepEqual([...chart.timingPoints], [{ time: 0, bpm: 120 }]);
  assert.deepEqual(chart.svPoints, [
    { time: 1000, multiplier: 2 },
    { time: 1500, multiplier: 0.5 }
  ]);
});

test('parseOsu rejects non-mania, empty and noteless files', () => {
  assert.throws(() => parseOsu(''), err => err instanceof OsuParseError && err.code === 'EMPTY_FILE');
  assert.throws(
    () => parseOsu(makeOsu({ mode: 0, hits: [tap(0, 1000)] })),
    err => err instanceof OsuParseError && err.code === 'NOT_MANIA'
  );
  assert.throws(
    () => parseOsu(makeOsu({ hits: [] })),
    err => err instanceof OsuParseError && err.code === 'NO_NOTES'
  );
});

test('parseCsvLine understands quotes, commas and doubled quotes', () => {
  assert.deepEqual(parseCsvLine('0,0,"a, b.png",0,0'), ['0', '0', 'a, b.png', '0', '0']);
  assert.deepEqual(parseCsvLine('1,"say ""hi""",3'), ['1', 'say "hi"', '3']);
});

// ---------- lane adaptation ----------------------------------------

test('adaptLanes leaves exact-key charts untouched', () => {
  const notes = [
    { start: 100, end: 100, lane: 0 },
    { start: 100, end: 400, lane: 0 }, // stacked notes are preserved when no adaptation
    { start: 200, end: 200, lane: 3 }
  ];
  for (const keys of [4, 7]) {
    const result = adaptLanes(notes, keys, keys);
    assert.equal(result.adapted, false);
    assert.equal(result.collisions, 0);
    assert.deepEqual(result.notes, notes);
    assert.notEqual(result.notes, notes);
  }
  assert.deepEqual(adaptLanes([], 4, 4).mapping, [0, 1, 2, 3]);
  assert.deepEqual(adaptLanes([], 7, 7).mapping, [0, 1, 2, 3, 4, 5, 6]);
});

test('adaptLanes maps 7K to 4K symmetrically and merges collisions (longest hold wins)', () => {
  assert.deepEqual(adaptLanes([], 7, 4).mapping, [0, 0, 1, 2, 2, 3, 3]);
  assert.deepEqual(adaptLanes([], 5, 4).mapping, [0, 1, 2, 2, 3]);
  assert.deepEqual(adaptLanes([], 4, 7).mapping, [0, 2, 4, 6]);
  assert.deepEqual(adaptLanes([], 6, 4).mapping, [0, 0, 1, 2, 3, 3]);
  assert.deepEqual(adaptLanes([], 8, 4).mapping, [0, 0, 1, 1, 2, 2, 3, 3]);
  assert.deepEqual(adaptLanes([], 6, 7).mapping, [0, 1, 2, 4, 5, 6]);
  assert.deepEqual(adaptLanes([], 5, 7).mapping, [0, 2, 3, 4, 6]);
  for (let src = 1; src <= 10; src++) {
    for (let dst = 1; dst <= 10; dst++) {
      const m = adaptLanes([], src, dst).mapping;
      for (let c = 0; c < Math.floor(src / 2); c++) {
        assert.equal(m[src - 1 - c], dst - 1 - m[c], `${src}->${dst} mirror at ${c}`);
      }
    }
  }

  const result = adaptLanes([
    { start: 500, end: 500, lane: 0 },
    { start: 500, end: 900, lane: 1 }, // -> lane 0, same start => merged hold 500-900
    { start: 500, end: 700, lane: 5 }, // -> lane 3
    { start: 500, end: 800, lane: 6 }, // -> lane 3, merged hold 500-800
    { start: 600, end: 600, lane: 2 }, // -> lane 1
    { start: 600, end: 600, lane: 3 } // -> lane 2
  ], 7, 4);

  assert.equal(result.adapted, true);
  assert.equal(result.collisions, 2);
  assert.deepEqual(result.notes, [
    { start: 500, end: 900, lane: 0 },
    { start: 500, end: 800, lane: 3 },
    { start: 600, end: 600, lane: 1 },
    { start: 600, end: 600, lane: 2 }
  ]);
});

test('defaultQuaverKeys picks a valid target for odd key counts', () => {
  assert.equal(defaultQuaverKeys(4), 4);
  assert.equal(defaultQuaverKeys(7), 7);
  assert.equal(defaultQuaverKeys(5), 4);
  assert.equal(defaultQuaverKeys(6), 7);
  assert.equal(defaultQuaverKeys(10), 7);
});

// ---------- Quaver --------------------------------------------------

test('buildQuaverQua outputs the official flat YAML shape', () => {
  const chart = parseOsu(DEMO_OSU);
  const built = buildQuaverQua(chart, { audioFile: 'demo-audio.mp3', backgroundFile: '' });

  assert.equal(built.targetKeys, 4);
  assert.equal(built.mode, 'Keys4');
  assert.equal(built.noteCount, 240);
  assert.equal(built.collisionCount, 0);
  assert.equal(built.timingPointCount, 2);
  assert.equal(built.svCount, 2);
  assert.equal(built.adapted.adapted, false);

  const lines = built.text.split('\n');
  assert.equal(lines[0], 'AudioFile: "demo-audio.mp3"');
  assert.equal(lines[1], 'SongPreviewTime: 6400');
  assert.equal(lines[2], 'BackgroundFile: ""');
  assert.ok(lines.includes('MapId: -1'));
  assert.ok(lines.includes('MapSetId: -1'));
  assert.ok(lines.includes('MapId: -1'));
  assert.ok(lines.includes('Mode: Keys4'));
  assert.ok(lines.includes('Title: "Neon Circuit (Demo)"'));
  assert.ok(lines.includes('Artist: "Chartools"'));
  assert.ok(lines.includes('Source: "Chartools"'));
  assert.ok(lines.includes('Creator: "Chartools"'));
  assert.ok(lines.includes('DifficultyName: "4K Demo"'));
  assert.ok(lines.includes('EditorLayers: []'));
  assert.ok(lines.includes('TimingPoints:'));
  assert.ok(built.text.includes('- StartTime: 0\n  Bpm: 150'));
  assert.ok(lines.includes('SliderVelocities:'));
  assert.ok(built.text.includes('- StartTime: 6400\n  Multiplier: 1.25'));
  assert.ok(built.text.includes('- StartTime: 9600\n  Multiplier: 1'));

  // 240 hit objects, all lanes 1..4, and 9 hold EndTimes.
  assert.equal((built.text.match(/^  Lane: /gm) || []).length, 240);
  assert.equal((built.text.match(/^  EndTime: /gm) || []).length, 9);
  const lanes = [...built.text.matchAll(/^  Lane: (\d+)$/gm)].map(m => Number(m[1]));
  assert.ok(lanes.every(lane => lane >= 1 && lane <= 4));
  assert.equal(new Set(lanes).size, 4);

  // Text ends with a newline and has no CRLF or tabs.
  assert.ok(built.text.endsWith('\n'));
  assert.ok(!built.text.includes('\r'));
  assert.ok(!built.text.includes('\t'));
});

test('buildQuaverQua honors SV toggle, native 7K and multi-key adaptation', () => {
  const svOff = buildQuaverQua(parseOsu(DEMO_OSU), { includeScrollVelocity: false });
  assert.equal(svOff.svCount, 0);
  assert.match(svOff.text, /SliderVelocities: \[\]\nHitObjects:/);

  const sevenText = makeOsu({
    keys: 7,
    hits: [hold(0, 1000, 2000, 7), tap(6, 1500, 7)]
  });
  const seven = buildQuaverQua(parseOsu(sevenText), { audioFile: 'C:\\maps\\audio.ogg' });
  assert.equal(seven.mode, 'Keys7');
  assert.deepEqual(seven.adapted.mapping, [0, 1, 2, 3, 4, 5, 6]);
  assert.ok(seven.text.includes('AudioFile: "audio.ogg"'));
  assert.ok(seven.text.includes('  Lane: 1'));
  assert.ok(seven.text.includes('  Lane: 7'));
  assert.ok(seven.text.includes('  EndTime: 2000'));

  // 5K -> Keys4: collisions merged and lanes stay within 1..4.
  const fiveText = makeOsu({
    keys: 5,
    hits: [tap(1, 1000, 5), tap(2, 1000, 5), tap(3, 1000, 5), tap(4, 1200, 5)]
  });
  const five = buildQuaverQua(parseOsu(fiveText), { targetKeys: 4 });
  assert.equal(five.mode, 'Keys4');
  assert.equal(five.noteCount, 3);
  assert.equal(five.collisionCount, 1);
  const fiveLanes = [...five.text.matchAll(/^  Lane: (\d+)$/gm)].map(m => Number(m[1]));
  assert.deepEqual(fiveLanes, [2, 3, 4]); // 1-indexed Quaver lanes: 5K cols 1,2/3,4
});

test('buildQuaverQua safely quotes nasty metadata and falls back to a timing point', () => {
  const text = makeOsu({
    title: 'A "quoted" \\ title: with #hash',
    version: 'Hard\nLine2',
    keys: 4,
    timing: [],
    hits: [tap(0, 1000)]
  });
  const chart = parseOsu(text);
  assert.equal(chart.timingPoints.length, 0);
  chart.version = 'Hard\nLine2'; // simulate metadata not representable in a header line
  const built = buildQuaverQua(chart, { audioFile: '' });
  assert.ok(built.text.startsWith('AudioFile: "audio.ogg"'));
  assert.ok(built.text.includes('Title: "A \\"quoted\\" \\\\ title: with #hash"'));
  assert.ok(built.text.includes('DifficultyName: "Hard\\nLine2"'));
  assert.ok(built.text.includes('- StartTime: 0\n  Bpm: 120'));
  assert.equal(built.timingPointCount, 1);
});

// ---------- FNF sections & chart ------------------------------------

test('buildFnfSections creates standard 16-step sections at constant BPM', () => {
  const notes = [];
  for (let t = 0; t <= 9000; t += 1000) notes.push({ start: t, end: t, lane: 0 });
  const built = buildFnfSections(notes, [{ time: 0, bpm: 120 }]);
  assert.equal(built.baseBpm, 120);
  assert.equal(built.bpmChangeCount, 0);
  assert.equal(built.sections.length, 5);

  for (const [i, section] of built.sections.entries()) {
    assert.equal(section.lengthInSteps, 16);
    assert.equal(section.sectionBeats, 4);
    assert.equal(section.mustHitSection, true);
    assert.equal(section.bpm, 120);
    assert.equal(section.changeBPM, false);
    assert.equal(section.altAnim, false);
    assert.equal(section.gfSection, false);
    assert.ok(i === 0 || section.bpm === built.sections[i - 1].bpm);
  }

  // 2000 ms = one 4/4 section at 120 BPM; t=2000 starts section 2.
  assert.deepEqual(built.sections.map(s => s.sectionNotes.map(n => n[0])), [
    [0, 1000],
    [2000, 3000],
    [4000, 5000],
    [6000, 7000],
    [8000, 9000]
  ]);
  assert.ok(built.sections.flatMap(s => s.sectionNotes).every(n => n.length === 3 && n[1] === 0 && n[2] === 0));
});

test('buildFnfSections keeps BPM changes aligned with Psych Engine timing (demo)', () => {
  const chart = parseOsu(DEMO_OSU);
  const adapted = adaptLanes(chart.notes, chart.keyCount, 4);
  const built = buildFnfSections(adapted.notes, chart.timingPoints);
  const song = { bpm: built.baseBpm, notes: built.sections };
  const sim = simulateSections(song);

  assert.equal(built.baseBpm, 150);
  assert.equal(built.bpmChangeCount, 1);
  // 19.2 s at 150 BPM = 48 beats = 12 sections of 4 beats before the change.
  const changeIndex = built.sections.findIndex(s => s.changeBPM);
  assert.equal(changeIndex, 12);
  assert.equal(built.sections[changeIndex].bpm, 180);
  assert.ok(built.sections.slice(0, changeIndex).every(s => s.bpm === 150 && !s.changeBPM));
  assert.ok(built.sections.slice(changeIndex).every(s => s.bpm === 180));

  // Engine-derived section start and BPM change time are within half a 1/16 step.
  const boundary = sim.boundaries[changeIndex];
  assert.ok(Math.abs(boundary.start - 19200) <= 60 / 150 * 1000 / 4 / 2 + 1e-6);
  assert.equal(sim.events.length, 1);
  assert.ok(Math.abs(sim.events[0].songTime - 19200) <= 100);
  assert.equal(sim.events[0].bpm, 180);

  // Every note survives, still sorted, with times intact and player noteData 0..3.
  const outNotes = built.sections.flatMap(s => s.sectionNotes);
  assert.equal(outNotes.length, adapted.notes.length);
  assert.deepEqual(outNotes.map(n => n[0]), adapted.notes.map(n => n.start));
  assert.ok(outNotes.every(n => n[1] >= 0 && n[1] <= 3));
  assert.equal(outNotes.filter(n => n[2] > 0).length, 9);

  // Notes at/after 19200 live in BPM 180 sections; none at >= 19200 in 150 BPM sections.
  for (const b of sim.boundaries) {
    for (const n of b.section.sectionNotes) {
      if (n[0] >= b.start + 1e-6) assert.ok(b.start + 1e-6 <= n[0]);
      if (b.bpm === 150) assert.ok(n[0] < 19200);
    }
  }

  // Sections maintain integer steps, consistent sectionBeats, and total coverage.
  for (const section of built.sections) {
    assert.ok(Number.isInteger(section.lengthInSteps) && section.lengthInSteps >= 1);
    assert.equal(section.sectionBeats, section.lengthInSteps / 4);
  }
  const last = outNotes[outNotes.length - 1];
  assert.ok(sim.totalPos >= last[0] + last[2]);
});

test('buildFnfSections handles off-grid BPM changes, positive first timing point and very close changes', () => {
  const notes = [
    { start: 0, end: 0, lane: 0 },
    { start: 1000, end: 1000, lane: 1 },
    { start: 2490, end: 2490, lane: 2 },
    { start: 2550, end: 2550, lane: 3 },
    { start: 4000, end: 4500, lane: 0 },
    { start: 7990, end: 7990, lane: 1 },
    { start: 8050, end: 9000, lane: 2 }
  ];
  const built = buildFnfSections(notes, [
    { time: 1000, bpm: 120 }, // first point is positive => base BPM 120 from t=0
    { time: 2500, bpm: 180 },
    { time: 2510, bpm: 90 }, // only 10 ms later: should not break anything
    { time: 5000, bpm: 90 }, // same BPM as current: no change
    { time: 8000, bpm: 60 }
  ]);
  assert.equal(built.baseBpm, 120);
  const song = { bpm: built.baseBpm, notes: built.sections };
  const sim = simulateSections(song);

  // BPM 180 lasts < 1/16 at that speed, so it may be absorbed; 90 and 60 must land near their times.
  const change90 = sim.events.find(e => e.bpm === 90);
  const change60 = sim.events.find(e => e.bpm === 60);
  assert.ok(change90 && Math.abs(change90.songTime - 2500) <= 60);
  assert.ok(change60 && Math.abs(change60.songTime - 8000) <= 60);
  assert.equal(built.sections.filter(s => s.changeBPM).length, sim.events.length);

  // The whole chart, including the final hold, is covered by the section timeline.
  const lastEnd = Math.max(...notes.map(n => n.end));
  assert.ok(sim.totalPos >= lastEnd);

  const outNotes = built.sections.flatMap(s => s.sectionNotes);
  assert.equal(outNotes.length, notes.length);
  assert.ok(outNotes.some(n => n[0] === 4000 && n[2] === 500));
  assert.ok(outNotes.some(n => n[0] === 8050 && n[2] === 950));
});

test('buildFnfSections keeps section 0 on the base BPM when the first BPM change is too close to t=0', () => {
  // Regression: a change within half a 1/16 step at the very start used to be
  // dropped, leaving section 0 with a BPM different from song.bpm (the engine
  // never applies changeBPM to section 0), shifting every later section.
  const timing = [
    { time: 21.177, bpm: 69.633 },
    { time: 22.712, bpm: 78.241 },
    { time: 11409.085, bpm: 234.12 }
  ];
  const notes = [0, 5000, 6365, 10000, 12000, 20000].map((t, i) => ({ start: t, end: t, lane: i % 4 }));
  const built = buildFnfSections(notes, timing);
  const song = { bpm: built.baseBpm, notes: built.sections };
  const sim = simulateSections(song);

  assert.equal(built.baseBpm, 78.241);
  assert.equal(built.sections[0].bpm, built.baseBpm);
  assert.equal(built.sections[0].changeBPM, false);
  assert.equal(sim.events[0].bpm, 234.12); // 78.241 is already the top-level BPM
  assert.ok(!sim.events.some(e => e.bpm === 78.241));

  // Every note must fall inside its engine-computed section.
  for (const boundary of sim.boundaries) {
    for (const note of boundary.section.sectionNotes) {
      assert.ok(note[0] >= boundary.start - 1e-6 && note[0] < boundary.end + 1e-6);
    }
  }
  const change234 = sim.events.find(e => e.bpm === 234.12);
  // Section boundaries are snapped at the previous era's 1/16 grid, so the
  // change lands within half a step of BPM 78.241 (here ~93 ms, versus 32 ms
  // of the newer 234 BPM step).
  assert.ok(change234 && Math.abs(change234.songTime - 11409.085) <= 60000 / 78.241 / 4 / 2 + 1e-6);
  assert.equal(built.sections.flatMap(s => s.sectionNotes).length, notes.length);
});

test('buildFnfChart outputs a psych_v1 chart with old-engine player conventions (demo)', () => {
  const chart = parseOsu(DEMO_OSU);
  const built = buildFnfChart(chart, {
    songName: 'Neon Circuit (Demo)',
    speed: '2.4',
    player1: 'bf',
    player2: 'dad',
    gfVersion: 'gf',
    stage: 'stage',
    needsVoices: false
  });
  const song = built.object.song;

  assert.deepEqual(Object.keys(song), [
    'song', 'notes', 'events', 'bpm', 'needsVoices', 'speed',
    'player1', 'player2', 'gfVersion', 'stage', 'artist', 'creator', 'difficulty', 'format'
  ]);
  assert.equal(song.format, 'psych_v1');
  assert.equal(song.artist, 'Chartools');
  assert.equal(song.creator, 'Chartools');
  assert.equal(song.difficulty, '4K Demo');
  assert.equal(song.song, 'Neon Circuit (Demo)');
  assert.equal(song.bpm, 150);
  assert.equal(song.speed, 2.4);
  assert.equal(song.needsVoices, false);
  assert.equal(song.player1, 'bf');
  assert.equal(song.player2, 'dad');
  assert.equal(song.gfVersion, 'gf');
  assert.equal(song.stage, 'stage');
  assert.deepEqual(song.events, []);
  assert.ok(Array.isArray(song.notes) && song.notes.length > 12);

  assert.equal(built.meta.slug, 'neon-circuit-(demo)'); // Psych keeps parentheses in song paths
  assert.equal(built.meta.noteCount, 240);
  assert.equal(built.meta.lnCount, 9);
  assert.equal(built.meta.collisionCount, 0);
  assert.equal(built.meta.sectionCount, song.notes.length);
  assert.equal(built.meta.firstNoteMs, 0);
  assert.equal(built.meta.lastNoteMs, 24450);

  for (const section of song.notes) {
    assert.equal(section.mustHitSection, true);
    assert.ok(typeof section.sectionBeats === 'number');
    assert.ok(Number.isInteger(section.lengthInSteps));
    assert.equal(section.sectionBeats * 4, section.lengthInSteps);
    for (const note of section.sectionNotes) {
      assert.equal(note.length, 3);
      assert.ok(Number.isInteger(note[0]));
      assert.ok(note[1] >= 0 && note[1] <= 3);
      assert.ok(Number.isInteger(note[2]) && note[2] >= 0);
    }
  }

  // JSON text is valid and deep-equals the object.
  assert.deepEqual(JSON.parse(built.json), built.object);
  assert.ok(built.json.endsWith('\n'));
});

test('buildFnfChart adapts non-4K charts, merges collisions and clamps/normalizes options', () => {
  const sevenText = makeOsu({
    keys: 7,
    title: 'Seven to Four',
    hits: [
      hold(0, 1000, 1600, 7), // -> lane 0
      tap(1, 1000, 7), // -> lane 0, collision => hold
      tap(3, 1000, 7), // -> lane 2
      tap(4, 1000, 7), // -> lane 2, collision => tap
      tap(6, 1000, 7), // -> lane 3
      tap(5, 1400, 7), // -> lane 3
      tap(6, 1400, 7), // -> lane 3, collision
      tap(2, 2000, 7) // -> lane 1
    ]
  });
  const chart = parseOsu(sevenText);
  const built = buildFnfChart(chart, {
    speed: 99,
    songName: '  A  Song!  ',
    player1: '   ',
    player2: '',
    gfVersion: 'gf',
    stage: 'stage',
    needsVoices: 1
  });
  const song = built.object.song;

  assert.equal(built.meta.sourceKeys, 7);
  assert.equal(built.meta.targetKeys, 4);
  assert.equal(built.meta.collisionCount, 3);
  assert.equal(song.speed, 10);
  assert.equal(song.song, 'A  Song!');
  assert.equal(song.player1, FNF_DEFAULTS.player1);
  assert.equal(song.player2, FNF_DEFAULTS.player2);
  assert.equal(song.needsVoices, true);
  assert.equal(built.meta.slug, 'a--song');

  const notes = song.notes.flatMap(s => s.sectionNotes);
  assert.equal(notes.length, 5);
  assert.deepEqual(notes, [
    [1000, 0, 600],
    [1000, 2, 0],
    [1000, 3, 0],
    [1400, 3, 0],
    [2000, 1, 0]
  ]);

  const fallback = buildFnfChart(chart, { speed: 'nope', songName: '' });
  assert.equal(fallback.object.song.speed, FNF_DEFAULTS.speed);
  assert.equal(fallback.object.song.song, 'Seven to Four');

  const tiny = buildFnfChart(chart, { speed: 0.01 });
  assert.equal(tiny.object.song.speed, 0.5);
});

// ---------- names & paths ------------------------------------------

test('naming helpers mirror Psych slugs and keep paths safe', () => {
  assert.equal(fnfSlug('My Song!'), 'my-song');
  assert.equal(fnfSlug('A.B'), 'ab');
  assert.equal(fnfSlug('  Hello   World  '), '--hello---world--');
  assert.equal(fnfSlug(''), 'song');
  assert.equal(fnfSlug('a/b\\c'), 'a-b-c');
  assert.equal(fnfSlug('Café é legal?'), 'café-é-legal');

  assert.equal(safeFileName('My: Song? * "x" '), 'My Song x');
  assert.equal(safeFileName('   ...   ', 'fallback'), 'fallback');
  assert.equal(safeFileName('a/b\\c'), 'a b c');
  assert.equal(baseName('folder/sub\\audio.mp3'), 'audio.mp3');
  assert.equal(baseName(''), '');
  assert.equal(extOf('LOUD.OGG'), '.ogg');
  assert.equal(extOf('noext'), '');
  assert.equal(normalizeZipPath('.\\folder//bg.png'), 'folder/bg.png');
});

// ---------- archives -------------------------------------------------

test('findZipEntry resolves root, relative folder, decoded names and basename', () => {
  const entries = [
    { path: 'set/audio.ogg', lower: 'set/audio.ogg' },
    { path: 'set/bg image.png', lower: 'set/bg image.png' },
    { path: 'root.png', lower: 'root.png' }
  ];
  assert.equal(findZipEntry(entries, 'audio.ogg', 'set').path, 'set/audio.ogg');
  assert.equal(findZipEntry(entries, 'AUDIO.OGG', 'other').path, 'set/audio.ogg');
  assert.equal(findZipEntry(entries, 'bg%20image.png', 'set').path, 'set/bg image.png');
  assert.equal(findZipEntry(entries, 'set/../root.png', 'set').path, 'root.png');
  assert.equal(findZipEntry(entries, 'missing.mp3', 'set'), null);
  assert.equal(findZipEntry(entries, '', 'set'), null);
});

test('openOsz filters junk entries and lists nested beatmaps', async () => {
  const zip = new JSZip();
  zip.file('set/song.osu', makeOsu({ hits: [tap(0, 1000)] }));
  zip.file('set/audio.mp3', 'fake-audio');
  zip.file('__MACOSX/set/._song.osu', 'junk');
  zip.file('set/.DS_Store', 'junk');
  const bytes = await zip.generateAsync({ type: 'uint8array' });

  const opened = await openOsz(JSZip, bytes);
  assert.deepEqual(opened.entries.map(e => e.path).sort(), ['set/audio.mp3', 'set/song.osu']);
  await assert.rejects(() => openOsz(JSZip, new Uint8Array([1, 2, 3])), /ZIP válido/);
});

test('planQuaverMedia flattens names, avoids collisions and skips missing media', () => {
  const plan = planQuaverMedia({
    quaName: 'Hard.qua',
    audio: { name: 'folder/audio.ogg', bytes: new Uint8Array([1]) },
    background: { name: 'other/audio.ogg', bytes: new Uint8Array([2]) }
  });
  assert.equal(plan.audio.name, 'audio.ogg');
  assert.equal(plan.background.name, 'audio-2.ogg');

  const clash = planQuaverMedia({
    quaName: 'audio.ogg',
    audio: { name: 'audio.ogg', bytes: new Uint8Array([1]) },
    background: null
  });
  assert.equal(clash.audio.name, 'audio-2.ogg');
  assert.equal(clash.background, null);

  const unsafe = planQuaverMedia({
    quaName: 'Normal.qua',
    audio: { name: 'C:\\maps\\weird:name?.mp3', bytes: new Uint8Array([1]) },
    background: { name: 'no-extension', bytes: new Uint8Array([2]) }
  });
  assert.equal(unsafe.audio.name, 'weird name.mp3');
  assert.equal(unsafe.background.name, 'no-extension');
});

test('createQuaverQp builds a flat package with chart, audio and background', async () => {
  const chart = parseOsu(DEMO_OSU);
  const raw = {
    audio: { name: 'demo-audio.mp3', bytes: new Uint8Array([10, 20, 30]) },
    background: { name: 'bg.png', bytes: new Uint8Array([40, 50]) }
  };
  const quaName = '4K Demo.qua';
  const media = planQuaverMedia({ quaName, ...raw });
  const built = buildQuaverQua(chart, {
    audioFile: media.audio.name,
    backgroundFile: media.background.name
  });
  const zip = createQuaverQp(JSZip, {
    quaName,
    quaText: built.text,
    audio: media.audio,
    background: media.background
  });
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const loaded = await JSZip.loadAsync(bytes);
  const names = zipFiles(loaded);
  assert.deepEqual(names, ['4K Demo.qua', 'bg.png', 'demo-audio.mp3']);

  const text = await loaded.file(quaName).async('string');
  assert.equal(text, built.text);
  assert.ok(text.includes('AudioFile: "demo-audio.mp3"'));
  assert.ok(text.includes('BackgroundFile: "bg.png"'));
  assert.deepEqual(await loaded.file('demo-audio.mp3').async('uint8array'), raw.audio.bytes);
  assert.deepEqual(await loaded.file('bg.png').async('uint8array'), raw.background.bytes);
});

test('createFnfZip builds Psych folder layout with chart, Inst.ogg and README', async () => {
  const chart = parseOsu(DEMO_OSU);
  const built = buildFnfChart(chart, { songName: 'Neon Circuit (Demo)', speed: 2 });
  const audio = { name: 'Inst.ogg', bytes: new Uint8Array([1, 2, 3, 4]) };
  const { zip, slug, chartPath, audioPath, readme } = createFnfZip(JSZip, {
    chartObject: built.object,
    meta: built.meta,
    audio
  });

  assert.equal(slug, 'neon-circuit-(demo)');
  assert.equal(chartPath, 'data/neon-circuit-(demo)/neon-circuit-(demo).json');
  assert.equal(audioPath, 'songs/neon-circuit-(demo)/Inst.ogg');
  assert.ok(readme.includes('Psych Engine'));
  assert.ok(readme.includes(chartPath));
  assert.ok(!readme.includes('ffmpeg'));

  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const loaded = await JSZip.loadAsync(bytes);
  const names = zipFiles(loaded);
  assert.deepEqual(names, ['README.txt', chartPath, audioPath]);
  assert.deepEqual(JSON.parse(await loaded.file(chartPath).async('string')), built.object);
  assert.deepEqual(await loaded.file(audioPath).async('uint8array'), audio.bytes);
  assert.equal(await loaded.file('README.txt').async('string'), readme);
});

test('createFnfZip handles missing audio and non-ogg audio with a clear warning', async () => {
  const chart = parseOsu(DEMO_OSU);
  const built = buildFnfChart(chart, { songName: 'Neon Circuit (Demo)' });

  const noAudio = createFnfZip(JSZip, { chartObject: built.object, meta: built.meta, audio: null });
  assert.equal(noAudio.audioPath, null);
  assert.ok(noAudio.readme.includes('Nenhum áudio foi incluído'));
  const namesNoAudio = zipFiles(await JSZip.loadAsync(await noAudio.zip.generateAsync({ type: 'uint8array' })));
  assert.deepEqual(namesNoAudio, ['README.txt', 'data/neon-circuit-(demo)/neon-circuit-(demo).json']);

  const mp3 = createFnfZip(JSZip, {
    chartObject: built.object,
    meta: built.meta,
    audio: { name: 'whatever.MP3', bytes: new Uint8Array([9]) }
  });
  assert.equal(mp3.audioPath, 'songs/neon-circuit-(demo)/Inst.mp3');
  assert.ok(mp3.readme.includes('Inst.mp3'));
  assert.ok(mp3.readme.includes('ffmpeg'));
});

test('end-to-end core flow: .osz archive -> parsed chart -> Quaver .qp + FNF .zip', async () => {
  const osz = new JSZip();
  osz.file('pack/set.osu', makeOsu({
    keys: 7,
    title: 'Packed Seven',
    version: 'Insane',
    audio: 'song folder/track.mp3',
    background: 'art/bg.jpg',
    timing: ['0,400,4,1,0,100,1,0', '3200,-50,4,1,0,100,0,0'],
    hits: [hold(0, 0, 800, 7), tap(1, 0, 7), tap(3, 0, 7), tap(4, 0, 7), tap(5, 400, 7), tap(6, 400, 7), tap(2, 800, 7)]
  }));
  osz.file('pack/song folder/track.mp3', 'mp3-bytes');
  osz.file('pack/art/bg.jpg', 'jpg-bytes');
  const opened = await openOsz(JSZip, await osz.generateAsync({ type: 'uint8array' }));

  const osuEntry = opened.entries.find(e => /\.osu$/.test(e.path));
  const chart = parseOsu(await osuEntry.entry.async('string'));
  const baseDir = 'pack';
  const audioEntry = findZipEntry(opened.entries, chart.audioFilename, baseDir);
  const bgEntry = findZipEntry(opened.entries, chart.backgroundFile, baseDir);
  assert.equal(audioEntry.path, 'pack/song folder/track.mp3');
  assert.equal(bgEntry.path, 'pack/art/bg.jpg');

  const audio = { name: baseName(audioEntry.path), bytes: await audioEntry.entry.async('uint8array') };
  const background = { name: baseName(bgEntry.path), bytes: await bgEntry.entry.async('uint8array') };
  assert.equal(audio.name, 'track.mp3');
  assert.equal(background.name, 'bg.jpg');

  // Quaver 7K package (native, no adaptation)
  const media = planQuaverMedia({ quaName: 'Insane.qua', audio, background });
  const qua = buildQuaverQua(chart, {
    targetKeys: 7,
    audioFile: media.audio.name,
    backgroundFile: media.background.name
  });
  assert.equal(qua.mode, 'Keys7');
  assert.equal(qua.collisionCount, 0);
  assert.ok(qua.text.includes('Mode: Keys7'));
  const qp = await createQuaverQp(JSZip, {
    quaName: 'Insane.qua', quaText: qua.text, audio: media.audio, background: media.background
  }).generateAsync({ type: 'uint8array' });
  const qpNames = Object.keys((await JSZip.loadAsync(qp)).files).sort();
  assert.deepEqual(qpNames, ['Insane.qua', 'bg.jpg', 'track.mp3']);

  // FNF 7K -> 4K: lanes 0+1 collide at 0 ms; lanes 3+4 collide at 0 ms; lanes 5+6 collide at 400 ms.
  const fnf = buildFnfChart(chart, { songName: 'Packed Seven', speed: 2.2 });
  assert.equal(fnf.meta.collisionCount, 3);
  const fnfNotes = fnf.object.song.notes.flatMap(s => s.sectionNotes);
  assert.deepEqual(fnfNotes, [
    [0, 0, 800],
    [0, 2, 0],
    [400, 3, 0],
    [800, 1, 0]
  ]);
  const fnfZip = createFnfZip(JSZip, {
    chartObject: fnf.object,
    meta: fnf.meta,
    audio: { name: `Inst${extOf(audio.name, '.ogg')}`, bytes: audio.bytes }
  });
  const zipped = await JSZip.loadAsync(await fnfZip.zip.generateAsync({ type: 'uint8array' }));
  assert.ok(zipped.file('data/packed-seven/packed-seven.json'));
  assert.ok(zipped.file('songs/packed-seven/Inst.mp3'));
  assert.ok(fnfZip.readme.includes('7K -> 4K'));
  assert.ok(fnfZip.readme.includes('colisão'));
});
