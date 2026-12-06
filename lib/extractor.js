export class AppError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

export function parsePostUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new AppError('請輸入完整的 Threads、Instagram 或 X 貼文網址。', 400); }
  if (!isPostOrigin(url)) {
    throw new AppError('僅支援 Threads、Instagram 或 X 的 HTTPS 公開貼文網址。', 400);
  }
  if (isXHost(url.hostname)) {
    const match = url.pathname.match(/^\/([A-Za-z0-9_]+)\/status\/(\d{1,20})(?:\/video\/\d+|\/photo\/\d+)?\/?$/);
    if (!match) throw new AppError('請貼上 X 貼文網址（/帳號/status/數字）。', 400);
    return { url: `https://x.com/${match[1]}/status/${match[2]}`, code: match[2], platform: 'x' };
  }
  if (/^(www\.)?instagram\.com$/.test(url.hostname)) {
    const match = url.pathname.match(/^\/(p|reels?|tv)\/([\w-]+)\/?$/);
    if (!match) throw new AppError('請貼上 Instagram 貼文或 Reel 網址。', 400);
    const [, kind, code] = match;
    return { url: `https://www.instagram.com/${kind === 'reels' ? 'reel' : kind}/${code}/`, code, platform: 'instagram' };
  }
  const match = url.pathname.match(/^\/@([^/]+)\/post\/([\w-]+)\/?$/) || url.pathname.match(/^\/t\/([\w-]+)\/?$/);
  if (!match) throw new AppError('請貼上貼文網址（/@帳號/post/代碼），不支援個人頁面或分享短網址。', 400);
  const code = match.at(-1);
  url.hostname = 'www.threads.com'; url.search = ''; url.hash = '';
  return { url: url.href, code, platform: 'threads' };
}

function isPostOrigin(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && (/^(www\.)?(threads\.(com|net)|instagram\.com)$/.test(url.hostname) || isXHost(url.hostname));
}

function isXHost(host) { return /^(www\.)?(x|twitter)\.com$/.test(host); }

export function isMediaUrl(input, platform = 'threads') {
  try {
    const u = new URL(input);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && (platform === 'x' ? /^(pbs|video)\.twimg\.com$/.test(u.hostname) : /\.(cdninstagram\.com|fbcdn\.net)$/.test(u.hostname));
  } catch { return false; }
}

function best(versions) {
  return (Array.isArray(versions) ? versions : []).filter(v => isMediaUrl(v?.url))
    .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0];
}

function cover(item, fallback) {
  const candidates = [
    ...(Array.isArray(item?.image_versions2?.candidates) ? item.image_versions2.candidates : []),
    ...(Array.isArray(item?.thumbnail_resources) ? item.thumbnail_resources.map(v => ({ url: v.src, width: v.config_width, height: v.config_height })) : []),
    { url: item?.thumbnail_src }, { url: item?.display_url }, { url: item?.thumbnail_url },
  ].filter(v => isMediaUrl(v?.url));
  // Prefer the smallest available cover at least 240 px wide, rather than downloading full-resolution photos.
  const sorted = candidates.sort((a, b) => (a.width || Infinity) - (b.width || Infinity));
  return (sorted.find(v => v.width >= 240) || sorted[0])?.url || fallback;
}

function linkedMedia(post) {
  return post.text_post_app_info?.linked_inline_media;
}

export function extractPost(html, code, platform = 'threads') {
  if (platform === 'x') return extractXPost(html, code);
  const posts = [];
  function walk(root) {
    const stack = [root];
    while (stack.length) {
      const value = stack.pop();
      if (!value || typeof value !== 'object') continue;
      if ((value.code === code || (platform === 'instagram' && value.shortcode === code)) && ('video_versions' in value || 'carousel_media' in value || 'image_versions2' in value || linkedMedia(value) || (platform === 'instagram' && ('video_url' in value || 'display_url' in value || 'edge_sidecar_to_children' in value)))) posts.push(value);
      for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child);
    }
  }
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\btype\s*=\s*["']application\/json["']/i.test(match[1])) continue;
    try { walk(JSON.parse(match[2])); } catch { /* Unrelated scripts may not contain valid JSON. */ }
  }
  // Only the requested shortcode is accepted: replies/recommendations must never become results.
  const post = posts.find(p => p.carousel_media?.length || p.video_versions?.length || p.video_url || p.edge_sidecar_to_children?.edges?.length)
    || posts.find(p => best(linkedMedia(p)?.video_versions)) || posts[0];
  if (!post) throw new AppError('找不到這篇貼文的媒體資料。可能需要登入、貼文非公開或已刪除，也可能是平台限制存取。');
  const entries = post.carousel_media?.length ? post.carousel_media : post.edge_sidecar_to_children?.edges?.map(edge => edge.node).filter(Boolean) || [post];
  const media = entries.flatMap((item, index) => {
    const video = best(item.video_versions) || (platform === 'instagram' && best([{ url: item.video_url, ...item.dimensions }]));
    const image = best(item.image_versions2?.candidates) || (platform === 'instagram' && best([{ url: item.display_url, ...item.dimensions }]));
    const chosen = video || image;
    if (!chosen) return [];
    // A video with only a thumbnail is not a downloadable image.
    if (!video && (item.media_type === 2 || item.is_video || item.video_dash_manifest)) return [];
    return [{ source: chosen.url, type: video ? 'video' : 'image', extension: video ? 'mp4' : 'jpg',
      width: chosen.width || item.original_width || null, height: chosen.height || item.original_height || null,
      position: index + 1, thumbnailSource: cover(item, video ? undefined : chosen.url) }];
  });
  if (!media.length) {
    const item = linkedMedia(post);
    const video = best(item?.video_versions);
    if (video) media.push({ source: video.url, type: 'video', extension: 'mp4',
      width: video.width || item.original_width || null, height: video.height || item.original_height || null,
      position: 1, thumbnailSource: cover(item) || cover(post) });
  }
  if (!media.length) throw new AppError('這篇貼文沒有可下載的 MP4 影片或圖片（目前不支援僅提供 DASH 的影片）。');
  return { code, author: post.user?.username || post.owner?.username || '', caption: String(post.caption?.text || post.edge_media_to_caption?.edges?.[0]?.node?.text || '').slice(0, 2000), media };
}

// Public X pages may serialize JSON as string literals inside their streamed HTML.
// Decode data only; never evaluate page scripts or read browser credentials.
function extractXPost(html, code) {
  const posts = [];
  const walk = root => {
    const stack = [root];
    while (stack.length) {
      const value = stack.pop();
      if (!value || typeof value !== 'object') continue;
      if ((value.rest_id === code || value.id_str === code) && (value.media_entities2 || value.legacy?.extended_entities || value.extended_entities || value.legacy?.entities?.media || value.entities?.media)) posts.push(value);
      for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child);
    }
  };
  function readJson(source) { try { walk(JSON.parse(source)); } catch { /* Ignore unrelated data. */ } }
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const script = match[2];
    if (!script.includes(code)) continue;
    if (/\btype\s*=\s*["']application\/json["']/i.test(match[1])) readJson(script);
    if (!script.includes('media_entities2') && !script.includes('video_info') && !script.includes('extended_entities')) continue;
    for (const literal of script.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
      if (!literal[0].includes(code)) continue;
      try { const decoded = JSON.parse(literal[0]); if (typeof decoded === 'string' && decoded.trimStart().startsWith('{')) readJson(decoded); } catch { /* Not a JSON string. */ }
    }
  }
  const trusted = url => isMediaUrl(url, 'x');
  for (const post of posts) {
    const entries = [post.media_entities2, post.legacy?.extended_entities?.media, post.extended_entities?.media, post.legacy?.entities?.media, post.entities?.media].find(list => Array.isArray(list) && list.length) || [];
    const media = entries.flatMap((item, index) => {
      const thumbnailSource = trusted(item.media_url_https) ? item.media_url_https : undefined;
      const isVideo = item.type === 'video' || item.type === 'animated_gif';
      const variant = isVideo && (Array.isArray(item.video_info?.variants) ? item.video_info.variants : [])
        .filter(v => v.content_type === 'video/mp4' && trusted(v.url))
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      const source = isVideo ? variant?.url : item.type === 'photo' ? thumbnailSource : undefined;
      if (!source) return [];
      return [{ source, type: isVideo ? 'video' : 'image', extension: isVideo ? 'mp4' : 'jpg',
        width: item.original_info?.width || item.sizes?.large?.w || null,
        height: item.original_info?.height || item.sizes?.large?.h || null, position: index + 1, thumbnailSource }];
    });
    if (media.length) {
      const user = post.core?.user_results?.result;
      return { code, author: user?.core?.screen_name || user?.legacy?.screen_name || post.user?.screen_name || '',
        caption: String(post.details?.full_text || post.legacy?.full_text || post.full_text || '').slice(0, 2000), media };
    }
  }
  throw new AppError('找不到這篇 X 貼文的可下載 MP4 影片或圖片。可能需要登入、貼文非公開或已刪除，或來源限制存取。');
}

export async function limitedFetch(input, { limit, media = false, platform = 'threads', fetchImpl = fetch } = {}) {
  let url = new URL(input);
  const signal = AbortSignal.timeout(media ? 90_000 : 25_000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    if (media ? !isMediaUrl(url.href, platform) : !isPostOrigin(url) || isXHost(url.hostname) !== (platform === 'x')) {
      throw new AppError('來源重新導向到不支援的網址。');
    }
    const response = await fetchImpl(url, { redirect: 'manual', signal,
      headers: { 'User-Agent': media || platform !== 'threads' ? 'Mozilla/5.0' : 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        Accept: media ? '*/*' : 'text/html', ...(media ? { Referer: platform === 'x' ? 'https://x.com/' : platform === 'instagram' ? 'https://www.instagram.com/' : 'https://www.threads.com/' } : {}) } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      if (!response.headers.get('location')) throw new AppError('來源重新導向無效。');
      url = new URL(response.headers.get('location'), url); continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new AppError(`平台來源回應 ${response.status}，請稍後重試或確認貼文為公開。`); }
    const contentType = response.headers.get('content-type') || '';
    if (media && !/^(video\/mp4|image\/jpeg|image\/png|image\/webp|application\/octet-stream)(;|$)/i.test(contentType)) {
      await response.body?.cancel(); throw new AppError('來源沒有回傳支援的媒體檔案。');
    }
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new AppError('來源檔案超過大小限制。', 413); }
    const reader = response.body.getReader(); const chunks = []; let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.length;
        if (length > limit) throw new AppError('來源檔案超過大小限制。', 413);
        chunks.push(Buffer.from(value));
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    return { body: Buffer.concat(chunks), contentType };
  }
  throw new AppError('來源重新導向次數過多。');
}
