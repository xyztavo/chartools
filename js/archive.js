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
    throw new Error('Não foi possível abrir o arquivo — ele não parece ser um ZIP válido.');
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
  lines.push('Chartools — pacote para Friday Night Funkin\'');
  lines.push(sep);
  lines.push('');
  lines.push(`Música:   ${song.song}`);
  lines.push(`Chart:    ${chartPath}`);
  lines.push(`Áudio:    ${audioPath || 'não incluído neste pacote'}`);
  lines.push(`BPM base: ${meta.baseBpm}  |  Scroll speed: ${song.speed}`);
  lines.push(`Seções:   ${meta.sectionCount}  |  Notas: ${meta.noteCount}  |  Holds: ${meta.lnCount}`);
  lines.push(`Personagens: player1=${song.player1}, player2=${song.player2}, gf=${song.gfVersion}, stage=${song.stage}`);
  lines.push('');

  if (meta.sourceKeys !== 4) {
    lines.push(`Adaptação de teclas: ${meta.sourceKeys}K -> 4K (mapeamento proporcional).`);
    if (meta.collisionCount > 0) {
      lines.push(`Notas mescladas por colisão de coluna/tempo: ${meta.collisionCount}.`);
    }
    lines.push('');
  }

  lines.push('COMO INSTALAR (Psych Engine 0.6+, 0.7 e 1.0+)');
  lines.push('1. Crie/abra a pasta de um mod em mods/ (ex.: mods/' + meta.slug + '/).');
  lines.push('2. Extraia o conteúdo deste ZIP dentro dela (as pastas data/ e songs/).');
  lines.push('3. Ative o mod e selecione a música no Freeplay. O chart padrão é:');
  lines.push(`   data/${meta.slug}/${meta.slug}.json`);
  lines.push('   Se quiser a dificuldade Hard, renomeie o JSON para ' + `${meta.slug}-hard.json.`);
  lines.push('');
  lines.push('Para o FNF base (sem Psych): mescle data/ e songs/ dentro de assets/.');
  lines.push('O JSON usa o formato psych_v1 com notas do jogador em noteData 0-3 e');
  lines.push('mustHitSection=true — a mesma convenção de player das engines antigas');
  lines.push('(Psych 0.6/0.7 e FNF base), então não precisa de conversão ao carregar.');
  lines.push('');

  lines.push('ÁUDIO E VOZES');
  if (!audioPath) {
    lines.push('- Nenhum áudio foi incluído. Coloque o arquivo de áudio em:');
    lines.push(`  songs/${meta.slug}/Inst.ogg`);
  } else if (audioExt !== '.ogg') {
    lines.push(`- O áudio incluído é Inst${audioExt}. No Psych desktop o caminho esperado é`);
    lines.push('  songs/' + meta.slug + '/Inst.ogg (Ogg Vorbis). Converta com ffmpeg:');
    lines.push(`  ffmpeg -i "Inst${audioExt}" -c:a libvorbis "Inst.ogg"`);
    lines.push('  (No Psych web/HTML5, Inst.mp3 é usado.)');
  } else {
    lines.push('- Inst.ogg já está no formato Ogg Vorbis esperado pelo Psych desktop.');
  }
  lines.push('- needsVoices está ' + (song.needsVoices ? 'true' : 'false') + '. Se adicionar vocais,');
  lines.push('  crie songs/' + meta.slug + '/Voices.ogg e mude "needsVoices" para true no JSON.');
  lines.push('');

  lines.push('OBSERVAÇÕES DA CONVERSÃO');
  lines.push('- Todas as notas vão para o lado do jogador; o oponente fica sem notas.');
  lines.push('- Holds (LNs) usam a duração em ms do osu!, mas o FNF os renderiza em');
  lines.push('  steps do BPM da seção; pequenos arredondamentos visuais são normais.');
  lines.push('- Mudanças de BPM viram novas seções (changeBPM=true) alinhadas ao');
  lines.push('  passo de 1/16; o strumTime de cada nota continua absoluto em ms.');
  lines.push('- Nada do arquivo original é enviado para servidores: tudo foi');
  lines.push('  convertido localmente no navegador pelo Chartools.');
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
  lines.push('Chartools — pacote para Friday Night Funkin\' (múltiplas dificuldades)');
  lines.push(sep);
  lines.push('');
  lines.push(`Música:     ${songName}`);
  lines.push(`Dificuldades: ${items.length}  |  Notas: ${totalNotes}  |  Holds: ${totalLns}`);
  lines.push(`Áudio:      ${audioPath || 'não incluído neste pacote'}`);
  lines.push(`BPM base:   ${items[0].meta.baseBpm}  |  Scroll speed: ${song.speed}`);
  lines.push('');
  lines.push('CHARTS INCLUÍDOS (colocados em data/' + slug + '/)');
  for (const item of items) {
    lines.push(`- data/${slug}/${item.fileName}  →  ${item.version}  (${item.noteCount} notas, ${item.lnCount} holds, ${item.meta.sectionCount} seções)`);
  }
  lines.push('');
  lines.push('COMO O PSYCH ESCOLHE O ARQUIVO');
  lines.push('- O arquivo ' + slug + '.json é a dificuldade padrão (Normal).');
  lines.push('- Os demais usam ' + slug + '-<dificuldade>.json; nomes como -easy, -hard e');
  lines.push('  -normal batem com o mapeamento padrão do Psych para Easy/Normal/Hard.');
  lines.push('- Para nomes de dificuldade customizados, ajuste Difficulty.list no seu mod');
  lines.push('  ou abra o chart no Chart Editor.');
  lines.push('');
  lines.push('COMO INSTALAR (Psych Engine 0.6+, 0.7 e 1.0+)');
  lines.push('1. Crie/abra a pasta de um mod em mods/ (ex.: mods/' + slug + '/).');
  lines.push('2. Extraia o conteúdo deste ZIP dentro dela (as pastas data/ e songs/).');
  lines.push('3. Ative o mod e selecione a música no Freeplay; troque a dificuldade no seletor.');
  lines.push('');
  lines.push('Para o FNF base (sem Psych): mescle data/ e songs/ dentro de assets/.');
  lines.push('Os JSONs usam o formato psych_v1 com notas do jogador em noteData 0-3 e');
  lines.push('mustHitSection=true — a mesma convenção de player das engines antigas');
  lines.push('(Psych 0.6/0.7 e FNF base), então não precisa de conversão ao carregar.');
  lines.push('');

  lines.push('ÁUDIO E VOZES');
  if (!audioPath) {
    lines.push('- Nenhum áudio foi incluído. Coloque o arquivo de áudio em:');
    lines.push(`  songs/${slug}/Inst.ogg`);
  } else if (audioExt !== '.ogg') {
    lines.push(`- O áudio incluído é Inst${audioExt}. No Psych desktop o caminho esperado é`);
    lines.push('  songs/' + slug + '/Inst.ogg (Ogg Vorbis). Converta com ffmpeg:');
    lines.push(`  ffmpeg -i "Inst${audioExt}" -c:a libvorbis "Inst.ogg"`);
    lines.push('  (No Psych web/HTML5, Inst.mp3 é usado.)');
  } else {
    lines.push('- Inst.ogg já está no formato Ogg Vorbis esperado pelo Psych desktop.');
  }
  lines.push('- needsVoices está ' + (song.needsVoices ? 'true' : 'false') + '. Se adicionar vocais,');
  lines.push('  crie songs/' + slug + '/Voices.ogg e mude "needsVoices" para true nos JSONs.');
  lines.push('');

  lines.push('OBSERVAÇÕES DA CONVERSÃO');
  lines.push('- Todas as notas vão para o lado do jogador; o oponente fica sem notas.');
  lines.push('- Holds usam a duração em ms do chart de origem, mas o FNF os renderiza em');
  lines.push('  steps do BPM da seção; pequenos arredondamentos visuais são normais.');
  lines.push('- Mudanças de BPM viram novas seções (changeBPM=true) alinhadas ao');
  lines.push('  passo de 1/16; o strumTime de cada nota continua absoluto em ms.');
  lines.push('- Tudo foi convertido localmente no navegador pelo Chartools.');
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
