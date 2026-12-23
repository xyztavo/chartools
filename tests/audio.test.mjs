import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeMono, downmixAndResample, ANALYSIS_SAMPLE_RATE } from '../js/audio-analysis.js';
import { generateChartFromFeatures, generateChartsFromFeatures, classifyPrimary, ChartGenerationError, DRAFT_PROFILES, DRAFT_DENSITIES } from '../shared/chart-gen.mjs';
import { handleChartApi, runChartPayload, CHART_API_MAX_BYTES } from '../shared/chart-api.mjs';
import { buildOsuBeatmap, buildQuaverQua, buildFnfChart } from '../js/convert.js';
import { parseOsu } from '../js/osu.js';

function synthTrack(bpm, offsetSec, seconds = 28, sr = ANALYSIS_SAMPLE_RATE) {
  const n = Math.floor(seconds * sr);
  const x = new Float32Array(n);
  const beat = 60 / bpm;
  let rng = 1234567;
  const rand = () => { rng = (rng * 1664525 + 1013904223) >>> 0; return (rng / 4294967296) * 2 - 1; };
  const kick = (t0, amp = 1) => {
    const s0 = Math.floor(t0 * sr);
    for (let i = 0; i < sr * 0.14 && s0 + i < n; i++) {
      const t = i / sr;
      const f = 55 + 90 * Math.exp(-t * 35);
      x[s0 + i] += amp * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 24);
    }
  };
  const hat = (t0, amp = 0.35) => {
    const s0 = Math.floor(t0 * sr);
    for (let i = 0; i < sr * 0.035 && s0 + i < n; i++) {
      const t = i / sr;
      x[s0 + i] += amp * rand() * Math.exp(-t * 110);
    }
  };
  const snare = (t0, amp = 0.8) => {
    const s0 = Math.floor(t0 * sr);
    for (let i = 0; i < sr * 0.11 && s0 + i < n; i++) {
      const t = i / sr;
      x[s0 + i] += amp * (rand() * 0.8 + Math.sin(2 * Math.PI * 190 * t)) * Math.exp(-t * 28);
    }
  };
  const melody = (t0, freq, dur = 0.3, amp = 0.22) => {
    const s0 = Math.floor(t0 * sr);
    for (let i = 0; i < dur * sr && s0 + i < n; i++) {
      const t = i / sr;
      x[s0 + i] += amp * (Math.sin(2 * Math.PI * freq * t) + 0.4 * Math.sin(4 * Math.PI * freq * t)) * Math.min(1, t * 40) * Math.exp(-t * 5);
    }
  };
  const beats = Math.floor((seconds - offsetSec - 0.5) / beat);
  const notes = [261.6, 329.6, 392, 523.3, 440, 349.2];
  for (let b = 0; b < beats; b++) {
    const t = offsetSec + b * beat;
    kick(t, 0.9);
    if (b % 4 === 1 || b % 4 === 3) snare(t, 0.7);
    hat(t + beat / 2, 0.3);
    if (b % 2 === 0) melody(t, notes[Math.floor(b / 2) % notes.length], beat * 1.4, 0.22);
    if (b % 8 === 7) hat(t + beat * 0.75, 0.25);
  }
  return x;
}

test('analyzeMono detects BPM, beat phase and onsets on synthetic drum tracks', async () => {
  const cases = [
    [100, 0.35],
    [120, 0.2],
    [128, 0.4],
    [150, 0.15],
    [174, 0.3]
  ];
  for (const [bpm, offset] of cases) {
    const pcm = synthTrack(bpm, offset);
    const result = await analyzeMono(pcm, ANALYSIS_SAMPLE_RATE);
    assert.ok(Math.abs(result.bpm - (bpm === 100 ? 100 : bpm)) <= 0.6, `BPM ${bpm}: got ${result.bpm}`);
    const beatMs = 60000 / bpm;
    let phaseDiff = Math.abs((result.offsetMs % beatMs) - (offset * 1000));
    phaseDiff = Math.min(phaseDiff, beatMs - phaseDiff);
    assert.ok(phaseDiff <= 70, `offset ${offset * 1000}ms: got ${result.offsetMs}ms (diff ${phaseDiff})`);
    assert.ok(result.onsetCount >= 30, `onsets for ${bpm} BPM: ${result.onsetCount}`);
    assert.ok(result.onsets.every((o, i) => i === 0 || o.t >= result.onsets[i - 1].t));
    assert.ok(result.onsets.every(o => o.strength >= 0 && o.strength <= 1 && o.kick >= 0 && o.kick <= 1 && o.snare >= 0 && o.snare <= 1));
    assert.ok(result.onsets.some(o => o.kick > 0.5), 'kick band should be active');
    assert.ok(result.onsets.some(o => o.high > 0.4), 'high band should be active');
  }
});

test('analyzeMono rejects short, empty or wrong-rate input', async () => {
  await assert.rejects(() => analyzeMono(new Float32Array(0), ANALYSIS_SAMPLE_RATE), /too short/);
  await assert.rejects(() => analyzeMono(new Float32Array(500), ANALYSIS_SAMPLE_RATE), /too short/);
  await assert.rejects(() => analyzeMono([1, 2, 3], ANALYSIS_SAMPLE_RATE), /Invalid audio samples/);
  await assert.rejects(() => analyzeMono(new Float32Array(44100 * 3), 44100), /Unsupported sample rate/);
});

test('downmixAndResample mixes stereo and downsamples to 11025 Hz', () => {
  const sr = 44100;
  const left = new Float32Array(sr);
  const right = new Float32Array(sr);
  left.fill(1);
  right.fill(-0.5);
  const out = downmixAndResample([left, right], sr, ANALYSIS_SAMPLE_RATE);
  assert.equal(out.length, ANALYSIS_SAMPLE_RATE);
  assert.ok(out.every(v => Math.abs(v - 0.25) < 1e-6));
});

function makeRegularOnsets({ bpm = 120, offsetMs = 100, seconds = 16, includeHigh = true, weak = false } = {}) {
  const beat = 60000 / bpm;
  const onsets = [];
  const stepsPerBeat = 4; // 16ths
  const step = beat / stepsPerBeat;
  const start = Math.round(offsetMs);
  const end = start + seconds * 1000;
  for (let i = 0, t = start; t < end; i++, t += step) {
    const stepInBeat = i % 4;
    const beatIndex = Math.floor(i / 4);
    // 8th-note backbone; 16ths only on some beats as medium-strength offbeats.
    const on8th = stepInBeat % 2 === 0;
    if (!on8th && !includeHigh) continue;
    const base = { t: t + (weak ? 4 : 0), strength: on8th ? 0.8 : 0.42, kick: 0.05, snare: 0.05, high: 0.05, mid: 0.1 };
    if (stepInBeat === 0) {
      if (beatIndex % 4 === 0 || beatIndex % 4 === 2) Object.assign(base, { kick: 0.95, snare: beatIndex % 4 === 0 ? 0.65 : 0.3, mid: 0.5, strength: 1 });
      else Object.assign(base, { snare: 0.9, high: 0.5, mid: 0.3, kick: 0.1 });
    } else if (stepInBeat === 2) {
      Object.assign(base, { high: 0.85, snare: 0.18, mid: 0.2, strength: 0.62 });
    } else {
      // 16th ghost: hi-hat only
      Object.assign(base, { high: 0.92, strength: 0.45 });
    }
    onsets.push(base);
  }
  return { bpm, offsetMs, durationMs: end, onsets };
}

function makeDynamicOnsets({ bpm = 120, offsetMs = 100, bars = 16 } = {}) {
  const beat = 60000 / bpm;
  const onsets = [];
  for (let bar = 0; bar < bars; bar++) {
    const kind = bar % 4 < 2 ? 'strong' : bar % 4 === 2 ? 'medium' : 'quiet';
    const barStart = offsetMs + bar * 4 * beat;
    if (kind === 'quiet') {
      onsets.push({ t: barStart, strength: 0.42, kick: 0.05, snare: 0.1, high: 0.1, mid: 0.9 });
      continue;
    }
    const perBeat = kind === 'strong' ? 4 : 2;
    for (let i = 0; i < 4 * perBeat; i++) {
      const t = barStart + i * (beat / perBeat);
      const beatInBar = Math.floor(i / perBeat);
      const sub = i % perBeat;
      let o;
      if (sub === 0) {
        if (beatInBar === 0 || beatInBar === 2) o = { strength: kind === 'strong' ? 0.95 : 0.74, kick: kind === 'strong' ? 0.95 : 0.72, snare: 0.35, high: 0.3, mid: 0.3 };
        else o = { strength: kind === 'strong' ? 0.85 : 0.68, kick: 0.12, snare: 0.9, high: 0.45, mid: 0.25 };
      } else if (sub === 2) o = { strength: kind === 'strong' ? 0.7 : 0.52, kick: 0.08, snare: 0.2, high: 0.8, mid: 0.2 };
      else o = { strength: 0.5, kick: 0.05, snare: 0.05, high: 0.65, mid: 0.12 };
      onsets.push({ t, ...o });
    }
  }
  return { bpm, offsetMs, durationMs: offsetMs + bars * 4 * beat + 100, onsets };
}

test('generateChartFromFeatures builds deterministic 4K drafts with density profiles', () => {
  const payload = makeRegularOnsets();
  const results = {};
  for (const density of ['easy', 'normal', 'hard']) {
    const first = generateChartFromFeatures({ ...payload, title: 'Test Track', density });
    const second = generateChartFromFeatures({ ...payload, title: 'Test Track', density });
    assert.deepEqual(first, second, 'generator must be deterministic');
    results[density] = first;

    const { chart, meta } = first;
    assert.equal(chart.keyCount, 4);
    assert.equal(chart.title, 'Test Track');
    assert.equal(chart.creator, 'Chartools MP3');
    assert.equal(meta.bpm, 120);
    assert.equal(meta.offsetMs, 100);
    assert.equal(chart.timingPoints.length, 1);
    assert.deepEqual(chart.timingPoints[0], { time: 100, bpm: 120 });
    assert.ok(chart.notes.length > 10);
    assert.ok(chart.notes.every(n => n.end === n.start), 'drafts are tap-only again (no long notes)');
    assert.ok(chart.notes.every(n => n.lane >= 0 && n.lane <= 3));
    assert.ok(chart.notes.every((n, i) => i === 0 || n.start >= chart.notes[i - 1].start));
    assert.ok(chart.notes.every(n => n.start >= 100 && (n.start - 100) % 25 === 0), 'notes sit on the 100 ms grid');
    assert.equal(meta.noteCount, chart.notes.length);
    assert.equal(chart.stats.noteCount, chart.notes.length);
    assert.equal(chart.stats.lnCount, 0);
    assert.equal(chart.version, `4K Draft · ${meta.densityLabel}`);
    assert.equal(chart.audioFilename, 'audio.mp3');

    // Lane distribution should not collapse onto a single key.
    assert.ok(meta.laneCounts.every(count => count > chart.notes.length * 0.12), `lane balance ${meta.laneCounts}`);

    // Exporters accept the draft.
    const qua = buildQuaverQua(chart, { audioFile: chart.audioFilename });
    assert.equal(qua.noteCount, chart.notes.length);
    assert.ok(!qua.text.includes('EndTime:'), 'no long notes are written');
    assert.ok(qua.text.includes('Mode: Keys4'));
    assert.ok(qua.text.includes('AudioFile: "audio.mp3"'));
    const osu = buildOsuBeatmap(chart, { audioFile: chart.audioFilename });
    const osuBack = parseOsu(osu.text);
    assert.deepEqual(osuBack.notes, chart.notes);
    assert.equal(osuBack.timingPoints[0].time, 100);
    assert.equal(osuBack.timingPoints[0].bpm, 120);
    const fnf = buildFnfChart(chart, { songName: 'Test Track' });
    assert.equal(fnf.meta.noteCount, chart.notes.length);
    assert.equal(fnf.meta.lnCount, 0);
    assert.equal(fnf.meta.baseBpm, 120);
  }

  assert.ok(results.easy.meta.noteCount < results.normal.meta.noteCount, 'easy < normal');
  assert.ok(results.normal.meta.noteCount <= results.hard.meta.noteCount, 'normal <= hard');
  assert.ok(results.easy.meta.kickDoubles > 0, 'easy already turns kicks into doubles');
  assert.ok(results.normal.meta.chordCount >= results.easy.meta.chordCount, 'normal has at least as many chord hits');
  assert.ok(results.hard.meta.chordCount >= results.normal.meta.chordCount, 'hard has at least as many chord hits');
  assert.ok(results.hard.meta.kickTriples >= results.normal.meta.kickTriples, 'hard has at least as many triples');
  assert.ok(results.easy.meta.kickTriples === 0 && results.normal.meta.kickTriples > 0, 'triples start at Normal');
  assert.equal(results.easy.meta.fallback, false);
  assert.equal(results.normal.chart.mp3.density, 'normal');
});

test('generateChartFromFeatures: easy ignores hi-hat-only onsets and dense 16ths need strength in normal', () => {
  const payload = makeRegularOnsets({ includeHigh: true });

  // Only hi-hat ghosts between the 8th-note backbone.
  const highOnly = generateChartFromFeatures({
    ...payload,
    density: 'easy',
    onsets: payload.onsets.filter(o => o.kick < 0.2 && o.snare < 0.25)
  });
  // Every remaining onset is hi-hat-only; easy excludes them, so the fallback kicks in.
  assert.ok(highOnly.meta.noteCount <= 80);
  assert.equal(highOnly.meta.fallback, true);

  // Count notes in first 2 seconds: easy should stay around one per beat.
  const easy = generateChartFromFeatures({ ...payload, density: 'easy' });
  const normal = generateChartFromFeatures({ ...payload, density: 'normal' });
  const hard = generateChartFromFeatures({ ...payload, density: 'hard' });
  const countWindow = (chart, from, to) => chart.notes.filter(n => n.start >= from && n.start < to).length;
  assert.ok(countWindow(normal.chart, 100, 4100) > countWindow(easy.chart, 100, 4100));
  assert.ok(countWindow(hard.chart, 100, 4100) >= countWindow(normal.chart, 100, 4100));
});

test('generateChartFromFeatures fallback, offsets and validation', () => {
  // One weak onset still yields at least one note via fallback.
  const tiny = generateChartFromFeatures({
    title: 'Tiny',
    bpm: 90,
    offsetMs: -500, // normalized to positive modulo
    durationMs: 5000,
    density: 'normal',
    onsets: [{ t: 1200, strength: 0.02, kick: 0.1, snare: 0.1, high: 0.1, mid: 0.1 }]
  });
  assert.ok(tiny.chart.notes.length >= 1);
  assert.equal(tiny.meta.fallback, true);
  assert.ok(tiny.chart.timingPoints[0].time >= 0 && tiny.chart.timingPoints[0].time < 60000 / 90);

  assert.ok(classifyPrimary({ kick: 1, snare: 0.2, high: 0.2, mid: 0.2 }) === 'kick');
  assert.ok(classifyPrimary({ kick: 0.1, snare: 0.9, high: 0.6, mid: 0.2 }) === 'snare');
  assert.ok(classifyPrimary({ kick: 0.1, snare: 0.45, high: 1, mid: 0.2 }) === 'high');
  assert.ok(classifyPrimary({ kick: 0.1, snare: 0.2, high: 0.2, mid: 0.8 }) === 'mid');

  const base = { bpm: 120, offsetMs: 0, durationMs: 10000, density: 'normal', onsets: [{ t: 0, strength: 1, kick: 1, snare: 0.2, high: 0.2, mid: 0.2 }] };
  assert.throws(() => generateChartFromFeatures({ ...base, density: 'ultra' }), err => err instanceof ChartGenerationError && /Invalid density/.test(err.message) && err.status === 400);
  assert.throws(() => generateChartFromFeatures({ ...base, bpm: 10 }), /Invalid BPM/);
  assert.throws(() => generateChartFromFeatures({ ...base, onsets: [] }), /No onsets/);
  assert.throws(() => generateChartFromFeatures({ ...base, onsets: 'nope' }), /Missing onsets/);
  assert.throws(() => generateChartFromFeatures(null), /Invalid payload/);
  assert.throws(() => generateChartFromFeatures({ ...base, onsets: new Array(8001).fill({ t: 1000 }) }), /Too many onsets/);

  // Non-finite / negative onsets are sanitized away; at least one valid remains.
  const dirty = generateChartFromFeatures({ ...base, onsets: [{ t: NaN }, { t: -5 }, null, { t: 500, strength: 0.9, kick: 0.8 }] });
  assert.ok(dirty.chart.notes.every(n => n.start >= 500));
});

test('generateChartsFromFeatures builds the full five-difficulty set in one call', () => {
  assert.deepEqual([...DRAFT_DENSITIES], ['beginner', 'easy', 'normal', 'hard', 'expert']);
  assert.deepEqual(DRAFT_DENSITIES.map(d => DRAFT_PROFILES[d].label), ['Beginner', 'Easy', 'Normal', 'Dense', 'Insane']);

  const payload = makeDynamicOnsets();
  const beats = 16 * 4;
  const set = generateChartsFromFeatures({ ...payload, title: 'Set Test', artist: 'DJ Test', creator: 'Chartools YouTube', source: 'Generated from YouTube', densities: [...DRAFT_DENSITIES] });
  assert.equal(set.charts.length, 5);
  assert.deepEqual(set.meta.densities, [...DRAFT_DENSITIES]);
  assert.equal(set.meta.count, 5);
  assert.equal(set.meta.bpm, 120);
  assert.equal(set.meta.offsetMs, 100);

  const counts = set.charts.map(entry => entry.meta.noteCount);
  assert.deepEqual(set.meta.noteCounts, counts);

  const chordSizes = chart => {
    const byStart = new Map();
    for (const note of chart.notes) byStart.set(note.start, (byStart.get(note.start) || 0) + 1);
    const sizes = { single: 0, double: 0, triple: 0 };
    for (const size of byStart.values()) {
      if (size === 1) sizes.single++;
      else if (size === 2) sizes.double++;
      else if (size === 3) sizes.triple++;
      else assert.fail(`unexpected chord size ${size}`);
    }
    return sizes;
  };

  for (let i = 0; i < set.charts.length; i++) {
    const { chart, meta } = set.charts[i];
    const profile = DRAFT_PROFILES[DRAFT_DENSITIES[i]];
    assert.equal(chart.artist, 'DJ Test');
    assert.equal(chart.creator, 'Chartools YouTube');
    assert.equal(chart.source, 'Generated from YouTube');
    assert.equal(chart.title, 'Set Test');
    assert.equal(chart.keyCount, 4);
    assert.equal(chart.version, `4K Draft · ${meta.densityLabel}`);
    assert.ok(chart.notes.every(n => n.lane >= 0 && n.lane <= 3));
    // Rhythmic bars stay tap-only; only the quiet/vocal-only bar gets holds.
    const beatMs = 60000 / payload.bpm;
    const holds = chart.notes.filter(n => n.end > n.start);
    assert.ok(holds.length > 0, `${meta.densityLabel}: vocal-only bar should get long notes`);
    assert.equal(chart.stats.lnCount, holds.length);
    assert.equal(meta.lnCount, holds.length);
    assert.equal(chart.stats.noteCount, chart.notes.length);
    for (const note of chart.notes) {
      if (note.end <= note.start) continue;
      const bar = Math.floor((note.start - payload.offsetMs) / (4 * beatMs));
      assert.equal(bar % 4, 3, `${meta.densityLabel}: holds only in the quiet vocal-only bar (bar ${bar})`);
    }
    const quietBarNotes = chart.notes.filter(n => {
      const bar = Math.floor((n.start - payload.offsetMs) / (4 * beatMs));
      return bar % 4 === 3;
    });
    assert.ok(quietBarNotes.length > 0);
    assert.ok(quietBarNotes.every(n => n.end > n.start), `${meta.densityLabel}: no taps in vocal-only bars`);
    assert.equal(meta.targetNotesPerBeat, profile.targetNotesPerBeat);
    // Density follows the per-profile notes/beat target (quiet bars make the
    // realized average a little lower than the peak-energy target).
    const perBeat = meta.noteCount / beats;
    assert.ok(perBeat >= profile.targetNotesPerBeat * 0.7 && perBeat <= profile.targetNotesPerBeat * 1.15,
      `${meta.densityLabel}: ${perBeat.toFixed(2)} notes/beat vs target ${profile.targetNotesPerBeat}`);
    // Every kick selected becomes a double at minimum (or a triple on a heavy
    // beat), and grooves add kick chords that were missing from the onsets.
    assert.ok(meta.kickDoubles > 0, `${meta.densityLabel}: kicks should become doubles`);
    assert.ok(meta.kickTriples <= 24, 'triples stay occasional (one per heavy beat, at most two beats per bar)');
    assert.ok(meta.kickDoubles + meta.kickTriples >= 24, 'kicks should be chord hits');
    assert.equal(meta.chordCount, chart.notes.length - new Set(chart.notes.map(n => n.start)).size);
    // Lanes never collapse onto a single key or a single hand.
    assert.ok(meta.laneCounts.every(count => count > meta.noteCount * 0.12), `${meta.densityLabel}: lane balance ${meta.laneCounts}`);
  }
  for (let i = 1; i < counts.length; i++) assert.ok(counts[i] > counts[i - 1], `strict growth expected: ${counts.join(', ')}`);

  const beginner = set.charts[0];
  const easy = set.charts[1];
  const normal = set.charts[2];
  const hard = set.charts[3];
  const expert = set.charts[4];
  assert.ok(chordSizes(beginner.chart).double > 0, 'Beginner doubles its kicks');
  assert.equal(chordSizes(beginner.chart).triple, 0, 'Beginner has no triples');
  assert.equal(chordSizes(easy.chart).triple, 0, 'Easy has no triples');
  assert.ok(chordSizes(normal.chart).triple > 0, 'Normal already has some triples');
  assert.ok(chordSizes(hard.chart).triple >= chordSizes(normal.chart).triple);
  assert.ok(chordSizes(expert.chart).triple >= chordSizes(normal.chart).triple);
  assert.ok(expert.meta.chordCount > easy.meta.chordCount, 'Insane has more chords than Easy');
  assert.ok(expert.meta.noteCount > hard.meta.noteCount);
  assert.equal(expert.meta.fallback, false);
  // Expert's chart must actually use 16th-note positions (odd 16th slots).
  const expertSixteenths = expert.chart.notes.filter(n => {
    const slot = Math.round((n.start - payload.offsetMs) / (60000 / payload.bpm / 4));
    return ((slot % 4) + 4) % 4 % 2 === 1;
  });
  assert.ok(expertSixteenths.length > 0, 'Insane should use 16th-note positions');

  // Duplicate densities are ignored, invalid ones rejected; single-density payloads still work.
  assert.equal(generateChartsFromFeatures({ ...payload, densities: ['easy', 'easy'] }).charts.length, 1);
  assert.throws(() => generateChartsFromFeatures({ ...payload, densities: ['ultra'] }), /Invalid density/);
  assert.throws(() => generateChartsFromFeatures({ ...payload, densities: [] }), /Invalid density list/);
  assert.throws(() => generateChartsFromFeatures({ ...payload, densities: new Array(9).fill('easy') }), /Invalid density list/);
  assert.equal(generateChartsFromFeatures({ ...payload, density: 'normal' }).charts, undefined);
});

test('kicks become doubles; triples only appear on strong kicks on heavy beats', () => {
  const payload = makeDynamicOnsets();
  const set = generateChartsFromFeatures({ ...payload, title: 'Kicks', densities: [...DRAFT_DENSITIES] });

  // Fixture: every non-quiet bar has a kick on beats 0 and 2 (24 kicks total);
  // strong bars have strength 0.95, medium bars 0.74.
  const beatMs = 60000 / payload.bpm;
  const gridMs = beatMs / 4;
  const kickStarts = new Set();
  const kickStrengthAtBar = bar => (bar % 4 < 2 ? 0.95 : 0.74);
  for (let bar = 0; bar < 16; bar++) {
    if (bar % 4 === 3) continue; // quiet bar
    for (const beat of [0, 2]) kickStarts.add(payload.offsetMs + (bar * 4 + beat) * beatMs);
  }
  assert.equal(kickStarts.size, 24);

  for (let i = 0; i < DRAFT_DENSITIES.length; i++) {
    const density = DRAFT_DENSITIES[i];
    const profile = DRAFT_PROFILES[density];
    const { chart, meta } = set.charts[i];
    assert.equal(chart.mp3.kickDoubles, meta.kickDoubles);
    assert.equal(chart.mp3.kickTriples, meta.kickTriples);
    // Every detected kick has at least a double (chord hits on kick beats).
    assert.ok(meta.kickDoubles + meta.kickTriples >= kickStarts.size, `${density}: kicks must be chord hits`);
    assert.ok(meta.kickDoubles > 0, `${density}: kick doubles should exist`);

    const groups = new Map();
    for (const note of chart.notes) {
      if (!groups.has(note.start)) groups.set(note.start, []);
      groups.get(note.start).push(note.lane);
    }
    for (const [start, lanes] of groups) {
      assert.equal(new Set(lanes).size, lanes.length, 'a chord never repeats a lane');
      assert.ok(lanes.length >= 1 && lanes.length <= 3);
    }
    // Every kick hit carries at least two notes.
    for (const start of kickStarts) {
      assert.ok((groups.get(start) || []).length >= 2, `${density}: kick at ${start} ms should be a chord`);
    }
    // Triples: only where the profile allows, on its heavy beats, strong kick.
    let triples = 0;
    const tripleBars = new Map();
    const maxTriplesPerBar = profile.tier >= 4 ? 2 : 1;
    for (const [start, lanes] of groups) {
      if (lanes.length !== 3) continue;
      triples++;
      assert.ok(profile.triple, `${density}: profile does not allow triples`);
      const slot = Math.round((start - payload.offsetMs) / gridMs);
      assert.equal(((slot % 4) + 4) % 4, 0, 'triple must sit on a quarter beat');
      const beatInBar = Math.floor((((slot % 16) + 16) % 16) / 4);
      const bar = Math.floor(slot / 16);
      assert.ok(profile.triple.beats.includes(beatInBar), `${density}: triple on beat ${beatInBar} is not a heavy beat`);
      assert.ok(kickStrengthAtBar(bar) >= profile.triple.minStrength, `${density}: triple on a kick below the strength cut-off`);
      const count = (tripleBars.get(bar) || 0) + 1;
      assert.ok(count <= maxTriplesPerBar, `${density}: at most ${maxTriplesPerBar} triple(s) per bar`);
      tripleBars.set(bar, count);
    }
    assert.equal(triples, meta.kickTriples, `${density}: triple count matches metadata`);
  }

  assert.equal(set.charts[0].meta.kickTriples, 0, 'Beginner has no triples');
  assert.equal(set.charts[1].meta.kickTriples, 0, 'Easy has no triples');
  assert.ok(set.charts[2].meta.kickTriples > 0, 'Normal adds triples on its strongest downbeat kicks');
  assert.ok(set.charts[3].meta.kickTriples >= set.charts[2].meta.kickTriples);
  assert.ok(set.charts[4].meta.kickTriples >= set.charts[2].meta.kickTriples);
  assert.ok(set.charts[4].meta.kickTriples <= 24, 'at most two triples per bar at Insane (one per heavy beat)');
  assert.ok(set.charts[4].meta.kickDoubles > 0, 'Insane still keeps doubles between the triples');
});

test('stair runs stay short (max 4) and break with jumps and jacks like reference charts', () => {
  const bpm = 120;
  const beat = 500;
  const step = beat / 4;
  const offsetMs = 100;
  const beats = 64;
  const onsets = [];
  for (let i = 0; i < beats * 4; i++) {
    onsets.push({ t: offsetMs + i * step, strength: 0.72, kick: 0.05, snare: 0.1, high: 0.9, mid: 0.2 });
  }
  const { chart, meta } = generateChartFromFeatures({
    title: 'Stairs', bpm, offsetMs, durationMs: offsetMs + beats * beat + 100, density: 'expert', onsets
  });
  assert.equal(meta.chordCount, 0, 'hi-hat stream has no kick chords');
  assert.ok(chart.notes.every(n => n.end === n.start));
  // Events in this fixture are single notes on the 16th grid; inspect the lane sequence.
  const events = [];
  for (const note of chart.notes) {
    if (!events.length || events[events.length - 1].start !== note.start) events.push({ start: note.start, lanes: [note.lane] });
    else events[events.length - 1].lanes.push(note.lane);
  }
  const lanes = events.map(e => e.lanes[0]);
  let run = 1, dir = 0, maxRun = 1, stairs = 0, jumps2 = 0, jumps3 = 0, jacks = 0;
  for (let i = 1; i < lanes.length; i++) {
    const d = lanes[i] - lanes[i - 1];
    if (d === 0) { jacks++; run = 1; dir = 0; continue; }
    if (Math.abs(d) === 1) stairs++; else if (Math.abs(d) === 2) jumps2++; else if (Math.abs(d) === 3) jumps3++;
    if (Math.abs(d) === 1 && Math.sign(d) === dir) run++;
    else { run = 1; dir = Math.sign(d); }
    maxRun = Math.max(maxRun, run);
  }
  assert.ok(stairs > lanes.length * 0.45, `stairs should be present: ${stairs}/${lanes.length}`);
  assert.ok(maxRun <= 4, `stair runs must stop at 4 notes, got ${maxRun}`);
  assert.ok(jumps2 > 0 && jumps3 > 0, 'runs break with jumps of 2-3 columns');
  assert.ok(jacks > 0, 'short jacks appear between runs');
  assert.ok(meta.laneCounts.every(count => count > meta.noteCount * 0.12), `lane balance ${meta.laneCounts}`);
});

test('quiet or vocal-only stretches get sparse long notes instead of filler taps', () => {
  const bpm = 120;
  const beat = 500;
  const offsetMs = 100;
  const strong = (t, i) => ({
    t,
    strength: 0.95,
    kick: i % 2 === 0 ? 0.95 : 0.1,
    snare: i % 2 === 0 ? 0.3 : 0.9,
    high: 0.4,
    mid: 0.4
  });
  const onsets = [];
  for (let i = 0; i < 8; i++) onsets.push(strong(offsetMs + i * beat, i));       // 4 s with a beat
  // 12 s (24 beats) with only one soft vocal-ish onset in the middle.
  onsets.push({ t: offsetMs + 20 * beat, strength: 0.4, kick: 0.05, snare: 0.05, high: 0.1, mid: 1 });
  for (let i = 32; i < 40; i++) onsets.push(strong(offsetMs + i * beat, i));     // beat comes back
  const payload = { title: 'Vocal Gap', bpm, offsetMs, durationMs: offsetMs + 40 * beat + 500, onsets };

  for (const density of DRAFT_DENSITIES) {
    const { chart } = generateChartFromFeatures({ ...payload, density });
    // Ignore the 2-beat transitions at each edge; the middle 20 beats have
    // no groove at all, just one soft vocal-ish onset.
    const gapStart = offsetMs + 10 * beat + 1;
    const gapEnd = offsetMs + 30 * beat;
    const gapNotes = chart.notes.filter(n => n.start >= gapStart && n.start < gapEnd);
    assert.equal(gapNotes.length, 1, `${density}: expected the single vocal onset in the gap, got ${gapNotes.length}`);
    assert.ok(gapNotes[0].end > gapNotes[0].start, `${density}: the vocal-only gap note must be a long note`);
    assert.ok(gapNotes[0].end - gapNotes[0].start <= 3 * (beat / 4) + 1, `${density}: hold length capped (half the gap)`);
    assert.ok(chart.notes.filter(n => n.start < gapStart).every(n => n.end === n.start), `${density}: rhythmic part stays tap-only`);
    assert.ok(chart.notes.filter(n => n.start >= gapEnd).every(n => n.end === n.start), `${density}: drums coming back stay tap-only`);
  }
});

test('short gaps and hi-hat-only parts never get long notes', () => {
  const bpm = 120;
  const beat = 500;
  const step = beat / 4;
  const offsetMs = 100;
  // One beat of vocal-ish mid onset between drum hits: too short to be a
  // vocal-only stretch, so no LN is created.
  const onsets = [];
  for (let i = 0; i < 16; i++) {
    if (i === 8) {
      onsets.push({ t: offsetMs + i * step, strength: 0.4, kick: 0.05, snare: 0.05, high: 0.1, mid: 0.9 });
    } else {
      onsets.push({ t: offsetMs + i * step, strength: 0.9, kick: 0.9, snare: i % 2 ? 0.8 : 0.3, high: 0.3, mid: 0.3 });
    }
  }
  const short = generateChartFromFeatures({
    title: 'Short gap', bpm, offsetMs, durationMs: offsetMs + 16 * step + 100, density: 'expert', onsets
  });
  assert.equal(short.meta.lnCount, 0);
  assert.ok(short.chart.notes.every(n => n.end === n.start));
});

test('chart API validates method, body size and JSON; valid POST returns a draft', async () => {
  const valid = handleChartApi(new Request('https://example.test/api/chart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeRegularOnsets())
  }));
  const res = await valid;
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.chart.keyCount, 4);
  assert.ok(data.chart.notes.length > 0);
  assert.equal(data.meta.density, 'normal');

  const getRes = await handleChartApi(new Request('https://example.test/api/chart', { method: 'GET' }));
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST');

  const badJson = await handleChartApi(new Request('https://example.test/api/chart', { method: 'POST', body: '{oops' }));
  assert.equal(badJson.status, 400);
  assert.match((await badJson.json()).error, /Invalid JSON/);

  const tooBig = await handleChartApi(new Request('https://example.test/api/chart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...makeRegularOnsets(), padding: 'x'.repeat(CHART_API_MAX_BYTES) })
  }));
  assert.equal(tooBig.status, 413);

  const badPayload = runChartPayload({ density: 'normal', bpm: 120, onsets: [] });
  assert.equal(badPayload.status, 400);
  assert.match(badPayload.body.error, /No onsets/);

  const multiRes = await handleChartApi(new Request('https://example.test/api/chart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...makeRegularOnsets(), densities: ['beginner', 'easy', 'normal', 'hard', 'expert'] })
  }));
  assert.equal(multiRes.status, 200);
  const multi = await multiRes.json();
  assert.equal(multi.charts.length, 5);
  assert.deepEqual(multi.charts.map(c => c.meta.density), ['beginner', 'easy', 'normal', 'hard', 'expert']);
  assert.ok(multi.charts.every(c => Array.isArray(c.chart.notes) && c.chart.notes.length > 0));
});
