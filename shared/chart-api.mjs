// HTTP layer shared by the Cloudflare Worker and the local dev server.
// The heavy lifting stays in chart-gen.mjs; this module only validates transport.

import { generateChartsFromFeatures, ChartGenerationError } from './chart-gen.mjs';

export const CHART_API_MAX_BYTES = 512 * 1024;

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

/** Run the chart generator on an already-parsed JSON payload. */
export function runChartPayload(payload) {
  try {
    return { status: 200, body: generateChartsFromFeatures(payload) };
  } catch (err) {
    if (err instanceof ChartGenerationError) {
      return { status: err.status || 400, body: { error: err.message } };
    }
    console.error('[Chartools API]', err);
    return { status: 500, body: { error: 'Falha interna ao gerar o rascunho.' } };
  }
}

/** Cloudflare Workers fetch handler for POST /api/chart. */
export async function handleChartApi(request) {
  if (request.method !== 'POST') {
    return json(405, { error: 'Use POST /api/chart.' }, { Allow: 'POST' });
  }
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > CHART_API_MAX_BYTES) {
    return json(413, { error: 'Payload muito grande (máx. 512 KB).' });
  }
  let text;
  try {
    text = await request.text();
  } catch {
    return json(400, { error: 'Não foi possível ler o corpo da requisição.' });
  }
  if (text.length > CHART_API_MAX_BYTES) {
    return json(413, { error: 'Payload muito grande (máx. 512 KB).' });
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return json(400, { error: 'JSON inválido.' });
  }
  const result = runChartPayload(payload);
  return json(result.status, result.body);
}
