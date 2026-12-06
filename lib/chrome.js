import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError, extractPost } from './extractor.js';

const run = promisify(execFile);
const appleScript = `on run argv
  set targetURL to item 1 of argv
  set readMedia to item 2 of argv
  if application "Google Chrome" is not running then return ""
  set foundTab to false
  tell application "Google Chrome"
    repeat with w in windows
      repeat with t in tabs of w
        set tabURL to URL of t
        if tabURL is targetURL or tabURL starts with (targetURL & "?") or tabURL starts with (targetURL & "#") or tabURL starts with (targetURL & "/") then
          set foundTab to true
          set mediaResult to execute t javascript readMedia
          if mediaResult is not "[]" and mediaResult is not "" then return mediaResult
        end if
      end repeat
    end repeat
  end tell
  if foundTab then return "[]"
  return ""
end run`;

// Run in the explicitly selected, already-open post tab. Return only media fields,
// never cookies, session storage, the surrounding page, or account credentials.
export function browserMediaScript(target, code) {
  return `(${function readMedia(target, code) {
    const expected = new URL(target);
    if (location.origin !== expected.origin || location.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, '')) return '[]';
    const versions = list => Array.isArray(list) ? list.filter(x => x && typeof x.url === 'string').slice(0, 50).map(({ url, width, height }) => ({ url, width, height })) : undefined;
    const clean = (item, depth = 0) => {
      if (!item || depth > 2) return undefined;
      return { code: item.code, shortcode: item.shortcode, media_type: item.media_type, is_video: item.is_video,
        original_width: item.original_width, original_height: item.original_height, dimensions: item.dimensions,
        video_versions: versions(item.video_versions), image_versions2: { candidates: versions(item.image_versions2?.candidates) },
        video_url: item.video_url, display_url: item.display_url, thumbnail_src: item.thumbnail_src, thumbnail_url: item.thumbnail_url,
        video_dash_manifest: !!item.video_dash_manifest, user: { username: item.user?.username || item.owner?.username },
        caption: { text: String(item.caption?.text || '').slice(0, 2000) },
        carousel_media: Array.isArray(item.carousel_media) ? item.carousel_media.slice(0, 50).map(child => clean(child, depth + 1)).filter(Boolean) : undefined,
        text_post_app_info: { linked_inline_media: clean(item.text_post_app_info?.linked_inline_media, depth + 1) } };
    };
    const posts = [];
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      if (!script.textContent.includes(code)) continue;
      let root; try { root = JSON.parse(script.textContent); } catch { continue; }
      const stack = [root];
      while (stack.length) {
        const item = stack.pop();
        if (!item || typeof item !== 'object') continue;
        if ((item.code === code || item.shortcode === code) && !item.user?.is_private && !item.owner?.is_private && (item.video_versions || item.carousel_media || item.image_versions2 || item.video_url || item.text_post_app_info?.linked_inline_media)) {
          posts.push(clean(item));
          if (posts.length >= 10) return JSON.stringify(posts);
        }
        for (const value of Object.values(item)) if (value && typeof value === 'object') stack.push(value);
      }
    }
    return JSON.stringify(posts);
  }.toString()})(${JSON.stringify(target)}, ${JSON.stringify(code)})`;
}

export async function resolveChromePost(parsed) {
  if (process.platform !== 'darwin' || parsed.platform !== 'threads') throw new AppError('Chrome 輔助目前僅支援 macOS 上的 Threads 貼文。');
  let stdout;
  try {
    ({ stdout } = await run('/usr/bin/osascript', ['-e', appleScript, parsed.url, browserMediaScript(parsed.url, parsed.code)], { timeout: 20_000, maxBuffer: 1024 * 1024 }));
  } catch {
    throw new AppError('無法讀取 Chrome 貼文。請確認已允許 Chrome「檢視 → 開發人員 → 允許 Apple 事件的 JavaScript」，並允許 macOS 自動化權限。');
  }
  if (!stdout.trim()) throw new AppError('請先在 Chrome 開啟指定 Threads 貼文，等待影片載入後再解析。');
  let data;
  try { data = JSON.parse(stdout); } catch { throw new AppError('Chrome 回傳的媒體資料格式不正確。'); }
  if (!Array.isArray(data) || !data.length) throw new AppError('Chrome 未找到指定貼文的可用媒體資料。請確認貼文已載入且可公開觀看。');
  return extractPost(`<script type="application/json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`, parsed.code, parsed.platform);
}
