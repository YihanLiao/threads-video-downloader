export class AppError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

export function parsePostUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new AppError('請輸入完整的 Threads 或 Instagram 貼文網址。', 400); }
  if (!isPostOrigin(url)) {
    throw new AppError('僅支援 Threads 或 Instagram 的 HTTPS 公開貼文網址。', 400);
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
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && /^(www\.)?(threads\.(com|net)|instagram\.com)$/.test(url.hostname);
}

export function isMediaUrl(input) {
  try {
    const u = new URL(input);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && /\.(cdninstagram\.com|fbcdn\.net)$/.test(u.hostname);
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

export async function limitedFetch(input, { limit, media = false, platform = 'threads', fetchImpl = fetch } = {}) {
  let url = new URL(input);
  const signal = AbortSignal.timeout(media ? 90_000 : 25_000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    if (media ? !isMediaUrl(url.href) : !isPostOrigin(url)) {
      throw new AppError('來源重新導向到不支援的網址。');
    }
    const response = await fetchImpl(url, { redirect: 'manual', signal,
      headers: { 'User-Agent': media || platform === 'instagram' ? 'Mozilla/5.0' : 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        Accept: media ? '*/*' : 'text/html', ...(media ? { Referer: platform === 'instagram' ? 'https://www.instagram.com/' : 'https://www.threads.com/' } : {}) } });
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
