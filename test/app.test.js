import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { parsePostUrl, extractPost, isMediaUrl, limitedFetch } from '../lib/extractor.js';
import { makeZip } from '../lib/zip.js';
import { browserMediaScript } from '../lib/chrome.js';
import { runInNewContext } from 'node:vm';

const cdn = 'https://scontent.cdninstagram.com';
const video = (position, width = 1080) => ({ media_type: 2, video_versions: [{ url: `${cdn}/${position}.mp4`, width, height: 1920 }], image_versions2: { candidates: [{ url: `${cdn}/${position}-large.jpg`, width: 1080 }, { url: `${cdn}/${position}-cover.jpg`, width: 320 }] } });
function page(post) { return `<script nonce="abc" type="application/json" data-sjs>${JSON.stringify({ data: { posts: [{ code: 'recommended', ...video('wrong') }, post] } }).replaceAll('<', '\\u003c')}</script>`; }
const fixture = { code: 'DfOyLOwE-9C', user: { username: 'braincell404notfound' }, caption: { text: '<script>alert(1)</script>' }, carousel_media: [video('one'), video('two'), { media_type: 1, image_versions2: { candidates: [{ url: `${cdn}/three.jpg`, width: 800, height: 600 }] } }] };
const sampleUrl = 'https://www.threads.com/@braincell404notfound/post/DfOyLOwE-9C';

test('Chrome helper reads only the specified post media and does not export unrelated fields', () => {
  const secretMarker = 'unrelated-field';
  const script = browserMediaScript(sampleUrl, fixture.code);
  const context = { URL, location: new URL(sampleUrl), document: { querySelectorAll: () => [{ textContent: JSON.stringify({ posts: [{ ...fixture, unrelated: secretMarker }, { ...fixture, code: 'other' }, { ...fixture, user: { is_private: true } }] }) }] } };
  const result = runInNewContext(script, context);
  const posts = JSON.parse(result);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].code, fixture.code);
  assert.equal(posts[0].carousel_media.length, 3);
  assert.ok(!result.includes(secretMarker));
  assert.equal(runInNewContext(script, { ...context, location: new URL('https://www.threads.com/@other/post/other') }), '[]');
});

test('validates Threads URLs, normalizes aliases and strips tracking', () => {
  assert.equal(parsePostUrl('https://threads.net/@user/post/ABC?x=1#h').url, 'https://www.threads.com/@user/post/ABC');
  assert.equal(parsePostUrl('https://threads.com/t/ABC').code, 'ABC');
  for (const url of ['http://threads.com/t/A', 'https://threads.com.evil.test/t/A', 'https://threads.com/@user', 'https://user:pass@threads.com/t/A', 'https://threads.com:444/t/A', 'file:///etc/passwd', 'https://127.0.0.1/t/A']) assert.throws(() => parsePostUrl(url));
});
const instagramUrl = 'https://www.instagram.com/reels/DgUOLeBPEzB/';
const instagramPost = { shortcode: 'DgUOLeBPEzB', is_video: true, video_url: `${cdn}/reel.mp4`, dimensions: { width: 720, height: 1280 }, owner: { username: 'creator' }, display_url: `${cdn}/reel-cover.jpg` };
const xCode = '2128841138258014399';
const xUrl = `https://x.com/example/status/${xCode}`;
const xMedia = { type: 'animated_gif', media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/animation-cover.jpg', original_info: { width: 480, height: 510 }, video_info: { variants: [
  { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/test.m3u8' },
  { content_type: 'video/mp4', url: 'https://video.twimg.com/low.mp4', bitrate: 100 },
  { content_type: 'video/mp4', url: 'https://video.twimg.com/high.mp4', bitrate: 200 },
  { content_type: 'video/mp4', url: 'https://video.twimg.com.example.com/wrong.mp4', bitrate: 999 },
] } };
const xPost = { rest_id: xCode, core: { user_results: { result: { core: { screen_name: 'example' } } } }, details: { full_text: 'test post' }, media_entities2: [xMedia, { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/picture.jpg', original_info: { width: 100, height: 200 } }] };
function xPage(post) {
  const payload = { data: { tweet_result_by_rest_id: { rest_id: post.rest_id, result: post }, reply: { rest_id: '123', media_entities2: [{ ...xMedia, video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/reply.mp4' }] } }] } } };
  return `<script data-tsr-stream-part>stream({data:${JSON.stringify(JSON.stringify(payload))}});</script>`;
}
test('X and Twitter status URLs normalize without losing precision', () => {
  assert.deepEqual(parsePostUrl(`https://twitter.com/example/status/${xCode}/video/1?s=20`), { url: xUrl, code: xCode, platform: 'x' });
  for (const url of ['https://x.com/example', 'https://x.com.evil.test/test/status/1', 'http://x.com/test/status/1', 'https://x.com/test/status/not-a-number']) assert.throws(() => parsePostUrl(url));
});
test('X streamed post data selects trusted highest-bitrate MP4, GIF and photo; excludes replies', () => {
  const post = extractPost(xPage(xPost), xCode, 'x');
  assert.equal(post.author, 'example');
  assert.equal(post.caption, 'test post');
  assert.deepEqual(post.media.map(m => m.source), ['https://video.twimg.com/high.mp4', 'https://pbs.twimg.com/media/picture.jpg']);
  assert.equal(post.media[0].thumbnailSource, xMedia.media_url_https);
  assert.equal(post.media[0].height, 510);
  assert.throws(() => extractPost(xPage(xPost), '999', 'x'), /找不到/);
  assert.throws(() => extractPost(xPage({ ...xPost, media_entities2: [{ ...xMedia, video_info: { variants: [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/test.m3u8' }] } }] }), xCode, 'x'), /找不到/);
});
test('X legacy media JSON is supported', () => {
  const post = { rest_id: xCode, legacy: { full_text: 'legacy', extended_entities: { media: [{ ...xMedia, type: 'video' }] } } };
  assert.equal(extractPost(`<script type="application/json">${JSON.stringify(post)}</script>`, xCode, 'x').media[0].source, 'https://video.twimg.com/high.mp4');
});
test('Instagram Reel aliases and post URLs normalize; unrelated URLs are rejected', () => {
  assert.deepEqual(parsePostUrl(instagramUrl + '?igsh=abc'), { url: 'https://www.instagram.com/reel/DgUOLeBPEzB/', code: 'DgUOLeBPEzB', platform: 'instagram' });
  assert.equal(parsePostUrl('https://instagram.com/p/ABC/').platform, 'instagram');
  for (const url of ['https://instagram.com/creator/', 'https://instagram.com.evil.test/reel/ABC/', 'https://instagram.com:444/reel/ABC/']) assert.throws(() => parsePostUrl(url));
});
test('Instagram shortcode media and carousel formats are supported', () => {
  const post = extractPost(page(instagramPost), instagramPost.shortcode, 'instagram');
  assert.equal(post.author, 'creator');
  assert.equal(post.media[0].source, `${cdn}/reel.mp4`);
  assert.equal(post.media[0].width, 720);
  assert.equal(post.media[0].thumbnailSource, `${cdn}/reel-cover.jpg`);
  assert.throws(() => extractPost(page(instagramPost), 'wrong', 'instagram'));
  assert.deepEqual(extractPost(page({ shortcode: 'ABC', edge_sidecar_to_children: { edges: [{ node: instagramPost }, { node: { display_url: `${cdn}/pic.jpg` } }] } }), 'ABC', 'instagram').media.map(m => m.type), ['video', 'image']);
});
test('multiple videos become distinct entries; recommendations are excluded', () => {
  const post = extractPost(page(fixture), fixture.code);
  assert.equal(post.media.length, 3);
  assert.deepEqual(post.media.map(m => m.type), ['video', 'video', 'image']);
  assert.deepEqual(post.media.map(m => m.position), [1, 2, 3]);
  assert.deepEqual(post.media.map(m => m.thumbnailSource), [`${cdn}/one-cover.jpg`, `${cdn}/two-cover.jpg`, `${cdn}/three.jpg`]);
  assert.ok(!post.media.some(m => m.source.includes('wrong')));
  assert.throws(() => extractPost(page(fixture), 'missing'), /找不到/);
  const single = extractPost(page({ code: 'single', ...video('single') }), 'single');
  assert.equal(single.media.length, 1);
  assert.equal(single.media[0].type, 'video');
});
test('chooses highest available progressive resolution; excludes untrusted media and DASH thumbnails', () => {
  const post = { code: 'A', ...video('low', 360) };
  post.video_versions.push({ url: `${cdn}/high.mp4`, width: 1080, height: 1920 }, { url: 'http://localhost/private', width: 9000, height: 9000 });
  assert.equal(extractPost(page(post), 'A').media[0].source, `${cdn}/high.mp4`);
  assert.throws(() => extractPost(page({ code: 'A', media_type: 2, video_versions: [], image_versions2: { candidates: [{ url: `${cdn}/thumb.jpg` }] } }), 'A'), /沒有可下載/);
  assert.ok(!isMediaUrl('https://cdninstagram.com.evil.test/a.mp4'));
});
test('downloads inline video attached to a text post under the requested shortcode', () => {
  const code = 'DgB7WCkkem8';
  const post = {
    code, media_type: 19, video_versions: null, carousel_media: null,
    image_versions2: { candidates: [] },
    user: { username: 'viparmy1013' }, caption: { text: '貼文內容' },
    text_post_app_info: {
      linked_inline_media: {
        code: 'DfL7mgugqHm', media_type: 2, original_width: 1276, original_height: 720,
        video_versions: [{ url: `${cdn}/inline.mp4`, type: 101 }], image_versions2: { candidates: [{ url: `${cdn}/inline-cover.jpg`, width: 320 }] }
      }
    }
  };
  const result = extractPost(page(post), code);
  assert.equal(result.code, code);
  assert.equal(result.author, 'viparmy1013');
  assert.equal(result.caption, '貼文內容');
  assert.deepEqual(result.media, [{
    source: `${cdn}/inline.mp4`, type: 'video', extension: 'mp4',
    width: 1276, height: 720, position: 1, thumbnailSource: `${cdn}/inline-cover.jpg`
  }]);
});
test('rejects redirects to internal addresses and oversized responses', async () => {
  await assert.rejects(limitedFetch(sampleUrl, { limit: 1024, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }) }), /不支援/);
  await assert.rejects(limitedFetch(sampleUrl, { limit: 3, fetchImpl: async () => new Response('1234') }), /大小限制/);
  await assert.rejects(limitedFetch(`${cdn}/a.mp4`, { limit: 1024, media: true, fetchImpl: async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }) }), /媒體檔案/);
  await assert.rejects(limitedFetch('https://video.twimg.com/example.mp4', { platform: 'x', media: true, limit: 1024, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://video.twimg.com.example.test/file.mp4' } }) }), /不支援/);
});
test('ZIP has valid central directory, filenames and stored payload', () => {
  const zip = makeZip([{ name: 'video.mp4', data: Buffer.from('123456789') }]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt32LE(14), 0xcbf43926);
  assert.equal(zip.subarray(30, 39).toString(), 'video.mp4');
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), 1);
  assert.equal(zip.readUInt32LE(zip.readUInt32LE(zip.length - 6)), 0x02014b50);
});
test('request handler flow: static page → resolve → preview/download → ZIP → delete', async t => {
  const cacheRoot = await mkdtemp(path.join(os.tmpdir(), 'threadsave-test-')); let mediaFetches = 0, thumbnailFetches = 0;
  let chromeReads = 0;
  const server = createApp({ cacheRoot, chromeResolver: async parsed => {
    chromeReads++;
    return extractPost(page({ ...fixture, code: parsed.code }), parsed.code);
  }, fetchImpl: async url => {
    if (url.hostname === 'x.com') return new Response(xPage(xPost), { headers: { 'content-type': 'text/html' } });
    if (url.hostname === 'www.instagram.com') return new Response(page(instagramPost), { headers: { 'content-type': 'text/html' } });
    if (String(url).includes('threads.com')) return new Response(page(fixture), { headers: { 'content-type': 'text/html' } });
    if (String(url).endsWith('-cover.jpg')) thumbnailFetches++; else mediaFetches++;
    return new Response(String(url).endsWith('.jpg') ? Buffer.from([0xff, 0xd8, 0xff]) : Buffer.from('test-video-bytes'), { headers: { 'content-type': String(url).endsWith('.jpg') ? 'image/jpeg' : 'video/mp4' } });
  } });
  t.after(async () => { server.emit('close'); await rm(cacheRoot, { recursive: true, force: true }); });
  // Exercise the real Node request handler without binding a port (sandbox forbids listen).
  const localFetch = (url, options = {}) => new Promise((resolve, reject) => {
    const req = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    req.url = url || '/'; req.method = options.method || 'GET';
    req.socket = { remoteAddress: options.remoteAddress || '127.0.0.1' };
    req.headers = Object.fromEntries(Object.entries({ host: 'localhost', ...options.headers }).map(([k, v]) => [k.toLowerCase(), v]));
    const chunks = [], headers = new Headers(); let status = 200;
    const res = new Writable({ write(chunk, encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
    res.setHeader = (key, value) => headers.set(key, value);
    res.writeHead = (code, fields) => { status = code; for (const [key, value] of Object.entries(fields || {})) headers.set(key, String(value)); res.headersSent = true; };
    res.on('error', reject); res.on('finish', () => resolve(new Response(Buffer.concat(chunks), { status, headers })));
    server.emit('request', req, res);
  });
  const send = (url, payload) => localFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const index = await localFetch('/'); assert.equal(index.status, 200); assert.match(await index.text(), /下載列表/);
  const resolve = await send('/api/resolve', { urls: [sampleUrl, 'https://evil.test/a', instagramUrl, xUrl] }); const data = await resolve.json();
  assert.equal(data.results[0].media.length, 3); assert.ok(data.results[1].error);
  assert.equal(data.results[2].media[0].platform, 'instagram');
  assert.equal(data.results[3].media[0].platform, 'x');
  assert.equal(data.results[3].media.length, 2);
  assert.ok(!JSON.stringify(data).includes('twimg.com'));
  assert.ok(!JSON.stringify(data).includes(cdn));
  const item = data.results[0].media[0];
  const thumbnail = await localFetch(item.thumbnailUrl);
  assert.equal(thumbnail.status, 200); assert.equal(thumbnail.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(new Uint8Array(await thumbnail.arrayBuffer()), new Uint8Array([0xff, 0xd8, 0xff]));
  assert.equal(mediaFetches, 0, 'thumbnail does not download full video');
  assert.equal(thumbnailFetches, 1);
  const igThumbnail = await localFetch(data.results[2].media[0].thumbnailUrl);
  assert.equal(igThumbnail.status, 200); await igThumbnail.arrayBuffer();
  const xThumbnail = await localFetch(data.results[3].media[0].thumbnailUrl);
  assert.equal(xThumbnail.status, 200); await xThumbnail.arrayBuffer();
  const preview = await localFetch(item.downloadUrl + '?preview=1'); assert.equal(preview.status, 200); assert.match(preview.headers.get('content-disposition'), /^inline/); assert.equal(await preview.text(), 'test-video-bytes');
  const download = await localFetch(item.downloadUrl); assert.match(download.headers.get('content-disposition'), /attachment; filename="DfOyLOwE-9C_01.mp4"/); await download.arrayBuffer();
  assert.equal(mediaFetches, 1, 'download reuses generated file');
  const xPreview = await localFetch(data.results[3].media[0].downloadUrl + '?preview=1');
  assert.equal(xPreview.status, 200); assert.equal(xPreview.headers.get('content-type'), 'video/mp4'); await xPreview.arrayBuffer();
  const zipResponse = await send(`/api/jobs/${data.jobId}/zip`, { ids: [ ...data.results[0].media, ...data.results[2].media, ...data.results[3].media ].map(m => m.id) });
  assert.equal(zipResponse.status, 200); assert.equal(zipResponse.headers.get('content-type'), 'application/zip');
  const zip = Buffer.from(await zipResponse.arrayBuffer()); assert.equal(zip.readUInt16LE(zip.length - 12), 6);
  assert.equal((await send(`/api/jobs/${data.jobId}/zip`, { ids: ['invalid'] })).status, 400);
  assert.equal((await localFetch('/api/resolve', { method: 'POST', headers: { Origin: 'https://evil.test' }, body: '{}' })).status, 403);
  assert.equal((await send('/api/resolve', { urls: [] })).status, 400);
  assert.equal((await localFetch('/api/jobs/' + data.jobId, { method: 'DELETE' })).status, 200);
  assert.equal((await localFetch(item.downloadUrl)).status, 404);
  assert.equal((await localFetch(item.thumbnailUrl)).status, 404);
  const missingPost = 'https://www.threads.com/@example/post/MISSING';
  const chromeOptions = { method: 'POST', headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [missingPost], chromeAssist: true }) };
  assert.equal((await localFetch('/api/resolve', { ...chromeOptions, remoteAddress: '192.168.1.2' })).status, 403);
  assert.equal((await send('/api/resolve', { urls: [missingPost], chromeAssist: true })).status, 403);
  assert.equal(chromeReads, 0);
  const chromeResult = await (await localFetch('/api/resolve', chromeOptions)).json();
  assert.equal(chromeResult.results[0].media.length, 3);
  assert.equal(chromeReads, 1);
});
