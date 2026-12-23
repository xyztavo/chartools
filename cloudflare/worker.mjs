// Chartools — Cloudflare Worker
// Serves the static app through the ASSETS binding and hosts POST /api/chart
// (rule-based MP3 draft generation; no LLM, no external services).

import { handleChartApi } from './shared/chart-api.mjs';
import { handleYouTubeResolve, handleYouTubeAudioProxy, handleYouTubeThumbnail } from './shared/youtube.mjs';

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/chart') return handleChartApi(request);
    if (url.pathname === '/api/youtube') return handleYouTubeResolve(request);
    if (url.pathname === '/api/youtube/audio') return handleYouTubeAudioProxy(request);
    if (url.pathname === '/api/youtube/thumbnail') return handleYouTubeThumbnail(request);
    if (url.pathname.startsWith('/api/')) return json(404, { error: 'not_found' });
    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  }
};
