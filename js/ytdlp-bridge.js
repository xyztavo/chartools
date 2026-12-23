// YouTube audio via the browser-side yt-dlp downloader (yt-downloader).
//
// The downloader page (https://xyztavo.github.io/yt-downloader/) is opened in a
// hidden iframe with ?embed=1. It runs yt-dlp on Pyodide, downloads the audio
// and converts it to MP3 in the browser, then transfers the bytes back with
// postMessage. The user never downloads a file by hand and nothing is uploaded.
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
 * @param {{ cookies?: string, onProgress?: (fraction: number|null, label: string) => void, signal?: AbortSignal }} [options]
 *   `cookies` is the optional text of a Netscape cookies.txt (bot checks); it is only sent to the
 *   downloader iframe (targetOrigin = its origin) and stays in memory.
 * @returns {Promise<{ audio: Uint8Array, fileName: string, mime: string, title: string, artist: string,
 *   duration: number|null, cover: { bytes: Uint8Array, ext: string, mime: string } | null }>}
 */
export function fetchYouTubeViaDownloader(url, { cookies = '', onProgress = () => {}, signal } = {}) {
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

    const iframe = document.createElement('iframe');
    iframe.title = 'yt-dlp downloader';
    iframe.tabIndex = -1;
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;border:0;';

    let settled = false;
    let started = false;
    let readyTimer = null;
    let resultTimer = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      if (readyTimer) clearTimeout(readyTimer);
      if (resultTimer) clearTimeout(resultTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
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

    const start = () => {
      if (started || settled) return;
      started = true;
      if (readyTimer) clearTimeout(readyTimer);
      iframe.contentWindow.postMessage(
        { type: 'ytdlp:start', requestId, url, format: 'mp3', quality: '192', cookies: cookies || undefined },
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
        fail(Object.assign(new Error(data.title || 'The YouTube downloader failed.'), { detail: data.detail || '' }));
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
    document.body.appendChild(iframe);
  });
}
