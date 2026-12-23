import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseOsu } from '../js/osu.js';
import { parseFnfChart } from '../js/fnf.js';
import { buildOsuBeatmap, buildQuaverQua, buildFnfChart } from '../js/convert.js';
import {
  planFnfBatchFileNames,
  createFnfZipBatch,
  planQuaverMediaBatch,
  planOsuMediaBatch,
  createQuaverQp,
  createOsuOsz
} from '../js/archive.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO_FILE = readFileSync(join(HERE, '../fixtures/demo.osu'), 'utf8');

function loadUmd(relPath) {
  const code = readFileSync(join(HERE, '..', relPath), 'utf8');
  const mod = { exports: {} };
  vm.runInThisContext(`(function (module, exports) {\n${code}\n})`, { filename: relPath })(mod, mod.exports);
  return mod.exports;
}
const JSZip = loadUmd('vendor/jszip.min.js');

function zipFiles(zip) {
  return Object.values(zip.files).filter(f => !f.dir).map(f => f.name).sort();
}

test('planFnfBatchFileNames picks the default <slug>.json and Psych-style suffixes', () => {
  assert.deepEqual(
    planFnfBatchFileNames('My Song', ['Normal', 'Hard', 'Easy']),
    ['my-song.json', 'my-song-hard.json', 'my-song-easy.json']
  );

  // Normal in the middle becomes the default file; duplicate/other names get suffixes.
  assert.deepEqual(
    planFnfBatchFileNames('My Song', ['Hard', 'Normal', 'Hard']),
    ['my-song-hard.json', 'my-song.json', 'my-song-hard-2.json']
  );

  // Without a "Normal" version, the first chart becomes the default file.
  assert.deepEqual(
    planFnfBatchFileNames('My Song', ['Insane', 'Expert']),
    ['my-song.json', 'my-song-expert.json']
  );

  assert.deepEqual(
    planFnfBatchFileNames('Neon Circuit (Demo)', ['4K Demo', 'Hard Mode!', '']),
    [
      'neon-circuit-(demo).json', // no "Normal": the first chart is the default file
      'neon-circuit-(demo)-hard-mode.json',
      'neon-circuit-(demo)-difficulty-3.json' // empty version -> fallback token
    ]
  );

  // A version literally named "song" must not collide with fnfSlug's fallback token.
  assert.deepEqual(
    planFnfBatchFileNames('Alpha', ['Normal', 'Song']),
    ['alpha.json', 'alpha-difficulty-2.json']
  );
});

test('createFnfZipBatch writes several difficulties, shared audio and a batch README', async () => {
  const base = parseOsu(DEMO_FILE);
  const normal = { ...base, version: 'Normal' };
  const hard = { ...base, version: 'Hard' };
  const builtNormal = buildFnfChart(normal, { songName: 'Batch Song', speed: 2.2 });
  const builtHard = buildFnfChart(hard, { songName: 'Batch Song', speed: 2.2 });
  const versions = ['Normal', 'Hard'];
  const fileNames = planFnfBatchFileNames('Batch Song', versions);
  const audio = { name: 'Inst.ogg', bytes: new Uint8Array([4, 3, 2, 1]) };
  const items = [builtNormal, builtHard].map((built, index) => ({
    fileName: fileNames[index],
    version: versions[index],
    chartObject: built.object,
    meta: built.meta,
    noteCount: built.meta.noteCount,
    lnCount: built.meta.lnCount
  }));

  const pkg = createFnfZipBatch(JSZip, { songName: 'Batch Song', items, audio });
  assert.equal(pkg.slug, 'batch-song');
  assert.deepEqual(pkg.chartPaths, [
    'data/batch-song/batch-song.json',
    'data/batch-song/batch-song-hard.json'
  ]);
  assert.equal(pkg.audioPath, 'songs/batch-song/Inst.ogg');
  assert.ok(pkg.readme.includes('Difficulties: 2'));
  assert.ok(pkg.readme.includes('data/batch-song/batch-song.json  →  Normal'));
  assert.ok(pkg.readme.includes('data/batch-song/batch-song-hard.json  →  Hard'));
  assert.ok(pkg.readme.includes('songs/batch-song/Inst.ogg'));
  assert.ok(!pkg.readme.includes('ffmpeg'));

  const loaded = await JSZip.loadAsync(await pkg.zip.generateAsync({ type: 'uint8array' }));
  assert.deepEqual(zipFiles(loaded), [
    'README.txt',
    'data/batch-song/batch-song-hard.json',
    'data/batch-song/batch-song.json',
    'songs/batch-song/Inst.ogg'
  ]);
  assert.equal(await loaded.file('README.txt').async('string'), pkg.readme);
  assert.deepEqual(await loaded.file('songs/batch-song/Inst.ogg').async('uint8array'), audio.bytes);

  const parsedNormal = parseFnfChart(await loaded.file('data/batch-song/batch-song.json').async('string'));
  const parsedHard = parseFnfChart(await loaded.file('data/batch-song/batch-song-hard.json').async('string'));
  assert.equal(parsedNormal.title, 'Batch Song');
  assert.equal(parsedNormal.version, 'Normal');
  assert.equal(parsedHard.version, 'Hard');
  assert.equal(parsedNormal.stats.noteCount, 240);
  assert.equal(parsedHard.stats.noteCount, 240);
  assert.equal(parsedNormal.fnf.speed, 2.2);

  // mp3 audio produces the Inst.mp3 warning + ffmpeg line in the batch README too.
  const mp3Pkg = createFnfZipBatch(JSZip, {
    songName: 'Batch Song',
    items,
    audio: { name: 'Inst.mp3', bytes: new Uint8Array([1]) }
  });
  assert.equal(mp3Pkg.audioPath, 'songs/batch-song/Inst.mp3');
  assert.ok(mp3Pkg.readme.includes('ffmpeg -i "Inst.mp3" -c:a libvorbis "Inst.ogg"'));
});

test('planQuaverMediaBatch / createQuaverQp pack several .qua files with shared media', async () => {
  const base = parseOsu(DEMO_FILE);
  const charts = [
    { ...base, version: 'Normal' },
    { ...base, version: 'Hard' }
  ];

  const collision = planQuaverMediaBatch({
    quaNames: ['Normal.qua', 'Hard.qua'],
    audio: { name: 'audio.ogg', bytes: new Uint8Array([1]) },
    background: { name: 'audio.ogg', bytes: new Uint8Array([2]) }
  });
  assert.equal(collision.audio.name, 'audio.ogg');
  assert.equal(collision.background.name, 'audio-2.ogg');

  const raw = {
    audio: { name: 'folder/song.ogg', bytes: new Uint8Array([1, 2, 3]) },
    background: { name: 'cover.png', bytes: new Uint8Array([4, 5]) }
  };
  const quaNames = ['Normal.qua', 'Hard.qua'];
  const media = planQuaverMediaBatch({ quaNames, ...raw });
  const quaFiles = charts.map((chart, index) => ({
    name: quaNames[index],
    text: buildQuaverQua(chart, {
      audioFile: media.audio.name,
      backgroundFile: media.background.name
    }).text
  }));

  const zip = createQuaverQp(JSZip, {
    quaFiles,
    audio: media.audio,
    background: media.background
  });
  const loaded = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
  assert.deepEqual(zipFiles(loaded), ['Hard.qua', 'Normal.qua', 'cover.png', 'song.ogg']);
  assert.equal(await loaded.file('Normal.qua').async('string'), quaFiles[0].text);
  assert.equal(await loaded.file('Hard.qua').async('string'), quaFiles[1].text);
  assert.ok((await loaded.file('Hard.qua').async('string')).includes('DifficultyName: "Hard"'));
  assert.deepEqual(await loaded.file('song.ogg').async('uint8array'), raw.audio.bytes);
});

test('planOsuMediaBatch / createOsuOsz pack several .osu files with shared media', async () => {
  const base = parseOsu(DEMO_FILE);
  const charts = [
    { ...base, version: 'Normal' },
    { ...base, version: 'Hard' }
  ];

  const raw = {
    audio: { name: 'folder/song.ogg', bytes: new Uint8Array([7, 8, 9]) },
    background: { name: 'art/cover.jpg', bytes: new Uint8Array([1, 2]) }
  };
  const osuNames = [
    'Chartools - Neon Circuit (Demo) (Chartools) [Normal].osu',
    'Chartools - Neon Circuit (Demo) (Chartools) [Hard].osu'
  ];
  const media = planOsuMediaBatch({ osuNames, ...raw });
  const osuFiles = charts.map((chart, index) => ({
    name: osuNames[index],
    text: buildOsuBeatmap(chart, {
      audioFile: media.audio.name,
      backgroundFile: media.background.name
    }).text
  }));

  const zip = createOsuOsz(JSZip, {
    osuFiles,
    audio: media.audio,
    background: media.background
  });
  const loaded = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
  assert.deepEqual(zipFiles(loaded), [...osuNames, 'cover.jpg', 'song.ogg'].sort());

  const normal = parseOsu(await loaded.file(osuNames[0]).async('string'));
  const hard = parseOsu(await loaded.file(osuNames[1]).async('string'));
  assert.equal(normal.version, 'Normal');
  assert.equal(hard.version, 'Hard');
  assert.equal(normal.keyCount, 4);
  assert.equal(hard.stats.noteCount, 240);
  assert.equal(normal.audioFilename, 'song.ogg');
  assert.equal(normal.backgroundFile, 'cover.jpg');
  assert.deepEqual(normal.notes, base.notes);
  assert.deepEqual(hard.notes, base.notes);
});
