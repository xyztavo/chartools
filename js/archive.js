'use strict';

// ============================================================
// Archives and package helpers: .osz / .qp / FNF .zip reading and writing.
// JSZip is injected by the caller so the core stays testable in Node.
// ============================================================

import { baseName, safeFileName, fnfSlug } from './convert.js';

const JUNK_PATH = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)(\/|$)|(^|\/)\._/i;

export function normalizeZipPath(path) {
  return String(path ?? '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function extOf(name, fallback = '') {
  const match = baseName(name).match(/(\.[A-Za-z0-9]{1,8})$/);
  return match ? match[1].toLowerCase() : fallback;
}

/** Open an osu!.osz, Quaver .qp or FNF .zip archive and list its usable entries. */
export async function openOsz(JSZip, data) {
  let zip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new Error('Could not open the file — it does not look like a valid ZIP.');
  }

  const entries = [];
  for (const file of Object.values(zip.files)) {
    if (!file || file.dir) continue;
    const path = normalizeZipPath(file.name);
    if (!path || JUNK_PATH.test(path)) continue;
    entries.push({ path, lower: path.toLowerCase(), entry: file });
  }
  return { zip, entries };
}

function decodeSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Resolve a reference (audio file name, background, etc.) inside a ZIP entry
 * list. Tries relative-to-.osu, root, URL-decoded and basename fallbacks.
 */
export function findZipEntry(entries, ref, baseDir = '') {
  const raw = normalizeZipPath(ref);
  if (!raw) return null;

  const decoded = normalizeZipPath(decodeSafe(raw));
  const dir = normalizeZipPath(baseDir).replace(/\/+$/, '');
  const raws = [raw, decoded];
  const bases = [...new Set(raws.map(r => r.split('/').pop()).filter(Boolean))];

  const candidates = [];
  for (const value of raws) {
    if (dir) candidates.push(`${dir}/${value}`);
    candidates.push(value);
  }
  for (const base of bases) {
    if (dir) candidates.push(`${dir}/${base}`);
    candidates.push(base);
  }

  for (const candidate of candidates) {
    const exact = entries.find(e => e.path === candidate);
    if (exact) return exact;
    const lower = candidate.toLowerCase();
    const insensitive = entries.find(e => e.lower === lower);
    if (insensitive) return insensitive;
  }

  for (const base of bases) {
    const suffix = `/${base.toLowerCase()}`;
    const match = entries.find(e => e.lower === base.toLowerCase() || e.lower.endsWith(suffix));
    if (match) return match;
  }
  return null;
}

// ---------- Quaver .qp ---------------------------------------------

function uniqueEntryName(name, fallbackBase, used) {
  let base = baseName(name) || fallbackBase;
  let ext = '';
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    ext = base.slice(dot);
    base = base.slice(0, dot);
  }
  let cleanBase = safeFileName(base, fallbackBase);
  let cleanExt = ext.replace(/[^A-Za-z0-9.]/g, '');
  let candidate = `${cleanBase}${cleanExt}`;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${cleanBase}-${n}${cleanExt}`;
    n++;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function planArchiveMediaMany(primaryNames, audio, background) {
  const used = new Set(primaryNames.map(name => String(name).toLowerCase()));
  const plan = asset => {
    if (!asset || !asset.bytes) return null;
    const name = uniqueEntryName(asset.name, 'media', used);
    return { ...asset, name };
  };
  return { audio: plan(audio), background: plan(background) };
}

/**
 * Give audio/background unique, flat archive names for a .qp and return copies
 * with `name` rewritten to the entry name. The .qua must reference these.
 */
export function planQuaverMedia({ quaName, audio, background }) {
  return planArchiveMediaMany([quaName], audio, background);
}

/** Multi-difficulty variant: avoid collisions with every .qua name in the .qp. */
export function planQuaverMediaBatch({ quaNames, audio, background }) {
  return planArchiveMediaMany(quaNames, audio, background);
}

/** Same as planQuaverMedia(), for an .osz (primary entry = the .osu text). */
export function planOsuMedia({ osuName, audio, background }) {
  return planArchiveMediaMany([osuName], audio, background);
}

/** Multi-difficulty variant: avoid collisions with every .osu name in the .osz. */
export function planOsuMediaBatch({ osuNames, audio, background }) {
  return planArchiveMediaMany(osuNames, audio, background);
}

/**
 * Create a Quaver .qp as a JSZip instance (flat root, like official mapsets).
 * Pass either { quaName, quaText } for one chart or { quaFiles: [{ name, text }] }
 * for a multi-difficulty mapset.
 */
export function createQuaverQp(JSZip, { quaName, quaText, quaFiles, audio, background }) {
  const zip = new JSZip();
  const files = Array.isArray(quaFiles) ? quaFiles : [{ name: quaName, text: quaText }];
  for (const file of files) {
    zip.file(file.name, file.text, { compression: 'DEFLATE' });
  }
  if (audio && audio.bytes) {
    zip.file(audio.name, audio.bytes, { binary: true, compression: 'STORE' });
  }
  if (background && background.bytes) {
    zip.file(background.name, background.bytes, { binary: true, compression: 'STORE' });
  }
  return zip;
}

/**
 * Create an osu!mania .osz as a JSZip instance (flat root: .osu + audio + background).
 * Pass either { osuName, osuText } or { osuFiles: [{ name, text }] } for multiple difficulties.
 */
export function createOsuOsz(JSZip, { osuName, osuText, osuFiles, audio, background }) {
  const zip = new JSZip();
  const files = Array.isArray(osuFiles) ? osuFiles : [{ name: osuName, text: osuText }];
  for (const file of files) {
    zip.file(file.name, file.text, { compression: 'DEFLATE' });
  }
  if (audio && audio.bytes) {
    zip.file(audio.name, audio.bytes, { binary: true, compression: 'STORE' });
  }
  if (background && background.bytes) {
    zip.file(background.name, background.bytes, { binary: true, compression: 'STORE' });
  }
  return zip;
}

// ---------- FNF package --------------------------------------------

/**
 * Find the Inst audio entry that belongs to a song inside a ZIP archive.
 * Matches "songs/<slug>/Inst.{ogg,mp3,wav}" (also with an assets/ prefix),
 * other ".../<slug>/Inst.*" folders, and Inst.* next to the chart.
 * Returns the entry ({path, lower, entry}) or null.
 */
export function findFnfInstEntry(entries, songName, chartDir = '') {
  const slug = fnfSlug(songName);
  const dir = normalizeZipPath(chartDir).replace(/\/+$/, '').toLowerCase();
  const instRe = /(?:^|\/)inst\.(ogg|mp3|wav)$/;
  let best = null;
  let bestScore = 0;

  for (const entry of entries) {
    const lower = entry.lower;
    if (!instRe.test(lower)) continue;
    let score = 0;
    if (lower.includes(`songs/${slug}/inst.`)) score = 100;
    else if (lower.includes(`/${slug}/inst.`)) score = 70;
    if (dir && lower.startsWith(`${dir}/`)) score += 25;
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

function buildFnfReadme({ chartObject, meta, chartPath, audioPath, audioExt }) {
  const song = chartObject.song;
  const lines = [];
  const sep = '='.repeat(64);

  lines.push(sep);
  lines.push('Chartools — package for Friday Night Funkin\'');
  lines.push(sep);
  lines.push('');
  lines.push(`Song:     ${song.song}`);
  lines.push(`Chart:    ${chartPath}`);
  lines.push(`Audio:    ${audioPath || 'not included in this package'}`);
  lines.push(`BPM base: ${meta.baseBpm}  |  Scroll speed: ${song.speed}`);
  lines.push(`Sections: ${meta.sectionCount}  |  Notes: ${meta.noteCount}  |  Holds: ${meta.lnCount}`);
  lines.push(`Characters: player1=${song.player1}, player2=${song.player2}, gf=${song.gfVersion}, stage=${song.stage}`);
  lines.push('');

  if (meta.sourceKeys !== 4) {
    lines.push(`Key adaptation: ${meta.sourceKeys}K -> 4K (proportional mapping).`);
    if (meta.collisionCount > 0) {
      lines.push(`Notes merged due to lane/time collisions: ${meta.collisionCount}.`);
    }
    lines.push('');
  }

  lines.push('HOW TO INSTALL (Psych Engine 0.6+, 0.7 and 1.0+)');
  lines.push('1. Create/open a mod folder under mods/ (e.g. mods/' + meta.slug + '/).');
  lines.push('2. Extract this ZIP inside it (the data/ and songs/ folders).');
  lines.push('3. Enable the mod and select the song in Freeplay. The default chart is:');
  lines.push(`   data/${meta.slug}/${meta.slug}.json`);
  lines.push('   If you want the Hard difficulty, rename the JSON to ' + `${meta.slug}-hard.json.`);
  lines.push('');
  lines.push('For base FNF (without Psych): merge data/ and songs/ into assets/.');
  lines.push('The JSON uses the psych_v1 format with player notes in noteData 0-3 and');
  lines.push('mustHitSection=true — the same player convention as older engines');
  lines.push('(Psych 0.6/0.7 and base FNF), so no conversion is needed on load.');
  lines.push('');

  lines.push('AUDIO AND VOICES');
  if (!audioPath) {
    lines.push('- No audio was included. Place the audio file at:');
    lines.push(`  songs/${meta.slug}/Inst.ogg`);
  } else if (audioExt !== '.ogg') {
    lines.push(`- The included audio is Inst${audioExt}. On Psych desktop the expected path is`);
    lines.push('  songs/' + meta.slug + '/Inst.ogg (Ogg Vorbis). Convert with ffmpeg:');
    lines.push(`  ffmpeg -i "Inst${audioExt}" -c:a libvorbis "Inst.ogg"`);
    lines.push('  (On Psych web/HTML5, Inst.mp3 is used.)');
  } else {
    lines.push('- Inst.ogg is already in the Ogg Vorbis format expected by Psych desktop.');
  }
  lines.push('- needsVoices is ' + (song.needsVoices ? 'true' : 'false') + '. If you add vocals,');
  lines.push('  create songs/' + meta.slug + '/Voices.ogg and change "needsVoices" to true in the JSON.');
  lines.push('');

  lines.push('CONVERSION NOTES');
  lines.push('- All notes go to the player side; the opponent gets no notes.');
  lines.push('- Holds (LNs) use the duration in ms from osu!, but FNF renders them in');
  lines.push('  section BPM steps; small visual rounding is normal.');
  lines.push('- BPM changes become new sections (changeBPM=true) aligned to the');
  lines.push('  1/16 step; each note strumTime remains absolute in ms.');
  lines.push('- Nothing from the original file is sent to servers: everything was');
  lines.push('  converted locally in the browser by Chartools.');
  lines.push('');
  return lines.join('\n');
}

/**
 * Build the FNF ZIP: data/<slug>/<slug>.json, songs/<slug>/Inst.<ext> (when
 * audio is available) and a README with install notes.
 */
export function createFnfZip(JSZip, { chartObject, meta, audio }) {
  const song = chartObject.song;
  const slug = (meta && meta.slug) || fnfSlug(song.song);
  const chartPath = `data/${slug}/${slug}.json`;
  const audioExt = audio ? (extOf(audio.name, '.ogg') || '.ogg') : null;
  const audioPath = audio ? `songs/${slug}/Inst${audioExt}` : null;

  const readme = buildFnfReadme({ chartObject, meta, chartPath, audioPath, audioExt });

  const zip = new JSZip();
  zip.file(chartPath, JSON.stringify(chartObject, null, 2) + '\n', { compression: 'DEFLATE' });
  if (audio && audioPath) {
    zip.file(audioPath, audio.bytes, { binary: true, compression: 'STORE' });
  }
  zip.file('README.txt', readme, { compression: 'DEFLATE' });

  return { zip, slug, chartPath, audioPath, audioExt, readme };
}


// ---------- FNF multi-difficulty package ----------------------------

/**
 * Choose file names for a multi-difficulty FNF package. The first chart whose
 * version is "Normal" (or the first chart otherwise) becomes <slug>.json (the
 * default difficulty file Psych loads); the others become
 * <slug>-<version-slug>.json (e.g. -hard, -easy, which match Psych's built-in
 * difficulty file mapping). Collisions get -2, -3...
 */
export function planFnfBatchFileNames(songName, versions) {
  const slug = fnfSlug(songName);
  const used = new Set();
  let baseIndex = versions.findIndex(version => /^normal$/i.test(String(version ?? '').trim()));
  if (baseIndex < 0) baseIndex = 0;

  return versions.map((version, index) => {
    let file;
    if (index === baseIndex) {
      file = slug;
    } else {
      const raw = String(version ?? '').trim();
      let token = raw ? fnfSlug(raw) : '';
      if (!token || token === 'song') token = `difficulty-${index + 1}`;
      file = `${slug}-${token}`;
    }
    let candidate = file;
    let n = 2;
    while (used.has(candidate.toLowerCase())) candidate = `${file}-${n++}`;
    used.add(candidate.toLowerCase());
    return `${candidate}.json`;
  });
}

function buildFnfBatchReadme({ songName, slug, items, audioPath, audioExt }) {
  const song = items[0].chartObject.song;
  const lines = [];
  const sep = '='.repeat(64);
  const totalNotes = items.reduce((sum, item) => sum + (item.noteCount || 0), 0);
  const totalLns = items.reduce((sum, item) => sum + (item.lnCount || 0), 0);

  lines.push(sep);
  lines.push('Chartools — package for Friday Night Funkin\' (multiple difficulties)');
  lines.push(sep);
  lines.push('');
  lines.push(`Song:       ${songName}`);
  lines.push(`Difficulties: ${items.length}  |  Notes: ${totalNotes}  |  Holds: ${totalLns}`);
  lines.push(`Audio:      ${audioPath || 'not included in this package'}`);
  lines.push(`BPM base:   ${items[0].meta.baseBpm}  |  Scroll speed: ${song.speed}`);
  lines.push('');
  lines.push('INCLUDED CHARTS (placed in data/' + slug + '/)');
  for (const item of items) {
    lines.push(`- data/${slug}/${item.fileName}  →  ${item.version}  (${item.noteCount} notes, ${item.lnCount} holds, ${item.meta.sectionCount} sections)`);
  }
  lines.push('');
  lines.push('HOW PSYCH PICKS THE FILE');
  lines.push('- The file ' + slug + '.json is the default difficulty (Normal).');
  lines.push('- The others use ' + slug + '-<difficulty>.json; names like -easy, -hard and');
  lines.push('  -normal match Psych\'s built-in Easy/Normal/Hard mapping.');
  lines.push('- For custom difficulty names, adjust Difficulty.list in your mod');
  lines.push('  or open the chart in the Chart Editor.');
  lines.push('');
  lines.push('HOW TO INSTALL (Psych Engine 0.6+, 0.7 and 1.0+)');
  lines.push('1. Create/open a mod folder under mods/ (e.g. mods/' + slug + '/).');
  lines.push('2. Extract this ZIP inside it (the data/ and songs/ folders).');
  lines.push('3. Enable the mod and select the song in Freeplay; change the difficulty in the selector.');
  lines.push('');
  lines.push('For base FNF (without Psych): merge data/ and songs/ into assets/.');
  lines.push('The JSONs use the psych_v1 format with player notes in noteData 0-3 and');
  lines.push('mustHitSection=true — the same player convention as older engines');
  lines.push('(Psych 0.6/0.7 and base FNF), so no conversion is needed on load.');
  lines.push('');

  lines.push('AUDIO AND VOICES');
  if (!audioPath) {
    lines.push('- No audio was included. Place the audio file at:');
    lines.push(`  songs/${slug}/Inst.ogg`);
  } else if (audioExt !== '.ogg') {
    lines.push(`- The included audio is Inst${audioExt}. On Psych desktop the expected path is`);
    lines.push('  songs/' + slug + '/Inst.ogg (Ogg Vorbis). Convert with ffmpeg:');
    lines.push(`  ffmpeg -i "Inst${audioExt}" -c:a libvorbis "Inst.ogg"`);
    lines.push('  (On Psych web/HTML5, Inst.mp3 is used.)');
  } else {
    lines.push('- Inst.ogg is already in the Ogg Vorbis format expected by Psych desktop.');
  }
  lines.push('- needsVoices is ' + (song.needsVoices ? 'true' : 'false') + '. If you add vocals,');
  lines.push('  create songs/' + slug + '/Voices.ogg and change "needsVoices" to true in the JSONs.');
  lines.push('');

  lines.push('CONVERSION NOTES');
  lines.push('- All notes go to the player side; the opponent gets no notes.');
  lines.push('- Holds use the duration in ms from the source chart, but FNF renders them in');
  lines.push('  section BPM steps; small visual rounding is normal.');
  lines.push('- BPM changes become new sections (changeBPM=true) aligned to the');
  lines.push('  1/16 step; each note strumTime remains absolute in ms.');
  lines.push('- Everything was converted locally in the browser by Chartools.');
  lines.push('');
  return lines.join('\n');
}

/**
 * Build a single FNF ZIP containing several difficulties of the same song.
 * items: [{ fileName, version, chartObject, meta, noteCount, lnCount }]
 * fileName comes from planFnfBatchFileNames().
 */
export function createFnfZipBatch(JSZip, { songName, items, audio }) {
  const slug = fnfSlug(songName);
  const audioExt = audio ? (extOf(audio.name, '.ogg') || '.ogg') : null;
  const audioPath = audio ? `songs/${slug}/Inst${audioExt}` : null;

  const zip = new JSZip();
  const chartPaths = [];
  for (const item of items) {
    const chartPath = `data/${slug}/${item.fileName}`;
    chartPaths.push(chartPath);
    zip.file(chartPath, JSON.stringify(item.chartObject, null, 2) + '\n', { compression: 'DEFLATE' });
  }
  if (audio && audioPath) {
    zip.file(audioPath, audio.bytes, { binary: true, compression: 'STORE' });
  }
  const readme = buildFnfBatchReadme({ songName, slug, items, audioPath, audioExt });
  zip.file('README.txt', readme, { compression: 'DEFLATE' });

  return { zip, slug, chartPaths, audioPath, audioExt, readme };
}
