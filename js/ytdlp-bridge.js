// YouTube audio via the browser-side yt-dlp downloader (yt-downloader).
//
// The downloader page (https://xyztavo.github.io/yt-downloader/) is opened in an
// iframe with ?embed=1. It runs yt-dlp on Pyodide, downloads the audio and
// converts it to MP3 in the browser, then transfers the bytes back with
// postMessage. The user never downloads a file by hand and nothing is uploaded.
//
// The iframe lives inside a modal that starts hidden. If YouTube asks for a bot
// check, the modal is revealed with the downloader's own UI (its Cookies panel,
// Analyze button, etc.); everything YouTube-specific stays inside yt-downloader.
// After the user fixes it there and the download finishes, the modal closes and
// the audio is returned here.
//
// Protocol (both sides validate origin + requestId):
//   parent -> downloader  { type: 'ytdlp:start', requestId, url, format: 'mp3', quality: '192' }
//   downloader -> parent  { type: 'ytdlp:ready' }
//                         { type: 'ytdlp:progress', requestId, phase, ratio }
//                         { type: 'ytdlp:result', requestId, file, meta, cover }
//                         { type: 'ytdlp:error', requestId, title, detail }
//   parent -> downloader  { type: 'ytdlp:cancel', requestId }

const PROD_EMBED_URL = 'https://xyztavo.github.io/yt-downloader/?embed=1';
const READY_TIMEOUT_MS = 20_000;
const RESULT_TIMEOUT_MS = 10 * 60 * 1000;

/** URL of the embed page. Local development uses the yt-downloader dev server on :5173. */
export function ytdlpEmbedUrl() {
  const meta = document.querySelector('meta[name="ytdlp-embed"]');
  if (meta && meta.content) return meta.content;
  const { protocol, hostname } = location;
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return `${protocol}//${hostname}:5173/?embed=1`;
  }
  return PROD_EMBED_URL;
}

const abortError = () => Object.assign(new Error('Canceled.'), { name: 'AbortError' });
const unavailableError = () => Object.assign(
  new Error('Could not load the YouTube downloader (yt-downloader).'),
  { bridgeUnavailable: true }
);

/**
 * Fetch a YouTube video's audio as MP3 bytes through the embedded downloader.
 *
 * @param {string} url YouTube link.
 * @param {{ onProgress?: (fraction: number|null, label: string) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<{ audio: Uint8Array, fileName: string, mime: string, title: string, artist: string,
 *   duration: number|null, cover: { bytes: Uint8Array, ext: string, mime: string } | null }>}
 */
export function fetchYouTubeViaDownloader(url, { onProgress = () => {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const src = ytdlpEmbedUrl();
    let targetOrigin;
    try {
      targetOrigin = new URL(src, location.href).origin;
    } catch {
      reject(unavailableError());
      return;
    }
    const requestId = `ytdlp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    // The modal exists from the start (hidden). The iframe must never be moved
    // in the DOM after loading: reparenting an iframe reloads it.
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'YouTube downloader');
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:2147483000;display:none;align-items:center;justify-content:center;' +
      'padding:16px;background:rgba(4,6,10,0.82);';

    const panel = document.createElement('div');
    panel.style.cssText =
      'display:flex;flex-direction:column;width:min(640px,96vw);height:min(760px,92vh);overflow:hidden;' +
      'border:1px solid #2a2a2e;border-radius:4px;background:#0a0a0b;box-shadow:0 30px 80px rgba(0,0,0,0.7);';

    const bar = document.createElement('div');
    bar.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;' +
      'border-bottom:1px solid #222225;color:#8b8b90;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;';
    const hint = document.createElement('span');
    hint.textContent = 'YouTube asked for a bot check. Load cookies.txt in the downloader below, then click Analyze.';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.style.cssText =
      'flex:none;padding:4px 10px;border:1px solid #3a3a3f;border-radius:2px;background:transparent;' +
      'color:#e6e6e6;font:inherit;cursor:pointer;';
    bar.append(hint, close);

    const iframe = document.createElement('iframe');
    iframe.title = 'yt-dlp downloader';
    iframe.tabIndex = 0;
    iframe.style.cssText = 'display:block;flex:1;width:100%;height:100%;min-height:0;border:0;background:#0a0a0b;';
    panel.append(bar, iframe);
    overlay.append(panel);

    let settled = false;
    let started = false;
    let readyTimer = null;
    let resultTimer = null;
    let pendingTitle = '';
    let modalShown = false;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      if (readyTimer) clearTimeout(readyTimer);
      if (resultTimer) clearTimeout(resultTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      overlay.remove();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onAbort = () => {
      try {
        iframe.contentWindow?.postMessage({ type: 'ytdlp:cancel', requestId }, targetOrigin);
      } catch { /* iframe already gone */ }
      fail(abortError());
    };

    const showDownloader = () => {
      if (settled) return;
      modalShown = true;
      overlay.style.display = 'flex';
      close.focus();
    };

    close.addEventListener('click', () => {
      try {
        iframe.contentWindow?.postMessage({ type: 'ytdlp:cancel', requestId }, targetOrigin);
      } catch { /* iframe already gone */ }
      fail(new Error(pendingTitle || 'Canceled.'));
    });
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close.click();
    });

    const start = () => {
      if (started || settled) return;
      started = true;
      if (readyTimer) clearTimeout(readyTimer);
      iframe.contentWindow.postMessage(
        { type: 'ytdlp:start', requestId, url, format: 'mp3', quality: '192' },
        targetOrigin
      );
      resultTimer = setTimeout(() => fail(new Error('The YouTube downloader timed out.')), RESULT_TIMEOUT_MS);
    };

    const onMessage = (event) => {
      if (event.origin !== targetOrigin || event.source !== iframe.contentWindow) return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};

      if (data.type === 'ytdlp:ready') {
        start();
        return;
      }
      if (data.requestId !== requestId) return;

      if (data.type === 'ytdlp:progress') {
        const ratio = typeof data.ratio === 'number' ? data.ratio : null;
        if (data.phase === 'analyze') onProgress(0.02 + (ratio ?? 0) * 0.06, 'Resolving YouTube…');
        else if (data.phase === 'download') onProgress(0.08 + (ratio ?? 0) * 0.24, 'Downloading audio from YouTube…');
        else if (data.phase === 'convert') onProgress(0.32 + (ratio ?? 0) * 0.06, 'Preparing audio…');
        return;
      }

      if (data.type === 'ytdlp:result') {
        const file = data.file || {};
        if (!file.buffer || !file.buffer.byteLength) {
          fail(new Error('The YouTube downloader returned no audio.'));
          return;
        }
        const meta = data.meta || {};
        const rawCover = data.cover && data.cover.buffer && data.cover.buffer.byteLength ? data.cover : null;
        succeed({
          audio: new Uint8Array(file.buffer),
          fileName: file.name || 'youtube-audio.mp3',
          mime: file.mime || 'audio/mpeg',
          title: meta.title || '',
          artist: meta.artist || '',
          duration: typeof meta.duration === 'number' ? meta.duration : null,
          cover: rawCover
            ? { bytes: new Uint8Array(rawCover.buffer), ext: rawCover.ext || 'jpg', mime: rawCover.mime || 'image/jpeg' }
            : null
        });
        return;
      }

      if (data.type === 'ytdlp:error') {
        const title = data.title || 'The YouTube downloader failed.';
        const detail = data.detail || '';
        // Bot check (or rejected cookies): reveal the downloader's own UI so the
        // user can load cookies.txt there and press Analyze. The same job keeps
        // running and its result still comes back to this promise.
        if (!modalShown && /bot check|out of memory/i.test(title)) {
          pendingTitle = title;
          if (resultTimer) clearTimeout(resultTimer);
          resultTimer = setTimeout(() => fail(new Error(title)), RESULT_TIMEOUT_MS);
          showDownloader();
          return;
        }
        if (modalShown) return; // user is fixing it in the modal
        fail(Object.assign(new Error(title), { detail }));
      }
    };

    window.addEventListener('message', onMessage);
    if (signal) {
      if (signal.aborted) {
        fail(abortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    readyTimer = setTimeout(() => fail(unavailableError()), READY_TIMEOUT_MS);
    iframe.addEventListener('error', () => fail(unavailableError()));
    // The parent origin is passed explicitly: document.referrer inside the
    // iframe is unreliable (it becomes the iframe's own URL after reloads).
    iframe.src = `${src}${src.includes('?') ? '&' : '?'}origin=${encodeURIComponent(location.origin)}`;
    document.body.appendChild(overlay);
  });
}
