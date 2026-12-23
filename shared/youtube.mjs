// ============================================================
// YouTube link -> audio stream URL (via YouTube InnerTube) + audio proxy
// Shared by the Cloudflare Worker and the local dev server.
//
// No LLM, no API keys: uses YouTube's public InnerTube player endpoint with
// the Android VR client (which currently returns direct audio stream URLs)
// and proxies only *.googlevideo.com audio through our own origin.
// ============================================================

export class YouTubeError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'YouTubeError';
    this.status = status;
  }
}

const GOOGLEVIDEO_UA = 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3 Build/SQ3A.220605.009.A1) gzip';

const KEY_ANDROID = 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w';
const KEY_IOS = 'AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc';
const KEY_WEB = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Tried in order. Some clients get challenged ("Sign in to confirm you're not
// a bot") depending on the egress IP, so we fall through to the next one.
const PLAYER_CLIENTS = [
  {
    name: 'ANDROID_VR',
    id: '28',
    key: KEY_ANDROID,
    version: '1.60.19',
    userAgent: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3 Build/SQ3A.220605.009.A1) gzip',
    extra: {
      androidSdkVersion: 32,
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12'
    }
  },
  {
    name: 'iOS',
    id: '5',
    key: KEY_IOS,
    version: '20.11.6',
    userAgent: 'com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)',
    extra: {
      deviceMake: 'Apple',
      deviceModel: 'iPhone10,4',
      osName: 'iPhone',
      osVersion: '16.7.7.20H330'
    }
  },
  {
    name: 'VISIONOS',
    id: '101',
    key: KEY_WEB,
    version: '1.02',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    extra: {
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471'
    }
  },
  {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    id: '85',
    key: KEY_WEB,
    version: '2.0',
    userAgent: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version',
    extra: {},
    thirdParty: true
  },
  {
    name: 'WEB_EMBEDDED_PLAYER',
    id: '56',
    key: KEY_WEB,
    version: '1.20260206.01.00',
    userAgent: CHROME_UA,
    extra: {},
    thirdParty: true
  },
  {
    name: 'MWEB',
    id: '2',
    key: KEY_WEB,
    version: '2.20260205.04.01',
    userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    extra: {}
  },
  {
    name: 'WEB',
    id: '1',
    key: KEY_WEB,
    version: '2.20260623.01.00',
    userAgent: CHROME_UA,
    extra: {}
  }
];

const CLIENT_UAS = Object.fromEntries(PLAYER_CLIENTS.map(client => [client.name, client.userAgent]));

function json(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

function isValidVideoId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
}

/**
 * Accepts a full YouTube URL (watch, youtu.be, shorts, live, embed, music.),
 * a URL without scheme, or a bare 11-character video id.
 */
export function parseYouTubeVideoId(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  if (isValidVideoId(raw)) return raw;

  let url;
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    return isValidVideoId(id) ? id : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host.endsWith('.youtube.com')) {
    if (url.pathname === '/watch' || url.pathname === '/watch/') {
      const id = url.searchParams.get('v');
      return isValidVideoId(id) ? id : null;
    }
    const match = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
    if (match) return match[1];
  }
  return null;
}

function isAllowedAudioUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
  } catch {
    return false;
  }
}

let cachedVisitor = { value: '', expires: 0 };

/**
 * Fetch a fresh visitorData token from YouTube's web bootstrap (same approach
 * as youtubei.js). Some egress IPs get bot-checked less when a visitor token
 * accompanies the player request.
 */
async function getVisitorData() {
  if (cachedVisitor.value && cachedVisitor.expires > Date.now()) return cachedVisitor.value;
  try {
    const response = await fetch('https://www.youtube.com/sw.js_data', {
      headers: {
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': CHROME_UA,
        'Accept': '*/*',
        'Referer': 'https://www.youtube.com/sw.js',
        'Cookie': 'PREF=tz=UTC;VISITOR_INFO1_LIVE=abcdefghijk;'
      },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined
    });
    if (!response.ok) return '';
    const text = await response.text();
    if (!text.startsWith(")]}'")) return '';
    const data = JSON.parse(text.slice(5));
    const visitorData = data && data[0] && data[0][2] && data[0][2][0] && data[0][2][0][0] && data[0][2][0][0][13];
    if (typeof visitorData === 'string' && visitorData.length > 10) {
      cachedVisitor = { value: visitorData, expires: Date.now() + 30 * 60 * 1000 };
      return visitorData;
    }
  } catch { /* optional */ }
  return '';
}

/**
 * Resolve a YouTube URL/id into metadata + a same-origin proxy URL for the
 * best audio-only stream (prefers AAC/MP4, highest bitrate).
 */
export async function resolveYouTubeAudio(input) {
  const videoId = parseYouTubeVideoId(input);
  if (!videoId) {
    throw new YouTubeError('Link do YouTube inválido. Use um endereço youtube.com/watch?v=…, youtu.be/… ou o ID de 11 caracteres.', 400);
  }

  const visitorData = await getVisitorData();
  const errors = [];
  for (const client of PLAYER_CLIENTS) {
    const context = {
      client: {
        clientName: client.name,
        clientVersion: client.version,
        hl: 'en',
        gl: 'US',
        ...(visitorData ? { visitorData } : {}),
        ...client.extra
      },
      ...(client.thirdParty ? { thirdParty: { embedUrl: 'https://www.youtube.com/' } } : {})
    };
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': client.userAgent,
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept': '*/*',
      'Origin': 'https://www.youtube.com',
      'X-Youtube-Client-Name': client.id,
      'X-Youtube-Client-Version': client.version
    };
    if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
    let response;
    try {
      response = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(client.key)}&prettyPrint=false`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ context, videoId, contentCheckOk: true, racyCheckOk: true }),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
      });
    } catch (err) {
      errors.push(`${client.name}: ${err && err.message ? err.message : 'erro de rede'}`);
      continue;
    }

    if (!response.ok) {
      errors.push(`${client.name}: HTTP ${response.status}`);
      continue;
    }

    let data;
    try {
      data = await response.json();
    } catch {
      errors.push(`${client.name}: resposta não-JSON`);
      continue;
    }

    const status = data.playabilityStatus || {};
    if (status.status !== 'OK') {
      const reason = status.reason || status.status || 'indisponível';
      errors.push(`${client.name}: ${reason}`);
      if (/live stream|transmissão ao vivo/i.test(reason) || /live/i.test(String(status.status || ''))) {
        throw new YouTubeError('Transmissões ao vivo não são suportadas. Use um vídeo gravado.', 422);
      }
      continue;
    }

    const details = data.videoDetails || {};
    const lengthSeconds = Number(details.lengthSeconds) || 0;
    if (details.isLiveContent === true || lengthSeconds <= 0) {
      throw new YouTubeError('Transmissões ao vivo ou vídeos sem duração fixa não são suportados.', 422);
    }

    const allFormats = Array.isArray(data.streamingData && data.streamingData.adaptiveFormats)
      ? data.streamingData.adaptiveFormats
      : [];
    const audioWithUrl = allFormats.filter(format =>
      typeof format.url === 'string' && /^audio\//.test(String(format.mimeType || '')) && isAllowedAudioUrl(format.url)
    );

    if (!audioWithUrl.length) {
      const hasCipher = allFormats.some(format => format.signatureCipher || format.cipher);
      errors.push(`${client.name}: nenhum stream de áudio direto${hasCipher ? ' (streams exigem decifra de assinatura)' : ''}`);
      continue;
    }

    const mp4Formats = audioWithUrl.filter(format => String(format.mimeType).startsWith('audio/mp4'));
    const pool = mp4Formats.length ? mp4Formats : audioWithUrl;
    pool.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

    // YouTube sometimes hands out stream URLs that resolve fine but answer 403
    // on download (e.g. newer client versions). Probe the best candidates with
    // the same open range request the proxy uses and keep the first one that
    // actually delivers audio.
    let chosen = null;
    let lastDownloadStatus = 0;
    for (const candidate of pool) {
      let probe;
      try {
        probe = await fetch(candidate.url, {
          method: 'GET',
          headers: {
            'User-Agent': client.userAgent,
            'Accept': '*/*',
            'Range': 'bytes=0-'
          },
          redirect: 'follow',
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
        });
      } catch {
        lastDownloadStatus = 0;
        continue;
      }
      const ok = probe.status === 200 || probe.status === 206;
      try { if (probe.body && probe.body.cancel) await probe.body.cancel(); } catch { /* ignore */ }
      if (ok) { chosen = candidate; break; }
      lastDownloadStatus = probe.status;
    }
    if (!chosen) {
      errors.push(`${client.name}: download do áudio recusado (HTTP ${lastDownloadStatus || 'rede'})`);
      continue;
    }

    return {
      videoId,
      title: String(details.title || 'Vídeo do YouTube').replace(/\s+/g, ' ').trim(),
      author: String(details.author || '').trim(),
      durationSeconds: lengthSeconds,
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      thumbnailProxyUrl: `/api/youtube/thumbnail?id=${videoId}`,
      audio: {
        mimeType: String(chosen.mimeType || 'audio/mp4'),
        bitrate: Number(chosen.bitrate) || 0,
        itag: chosen.itag ?? null,
        contentLength: Number(chosen.contentLength) || 0,
        client: client.name,
        proxyUrl: `/api/youtube/audio?c=${encodeURIComponent(client.name)}&u=${encodeURIComponent(chosen.url)}`
      }
    };
  }

  const unique = [...new Set(errors)];
  const unavailable = unique.length > 0 && unique.every(err => /unavailable|indisponível|not available/i.test(err));
  if (unavailable) {
    throw new YouTubeError('Vídeo indisponível no YouTube (privado, removido ou bloqueado na sua região). Tente outro vídeo ou envie o MP3.', 422);
  }
  throw new YouTubeError(
    `O YouTube não liberou o áudio deste vídeo agora${unique.length ? ` (${unique.join(' · ')})` : ''}. Tente outro vídeo ou envie o MP3.`,
    502
  );
}

/** Run resolve for a parsed payload (used by both Worker and dev-server). */
export async function runYouTubeResolve(payload) {
  try {
    const input = payload && typeof payload === 'object' ? (payload.url || payload.videoId || '') : '';
    const info = await resolveYouTubeAudio(input);
    return { status: 200, body: info };
  } catch (err) {
    if (err instanceof YouTubeError) return { status: err.status || 400, body: { error: err.message } };
    console.error('[Chartools YouTube]', err);
    return { status: 500, body: { error: 'Falha interna ao consultar o YouTube.' } };
  }
}

const MAX_YT_BODY = 8 * 1024;

/** POST /api/youtube — resolve a YouTube link into metadata + audio proxy URL. */
export async function handleYouTubeResolve(request) {
  if (request.method !== 'POST') {
    return json(405, { error: 'Use POST /api/youtube.' }, { Allow: 'POST' });
  }
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_YT_BODY) {
    return json(413, { error: 'Corpo muito grande.' });
  }
  let text;
  try {
    text = await request.text();
  } catch {
    return json(400, { error: 'Não foi possível ler o corpo da requisição.' });
  }
  if (text.length > MAX_YT_BODY) return json(413, { error: 'Corpo muito grande.' });
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return json(400, { error: 'JSON inválido.' });
  }
  const out = await runYouTubeResolve(payload);
  return json(out.status, out.body);
}

/**
 * GET /api/youtube/audio?u=<googlevideo URL>
 * Streams audio only from googlevideo.com hosts (including Range requests).
 */
export async function handleYouTubeAudioProxy(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(405, { error: 'Use GET.' }, { Allow: 'GET, HEAD' });
  }
  const url = new URL(request.url);
  const target = url.searchParams.get('u') || '';
  if (!isAllowedAudioUrl(target)) {
    return json(400, { error: 'URL de áudio inválida (apenas googlevideo.com).' });
  }

  // googlevideo throttles plain 200 downloads heavily; an open range (bytes=0-)
  // returns a fast 206 with the full length and Content-Range.
  const range = request.headers.get('range') || 'bytes=0-';
  // Stream URLs are tied to the client that resolved them: reuse that client's
  // User-Agent, with a couple of fallbacks in case the CDN still refuses it.
  const clientName = url.searchParams.get('c') || '';
  const candidates = [...new Set([CLIENT_UAS[clientName] || GOOGLEVIDEO_UA, GOOGLEVIDEO_UA, CHROME_UA])];

  let upstream = null;
  let lastError = '';
  for (const userAgent of candidates) {
    let response;
    try {
      response = await fetch(target, {
        method: 'GET',
        headers: { 'User-Agent': userAgent, Accept: '*/*', Range: range },
        redirect: 'follow'
      });
    } catch (err) {
      lastError = err && err.message ? err.message : 'rede';
      continue;
    }
    if (response.status === 200 || response.status === 206) {
      upstream = response;
      break;
    }
    if (!upstream) upstream = response;
    try { if (response.body && response.body.cancel) await response.body.cancel(); } catch { /* ignore */ }
  }
  if (!upstream || !(upstream.status === 200 || upstream.status === 206)) {
    if (lastError) return json(502, { error: `Falha ao buscar o áudio no YouTube: ${lastError}` });
    return json(502, { error: `O YouTube recusou o download do áudio (HTTP ${upstream ? upstream.status : 0}). Tente outro vídeo ou envie o MP3.` });
  }

  const outHeaders = new Headers();
  outHeaders.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  outHeaders.set('Cache-Control', 'no-store');
  const contentLength = upstream.headers.get('content-length');
  if (contentLength) outHeaders.set('Content-Length', contentLength);
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) outHeaders.set('Content-Range', contentRange);
  outHeaders.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders
  });
}

const THUMBNAIL_NAMES = ['maxresdefault.jpg', 'sddefault.jpg', 'hqdefault.jpg'];

/**
 * GET /api/youtube/thumbnail?id=<videoId>
 * Same-origin proxy for the video thumbnail (used as the draft background).
 * Tries the 16:9 maxres/sd images first and falls back to the classic 4:3 hq.
 */
export async function handleYouTubeThumbnail(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(405, { error: 'Use GET.' }, { Allow: 'GET, HEAD' });
  }
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!isValidVideoId(id)) {
    return json(400, { error: 'ID de vídeo inválido para a thumbnail.' });
  }

  for (const name of THUMBNAIL_NAMES) {
    let upstream;
    try {
      upstream = await fetch(`https://i.ytimg.com/vi/${id}/${name}`, {
        headers: {
          'User-Agent': CHROME_UA,
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Referer': 'https://www.youtube.com/'
        },
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
      });
    } catch {
      continue;
    }
    if (!upstream.ok) continue;
    const type = String(upstream.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) continue;
    let bytes;
    try {
      bytes = new Uint8Array(await upstream.arrayBuffer());
    } catch {
      continue;
    }
    // Missing maxres sizes answer with a tiny placeholder; treat it as missing.
    if (bytes.byteLength < 512) continue;
    const headers = {
      'Content-Type': type,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'public, max-age=86400'
    };
    return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers });
  }
  return json(404, { error: 'Thumbnail não encontrada para este vídeo.' });
}
