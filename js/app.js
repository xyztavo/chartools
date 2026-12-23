'use strict';

import { parseOsu, OsuParseError } from './osu.js';
import { parseQua, QuaverParseError } from './quaver.js';
import { parseFnfObject, parseFnfChart, inferFnfDifficulty, FnfParseError } from './fnf.js';
import {
  adaptLanes,
  buildOsuBeatmap,
  buildQuaverQua,
  buildFnfChart,
  defaultQuaverKeys,
  fnfSlug,
  baseName,
  safeFileName,
  FNF_DEFAULTS,
  clamp,
  roundTo
} from './convert.js';
import {
  openOsz,
  findZipEntry,
  findFnfInstEntry,
  planQuaverMedia,
  planQuaverMediaBatch,
  planOsuMedia,
  planOsuMediaBatch,
  planFnfBatchFileNames,
  createQuaverQp,
  createOsuOsz,
  createFnfZip,
  createFnfZipBatch,
  extOf
} from './archive.js';
import { DEMO_OSU } from './demo.js';
import {
  analyzeAudioFile,
  requestChartDraft,
  buildDraftPayload,
  titleFromAudioFileName,
  resolveYouTube,
  fetchAudioBytes,
  fetchImageBytes,
  sniffImageType,
  extractEmbeddedCover,
  decodeAudioForEncoding,
  encodeOggFromChannels
} from './mp3.js';
import { fetchYouTubeViaDownloader } from './ytdlp-bridge.js';

// ============================================================
// Constants & state
// ============================================================

const JSZipLib = window.JSZip;
const YAMLLib = window.jsyaml;
const TARGETS = ['quaver', 'fnf', 'osu'];
const SOURCE_LABELS = {
  osu: 'osu!mania',
  quaver: 'Quaver',
  fnf: 'FNF'
};

// Formats that both Quaver and common FNF engines can actually load.
const AUDIO_EXTS = new Set(['.mp3', '.ogg', '.wav']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav'
};

const FNF_STORAGE_KEY = 'chartools.fnf.v1';
const PREVIEW_WINDOW_MS = 7000;
const LANE_COLORS = ['#1fc2b4', '#ff6b4a', '#f2c14e', '#b4d928', '#6c8cff', '#ff9f43', '#d4a5ff'];

const state = {
  charts: [],
  selectedId: null,
  nextId: 1,
  nextGroupId: 1,
  exportAll: true, // batch-export every difficulty of the selected chart's package
  assetPool: new Map(), // lowercased basename -> { name, bytes, size, kind }
  mp3Session: null, // { analysis, title, audioName, groupId } while a decoded MP3 is cached
  mp3Busy: false,
  ytCookiesText: '', // YouTube cookies.txt text for the embedded downloader, memory only
  target: 'quaver',
  quaverKeys: 4,
  fnfDefaults: loadFnfDefaults(),
  result: null,
  busy: false,
  audioUrl: null,
  audioToken: 0,
  previewStart: 0,
  previewCache: null,
  previewRaf: 0
};

const zipBytesCache = new WeakMap();

// ============================================================
// DOM helpers & tiny utilities
// ============================================================

const $ = id => document.getElementById(id);

const els = {
  dropzone: $('dropzone'),
  fileInput: $('fileInput'),
  mp3Box: $('mp3Box'),
  ytUrl: $('ytUrl'),
  ytBtn: $('ytBtn'),
  ytCookies: $('ytCookies'),
  ytCookiesStatus: $('ytCookiesStatus'),
  mp3Drop: $('mp3Drop'),
  mp3Input: $('mp3Input'),
  mp3Density: $('mp3Density'),
  mp3RegenBtn: $('mp3RegenBtn'),
  mp3Status: $('mp3Status'),
  mp3Progress: $('mp3Progress'),
  mp3ProgressBar: $('mp3ProgressBar'),
  chartList: $('chartList'),
  chartCount: $('chartCount'),
  assetStatus: $('assetStatus'),
  clearBtn: $('clearBtn'),
  demoBtn: $('demoBtn'),
  emptyState: $('emptyState'),
  chartView: $('chartView'),
  songKey: $('songKey'),
  songOrigin: $('songOrigin'),
  songTitle: $('songTitle'),
  songArtist: $('songArtist'),
  songChips: $('songChips'),
  audioSlot: $('audioSlot'),
  previewCanvas: $('previewCanvas'),
  canvasWrap: $('canvasWrap'),
  previewTarget: $('previewTarget'),
  scrubber: $('scrubber'),
  scrubStart: $('scrubStart'),
  scrubEnd: $('scrubEnd'),
  previewCaption: $('previewCaption'),
  tabQuaver: $('tabQuaver'),
  tabFnf: $('tabFnf'),
  tabOsu: $('tabOsu'),
  paneQuaver: $('paneQuaver'),
  paneFnf: $('paneFnf'),
  paneOsu: $('paneOsu'),
  quaverBatchRow: $('quaverBatchRow'),
  quaverAll: $('quaverAll'),
  quaverBatchCount: $('quaverBatchCount'),
  quaverBatchHint: $('quaverBatchHint'),
  quaverModeRow: $('quaverModeRow'),
  quaverModeHint: $('quaverModeHint'),
  quaverSv: $('quaverSv'),
  quaverAssetHint: $('quaverAssetHint'),
  btnQp: $('btnQp'),
  btnQua: $('btnQua'),
  btnSendQuaver: $('btnSendQuaver'),
  fnfBatchRow: $('fnfBatchRow'),
  fnfAll: $('fnfAll'),
  fnfBatchCount: $('fnfBatchCount'),
  fnfBatchHint: $('fnfBatchHint'),
  fnfAdaptHint: $('fnfAdaptHint'),
  fnfSpeed: $('fnfSpeed'),
  fnfSongName: $('fnfSongName'),
  fnfPlayer1: $('fnfPlayer1'),
  fnfPlayer2: $('fnfPlayer2'),
  fnfGf: $('fnfGf'),
  fnfStage: $('fnfStage'),
  fnfVoices: $('fnfVoices'),
  fnfAssetHint: $('fnfAssetHint'),
  btnFnfZip: $('btnFnfZip'),
  btnFnfJson: $('btnFnfJson'),
  osuBatchRow: $('osuBatchRow'),
  osuAll: $('osuAll'),
  osuBatchCount: $('osuBatchCount'),
  osuBatchHint: $('osuBatchHint'),
  osuModeRow: $('osuModeRow'),
  osuModeHint: $('osuModeHint'),
  osuOffset: $('osuOffset'),
  osuSvMode: $('osuSvMode'),
  osuOd: $('osuOd'),
  osuHp: $('osuHp'),
  osuCreator: $('osuCreator'),
  osuSettingsHint: $('osuSettingsHint'),
  osuAssetHint: $('osuAssetHint'),
  btnOsz: $('btnOsz'),
  btnOsu: $('btnOsu'),
  resultCard: $('resultCard'),
  resultName: $('resultName'),
  resultMeta: $('resultMeta'),
  resultAgain: $('resultAgain'),
  toasts: $('toasts')
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtBpm(bpm) {
  return String(roundTo(Number(bpm) || 0, 2));
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10485760 ? 1 : 0)} MB`;
}

function friendlyError(err) {
  if (err instanceof OsuParseError) return err.message;
  return err && err.message ? err.message : String(err);
}

function toast(message, type = 'info', timeout = 4600) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.textContent = message;
  els.toasts.appendChild(el);
  while (els.toasts.children.length > 4) els.toasts.firstElementChild.remove();
  window.setTimeout(() => {
    el.classList.add('is-out');
    window.setTimeout(() => el.remove(), 260);
  }, timeout);
}

function loadFnfDefaults() {
  const out = { ...FNF_DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem(FNF_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return out;
    const speed = Number(raw.speed);
    if (Number.isFinite(speed)) out.speed = roundTo(clamp(speed, 0.5, 10), 2);
    for (const key of ['player1', 'player2', 'gfVersion', 'stage']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) out[key] = raw[key].trim();
    }
    out.needsVoices = Boolean(raw.needsVoices);
  } catch { /* storage unavailable — use defaults */ }
  return out;
}

function saveFnfDefaultsFromUI() {
  const speedNumber = Number(els.fnfSpeed.value);
  state.fnfDefaults = {
    speed: Number.isFinite(speedNumber) && speedNumber > 0
      ? roundTo(clamp(speedNumber, 0.5, 10), 2)
      : FNF_DEFAULTS.speed,
    player1: els.fnfPlayer1.value.trim() || FNF_DEFAULTS.player1,
    player2: els.fnfPlayer2.value.trim() || FNF_DEFAULTS.player2,
    gfVersion: els.fnfGf.value.trim() || FNF_DEFAULTS.gfVersion,
    stage: els.fnfStage.value.trim() || FNF_DEFAULTS.stage,
    needsVoices: els.fnfVoices.checked
  };
  try { localStorage.setItem(FNF_STORAGE_KEY, JSON.stringify(state.fnfDefaults)); } catch { /* ignore */ }
}

function readFnfOptions(chart) {
  return {
    songName: els.fnfSongName.value.trim() || chart.title || 'Untitled',
    speed: els.fnfSpeed.value,
    player1: els.fnfPlayer1.value.trim() || FNF_DEFAULTS.player1,
    player2: els.fnfPlayer2.value.trim() || FNF_DEFAULTS.player2,
    gfVersion: els.fnfGf.value.trim() || FNF_DEFAULTS.gfVersion,
    stage: els.fnfStage.value.trim() || FNF_DEFAULTS.stage,
    needsVoices: els.fnfVoices.checked
  };
}

function selectedChart() {
  return state.charts.find(chart => chart.id === state.selectedId) || null;
}

// ============================================================
// Assets (inside .osz/.qp/FNF .zip or loose files dropped by the user)
// ============================================================

function newGroupId() {
  return `g${state.nextGroupId++}`;
}

function addChart(chart, input, fileName) {
  // `input` holds where the chart came from (archive entries, kind, demo...).
  // The canonical `chart.source` string (song source metadata) must be kept intact.
  const inputWithGroup = input.groupId ? input : { ...input, groupId: newGroupId() };
  const full = {
    ...chart,
    id: `c${state.nextId++}`,
    origin: inputWithGroup.format || 'osu',
    input: inputWithGroup,
    fileName: fileName || ''
  };
  state.charts.push(full);
  return full;
}

/**
 * Charts loaded from the same package (.osz/.qp/.zip) can be exported together
 * as one multi-difficulty mapset. FNF archives are grouped per song because a
 * single ZIP can contain charts for several songs.
 */
function batchKeyFor(chart) {
  const groupId = chart.input && chart.input.groupId ? chart.input.groupId : chart.id;
  if (chart.origin === 'fnf') return `${groupId}:fnf:${fnfSlug(chart.title || '')}`;
  return `${groupId}:${chart.origin}`;
}

function batchChartsFor(chart) {
  if (!chart) return [];
  const key = batchKeyFor(chart);
  return state.charts.filter(item => batchKeyFor(item) === key);
}

function isBatchActive(chart) {
  return Boolean(chart && state.exportAll && batchChartsFor(chart).length > 1);
}

function quaverTargetKeysFor(chart) {
  return chart.keyCount === 4 || chart.keyCount === 7 ? chart.keyCount : state.quaverKeys;
}

const DEFAULT_BUTTON_LABELS = {
  btnQp: ['Download .qp', 'chart + audio + background'],
  btnQua: ['Only .qua', 'chart file'],
  btnFnfZip: ['Download .zip package', 'chart + Inst + README'],
  btnFnfJson: ['Only chart .json', 'for Psych Engine'],
  btnOsz: ['Download .osz', 'beatmap + audio + background'],
  btnOsu: ['Only .osu', 'beatmap file']
};

function setButtonLabel(button, main, sub) {
  const mainEl = button.querySelector('.btn-main');
  const subEl = button.querySelector('.btn-sub');
  if (mainEl) mainEl.textContent = main;
  if (subEl) subEl.textContent = sub;
}

function updateBatchButtonLabels(count) {
  for (const key of Object.keys(DEFAULT_BUTTON_LABELS)) {
    const [main, sub] = DEFAULT_BUTTON_LABELS[key];
    setButtonLabel(els[key], main, sub);
  }
  if (!(state.exportAll && count > 1)) return;
  setButtonLabel(els.btnQp, `Download .qp (${count})`, `${count} difficulties + media`);
  setButtonLabel(els.btnQua, 'Selected only', '.qua of the current chart');
  setButtonLabel(els.btnFnfZip, `Download .zip (${count})`, `${count} charts + Inst + README`);
  setButtonLabel(els.btnFnfJson, 'Selected only', '.json of the current chart');
  setButtonLabel(els.btnOsz, `Download .osz (${count})`, `${count} beatmaps + media`);
  setButtonLabel(els.btnOsu, 'Selected only', '.osu of the current chart');
}

function updateBatchUI() {
  const chart = selectedChart();
  const count = chart ? batchChartsFor(chart).length : 0;
  const show = count > 1;
  const rows = [
    [els.quaverBatchRow, els.quaverAll, els.quaverBatchCount, els.quaverBatchHint,
      `Generates a single .qp with ${count} difficulties + audio + background.`,
      'Generates a single .qp with every difficulty in the package + audio + background.'],
    [els.fnfBatchRow, els.fnfAll, els.fnfBatchCount, els.fnfBatchHint,
      `Generates a single .zip with ${count} charts (one per difficulty) + Inst + README.`,
      'Generates a single .zip with every difficulty in the package + Inst + README.'],
    [els.osuBatchRow, els.osuAll, els.osuBatchCount, els.osuBatchHint,
      `Generates a single .osz with ${count} beatmaps (one per difficulty) + audio + background.`,
      'Generates a single .osz with every difficulty in the package + audio + background.']
  ];
  for (const [row, checkbox, countEl, hintEl, hintOn, hintOff] of rows) {
    row.hidden = !show;
    checkbox.checked = state.exportAll;
    countEl.textContent = show ? `(${count})` : '';
    hintEl.textContent = show ? hintOn : hintOff;
  }
  updateBatchButtonLabels(count);
}

function sourceFormatOf(chart) {
  return chart && chart.origin ? chart.origin : 'osu';
}

function defaultTargetFor(sourceFormat) {
  return TARGETS.find(target => target !== sourceFormat) || 'quaver';
}

function originLabelFor(chart) {
  const kind = chart.input ? chart.input.kind : '';
  if (chart.origin === 'mp3') {
    const label = chart.input && chart.input.sourceLabel === 'YouTube' ? 'YouTube' : 'MP3';
    return `${label} · automatic 4K draft`;
  }
  if (chart.origin === 'quaver') return kind === 'qp' ? 'Quaver · .qp package' : 'Quaver · .qua file';
  if (chart.origin === 'fnf') return kind === 'fnf-zip' ? 'FNF · .zip package' : 'FNF · .json chart';
  return kind === 'osz' ? 'osu!mania · .osz package' : 'osu!mania · .osu file';
}

function pooledAudioHandle(asset) {
  return { kind: 'pool', asset, key: asset.name.toLowerCase(), name: baseName(asset.name) };
}

/**
 * Resolve a media reference against the chart's archive (osz/qp/FNF zip)
 * first, then against loose files the user dropped. FNF charts that only
 * reference "Inst.ogg" also accept loose Inst.mp3/Inst.wav files.
 */
function resolveAssetRef(chart, ref, { forAudio = false } = {}) {
  const base = baseName(ref);
  if (!chart) return null;

  const unmatchedFnfInst = chart.origin === 'fnf'
    && /^inst\.(ogg|mp3|wav)$/i.test(base || '')
    && !/[\\/]/.test(String(ref || ''));

  if (base && !unmatchedFnfInst && chart.input && Array.isArray(chart.input.entries)) {
    const found = findZipEntry(chart.input.entries, ref, chart.input.baseDir || '');
    if (found) {
      return {
        kind: 'zip',
        entry: found.entry,
        key: found.lower,
        name: baseName(found.path)
      };
    }
  }

  if (base) {
    const pooled = state.assetPool.get(base.toLowerCase());
    if (pooled) return pooledAudioHandle(pooled);
  }

  if (forAudio && chart.origin === 'fnf') {
    for (const alt of ['Inst.ogg', 'Inst.mp3', 'Inst.wav']) {
      const pooled = state.assetPool.get(alt.toLowerCase());
      if (pooled) return pooledAudioHandle(pooled);
    }
  }
  return null;
}

async function materializeAsset(handle) {
  if (!handle) return null;
  if (handle.kind === 'pool') {
    return {
      name: baseName(handle.asset.name),
      bytes: handle.asset.bytes,
      size: handle.asset.bytes.byteLength,
      origin: 'pool'
    };
  }
  let promise = zipBytesCache.get(handle.entry);
  if (!promise) {
    promise = handle.entry.async('uint8array');
    zipBytesCache.set(handle.entry, promise);
  }
  const bytes = await promise;
  return { name: handle.name, bytes, size: bytes.byteLength, origin: 'osz' };
}

async function resolveAssetsForExport(chart, { withBackground = true } = {}) {
  const audioHandle = resolveAssetRef(chart, chart.audioFilename, { forAudio: true });
  const bgHandle = withBackground ? resolveAssetRef(chart, chart.backgroundFile) : null;

  let audio = null;
  let background = null;
  if (audioHandle) audio = await materializeAsset(audioHandle);
  if (bgHandle) {
    try { background = await materializeAsset(bgHandle); }
    catch (err) {
      console.warn('[Chartools] ignoring background:', err);
      background = null;
    }
  }
  return { audio, background };
}

// ============================================================
// Library
// ============================================================

function keyBadgeClass(keys) {
  if (keys === 4) return 'k4';
  if (keys === 7) return 'k7';
  return 'kx';
}

function renderLibrary() {
  els.chartCount.textContent = String(state.charts.length);
  els.clearBtn.hidden = state.charts.length === 0;
  const previousScroll = els.chartList.scrollTop;

  els.chartList.innerHTML = state.charts.map(chart => {
    const selected = chart.id === state.selectedId;
    return `
      <div class="chart-row ${selected ? 'is-selected' : ''}" role="listitem" tabindex="0" data-id="${chart.id}" aria-current="${selected ? 'true' : 'false'}">
        <span class="key-badge ${keyBadgeClass(chart.keyCount)}">${chart.keyCount}K</span>
        <span class="row-body">
          <strong title="${esc(chart.title)}">${esc(chart.title)}</strong>
          <small title="${esc(chart.version)} · ${esc(chart.creator)}">${esc(chart.version)} · ${esc(chart.creator)}</small>
        </span>
        <span class="row-meta">
          <span>${fmtDuration(chart.stats.duration)}</span>
          <small>${chart.stats.noteCount} notes</small>
        </span>
        <button class="row-x" type="button" data-remove="${chart.id}" aria-label="Remove ${esc(chart.title)}" title="Remove from library">×</button>
      </div>`;
  }).join('');
  els.chartList.scrollTop = previousScroll;

  updateAssetStatus();
}

function updateAssetStatus() {
  const assets = [...state.assetPool.values()];
  if (!assets.length) {
    els.assetStatus.textContent = 'No loose audio or images.';
    return;
  }
  const audio = assets.filter(a => a.kind === 'audio').map(a => a.name);
  const image = assets.filter(a => a.kind === 'image').map(a => a.name);
  const parts = [];
  if (audio.length) parts.push(`<strong>Loose audio:</strong> ${audio.map(esc).join(', ')}`);
  if (image.length) parts.push(`<strong>Loose images:</strong> ${image.map(esc).join(', ')}`);
  els.assetStatus.innerHTML = parts.join('<br>');
}

// ============================================================
// Selection & rendering the chart workspace
// ============================================================

function showEmpty() {
  state.selectedId = null;
  state.result = null;
  state.previewCache = null;
  state.audioToken++;
  if (state.audioUrl) {
    URL.revokeObjectURL(state.audioUrl);
    state.audioUrl = null;
  }
  els.resultCard.hidden = true;
  els.chartView.hidden = true;
  els.emptyState.hidden = false;
  renderLibrary();
}

function selectChart(id) {
  const chart = state.charts.find(item => item.id === id);
  if (!chart) return;

  state.selectedId = id;
  state.target = defaultTargetFor(sourceFormatOf(chart));
  state.quaverKeys = defaultQuaverKeys(chart.keyCount);
  state.previewCache = null;
  state.previewStart = Math.max(0, Math.floor(Math.max(0, chart.stats.firstTime - 400) / 500) * 500);
  state.result = null;
  els.resultCard.hidden = true;

  renderLibrary();
  renderSelected();
}

function songChips(chart) {
  const chips = [];
  const varied = Math.abs(chart.bpmMax - chart.bpmMin) > 0.05;
  const bpmText = varied
    ? `${fmtBpm(chart.bpmMin)}–${fmtBpm(chart.bpmMax)} BPM`
    : `${fmtBpm(chart.baseBpm || chart.bpmMin || 0)} BPM`;
  chips.push(`<span class="chip chip-bpm"><b>${esc(bpmText)}</b></span>`);
  chips.push(`<span class="chip"><b>${fmtDuration(chart.stats.duration)}</b></span>`);
  chips.push(`<span class="chip"><b>${chart.stats.noteCount}</b> notes</span>`);
  if (chart.stats.lnCount) chips.push(`<span class="chip chip-ln"><b>${chart.stats.lnCount}</b> LNs</span>`);
  if (chart.timingPoints.length > 1) chips.push(`<span class="chip">${chart.timingPoints.length} pts BPM</span>`);
  if (chart.svPoints.length) chips.push(`<span class="chip">${chart.svPoints.length} SV</span>`);
  if (chart.fnf && chart.fnf.mergedCollisions) {
    chips.push(`<span class="chip chip-ln">${chart.fnf.mergedCollisions} merged (duet → 4K)</span>`);
  }
  if (chart.origin === 'mp3' && chart.mp3) {
    const mp3Source = chart.input && chart.input.sourceLabel === 'YouTube' ? 'YouTube' : 'MP3';
    chips.push(`<span class="chip chip-mp3">${mp3Source} draft · <b>${esc(chart.mp3.densityLabel || chart.mp3.density)}</b></span>`);
  }
  chips.push(`<span class="chip">mapper <b>${esc(chart.creator)}</b></span>`);
  return chips.join('');
}

function renderSelected() {
  const chart = selectedChart();
  if (!chart) { showEmpty(); return; }

  els.emptyState.hidden = true;
  els.chartView.hidden = false;

  els.songKey.textContent = `${chart.keyCount}K`;
  els.songKey.dataset.keys = chart.keyCount === 4 ? '4' : chart.keyCount === 7 ? '7' : 'other';
  els.songOrigin.textContent = originLabelFor(chart);
  els.songOrigin.title = chart.fileName || '';
  els.songTitle.textContent = chart.title;
  els.songTitle.title = chart.title;
  els.songArtist.textContent = `${chart.artist} · ${chart.version}`;
  els.songChips.innerHTML = songChips(chart);

  fillFnfInputs(chart);
  fillOsuInputs(chart);
  renderQuaverMode();
  renderOsuMode();
  updateFnfAdaptHint();
  updateTargetUI();
  updateBatchUI();
  updatePreviewScrubber();
  refreshAssetsUI();
  updateAudioPreview();
}

function fillFnfInputs(chart) {
  const d = state.fnfDefaults;
  els.fnfSpeed.value = String(d.speed);
  els.fnfPlayer1.value = d.player1;
  els.fnfPlayer2.value = d.player2;
  els.fnfGf.value = d.gfVersion;
  els.fnfStage.value = d.stage;
  els.fnfVoices.checked = Boolean(d.needsVoices);
  els.fnfSongName.value = chart.title || 'song';
}

function fillOsuInputs(chart) {
  const fromQuaver = chart.origin === 'quaver';
  // Same default as qua3osu for Quaver -> osu!: Quaver times by waveform and
  // osu! by ear, which is commonly compensated with -23 ms.
  els.osuOffset.value = fromQuaver ? '-23' : '0';
  els.osuSvMode.value = 'bpm';
  els.osuOd.value = '8';
  els.osuHp.value = '8';
  els.osuCreator.value = '';
  els.osuSettingsHint.textContent = fromQuaver
    ? 'Default -23 ms for Quaver → osu! (as in qua3osu): Quaver times by waveform and osu! by ear. Adjust if your map is already calibrated.'
    : chart.origin === 'mp3'
      ? 'Default 0 ms for MP3 drafts. The detected offset is already in the timing point; adjust here only if the audio and notes seem shifted.'
      : 'Default 0 ms: FNF and osu! use the audio time. SV does not apply to FNF charts.';
}

function renderQuaverMode() {
  const chart = selectedChart();
  if (!chart) return;
  const keys = state.quaverKeys;
  const native = chart.keyCount === 4 || chart.keyCount === 7;

  if (native) {
    els.quaverModeRow.innerHTML = `<span class="mode-pill active"><b>Keys${keys}</b><small>${chart.keyCount}K original preserved</small></span>`;
    els.quaverModeHint.textContent = `The map already has ${chart.keyCount} keys — no notes are changed.`;
    return;
  }

  els.quaverModeRow.innerHTML = [4, 7].map(k => `
    <button class="mode-btn ${k === keys ? 'active' : ''}" type="button" data-quaver-keys="${k}" aria-pressed="${k === keys}">
      <b>Keys${k}</b><small>${k === 4 ? '4 columns' : '7 columns'}</small>
    </button>`).join('');

  const adapted = adaptLanes(chart.notes, chart.keyCount, keys);
  els.quaverModeHint.textContent =
    `${chart.keyCount}K → ${keys}K: centered proportional mapping. ` +
    (adapted.collisions
      ? `${adapted.collisions} note${adapted.collisions > 1 ? 's' : ''} merged due to lane/time collision.`
      : 'No note collisions.');
}

function renderOsuMode() {
  const chart = selectedChart();
  if (!chart) return;
  els.osuModeRow.innerHTML = `<span class="mode-pill active"><b>Keys${chart.keyCount}</b><small>${chart.keyCount} column${chart.keyCount > 1 ? 's' : ''}</small></span>`;
  if (chart.origin === 'mp3') {
    els.osuModeHint.textContent = '4K draft generated from audio; keeps 4 columns, no adaptation.';
  } else if (chart.origin === 'fnf') {
    const merged = chart.fnf && chart.fnf.mergedCollisions ? chart.fnf.mergedCollisions : 0;
    els.osuModeHint.textContent = 'FNF has 4 columns per side; both sides were already combined into 4K on import.' +
      (merged ? ` ${merged} note${merged > 1 ? 's' : ''} from the duet were merged.` : '');
  } else if (chart.origin === 'quaver') {
    els.osuModeHint.textContent = `The chart keeps Keys${chart.keyCount}, with no column adaptation.`;
  } else {
    els.osuModeHint.textContent = 'Keeps the chart\'s current columns.';
  }
}

function updateFnfAdaptHint() {
  const chart = selectedChart();
  if (!chart) return;
  if (chart.keyCount === 4) {
    els.fnfAdaptHint.className = 'info-box ok';
    els.fnfAdaptHint.innerHTML = '<strong>4K → 4K.</strong> No adaptation: the four columns become the player\'s four arrows.';
    return;
  }
  const adapted = adaptLanes(chart.notes, chart.keyCount, 4);
  els.fnfAdaptHint.className = 'info-box warn';
  els.fnfAdaptHint.innerHTML =
    `<strong>${chart.keyCount}K → 4K.</strong> FNF has 4 columns per side, so columns are mapped proportionally` +
    (adapted.collisions ? ` · <strong>${adapted.collisions} note${adapted.collisions > 1 ? 's' : ''} merged</strong>.` : ' · no collisions.');
}

function targetElements(target) {
  if (target === 'quaver') return { tab: els.tabQuaver, pane: els.paneQuaver };
  if (target === 'fnf') return { tab: els.tabFnf, pane: els.paneFnf };
  return { tab: els.tabOsu, pane: els.paneOsu };
}

function updateTargetUI() {
  const chart = selectedChart();
  const sourceFormat = chart ? sourceFormatOf(chart) : null;

  for (const target of TARGETS) {
    const { tab, pane } = targetElements(target);
    const isActive = state.target === target;
    const isSource = target === sourceFormat;
    tab.classList.toggle('active', isActive);
    tab.classList.toggle('is-source', isSource);
    tab.setAttribute('aria-selected', String(isActive));
    tab.disabled = isSource;
    tab.title = isSource ? `Source format (${SOURCE_LABELS[target]}) — choose another destination` : '';
    pane.hidden = !isActive;
  }
  els.previewTarget.dataset.target = state.target;
}

function setTarget(target) {
  if (!TARGETS.includes(target)) return;
  const chart = selectedChart();
  if (chart && target === sourceFormatOf(chart)) return; // origin tab is disabled
  if (state.target === target) return;
  state.target = target;
  clearResult();
  updateTargetUI();
  updatePreviewScrubber();
}

// ============================================================
// Asset status & audio player
// ============================================================

function refreshAssetsUI() {
  const chart = selectedChart();
  if (!chart) return;

  const audioHandle = resolveAssetRef(chart, chart.audioFilename, { forAudio: true });
  const bgHandle = resolveAssetRef(chart, chart.backgroundFile);

  const audioTxt = audioHandle
    ? `<strong>Audio:</strong> <code>${esc(audioHandle.name)}</code>`
    : `<strong>No audio.</strong> ${chart.audioFilename ? `Expected: <code>${esc(baseName(chart.audioFilename))}</code>.` : 'No audio referenced in the chart.'}`;
  const bgTxt = bgHandle ? ` · <strong>Background:</strong> <code>${esc(bgHandle.name)}</code>` : '';

  if (audioHandle) {
    els.quaverAssetHint.className = 'info-box ok';
    els.quaverAssetHint.innerHTML = `${audioTxt}${bgTxt}. The <code>.qp</code> includes ${bgHandle ? 'chart + audio + background' : 'chart + audio'}.`;
  } else {
    els.quaverAssetHint.className = 'info-box warn';
    els.quaverAssetHint.innerHTML = `${audioTxt} Drop the audio to enable <code>.qp</code>; the standalone <code>.qua</code> is still available.`;
  }

  if (audioHandle) {
    els.osuAssetHint.className = 'info-box ok';
    els.osuAssetHint.innerHTML = `${audioTxt}${bgTxt}. The <code>.osz</code> includes ${bgHandle ? 'beatmap + audio + background' : 'beatmap + audio'}.`;
  } else {
    els.osuAssetHint.className = 'info-box warn';
    els.osuAssetHint.innerHTML = `${audioTxt} Drop the audio to enable <code>.osz</code>; the standalone <code>.osu</code> is still available.`;
  }

  if (audioHandle) {
    const ext = extOf(audioHandle.name, '');
    if (ext === '.ogg') {
      els.fnfAssetHint.className = 'info-box ok';
      els.fnfAssetHint.innerHTML = `${audioTxt} will be included as <code>Inst.ogg</code> in <code>songs/&lt;slug&gt;/</code>.`;
    } else {
      els.fnfAssetHint.className = 'info-box warn';
      els.fnfAssetHint.innerHTML = `${audioTxt} will be included as <code>Inst${esc(ext || '.ogg')}</code>. On Psych desktop the audio must be Ogg Vorbis — convert it with ffmpeg or use an <code>.osz</code> with <code>.ogg</code>.`;
    }
  } else {
    els.fnfAssetHint.className = 'info-box subtle';
    els.fnfAssetHint.innerHTML = '<strong>No audio:</strong> the <code>.zip</code> will only have chart + README. You can add it later at <code>songs/&lt;slug&gt;/Inst.ogg</code>.';
  }

  els.btnQp.disabled = state.busy || !audioHandle;
  els.btnQp.title = !audioHandle ? 'Add audio to package the .qp' : '';
  els.btnQua.disabled = state.busy;
  els.btnSendQuaver.disabled = state.busy || !audioHandle;
  els.btnSendQuaver.title = !audioHandle ? 'Add audio to test in Quaver Web' : '';
  els.btnFnfZip.disabled = state.busy;
  els.btnFnfJson.disabled = state.busy;
  els.btnOsz.disabled = state.busy || !audioHandle;
  els.btnOsz.title = !audioHandle ? 'Add audio to package the .osz' : '';
  els.btnOsu.disabled = state.busy;
}

async function updateAudioPreview() {
  const chart = selectedChart();
  const token = ++state.audioToken;

  if (state.audioUrl) {
    URL.revokeObjectURL(state.audioUrl);
    state.audioUrl = null;
  }
  if (!chart) return;

  const handle = resolveAssetRef(chart, chart.audioFilename, { forAudio: true });
  if (!handle) {
    els.audioSlot.innerHTML = `<div class="audio-missing"><strong>Audio not found</strong><small>${
      chart.audioFilename ? `Expected: ${esc(baseName(chart.audioFilename))}` : 'No audio referenced in the chart'
    }</small></div>`;
    return;
  }

  els.audioSlot.innerHTML = '<div class="audio-loading">Loading audio…</div>';
  try {
    const asset = await materializeAsset(handle);
    if (token !== state.audioToken) return;
    const mime = AUDIO_MIME[extOf(asset.name, '')] || 'application/octet-stream';
    const url = URL.createObjectURL(new Blob([asset.bytes], { type: mime }));
    state.audioUrl = url;
    els.audioSlot.innerHTML =
      `<audio class="audio-player" controls preload="metadata" src="${url}"></audio>` +
      `<small class="audio-file" title="${esc(asset.name)}">${esc(asset.name)} · ${formatBytes(asset.size)}</small>`;
  } catch (err) {
    if (token !== state.audioToken) return;
    console.warn('[Chartools] audio:', err);
    els.audioSlot.innerHTML = `<div class="audio-missing"><strong>Failed to read audio</strong><small>${esc(friendlyError(err))}</small></div>`;
  }
}

// ============================================================
// MP3 / YouTube -> draft chart set (local analysis + Worker pattern API)
// ============================================================

const DRAFT_DENSITIES = ['beginner', 'easy', 'normal', 'hard', 'expert'];
const DRAFT_LABELS = { beginner: 'Beginner', easy: 'Easy', normal: 'Normal', hard: 'Dense', expert: 'Insane' };

function setMp3Progress(fraction, label) {
  const pct = Math.round(clamp(fraction, 0, 1) * 100);
  els.mp3Progress.hidden = false;
  els.mp3ProgressBar.style.width = `${pct}%`;
  if (label) {
    els.mp3Status.hidden = false;
    els.mp3Status.dataset.kind = 'busy';
    els.mp3Status.textContent = `${label} ${Math.min(99, pct)}%`;
  }
}

function setMp3Status(text, kind = '') {
  els.mp3Status.hidden = !text;
  els.mp3Status.textContent = text || '';
  els.mp3Status.dataset.kind = kind;
}

function syncMp3Controls() {
  els.mp3Box.classList.toggle('is-busy', state.mp3Busy);
  els.mp3Drop.classList.toggle('is-busy', state.mp3Busy);
  els.mp3RegenBtn.hidden = !state.mp3Session;
  els.mp3RegenBtn.disabled = state.mp3Busy || !state.mp3Session;
  els.mp3Density.disabled = state.mp3Busy;
  els.ytUrl.disabled = state.mp3Busy;
  els.ytBtn.disabled = state.mp3Busy;
  els.ytCookies.disabled = state.mp3Busy;
}

function resetMp3Panel() {
  state.mp3Session = null;
  state.mp3Busy = false;
  setMp3Status('', '');
  els.mp3Progress.hidden = true;
  els.mp3ProgressBar.style.width = '0%';
  syncMp3Controls();
}

function mp3DraftStatus(meta) {
  return `${meta.densityLabel} · ${meta.bpm} BPM · ${meta.noteCount} notes · offset ${meta.offsetMs} ms`;
}

function mp3InputMeta(meta, fileName, groupId, audioName) {
  return {
    kind: 'mp3',
    format: 'mp3',
    fileName,
    groupId,
    audioName,
    sourceLabel: meta.sourceLabel,
    creator: meta.creator,
    sourceText: meta.sourceText
  };
}

/** Pick a free asset-pool name ("Song - cover.jpg", "Song - cover (2).jpg"…). */
function uniqueAssetName(desired) {
  const match = desired.match(/\.[A-Za-z0-9]+$/);
  const ext = match ? match[0] : '';
  const stem = ext ? desired.slice(0, -ext.length) : desired;
  let name = desired;
  let n = 2;
  while (state.assetPool.has(name.toLowerCase())) {
    name = `${stem} (${n})${ext}`;
    n++;
  }
  return name;
}

/**
 * Decode + analyze an audio File locally, ask the Worker for a full 5-profile
 * draft set in one request, attach the audio/cover and add every draft to the
 * library.
 */
async function handleMp3File(file, meta = {}) {
  if (!file) return;
  if (state.mp3Busy) {
    toast('Already analyzing audio; please wait for it to finish.', 'info', 2600);
    return;
  }
  const lower = file.name.toLowerCase();
  const isAudio = /\.(mp3|ogg|wav|m4a|flac|aac)$/.test(lower) || /^audio\//.test(file.type || '');
  if (!isAudio) {
    toast('Drop an audio file (MP3, OGG, WAV…) into the MP3 box.', 'error', 4500);
    return;
  }

  const sourceLabel = meta.sourceLabel === 'YouTube' ? 'YouTube' : 'MP3';
  const creator = meta.creator || (sourceLabel === 'YouTube' ? 'Chartools YouTube' : 'Chartools MP3');
  const sourceText = sourceLabel === 'YouTube' ? 'Generated from YouTube' : 'Generated from MP3';

  state.mp3Busy = true;
  syncMp3Controls();
  setMp3Status('', '');
  setMp3Progress(0.01, 'Reading audio…');

  try {
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new Error('Could not read the audio file.');
    }

    const analysis = await analyzeAudioFile(file, {
      onProgress: (fraction, label) => setMp3Progress(fraction, label)
    });
    setMp3Progress(0.9, 'Drawing 5 drafts…');

    const title = meta.title || titleFromAudioFileName(file.name);
    const artist = meta.artist || 'Unknown';
    const audioName = baseName(file.name) || 'audio.mp3';

    // Cover art becomes the draft background: the YouTube thumbnail passed in
    // `meta.cover`, or the ID3 APIC image embedded in an MP3.
    let cover = null;
    if (meta.cover && meta.cover.bytes && meta.cover.bytes.byteLength) {
      const sniffed = sniffImageType(meta.cover.bytes) || {};
      cover = {
        bytes: meta.cover.bytes,
        ext: meta.cover.ext || sniffed.ext || 'jpg',
        mime: meta.cover.mime || sniffed.mime || 'image/jpeg'
      };
    } else if (sourceLabel === 'MP3') {
      cover = extractEmbeddedCover(bytes);
    }
    let coverName = '';
    if (cover) {
      const kindWord = meta.coverKind === 'thumb' || sourceLabel === 'YouTube' ? 'thumb' : 'cover';
      const desired = `${safeFileName(`${title} - ${kindWord}`, 'cover')}.${cover.ext || 'jpg'}`;
      coverName = uniqueAssetName(desired);
      state.assetPool.set(coverName.toLowerCase(), {
        name: coverName,
        bytes: cover.bytes,
        size: cover.bytes.byteLength,
        kind: 'image'
      });
    }

    const payload = buildDraftPayload({
      analysis,
      title,
      artist,
      audioFile: audioName,
      densities: DRAFT_DENSITIES,
      creator,
      source: sourceText
    });
    const response = await requestChartDraft(payload);
    const entries = Array.isArray(response.charts)
      ? response.charts
      : (response.chart ? [{ chart: response.chart, meta: response.meta }] : []);
    if (!entries.length) throw new Error('The API did not return any drafts.');

    const groupId = newGroupId();
    const sessionMeta = { sourceLabel, creator, sourceText };
    // Keep the audio bytes local so preview and every export can use them.
    state.assetPool.set(audioName.toLowerCase(), { name: audioName, bytes, size: bytes.byteLength, kind: 'audio' });
    state.mp3Session = { analysis, title, artist, audioName, groupId, coverName, ...sessionMeta };

    let selectedId = null;
    let lastId = null;
    let totalNotes = 0;
    const labels = [];
    for (const entry of entries) {
      if (!entry || !entry.chart) continue;
      totalNotes += entry.meta.noteCount;
      labels.push(entry.meta.densityLabel);
      if (coverName) entry.chart.backgroundFile = coverName;
      const full = addChart(entry.chart, mp3InputMeta(sessionMeta, file.name, groupId, audioName), file.name);
      lastId = full.id;
      if (entry.meta.density === 'normal') selectedId = full.id;
    }
    if (!selectedId) selectedId = lastId;

    state.mp3Busy = false;
    els.mp3Progress.hidden = true;
    const firstMeta = entries[0].meta;
    setMp3Status(`${entries.length} drafts (${labels.join(', ')}) · ${firstMeta.bpm} BPM · offset ${firstMeta.offsetMs} ms · ${totalNotes} notes total`, 'ok');
    syncMp3Controls();
    if (selectedId) selectChart(selectedId);
    toast(`${entries.length} difficulties generated (${labels.join(', ')}) · ${firstMeta.bpm} BPM. Check "Export all" to take all 5 together.`, 'success', 5600);
  } catch (err) {
    state.mp3Busy = false;
    els.mp3Progress.hidden = true;
    setMp3Status(`Failure: ${friendlyError(err)}`, 'error');
    syncMp3Controls();
    toast(`${sourceLabel}: ${friendlyError(err)}`, 'error', 7500);
  }
}

/** Add one extra draft for a specific density, reusing the cached analysis. */
async function regenerateMp3Draft() {
  if (state.mp3Busy) return;
  const session = state.mp3Session;
  if (!session) {
    toast('Upload an MP3 or YouTube link first.', 'info', 2600);
    return;
  }

  state.mp3Busy = true;
  syncMp3Controls();
  setMp3Progress(0.55, 'Generating extra draft…');

  try {
    const density = els.mp3Density.value;
    const payload = buildDraftPayload({
      analysis: session.analysis,
      title: session.title,
      artist: session.artist,
      audioFile: session.audioName,
      density,
      creator: session.creator,
      source: session.sourceText
    });
    const response = await requestChartDraft(payload);
    if (session.coverName) response.chart.backgroundFile = session.coverName;
    const full = addChart(response.chart, mp3InputMeta(session, session.audioName, session.groupId, session.audioName), session.audioName);

    state.mp3Busy = false;
    els.mp3Progress.hidden = true;
    setMp3Status(`${mp3DraftStatus(response.meta)} · extra`, 'ok');
    syncMp3Controls();
    selectChart(full.id);
    toast(`Draft ${DRAFT_LABELS[density] || response.meta.densityLabel} added: ${response.meta.noteCount} notes.`, 'success', 4600);
  } catch (err) {
    state.mp3Busy = false;
    els.mp3Progress.hidden = true;
    setMp3Status(`Failure: ${friendlyError(err)}`, 'error');
    syncMp3Controls();
    toast(`MP3: ${friendlyError(err)}`, 'error', 6500);
  }
}

/**
 * YouTube link -> audio bytes -> decode -> OGG encode (so Quaver/osu!/FNF all
 * get a compatible audio file) -> same draft pipeline as a local MP3.
 *
 * Preferred source: the browser-side yt-dlp downloader (yt-downloader) embedded
 * in a hidden iframe. It receives the link, runs yt-dlp on Pyodide in the
 * user's browser and transfers the MP3 bytes (plus title/artist and cover art)
 * back here, so nothing has to be downloaded by hand. If that page cannot be
 * loaded at all, the built-in Worker YouTube API is tried as a fallback.
 */
async function handleYouTubeUrl(rawUrl) {
  const url = String(rawUrl ?? '').trim();
  if (!url) {
    toast('Paste a YouTube link first.', 'info', 2800);
    return;
  }
  if (state.mp3Busy) {
    toast('Already processing audio; please wait for it to finish.', 'info', 2600);
    return;
  }

  state.mp3Busy = true;
  syncMp3Controls();
  setMp3Status('', '');
  setMp3Progress(0.01, 'Resolving YouTube…');

  try {
    let audioBytes;
    let title;
    let artist;
    let cover = null;

    try {
      const yt = await fetchYouTubeViaDownloader(url, {
        cookies: state.ytCookiesText || undefined,
        onProgress: (fraction, label) => {
          if (fraction !== null) setMp3Progress(fraction, label);
        }
      });
      audioBytes = yt.audio;
      title = yt.title;
      artist = yt.artist;
      cover = yt.cover;
    } catch (bridgeErr) {
      if (!(bridgeErr && bridgeErr.bridgeUnavailable)) throw bridgeErr;

      console.warn('[Chartools] yt-downloader embed unavailable, using the built-in YouTube API:', bridgeErr);
      const info = await resolveYouTube(url);
      // Thumbnail -> draft background (optional: a failure never blocks audio).
      try {
        const thumbUrl = info.thumbnailProxyUrl || `/api/youtube/thumbnail?id=${encodeURIComponent(info.videoId || '')}`;
        const thumbBytes = await fetchImageBytes(thumbUrl);
        const thumbType = sniffImageType(thumbBytes);
        if (thumbType) cover = { bytes: thumbBytes, ext: thumbType.ext, mime: thumbType.mime };
      } catch (err) {
        console.warn('[Chartools] YouTube thumbnail unavailable:', err);
      }
      setMp3Progress(0.08, 'Downloading audio from YouTube…');
      audioBytes = await fetchAudioBytes(info.audio.proxyUrl, fraction => {
        setMp3Progress(0.08 + fraction * 0.28, 'Downloading audio from YouTube…');
      });
      title = info.title;
      artist = info.author || 'Unknown';
    }

    setMp3Progress(0.38, 'Decoding audio…');
    const decoded = await decodeAudioForEncoding(audioBytes);

    setMp3Progress(0.44, 'Converting to OGG…');
    const ogg = await encodeOggFromChannels(decoded.left, decoded.right, decoded.sampleRate, fraction => {
      setMp3Progress(0.44 + fraction * 0.36, 'Converting to OGG…');
    });

    const fileName = `${safeFileName(title || 'youtube-audio', 'youtube-audio')}.ogg`;
    const oggFile = new File([ogg], fileName, { type: 'audio/ogg' });
    state.mp3Busy = false;
    await handleMp3File(oggFile, {
      title,
      artist: artist || 'Unknown',
      sourceLabel: 'YouTube',
      creator: 'Chartools YouTube',
      cover,
      coverKind: 'thumb'
    });
  } catch (err) {
    state.mp3Busy = false;
    els.mp3Progress.hidden = true;
    setMp3Status(`Failure: ${friendlyError(err)}`, 'error');
    syncMp3Controls();
    toast(`YouTube: ${friendlyError(err)}`, 'error', 8000);
  }
}

// ============================================================
// Note preview (canvas)
// ============================================================

function getPreviewModel() {
  const chart = selectedChart();
  if (!chart) return null;

  let lanes;
  let label;
  if (state.target === 'fnf') {
    lanes = 4;
    label = 'FNF · 4K (player)';
  } else if (state.target === 'osu') {
    lanes = clamp(chart.keyCount, 1, 18);
    label = `osu!mania · ${lanes}K`;
  } else {
    lanes = state.quaverKeys === 7 ? 7 : 4;
    label = lanes === 7 ? 'Quaver · Keys7' : 'Quaver · Keys4';
  }

  const key = `${chart.id}:${lanes}:${chart.notes.length}`;
  if (!state.previewCache || state.previewCache.key !== key) {
    const adapted = adaptLanes(chart.notes, chart.keyCount, lanes);
    let maxSpan = 0;
    for (const note of adapted.notes) maxSpan = Math.max(maxSpan, note.end - note.start);
    state.previewCache = { key, lanes, notes: adapted.notes, maxSpan };
  }
  return { ...state.previewCache, label };
}

function updatePreviewScrubber() {
  const chart = selectedChart();
  const model = getPreviewModel();
  if (!chart || !model) return;

  els.previewTarget.textContent = model.label;
  els.previewTarget.dataset.target = state.target;

  const max = Math.max(0, Math.floor((chart.stats.lastTime - PREVIEW_WINDOW_MS) / 100) * 100);
  state.previewStart = clamp(state.previewStart, 0, max);
  els.scrubber.max = String(max);
  els.scrubber.value = String(state.previewStart);
  updatePreviewLabels();
  schedulePreview();
}

function updatePreviewLabels() {
  const chart = selectedChart();
  if (!chart) return;
  els.scrubStart.textContent = fmtDuration(state.previewStart);
  els.scrubEnd.textContent = fmtDuration(Math.min(state.previewStart + PREVIEW_WINDOW_MS, chart.stats.lastTime));
}

function schedulePreview() {
  if (state.previewRaf) return;
  state.previewRaf = window.requestAnimationFrame(() => {
    state.previewRaf = 0;
    renderPreview();
  });
}

function hexToRgba(hex, alpha) {
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function roundRectPath(ctx, x, y, w, h, r) {
  if (w <= 0 || h <= 0) return;
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function lowerBound(notes, targetStart) {
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid].start < targetStart) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function renderPreview() {
  const chart = selectedChart();
  if (!chart || els.chartView.hidden) return;
  const model = getPreviewModel();
  if (!model) return;

  const canvas = els.previewCanvas;
  const wrap = els.canvasWrap;
  const cssW = Math.max(220, Math.floor(wrap.clientWidth || 420));
  const cssH = Math.max(200, Math.floor(wrap.clientHeight || 270));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const isFnf = state.target === 'fnf';
  const isOsu = state.target === 'osu';
  const glowRGB = isFnf ? '183,224,40' : isOsu ? '238,90,50' : '31,194,180';

  const bg = ctx.createLinearGradient(0, 0, 0, cssH);
  bg.addColorStop(0, '#14110e');
  bg.addColorStop(1, '#1d1914');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, cssW, cssH);

  const glow = ctx.createRadialGradient(cssW / 2, 0, 8, cssW / 2, 0, cssH * 0.9);
  glow.addColorStop(0, `rgba(${glowRGB},0.105)`);
  glow.addColorStop(1, `rgba(${glowRGB},0)`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, cssW, cssH);

  const lanes = model.lanes;
  const padX = Math.max(12, Math.min(26, cssW * 0.035));
  const fieldW = cssW - padX * 2;
  const laneW = fieldW / lanes;
  const topY = 16;
  const hitY = cssH - 44;
  const travel = hitY - topY;

  for (let i = 0; i < lanes; i++) {
    if (i % 2 === 0) {
      ctx.fillStyle = 'rgba(255,248,236,0.017)';
      ctx.fillRect(padX + i * laneW, 0, laneW, cssH);
    }
    if (i > 0) {
      ctx.fillStyle = 'rgba(255,248,236,0.055)';
      ctx.fillRect(padX + i * laneW - 0.5, 0, 1, cssH);
    }
  }

  const zone = ctx.createLinearGradient(0, hitY, 0, cssH);
  zone.addColorStop(0, 'rgba(255,248,236,0.038)');
  zone.addColorStop(1, 'rgba(255,248,236,0.006)');
  ctx.fillStyle = zone;
  ctx.fillRect(padX, hitY, fieldW, cssH - hitY);

  ctx.strokeStyle = `rgba(${glowRGB},0.26)`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padX, hitY + 0.5);
  ctx.lineTo(padX + fieldW, hitY + 0.5);
  ctx.stroke();

  // Receptors
  for (let i = 0; i < lanes; i++) {
    const cx = padX + (i + 0.5) * laneW;
    const rw = Math.min(laneW * 0.62, 46);
    const rh = 12;
    const color = LANE_COLORS[i % LANE_COLORS.length];
    roundRectPath(ctx, cx - rw / 2, hitY + 13, rw, rh, 6);
    ctx.fillStyle = hexToRgba(color, 0.11);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = hexToRgba(color, 0.82);
    ctx.stroke();
  }

  const winStart = state.previewStart;
  const winEnd = winStart + PREVIEW_WINDOW_MS;
  const yFor = t => hitY - ((t - winStart) / PREVIEW_WINDOW_MS) * travel;

  const startIndex = Math.max(0, lowerBound(model.notes, winStart - model.maxSpan));
  let drawn = 0;
  const heads = [];

  for (let i = startIndex; i < model.notes.length; i++) {
    const note = model.notes[i];
    if (note.start > winEnd) break;
    if (note.end < winStart) continue;

    const laneColor = LANE_COLORS[note.lane % LANE_COLORS.length];
    const cx = padX + (note.lane + 0.5) * laneW;
    const noteW = Math.min(laneW * 0.62, 46);

    if (note.end > note.start) {
      const headY = yFor(note.start);
      const tailY = yFor(note.end);
      const bodyTop = Math.max(topY - 14, Math.min(tailY, headY));
      const bodyBottom = Math.max(topY - 14, Math.min(headY, hitY));
      if (bodyBottom > bodyTop) {
        const bodyW = Math.max(8, noteW * 0.42);
        const g = ctx.createLinearGradient(0, bodyTop, 0, bodyBottom);
        g.addColorStop(0, hexToRgba(laneColor, 0.22));
        g.addColorStop(1, hexToRgba(laneColor, 0.86));
        roundRectPath(ctx, cx - bodyW / 2, bodyTop, bodyW, bodyBottom - bodyTop, bodyW / 2 + 2);
        ctx.fillStyle = g;
        ctx.fill();
        ctx.fillStyle = hexToRgba(laneColor, 0.32);
        ctx.fillRect(cx - bodyW / 2 + 2.5, bodyTop, 1.5, Math.max(0, bodyBottom - bodyTop));
      }
      if (tailY >= topY && tailY <= hitY) {
        const capH = 8;
        roundRectPath(ctx, cx - noteW * 0.32, tailY - capH, noteW * 0.64, capH, 4);
        ctx.fillStyle = hexToRgba(laneColor, 0.9);
        ctx.fill();
      }
      drawn++;
    }

    if (note.start >= winStart && note.start <= winEnd) {
      heads.push({ y: yFor(note.start), cx, noteW, laneColor });
      drawn++;
    }
  }

  for (const head of heads) {
    if (head.y < topY - 12 || head.y > hitY + 1) continue;
    const h = 11;
    ctx.save();
    ctx.shadowColor = hexToRgba(head.laneColor, 0.55);
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 2;
    roundRectPath(ctx, head.cx - head.noteW / 2, head.y - h / 2, head.noteW, h, 5.5);
    ctx.fillStyle = head.laneColor;
    ctx.fill();
    ctx.restore();
    roundRectPath(ctx, head.cx - head.noteW / 2 + 4, head.y - h / 2 + 2, head.noteW - 8, 1.6, 1);
    ctx.fillStyle = 'rgba(255,248,236,0.38)';
    ctx.fill();
  }

  const fade = ctx.createLinearGradient(0, 0, 0, 36);
  fade.addColorStop(0, 'rgba(20,17,14,0.96)');
  fade.addColorStop(1, 'rgba(20,17,14,0)');
  ctx.fillStyle = fade;
  ctx.fillRect(padX, 0, fieldW, 36);

  if (drawn === 0) {
    ctx.fillStyle = 'rgba(255,248,236,0.33)';
    ctx.font = '600 13px Inter, "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('No notes in this window', cssW / 2, hitY - travel * 0.45);
  }

  ctx.font = '700 10px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = 'rgba(255,248,236,0.36)';
  ctx.fillText(`+${(PREVIEW_WINDOW_MS / 1000).toFixed(0)}s`, padX + 7, 9);
  if (isFnf) {
    ctx.textAlign = 'right';
    ctx.fillText('PLAYER SIDE', padX + fieldW - 7, 9);
  } else if (isOsu) {
    ctx.textAlign = 'right';
    ctx.fillText(`OSU!MANIA ${model.lanes}K`, padX + fieldW - 7, 9);
  }
}

// ============================================================
// Result card & download
// ============================================================

function clearResult() {
  state.result = null;
  els.resultCard.hidden = true;
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 45000);
}

function showResult({ blob, name, meta }) {
  state.result = { blob, name };
  els.resultName.textContent = name;
  els.resultName.title = name;
  els.resultMeta.textContent = `${meta} · ${formatBytes(blob.size)}`;
  els.resultCard.hidden = false;
}

async function withBusy(button, task) {
  if (state.busy) return;
  state.busy = true;
  button.classList.add('is-busy');
  refreshAssetsUI();
  try {
    await task();
  } catch (err) {
    console.error('[Chartools]', err);
    toast(`Could not convert: ${friendlyError(err)}`, 'error', 6500);
  } finally {
    state.busy = false;
    button.classList.remove('is-busy');
    refreshAssetsUI();
  }
}

// ============================================================
// Exports
// ============================================================

async function buildQuaverQpPackage(chart) {
  if (!JSZipLib) throw new Error('JSZip was not loaded — reload the page.');
  const includeScrollVelocity = els.quaverSv.checked;
  const batch = isBatchActive(chart);
  const charts = batch ? batchChartsFor(chart) : [chart];

  const assets = await resolveAssetsForExport(chart, { withBackground: true });
  if (!assets.audio) {
    throw new Error(`Audio "${baseName(chart.audioFilename) || '?'}" not found. Drop the audio file.`);
  }

  // One .qua per chart, unique file names inside the .qp.
  const usedNames = new Set();
  const planned = charts.map(item => {
    const base = safeFileName(item.version || 'chart', 'chart');
    let quaName = `${base}.qua`;
    let n = 2;
    while (usedNames.has(quaName.toLowerCase())) quaName = `${base} (${n++}).qua`;
    usedNames.add(quaName.toLowerCase());
    return { chart: item, quaName };
  });

  const media = planQuaverMediaBatch({
    quaNames: planned.map(item => item.quaName),
    audio: assets.audio,
    background: assets.background
  });

  const files = planned.map(item => {
    const built = buildQuaverQua(item.chart, {
      targetKeys: quaverTargetKeysFor(item.chart),
      audioFile: media.audio.name,
      backgroundFile: media.background ? media.background.name : '',
      includeScrollVelocity
    });
    return { name: item.quaName, text: built.text, built };
  });

  const zip = createQuaverQp(JSZipLib, {
    quaFiles: files.map(file => ({ name: file.name, text: file.text })),
    audio: media.audio,
    background: media.background
  });
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const name = batch
    ? `${safeFileName(`${chart.title} (${charts.length} difficulties)`, 'mapset')}.qp`
    : `${safeFileName(`${chart.title} (${chart.version || 'chart'})`, 'mapset')}.qp`;

  const builds = files.map(file => file.built);
  const totalNotes = builds.reduce((sum, b) => sum + b.noteCount, 0);
  const collisions = builds.reduce((sum, b) => sum + b.collisionCount, 0);
  const svTotal = builds.reduce((sum, b) => sum + b.svCount, 0);
  const modes = [...new Set(builds.map(b => b.mode))];
  const bits = batch
    ? [`Quaver ${modes.join('/')}`, `${charts.length} difficulties`, `${totalNotes} notes`]
    : [`Quaver ${builds[0].mode}`, `${totalNotes} notes`];
  if (collisions) bits.push(`${collisions} merged`);
  if (svTotal) bits.push(`${svTotal} SV`);
  bits.push(`${media.audio.name}${media.background ? ' + background' : ''}`);

  return { blob, name, meta: bits.join(' · '), batch, chartsCount: charts.length };
}

function exportQuaver(mode) {
  const chart = selectedChart();
  if (!chart || state.busy) return;
  const button = mode === 'qp' ? els.btnQp : els.btnQua;

  withBusy(button, async () => {
    if (mode === 'qua') {
      const built = buildQuaverQua(chart, {
        targetKeys: quaverTargetKeysFor(chart),
        audioFile: baseName(chart.audioFilename) || 'audio.ogg',
        backgroundFile: baseName(chart.backgroundFile) || '',
        includeScrollVelocity: els.quaverSv.checked
      });

      const blob = new Blob([built.text], { type: 'text/yaml;charset=utf-8' });
      const name = `${safeFileName(`${chart.title} - ${chart.version || 'chart'}`, 'chart')}.qua`;
      triggerDownload(blob, name);
      showResult({
        blob,
        name,
        meta: `Quaver ${built.mode} · ${built.noteCount} notes${built.collisionCount ? ` · ${built.collisionCount} merged` : ''}${built.svCount ? ` · ${built.svCount} SV` : ''} · standalone chart`
      });
      toast('Chart .qua generated. Keep the original audio next to it to play it in Quaver.', 'success', 5200);
      return;
    }

    const pkg = await buildQuaverQpPackage(chart);
    triggerDownload(pkg.blob, pkg.name);
    showResult({ blob: pkg.blob, name: pkg.name, meta: pkg.meta });
    toast(
      pkg.batch ? `Package .qp with ${pkg.chartsCount} difficulties generated.` : 'Package .qp generated successfully.',
      'success',
      pkg.batch ? 5200 : 4600
    );
  });
}

// ---------- hand-off to Quaver Web (postMessage, no download) ----------

function quaverWebUrl() {
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    return 'http://localhost:5173/';
  }
  return 'https://quaver.lunai.monster/';
}

function sendQpToQuaverWindow(popup, targetOrigin, buffer, filename) {
  return new Promise(resolve => {
    let done = false;
    let ready = false;
    let pingTimer = 0;
    let timeout = 0;

    const finish = result => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      window.clearInterval(pingTimer);
      window.clearTimeout(timeout);
      resolve(result);
    };

    function onMessage(event) {
      if (event.origin !== targetOrigin || event.source !== popup) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'chartools:ready' && !ready) {
        ready = true;
        window.clearInterval(pingTimer);
        try {
          popup.postMessage({ type: 'chartools:import-qp', filename, buffer }, targetOrigin, [buffer]);
        } catch {
          finish({ ok: false, error: 'Could not send the .qp to Quaver Web.' });
        }
        return;
      }
      if (data.type === 'chartools:import-result') {
        finish({
          ok: Boolean(data.ok),
          title: typeof data.title === 'string' ? data.title : '',
          charts: Number(data.charts) || 0,
          error: data.ok ? '' : 'Quaver Web could not import the .qp.'
        });
      }
    }

    window.addEventListener('message', onMessage);
    const ping = () => {
      if (done) return;
      if (popup.closed) {
        finish({ ok: false, error: 'The Quaver Web window was closed before receiving the .qp.' });
        return;
      }
      try { popup.postMessage({ type: 'chartools:ping' }, targetOrigin); } catch { /* not ready yet */ }
    };
    pingTimer = window.setInterval(ping, 350);
    ping();
    timeout = window.setTimeout(() => finish({
      ok: false,
      error: 'Quaver Web did not respond in time (it may be outdated or still loading). Download the .qp and drag it into the player.'
    }), 25000);
  });
}

function sendToQuaverWeb() {
  const chart = selectedChart();
  if (!chart || state.busy) return;
  if (!JSZipLib) {
    toast('JSZip was not loaded — reload the page.', 'error', 5000);
    return;
  }

  const targetUrl = quaverWebUrl();
  let targetOrigin;
  try { targetOrigin = new URL(targetUrl).origin; } catch { targetOrigin = targetUrl; }
  // Open the window synchronously inside the click so popup blockers allow it.
  const popup = window.open(targetUrl, 'chartools-quaver-web', 'popup=yes,width=1360,height=900');
  if (!popup) {
    toast('The browser blocked the Quaver Web window. Allow pop-ups for this site and try again.', 'error', 6500);
    return;
  }

  withBusy(els.btnSendQuaver, async () => {
    const pkg = await buildQuaverQpPackage(chart);
    const buffer = await pkg.blob.arrayBuffer();
    const result = await sendQpToQuaverWindow(popup, targetOrigin, buffer, pkg.name);
    if (!result.ok) throw new Error(result.error || 'Quaver Web did not confirm receiving the .qp.');
    showResult({ blob: pkg.blob, name: pkg.name, meta: `${pkg.meta} · sent to Quaver Web` });
    toast(
      `"${result.title || chart.title}" opened in Quaver Web (${result.charts || pkg.chartsCount} ${(result.charts || pkg.chartsCount) === 1 ? 'difficulty' : 'difficulties'}).`,
      'success',
      5600
    );
    try { popup.focus(); } catch { /* ignore */ }
  });
}

function exportFnf(mode) {
  const chart = selectedChart();
  if (!chart || state.busy) return;
  const button = mode === 'zip' ? els.btnFnfZip : els.btnFnfJson;

  withBusy(button, async () => {
    const opts = readFnfOptions(chart);

    if (mode === 'json') {
      const built = buildFnfChart(chart, opts);
      const blob = new Blob([built.json], { type: 'application/json;charset=utf-8' });
      const name = `${built.meta.slug}.json`;
      triggerDownload(blob, name);
      showResult({
        blob,
        name,
        meta: `FNF ${built.meta.speed}x · ${built.meta.sectionCount} sections · ${built.meta.noteCount} notes${built.meta.collisionCount ? ` · ${built.meta.collisionCount} merged` : ''}`
      });
      toast('Chart .json generated.', 'success');
      return;
    }

    if (!JSZipLib) throw new Error('JSZip was not loaded — reload the page.');
    const batch = isBatchActive(chart);
    const charts = batch ? batchChartsFor(chart) : [chart];
    const assets = await resolveAssetsForExport(chart, { withBackground: false });
    const audio = assets.audio
      ? { name: `Inst${extOf(assets.audio.name, '.ogg') || '.ogg'}`, bytes: assets.audio.bytes }
      : null;

    if (!batch) {
      const built = buildFnfChart(chart, opts);
      const { zip, slug, audioPath } = createFnfZip(JSZipLib, {
        chartObject: built.object,
        meta: built.meta,
        audio
      });
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      const name = `${slug}-fnf.zip`;
      triggerDownload(blob, name);
      showResult({
        blob,
        name,
        meta: `FNF ${built.meta.speed}x · ${built.meta.sectionCount} sections · ${built.meta.noteCount} notes · ${audioPath ? audioPath.split('/').pop() : 'no audio'}`
      });
      toast('FNF .zip package generated. See the README.txt inside it for installation.', 'success', 5200);
      return;
    }

    // All difficulties go into one ZIP sharing the same song name/audio.
    const items = charts.map(item => {
      const built = buildFnfChart(item, { ...opts, songName: opts.songName });
      return {
        version: item.version || 'Normal',
        built,
        noteCount: built.meta.noteCount,
        lnCount: built.meta.lnCount
      };
    });
    const fileNames = planFnfBatchFileNames(opts.songName, items.map(item => item.version));
    const pkg = createFnfZipBatch(JSZipLib, {
      songName: opts.songName,
      audio,
      items: items.map((item, index) => ({
        fileName: fileNames[index],
        version: item.version,
        chartObject: item.built.object,
        meta: item.built.meta,
        noteCount: item.noteCount,
        lnCount: item.lnCount
      }))
    });
    const blob = await pkg.zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    const name = `${pkg.slug}-fnf.zip`;
    triggerDownload(blob, name);

    const totalNotes = items.reduce((sum, item) => sum + item.noteCount, 0);
    const collisions = items.reduce((sum, item) => sum + item.built.meta.collisionCount, 0);
    const bits = [`FNF ${items[0].built.meta.speed}x`, `${items.length} difficulties`, `${totalNotes} notes`];
    if (collisions) bits.push(`${collisions} merged`);
    bits.push(pkg.audioPath ? pkg.audioPath.split('/').pop() : 'no audio');
    showResult({ blob, name, meta: bits.join(' · ') });
    toast(
      `FNF .zip package with ${items.length} difficulties generated. See the README.txt inside it for installation.`,
      'success',
      5600
    );
  });
}

function exportOsu(mode) {
  const chart = selectedChart();
  if (!chart || state.busy || sourceFormatOf(chart) === 'osu') return;
  const button = mode === 'osz' ? els.btnOsz : els.btnOsu;

  withBusy(button, async () => {
    const svMode = ['bpm', 'sv', 'nsv'].includes(els.osuSvMode.value) ? els.osuSvMode.value : 'bpm';
    const rawOffset = Number(els.osuOffset.value);
    const audioOffset = Number.isFinite(rawOffset) ? clamp(rawOffset, -5000, 5000) : 0;
    const rawOd = Number(els.osuOd.value);
    const overallDifficulty = Number.isFinite(rawOd) ? clamp(rawOd, 0, 10) : 8;
    const rawHp = Number(els.osuHp.value);
    const hpDrainRate = Number.isFinite(rawHp) ? clamp(rawHp, 0, 10) : 8;
    const creatorOverride = els.osuCreator.value.trim() || undefined;
    const common = { svMode, audioOffset, overallDifficulty, hpDrainRate, creator: creatorOverride };

    const finish = (blob, name, builtList, parts) => {
      const warnings = [...new Set(builtList.flatMap(b => b.warnings || []))];
      const collisions = builtList.reduce((sum, b) => sum + (b.collisionCount || 0), 0);
      const totalNotes = builtList.reduce((sum, b) => sum + b.noteCount, 0);
      const modes = [...new Set(builtList.map(b => `${b.keyCount}K`))];
      const batch = builtList.length > 1;
      const bits = batch
        ? [`osu!mania ${builtList.length} difficulties (${modes.join(', ')})`, `${totalNotes} notes`]
        : [`osu!mania ${builtList[0].keyCount}K`, `${totalNotes} notes`];
      if (collisions) bits.push(`${collisions} merged`);
      bits.push(...parts);
      if (audioOffset) bits.push(`offset ${audioOffset > 0 ? '+' : ''}${audioOffset} ms`);
      if (svMode === 'nsv') bits.push('no SV');
      else if (svMode === 'sv' && builtList.some(b => b.svCount)) bits.push('SV direto');
      if (warnings.length) bits.push(`${warnings.length} warning${warnings.length > 1 ? 's' : ''}`);
      showResult({ blob, name, meta: bits.join(' · ') });
      if (warnings.length) toast(warnings.join('\n'), 'info', 7000);
    };

    const singleOsuNameFor = c => {
      const creator = creatorOverride || c.creator || 'Unknown';
      return `${safeFileName(`${c.artist || 'Artist'} - ${c.title || 'Untitled'} (${creator}) [${c.version || 'Normal'}]`, 'beatmap')}.osu`;
    };

    if (mode === 'osu') {
      const built = buildOsuBeatmap(chart, {
        ...common,
        audioFile: baseName(chart.audioFilename) || 'audio.ogg',
        backgroundFile: baseName(chart.backgroundFile) || ''
      });
      const blob = new Blob([built.text], { type: 'text/plain;charset=utf-8' });
      const name = singleOsuNameFor(chart);
      triggerDownload(blob, name);
      finish(blob, name, [built], ['standalone beatmap']);
      toast('Beatmap .osu generated. Keep the original audio next to it to import it in osu!.', 'success', 5200);
      return;
    }

    if (!JSZipLib) throw new Error('JSZip was not loaded — reload the page.');
    const batch = isBatchActive(chart);
    const charts = batch ? batchChartsFor(chart) : [chart];

    const assets = await resolveAssetsForExport(chart, { withBackground: true });
    if (!assets.audio) {
      throw new Error(`Audio "${baseName(chart.audioFilename) || '?'}" not found. Drop the audio file.`);
    }

    const usedNames = new Set();
    const planned = charts.map(item => {
      const base = singleOsuNameFor(item).replace(/\.osu$/i, '');
      let osuName = `${base}.osu`;
      let n = 2;
      while (usedNames.has(osuName.toLowerCase())) osuName = `${base} (${n++}).osu`;
      usedNames.add(osuName.toLowerCase());
      return { chart: item, osuName };
    });

    const media = planOsuMediaBatch({
      osuNames: planned.map(item => item.osuName),
      audio: assets.audio,
      background: assets.background
    });

    const files = planned.map(item => {
      const built = buildOsuBeatmap(item.chart, {
        ...common,
        audioFile: media.audio.name,
        backgroundFile: media.background ? media.background.name : ''
      });
      return { name: item.osuName, text: built.text, built };
    });

    const zip = createOsuOsz(JSZipLib, {
      osuFiles: files.map(file => ({ name: file.name, text: file.text })),
      audio: media.audio,
      background: media.background
    });
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    const name = batch
      ? `${safeFileName(`${chart.title} (${charts.length} difficulties)`, 'mapset')}.osz`
      : `${safeFileName(`${chart.title} (${chart.version || 'chart'})`, 'mapset')}.osz`;
    triggerDownload(blob, name);
    finish(
      blob,
      name,
      files.map(file => file.built),
      [`${media.audio.name}${media.background ? ' + background' : ''}`]
    );
    toast(batch ? `Package .osz with ${charts.length} difficulties generated.` : 'Package .osz generated successfully.', 'success');
  });
}

// ============================================================
// File intake
// ============================================================

async function processOsuFile(file) {
  const text = await file.text();
  const chart = parseOsu(text);
  return addChart(chart, { kind: 'osu', format: 'osu', fileName: file.name, groupId: newGroupId() }, file.name);
}

async function processOszFile(file) {
  if (!JSZipLib) throw new Error('JSZip was not loaded — reload the page.');
  const opened = await openOsz(JSZipLib, await file.arrayBuffer());
  const osuEntries = opened.entries.filter(item => /\.osu$/i.test(item.path));
  if (!osuEntries.length) throw new Error('No .osu file was found inside the .osz.');

  let added = 0;
  let firstId = null;
  const failures = [];
  const groupId = newGroupId();

  for (const item of osuEntries) {
    try {
      const text = await item.entry.async('string');
      const chart = parseOsu(text);
      const slash = item.path.lastIndexOf('/');
      const source = {
        kind: 'osz',
        format: 'osu',
        groupId,
        oszName: file.name,
        entries: opened.entries,
        baseDir: slash >= 0 ? item.path.slice(0, slash) : ''
      };
      const full = addChart(chart, source, item.path);
      if (!firstId) firstId = full.id;
      added++;
    } catch (err) {
      failures.push(`${item.path}: ${friendlyError(err)}`);
    }
  }

  if (!added) {
    throw new Error(failures[0] ? `No valid charts in the .osz — ${failures[0]}` : 'No valid charts in the .osz.');
  }
  return { added, firstId, failures };
}

async function processQuaFile(file) {
  const text = await file.text();
  const chart = parseQua(text, YAMLLib);
  return addChart(chart, { kind: 'qua', format: 'quaver', fileName: file.name, groupId: newGroupId() }, file.name);
}

async function processQpFile(file) {
  if (!JSZipLib) throw new Error('JSZip was not loaded — reload the page.');
  const opened = await openOsz(JSZipLib, await file.arrayBuffer());
  const quaEntries = opened.entries.filter(item => /\.qua$/i.test(item.path));
  if (!quaEntries.length) throw new Error('No .qua file was found inside the .qp.');

  let added = 0;
  let firstId = null;
  const failures = [];
  const groupId = newGroupId();

  for (const item of quaEntries) {
    try {
      const text = await item.entry.async('string');
      const chart = parseQua(text, YAMLLib);
      const slash = item.path.lastIndexOf('/');
      const source = {
        kind: 'qp',
        format: 'quaver',
        groupId,
        qpName: file.name,
        entries: opened.entries,
        baseDir: slash >= 0 ? item.path.slice(0, slash) : ''
      };
      const full = addChart(chart, source, item.path);
      if (!firstId) firstId = full.id;
      added++;
    } catch (err) {
      failures.push(`${item.path}: ${friendlyError(err)}`);
    }
  }

  if (!added) {
    throw new Error(failures[0] ? `No valid charts in the .qp — ${failures[0]}` : 'No valid charts in the .qp.');
  }
  return { added, firstId, failures };
}

async function processFnfJsonFile(file) {
  const text = await file.text();
  const chart = parseFnfChart(text, {
    difficulty: inferFnfDifficulty(file.name),
    audioFilename: 'Inst.ogg'
  });
  return addChart(chart, { kind: 'fnf-json', format: 'fnf', fileName: file.name, groupId: newGroupId() }, file.name);
}

async function processFnfZipFile(file) {
  if (!JSZipLib) throw new Error('JSZip was not loaded — reload the page.');
  const opened = await openOsz(JSZipLib, await file.arrayBuffer());
  const jsonEntries = opened.entries.filter(item => /\.json$/i.test(item.path));
  if (!jsonEntries.length) {
    throw new Error('No .json chart was found inside the .zip. It does not look like an FNF package.');
  }

  const parsedEntries = [];
  const failures = [];
  let sawV2 = null;

  for (const item of jsonEntries) {
    let raw;
    try {
      const text = await item.entry.async('string');
      raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      continue; // not a JSON file we can use (e.g. pack metadata)
    }
    try {
      const chart = parseFnfObject(raw, {
        difficulty: inferFnfDifficulty(item.path),
        audioFilename: 'Inst.ogg'
      });
      parsedEntries.push({ item, chart });
    } catch (err) {
      if (err instanceof FnfParseError) {
        if (err.code === 'UNSUPPORTED_V2') sawV2 = err;
        else if (err.code !== 'NOT_FNF' && err.code !== 'NO_BPM') failures.push(`${item.path}: ${friendlyError(err)}`);
      }
    }
  }

  if (!parsedEntries.length) {
    if (sawV2) throw sawV2;
    throw new Error(failures[0]
      ? `No valid FNF charts in the .zip — ${failures[0]}`
      : 'No FNF charts were found inside the .zip.');
  }

  // If a zip has only one chart, a single Inst file anywhere is unambiguous
  // even when its folder name does not match the song slug.
  const instEntries = opened.entries.filter(e => /(?:^|\/)inst\.(ogg|mp3|wav)$/i.test(e.lower));

  let added = 0;
  let firstId = null;
  const groupId = newGroupId();

  for (const { item, chart } of parsedEntries) {
    const slash = item.path.lastIndexOf('/');
    const chartDir = slash >= 0 ? item.path.slice(0, slash) : '';
    let audioEntry = findFnfInstEntry(opened.entries, chart.title, chartDir);
    if (!audioEntry && parsedEntries.length === 1 && instEntries.length === 1) audioEntry = instEntries[0];

    const finalChart = audioEntry ? { ...chart, audioFilename: audioEntry.path } : chart;
    const source = {
      kind: 'fnf-zip',
      format: 'fnf',
      groupId,
      zipName: file.name,
      entries: opened.entries,
      baseDir: '',
      chartPath: item.path
    };
    const full = addChart(finalChart, source, item.path);
    if (!firstId) firstId = full.id;
    added++;
  }

  return { added, firstId, failures };
}

async function addFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  let firstNewId = null;
  let addedCharts = 0;
  let addedAudio = 0;
  let addedImages = 0;
  const errors = [];

  for (const file of files) {
    const ext = extOf(file.name, '');
    try {
      if (ext === '.osz' || ext === '.qp' || ext === '.zip') {
        const result = ext === '.osz'
          ? await processOszFile(file)
          : ext === '.qp'
            ? await processQpFile(file)
            : await processFnfZipFile(file);
        addedCharts += result.added;
        if (result.firstId && !firstNewId) firstNewId = result.firstId;
        errors.push(...result.failures);
      } else if (ext === '.osu') {
        const chart = await processOsuFile(file);
        addedCharts++;
        if (!firstNewId) firstNewId = chart.id;
      } else if (ext === '.qua') {
        const chart = await processQuaFile(file);
        addedCharts++;
        if (!firstNewId) firstNewId = chart.id;
      } else if (ext === '.json') {
        const chart = await processFnfJsonFile(file);
        addedCharts++;
        if (!firstNewId) firstNewId = chart.id;
      } else if (AUDIO_EXTS.has(ext) || IMAGE_EXTS.has(ext)) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const name = baseName(file.name);
        const isAudio = AUDIO_EXTS.has(ext);
        state.assetPool.set(name.toLowerCase(), {
          name,
          bytes,
          size: bytes.byteLength,
          kind: isAudio ? 'audio' : 'image'
        });
        if (isAudio) addedAudio++; else addedImages++;
      } else {
        errors.push(`${file.name}: unsupported format. Use .osu/.osz, .qua/.qp, FNF .json/.zip, audio or image.`);
      }
    } catch (err) {
      errors.push(`${file.name}: ${friendlyError(err)}`);
    }
  }

  const addedAssets = addedAudio + addedImages;

  if (firstNewId) {
    selectChart(firstNewId);
  } else {
    renderLibrary();
    if (addedAssets && state.selectedId) {
      refreshAssetsUI();
      updateAudioPreview();
    }
  }

  const okBits = [];
  if (addedCharts) okBits.push(`${addedCharts} chart${addedCharts > 1 ? 's' : ''} added`);
  if (addedAudio) okBits.push(`${addedAudio} audio file${addedAudio > 1 ? 's' : ''}`);
  if (addedImages) okBits.push(`${addedImages} background image${addedImages > 1 ? 's' : ''}`);
  if (okBits.length) toast(`${okBits.join(' · ')}.`, 'success');

  if (errors.length) {
    const shown = errors.slice(0, 3).join('\n');
    const extra = errors.length > 3 ? `\n(+${errors.length - 3} more error${errors.length - 3 > 1 ? 's' : ''})` : '';
    toast(shown + extra, 'error', 7500);
  }
}

// ============================================================
// Demo, removal, clearing
// ============================================================

function loadDemo(format = 'osu') {
  const demoKey = TARGETS.includes(format) ? format : 'osu';
  const existing = state.charts.find(chart => chart.input && chart.input.demo === demoKey);
  if (existing) {
    selectChart(existing.id);
    toast(`The ${SOURCE_LABELS[demoKey]} example is already in the library.`, 'info', 3000);
    return;
  }

  try {
    const base = parseOsu(DEMO_OSU);
    let chart;
    let source;
    let fileName;
    let message;

    if (demoKey === 'quaver') {
      if (!YAMLLib) throw new Error('The YAML loader (js-yaml) was not loaded — reload the page.');
      const quaText = buildQuaverQua(base, {
        audioFile: 'demo-audio.mp3',
        backgroundFile: '',
        includeScrollVelocity: true
      }).text;
      chart = parseQua(quaText, YAMLLib);
      source = { kind: 'qua', format: 'quaver', fileName: 'demo.qua', demo: 'quaver' };
      fileName = 'demo.qua';
      message = 'Quaver example loaded (4K, 150 → 180 BPM, 240 notes, 9 LNs and 2 SV changes). Try converting to FNF or osu!mania. No audio: .qp, .osz and .zip will have no audio.';
    } else if (demoKey === 'fnf') {
      const built = buildFnfChart(base, { songName: base.title, speed: 2 });
      chart = parseFnfObject(built.object, { difficulty: '4K Demo', audioFilename: 'Inst.ogg' });
      source = { kind: 'fnf-json', format: 'fnf', fileName: 'neon-circuit-demo.json', demo: 'fnf' };
      fileName = 'neon-circuit-demo.json';
      message = 'FNF example loaded (4K, 150 → 180 BPM, 240 notes, 9 LNs). Try converting to Quaver or osu!mania. No audio: .qp and .osz are disabled.';
    } else {
      chart = base;
      source = { kind: 'osu', format: 'osu', fileName: 'demo.osu', demo: 'osu' };
      fileName = 'demo.osu';
      message = 'osu!mania example loaded: 4K, 150 → 180 BPM, 240 notes, 9 LNs and 1 SV. No audio: try .qua, FNF .json/.zip or .osu; .qp and .osz require audio.';
    }

    source = { ...source, groupId: newGroupId() };
    const full = addChart(chart, source, fileName);
    selectChart(full.id);
    toast(message, 'info', 6800);
  } catch (err) {
    toast(`Failed to load the example: ${friendlyError(err)}`, 'error');
  }
}

function removeChart(id) {
  const index = state.charts.findIndex(chart => chart.id === id);
  if (index < 0) return;
  const wasSelected = state.selectedId === id;
  state.charts.splice(index, 1);

  if (wasSelected) {
    if (state.charts.length) {
      const next = state.charts[Math.min(index, state.charts.length - 1)];
      selectChart(next.id);
    } else {
      showEmpty();
    }
  } else {
    renderLibrary();
  }
  toast('Chart removed from the library.', 'info', 2600);
}

function clearAll() {
  if (state.busy) return;
  if (state.mp3Busy) {
    toast('Wait for the MP3 analysis to finish before clearing the library.', 'info', 3000);
    return;
  }
  state.charts = [];
  state.assetPool.clear();
  resetMp3Panel();
  showEmpty();
  toast('Library and loose files removed.', 'info', 3000);
}

// ============================================================
// Events
// ============================================================

function bindEvents() {
  // --- file picking / dropzone ---
  els.dropzone.addEventListener('click', () => els.fileInput.click());
  els.dropzone.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      els.fileInput.click();
    }
  });
  els.fileInput.addEventListener('change', () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    addFiles(files);
  });

  let dragDepth = 0;
  const isFileDrag = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    els.dropzone.classList.add('is-dragover');
  });
  window.addEventListener('dragover', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    els.dropzone.classList.add('is-dragover');
  });
  window.addEventListener('dragleave', e => {
    if (!isFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropzone.classList.remove('is-dragover');
  });
  window.addEventListener('drop', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.dropzone.classList.remove('is-dragover');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      addFiles(e.dataTransfer.files);
    }
  });

  // --- MP3 -> draft uploader (dedicated drop area; stops global drop handling) ---
  els.mp3Drop.addEventListener('click', () => {
    if (state.mp3Busy) return;
    els.mp3Input.click();
  });
  els.mp3Drop.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (!state.mp3Busy) els.mp3Input.click();
  });
  els.mp3Input.addEventListener('change', () => {
    const file = els.mp3Input.files && els.mp3Input.files[0];
    els.mp3Input.value = '';
    if (file) handleMp3File(file);
  });
  els.mp3RegenBtn.addEventListener('click', regenerateMp3Draft);
  els.ytBtn.addEventListener('click', () => handleYouTubeUrl(els.ytUrl.value));
  els.ytUrl.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    handleYouTubeUrl(els.ytUrl.value);
  });
  // Optional cookies.txt for the embedded yt-dlp downloader (bot checks).
  // Stays in memory only; it is forwarded to the downloader iframe and never saved.
  els.ytCookies.addEventListener('change', async () => {
    const file = els.ytCookies.files && els.ytCookies.files[0];
    if (!file) {
      state.ytCookiesText = '';
      els.ytCookiesStatus.textContent = '';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      els.ytCookies.value = '';
      state.ytCookiesText = '';
      els.ytCookiesStatus.textContent = '';
      toast('Cookies file is too large (max 2 MB).', 'error', 4500);
      return;
    }
    try {
      state.ytCookiesText = await file.text();
      els.ytCookiesStatus.textContent = `${file.name} loaded (${(file.size / 1024).toFixed(1)} KB)`;
    } catch {
      els.ytCookies.value = '';
      state.ytCookiesText = '';
      els.ytCookiesStatus.textContent = '';
      toast('Could not read that cookies file.', 'error', 4500);
    }
  });
  ['dragenter', 'dragover'].forEach(type => {
    els.mp3Drop.addEventListener(type, e => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!state.mp3Busy) els.mp3Drop.classList.add('is-dragover');
    });
  });
  els.mp3Drop.addEventListener('dragleave', e => {
    if (!isFileDrag(e)) return;
    e.stopPropagation();
    els.mp3Drop.classList.remove('is-dragover');
  });
  els.mp3Drop.addEventListener('drop', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    els.mp3Drop.classList.remove('is-dragover');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleMp3File(file);
  });

  // --- library interactions ---
  els.chartList.addEventListener('click', e => {
    const removeBtn = e.target.closest('[data-remove]');
    if (removeBtn) {
      e.stopPropagation();
      removeChart(removeBtn.dataset.remove);
      return;
    }
    const row = e.target.closest('.chart-row');
    if (row) selectChart(row.dataset.id);
  });
  els.chartList.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.chart-row');
    if (!row || e.target.closest('[data-remove]')) return;
    e.preventDefault();
    selectChart(row.dataset.id);
  });
  els.clearBtn.addEventListener('click', clearAll);
  els.demoBtn.addEventListener('click', () => loadDemo('osu'));
  document.querySelectorAll('[data-demo]').forEach(btn => btn.addEventListener('click', () => loadDemo(btn.dataset.demo)));

  // --- target tabs ---
  const tabs = [els.tabQuaver, els.tabFnf, els.tabOsu];
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => setTarget(tab.dataset.target));
    tab.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const direction = e.key === 'ArrowRight' ? 1 : -1;
      let nextIndex = index;
      for (let step = 0; step < tabs.length; step++) {
        nextIndex = (nextIndex + direction + tabs.length) % tabs.length;
        if (!tabs[nextIndex].disabled) {
          setTarget(tabs[nextIndex].dataset.target);
          tabs[nextIndex].focus();
          break;
        }
      }
    });
  });

  // --- multi-difficulty export toggle (shared by all three panes) ---
  [els.quaverAll, els.fnfAll, els.osuAll].forEach(checkbox => {
    checkbox.addEventListener('change', () => {
      state.exportAll = checkbox.checked;
      clearResult();
      updateBatchUI();
    });
  });

  // --- quaver options ---
  els.quaverModeRow.addEventListener('click', e => {
    const btn = e.target.closest('[data-quaver-keys]');
    if (!btn) return;
    const keys = Number(btn.dataset.quaverKeys);
    if (keys !== 4 && keys !== 7) return;
    if (keys === state.quaverKeys) return;
    state.quaverKeys = keys;
    clearResult();
    renderQuaverMode();
    updatePreviewScrubber();
  });
  els.quaverSv.addEventListener('change', clearResult);
  [els.osuOffset, els.osuOd, els.osuHp, els.osuCreator].forEach(input => input.addEventListener('input', clearResult));
  els.osuSvMode.addEventListener('change', clearResult);

  // --- fnf options ---
  [els.fnfSpeed, els.fnfPlayer1, els.fnfPlayer2, els.fnfGf, els.fnfStage].forEach(input => {
    input.addEventListener('input', () => {
      saveFnfDefaultsFromUI();
      clearResult();
    });
  });
  els.fnfVoices.addEventListener('change', () => {
    saveFnfDefaultsFromUI();
    clearResult();
  });
  els.fnfSongName.addEventListener('input', clearResult);

  // --- export buttons ---
  els.btnQp.addEventListener('click', () => exportQuaver('qp'));
  els.btnQua.addEventListener('click', () => exportQuaver('qua'));
  els.btnSendQuaver.addEventListener('click', sendToQuaverWeb);
  els.btnFnfZip.addEventListener('click', () => exportFnf('zip'));
  els.btnFnfJson.addEventListener('click', () => exportFnf('json'));
  els.btnOsz.addEventListener('click', () => exportOsu('osz'));
  els.btnOsu.addEventListener('click', () => exportOsu('osu'));
  els.resultAgain.addEventListener('click', () => {
    if (state.result) triggerDownload(state.result.blob, state.result.name);
  });

  // --- preview scrubber / resize ---
  els.scrubber.addEventListener('input', () => {
    state.previewStart = Number(els.scrubber.value) || 0;
    updatePreviewLabels();
    schedulePreview();
  });
  window.addEventListener('resize', () => {
    if (selectedChart()) schedulePreview();
  });
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      if (selectedChart() && !els.chartView.hidden) schedulePreview();
    });
    observer.observe(els.canvasWrap);
  }
}

function init() {
  // Populate FNF inputs before any chart is selected.
  els.fnfSpeed.value = String(state.fnfDefaults.speed);
  els.fnfPlayer1.value = state.fnfDefaults.player1;
  els.fnfPlayer2.value = state.fnfDefaults.player2;
  els.fnfGf.value = state.fnfDefaults.gfVersion;
  els.fnfStage.value = state.fnfDefaults.stage;
  els.fnfVoices.checked = Boolean(state.fnfDefaults.needsVoices);

  updateTargetUI();
  syncMp3Controls();
  renderLibrary();
  bindEvents();

  if (!JSZipLib) {
    toast('JSZip was not loaded: .osz/.qp/.zip files and .zip/.qp/.osz packages will be unavailable. Reload the page.', 'error', 8000);
  }
  if (!YAMLLib) {
    toast('js-yaml was not loaded: .qua/.qp files will be unavailable. Reload the page.', 'error', 8000);
  }
}

init();
