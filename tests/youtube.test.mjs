import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseYouTubeVideoId,
  resolveYouTubeAudio,
  handleYouTubeResolve,
  handleYouTubeAudioProxy,
  handleYouTubeThumbnail,
  YouTubeError
} from '../shared/youtube.mjs';

test('parseYouTubeVideoId accepts common YouTube URL shapes and rejects others', () => {
  const id = 'dQw4w9WgXcQ';
  const good = [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&t=42s&list=RD${id}`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?si=abc`,
    `youtu.be/${id}`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    id,
    `  ${id}  `
  ];
  for (const input of good) assert.equal(parseYouTubeVideoId(input), id, input);

  const bad = [
    '', '   ', 'https://example.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch', 'https://www.youtube.com/channel/UC123', 'https://youtu.be/',
    'not a url', null, undefined, 'dQw4w9WgXcQextra'
  ];
  for (const input of bad) assert.equal(parseYouTubeVideoId(input), null, String(input));
});

function fakePlayerResponse(overrides = {}) {
  return {
    playabilityStatus: { status: 'OK' },
    videoDetails: {
      videoId: 'dQw4w9WgXcQ',
      title: 'Test Video (Official Audio)',
      author: 'Test Artist - Topic',
      lengthSeconds: '213',
      isLiveContent: false,
      ...overrides.videoDetails
    },
    streamingData: {
      adaptiveFormats: overrides.formats || [
        { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 50152, contentLength: '1300631', url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=139' },
        { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 136544, contentLength: '3433755', url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=251' },
        { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130677, contentLength: '3449447', url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140' },
        { itag: 137, mimeType: 'video/mp4; codecs="avc1"', bitrate: 4000000, url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=137' }
      ]
    },
    ...overrides
  };
}

async function withMockedFetch(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('resolveYouTubeAudio picks the highest-bitrate AAC stream and builds a same-origin proxy URL', async () => {
  let requestedUrl = '';
  let requestBody = null;
  let probeRange = '';
  const info = await withMockedFetch(async (url, init) => {
    if (String(url).includes('/youtubei/v1/player')) {
      requestedUrl = String(url);
      requestBody = JSON.parse(init.body);
      return new Response(JSON.stringify(fakePlayerResponse()), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    probeRange = init && init.headers ? String(init.headers.Range || '') : '';
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: { 'Content-Type': 'audio/mp4' } });
  }, () => resolveYouTubeAudio('https://youtu.be/dQw4w9WgXcQ'));

  assert.match(requestedUrl, /^https:\/\/www\.youtube\.com\/youtubei\/v1\/player\?key=/);
  assert.equal(requestBody.videoId, 'dQw4w9WgXcQ');
  assert.equal(requestBody.context.client.clientName, 'ANDROID_VR');
  assert.equal(info.videoId, 'dQw4w9WgXcQ');
  assert.equal(info.title, 'Test Video (Official Audio)');
  assert.equal(info.author, 'Test Artist - Topic');
  assert.equal(info.durationSeconds, 213);
  assert.equal(info.audio.itag, 140);
  assert.equal(info.audio.mimeType, 'audio/mp4; codecs="mp4a.40.2"');
  assert.equal(info.audio.bitrate, 130677);
  assert.equal(info.audio.contentLength, 3449447);
  assert.ok(info.audio.proxyUrl.startsWith('/api/youtube/audio?c=ANDROID_VR&u='));
  const proxied = decodeURIComponent(info.audio.proxyUrl.split('u=')[1]);
  assert.equal(proxied, 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140');
  assert.equal(info.thumbnailProxyUrl, '/api/youtube/thumbnail?id=dQw4w9WgXcQ');
  assert.equal(probeRange, 'bytes=0-', 'stream candidates are probed with the same range the proxy uses');
});

test('resolveYouTubeAudio handles webm-only, cipher-only, live and error responses', async () => {
  // Only WebM/Opus available -> picks highest bitrate acceptable audio anyway.
  const webmOnly = await withMockedFetch(async () => new Response(JSON.stringify(fakePlayerResponse({
    formats: [
      { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 49496, url: 'https://rr1---sn-test.googlevideo.com/a' },
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 136544, url: 'https://rr1---sn-test.googlevideo.com/b' }
    ]
  })), { status: 200 }), () => resolveYouTubeAudio('dQw4w9WgXcQ'));
  assert.equal(webmOnly.audio.itag, 251);

  // Formats protected by signatureCipher (no direct url) are rejected.
  const cipherBody = JSON.stringify(fakePlayerResponse({
    formats: [{ itag: 140, mimeType: 'audio/mp4', bitrate: 130000, signatureCipher: 's=abc' }]
  }));
  await assert.rejects(
    () => withMockedFetch(async () => new Response(cipherBody, { status: 200 }), () => resolveYouTubeAudio('dQw4w9WgXcQ')),
    err => err instanceof YouTubeError && err.status === 502 && /signature deciphering/.test(err.message)
  );

  // Live streams are rejected with 422 without trying other clients.
  const liveBody = JSON.stringify(fakePlayerResponse({ videoDetails: { isLiveContent: true, lengthSeconds: '0' } }));
  await assert.rejects(
    () => withMockedFetch(async () => new Response(liveBody, { status: 200 }), () => resolveYouTubeAudio('dQw4w9WgXcQ')),
    err => err instanceof YouTubeError && err.status === 422
  );

  // If every client says the video is unavailable, surface a clear 422.
  const unavailableBody = JSON.stringify({ playabilityStatus: { status: 'ERROR', reason: 'Video unavailable' } });
  await assert.rejects(
    () => withMockedFetch(async () => new Response(unavailableBody, { status: 200 }), () => resolveYouTubeAudio('dQw4w9WgXcQ')),
    err => err instanceof YouTubeError && err.status === 422 && /unavailable/.test(err.message)
  );

  // Invalid links never hit the network.
  await assert.rejects(
    () => withMockedFetch(async () => { throw new Error('should not fetch'); }, () => resolveYouTubeAudio('https://vimeo.com/123')),
    err => err instanceof YouTubeError && err.status === 400
  );
});

test('resolveYouTubeAudio falls through bot-check clients to the first one that returns audio', async () => {
  const requests = [];
  const botBody = JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" } });
  const info = await withMockedFetch(async (url, init) => {
    if (init && typeof init.body === 'string' && init.body.includes('videoId')) {
      requests.push({
        key: new URL(String(url)).searchParams.get('key'),
        body: JSON.parse(init.body),
        headers: init.headers,
        ua: init.headers['User-Agent']
      });
      if (requests.length <= 2) return new Response(botBody, { status: 200 });
      return new Response(JSON.stringify(fakePlayerResponse()), { status: 200 });
    }
    // Stream probe for the resolved candidate.
    return new Response(new Uint8Array([1, 2, 3]), { status: 206 });
  }, () => resolveYouTubeAudio('dQw4w9WgXcQ'));

  assert.equal(requests.length, 3);
  assert.equal(requests[0].body.context.client.clientName, 'ANDROID_VR');
  assert.equal(requests[0].body.context.client.clientVersion, '1.60.19');
  assert.equal(requests[1].body.context.client.clientName, 'iOS');
  assert.equal(requests[1].body.context.client.deviceModel, 'iPhone10,4');
  assert.equal(requests[1].headers['X-Youtube-Client-Name'], '5');
  assert.match(requests[1].ua, /^com\.google\.ios\.youtube\//);
  assert.notEqual(requests[1].key, requests[0].key);
  assert.equal(requests[2].body.context.client.clientName, 'VISIONOS');
  assert.equal(info.audio.itag, 140);
});

test('resolveYouTubeAudio skips stream URLs that answer 403 and keeps probing', async () => {
  const probeStatuses = [];
  const playable = JSON.stringify(fakePlayerResponse({
    formats: [
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 136544, url: 'https://rr1---sn-test.googlevideo.com/broken-webm' },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130677, url: 'https://rr1---sn-test.googlevideo.com/broken-mp4' },
      { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 50152, url: 'https://rr1---sn-test.googlevideo.com/working' }
    ]
  }));
  const info = await withMockedFetch(async (url, init) => {
    if (String(url).includes('/youtubei/v1/player')) return new Response(playable, { status: 200 });
    const target = String(url);
    if (!target.includes('googlevideo.com')) return new Response('', { status: 404 });
    if (target.endsWith('/broken-mp4')) { probeStatuses.push(403); return new Response('nope', { status: 403 }); }
    if (target.endsWith('/broken-webm')) { probeStatuses.push(403); return new Response('nope', { status: 403 }); }
    probeStatuses.push(206);
    return new Response(new Uint8Array([1, 2, 3]), { status: 206 });
  }, () => resolveYouTubeAudio('dQw4w9WgXcQ'));
  // Audio-only MP4 candidates are preferred over WebM; the 403 MP4 is skipped.
  assert.deepEqual(probeStatuses, [403, 206]);
  assert.equal(info.audio.itag, 139);
  assert.match(decodeURIComponent(info.audio.proxyUrl), /working/);
});

test('resolveYouTubeAudio falls through clients whose stream URLs are all rejected', async () => {
  const brokenBody = JSON.stringify(fakePlayerResponse()); // ANDROID_VR response
  let players = 0;
  const iosBody = JSON.stringify({
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Via iOS', author: 'Artist', lengthSeconds: '200', isLiveContent: false },
    streamingData: {
      adaptiveFormats: [
        { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130677, contentLength: 1234, url: 'https://rr1---sn-test.googlevideo.com/ios-working' }
      ]
    }
  });
  const info = await withMockedFetch(async (url, init) => {
    const target = String(url);
    if (target.includes('/youtubei/v1/player')) {
      players++;
      const body = JSON.parse(init.body).context.client.clientName === 'iOS' ? iosBody : brokenBody;
      return new Response(body, { status: 200 });
    }
    if (target.endsWith('/ios-working')) return new Response(new Uint8Array([1, 2]), { status: 206 });
    return new Response('forbidden', { status: 403 });
  }, () => resolveYouTubeAudio('dQw4w9WgXcQ'));
  assert.equal(players, 2, 'ANDROID_VR is skipped, iOS succeeds');
  assert.equal(info.audio.itag, 140);
  assert.equal(info.title, 'Via iOS');
});

test('resolveYouTubeAudio reports bot checks clearly when every client is challenged', async () => {
  const botBody = JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" } });
  let calls = 0;
  await assert.rejects(
    () => withMockedFetch(async () => { calls++; return new Response(botBody, { status: 200 }); }, () => resolveYouTubeAudio('dQw4w9WgXcQ')),
    err => err instanceof YouTubeError && err.status === 502 && /did not release audio/.test(err.message) && /not a bot/.test(err.message)
  );
  assert.ok(calls >= 2, `expected fallback across clients, got ${calls} request(s)`);
});

test('YouTube HTTP handlers validate methods, JSON and proxy hosts', async () => {
  const getResolve = await handleYouTubeResolve(new Request('https://example.test/api/youtube', { method: 'GET' }));
  assert.equal(getResolve.status, 405);

  const badJson = await handleYouTubeResolve(new Request('https://example.test/api/youtube', { method: 'POST', body: '{oops' }));
  assert.equal(badJson.status, 400);

  const badLink = await handleYouTubeResolve(new Request('https://example.test/api/youtube', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/nope' })
  }));
  assert.equal(badLink.status, 400);
  assert.match((await badLink.json()).error, /Invalid YouTube link/);

  const resolveOk = await withMockedFetch(async () => new Response(JSON.stringify(fakePlayerResponse()), { status: 200 }), () =>
    handleYouTubeResolve(new Request('https://example.test/api/youtube', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    }))
  );
  assert.equal(resolveOk.status, 200);
  assert.equal((await resolveOk.json()).videoId, 'dQw4w9WgXcQ');

  // Proxy refuses non-googlevideo URLs and non-GET methods without fetching.
  let fetched = false;
  await withMockedFetch(async () => { fetched = true; return new Response('x'); }, async () => {
    const badHost = await handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio?u=' + encodeURIComponent('https://evil.example/audio')));
    assert.equal(badHost.status, 400);
    const httpHost = await handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio?u=' + encodeURIComponent('http://rr1.googlevideo.com/audio')));
    assert.equal(httpHost.status, 400);
    const evilSub = await handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio?u=' + encodeURIComponent('https://googlevideo.com.evil.example/audio')));
    assert.equal(evilSub.status, 400);
    const post = await handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio', { method: 'POST' }));
    assert.equal(post.status, 405);
  });
  assert.equal(fetched, false);

  // Allowed proxy forwards range and response metadata.
  const target = 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140';
  let upstreamHeaders = null;
  const okProxy = await withMockedFetch(async (url, init) => {
    assert.equal(String(url), target);
    upstreamHeaders = init.headers;
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '4', 'Content-Range': 'bytes 0-3/346', 'Accept-Ranges': 'bytes' }
    });
  }, () => handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio?u=' + encodeURIComponent(target), { headers: { Range: 'bytes=0-3' } })));

  assert.equal(okProxy.status, 206);
  assert.equal(upstreamHeaders.Range, 'bytes=0-3');
  assert.equal(okProxy.headers.get('content-type'), 'audio/mp4');
  assert.equal(okProxy.headers.get('content-range'), 'bytes 0-3/346');
  assert.equal(okProxy.headers.get('cache-control'), 'no-store');
  assert.deepEqual([...new Uint8Array(await okProxy.arrayBuffer())], [1, 2, 3, 4]);

  // The proxy reuses the resolving client's User-Agent (c=...) and retries
  // with fallbacks before giving up.
  const seenUAs = [];
  const iosProxy = await withMockedFetch(async (url, init) => {
    const ua = init.headers['User-Agent'];
    seenUAs.push(ua);
    if (seenUAs.length === 1) return new Response('forbidden', { status: 403 });
    return new Response(new Uint8Array([9, 8, 7]), { status: 206, headers: { 'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-2/3' } });
  }, () => handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio?c=iOS&u=' + encodeURIComponent(target), { headers: { Range: 'bytes=2-4' } })));
  assert.equal(iosProxy.status, 206);
  assert.deepEqual([...new Uint8Array(await iosProxy.arrayBuffer())], [9, 8, 7]);
  assert.equal(seenUAs[0], 'com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)');
  assert.ok(seenUAs.length >= 2 && seenUAs[1] !== seenUAs[0], 'falls back to another User-Agent after a 403');
  assert.ok(seenUAs.every(ua => typeof ua === 'string' && ua.length > 10));

  // Upstream failures become a friendly 502 JSON error.
  const failingProxy = await withMockedFetch(async () => new Response('nope', { status: 403 }), () =>
    handleYouTubeAudioProxy(new Request('https://example.test/api/youtube/audio?u=' + encodeURIComponent(target)))
  );
  assert.equal(failingProxy.status, 502);
  assert.match((await failingProxy.json()).error, /refused the audio download/);
});

test('YouTube thumbnail proxy validates input and falls back from maxres to hqdefault', async () => {
  const post = await handleYouTubeThumbnail(new Request('https://example.test/api/youtube/thumbnail?id=dQw4w9WgXcQ', { method: 'POST' }));
  assert.equal(post.status, 405);
  const bad = await handleYouTubeThumbnail(new Request('https://example.test/api/youtube/thumbnail?id=nope'));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Invalid video ID/);

  const requested = [];
  const big = new Uint8Array(2048);
  big.set([0xff, 0xd8, 0xff, 0xe0]);
  const fallback = await withMockedFetch(async url => {
    requested.push(String(url));
    if (String(url).endsWith('/maxresdefault.jpg')) return new Response('missing', { status: 404 });
    if (String(url).endsWith('/sddefault.jpg')) return new Response(new Uint8Array(64), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }); // tiny placeholder
    return new Response(big, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
  }, () => handleYouTubeThumbnail(new Request('https://example.test/api/youtube/thumbnail?id=dQw4w9WgXcQ')));
  assert.deepEqual(requested, [
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
  ]);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get('content-type'), 'image/jpeg');
  assert.equal(fallback.headers.get('content-length'), '2048');
  assert.match(fallback.headers.get('cache-control'), /max-age/);
  assert.equal((await fallback.arrayBuffer()).byteLength, 2048);

  // First usable candidate wins; HEAD returns headers without a body.
  const hq = new Uint8Array(1024);
  hq.set([0xff, 0xd8, 0xff, 0xe0]);
  const headRequested = [];
  const head = await withMockedFetch(async url => {
    headRequested.push(String(url));
    if (String(url).endsWith('/maxresdefault.jpg')) return new Response(hq, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    return new Response('nope', { status: 404 });
  }, () => handleYouTubeThumbnail(new Request('https://example.test/api/youtube/thumbnail?id=dQw4w9WgXcQ', { method: 'HEAD' })));
  assert.deepEqual(headRequested, ['https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg']);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '1024');
  assert.equal(await head.text(), '');

  // All candidates failing becomes a friendly 404.
  const none = await withMockedFetch(async () => new Response('nope', { status: 404 }), () =>
    handleYouTubeThumbnail(new Request('https://example.test/api/youtube/thumbnail?id=dQw4w9WgXcQ'))
  );
  assert.equal(none.status, 404);
  assert.match((await none.json()).error, /Thumbnail not found/);
});
