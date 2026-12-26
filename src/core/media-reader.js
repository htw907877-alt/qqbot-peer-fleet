/**
 * QQ 媒体抓取、图片视觉降采样、表情包外链拉取与文本文件分段读取。
 *
 * 从 bridge.js 拆出的独立媒体处理域模块：
 * - 纯工具函数：mimeFromBuffer / mimeFromUrl / getImageDimensions / base64FromMaybe /
 *   isProbablySafeImageFileRef / fileExtensionOf / looksLikeTextBuffer
 * - 控制器工厂 createMediaReader(...)：封装 visionDecoder 线程池、fetchOneBotImage、
 *   resolveMediaList、fetchMediaData、mediaHintFor、readMessageFile、findMessageMedia 与 closeVisionDecoder。
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeFetchBuffer, looksLikeImageBuffer } from '../safe-fetch.js';
import { imageFileExtension, visionDecodeLimits } from '../vision-image.js';
import { createVisionDecoder, mapBounded } from '../vision-image-async.js';

const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|ogg|flac|amr|silk|opus|aac|wma)$/i;
function isAudioFile(filePath) {
  return AUDIO_EXT_RE.test(String(filePath || ''));
}

export const MAX_MEDIA_COUNT = 5;
export const MAX_MEDIA_BYTES = 4 * 1024 * 1024;
export const MAX_MEDIA_PIXELS = 16_000_000;
export const DEFAULT_VISION_INLINE_MAX_EDGE = 1280;
export const DEFAULT_VISION_INLINE_QUALITY = 85;
export const DEFAULT_VISION_INLINE_MAX_OUTPUT_BYTES = 450 * 1024;
export const DEFAULT_VISION_STICKER_MAX_EDGE = 512;
export const DEFAULT_VISION_STICKER_QUALITY = 82;
export const DEFAULT_VISION_DETAIL_MAX_EDGE = 1600;
export const DEFAULT_VISION_DETAIL_QUALITY = 88;
export const DEFAULT_VISION_DETAIL_MAX_OUTPUT_BYTES = 700 * 1024;

export const FILE_TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'log', 'yml', 'yaml',
  'ini', 'cfg', 'conf', 'toml', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs',
  'ts', 'tsx', 'jsx', 'py', 'sh', 'sql', 'env', 'gitignore', 'properties',
]);

export const FILE_LIMITS = {
  maxBytes: 4 * 1024 * 1024,
  chunkChars: 40000,
  maxChars: 400000,
};

export function mimeFromBuffer(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return 'image/jpeg';
}

export function mimeFromUrl(url, fallback = 'image/jpeg') {
  try {
    const pathname = new URL(String(url)).pathname.toLowerCase();
    if (pathname.endsWith('.png')) return 'image/png';
    if (pathname.endsWith('.webp')) return 'image/webp';
    if (pathname.endsWith('.gif')) return 'image/gif';
    if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
  } catch {}
  return fallback;
}

/** 解析常见图片宽高（PNG/JPEG/GIF/WebP），用于限制图片炸弹解码像素。 */
export function getImageDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      let offset = 2;
      while (offset < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        while (offset < buf.length && buf[offset] === 0xff) offset += 1;
        if (offset >= buf.length) return null;
        const marker = buf[offset];
        offset += 1;
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (marker === 0xd9 || marker === 0xda) return null;
        if (offset + 2 > buf.length) return null;
        const len = buf.readUInt16BE(offset);
        if (len < 2 || offset + len > buf.length) return null;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          if (len < 7 || offset + 7 > buf.length) return null;
          return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
        }
        offset += len;
      }
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X' && buf.length >= 30) {
        const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
        const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
        return { width, height };
      }
      if (fourcc === 'VP8L' && buf.length >= 25) {
        const bits = [buf[21], buf[22], buf[23], buf[24]];
        const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
        const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
        return { width, height };
      }
      if (fourcc === 'VP8 ' && buf.length >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return { width, height };
      }
    }
  } catch {}
  return null;
}

export function base64FromMaybe(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
  if (s.startsWith('data:image/')) {
    const idx = s.indexOf(',');
    if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
  }
  if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
  return null;
}

export function isProbablySafeImageFileRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (/^(file|https?|base64|data):/i.test(s)) return false;
  if (s.includes('..')) return false;
  return /^[\w.+=@-]+$/.test(s);
}

export function fileExtensionOf(name) {
  const base = String(name ?? '').trim().toLowerCase();
  const i = base.lastIndexOf('.');
  if (i < 0 || i === base.length - 1) return '';
  return base.slice(i + 1);
}

/** 判断 buffer 是不是文本：出现 NUL 字节即视为二进制。 */
export function looksLikeTextBuffer(buf) {
  if (!buf || buf.length === 0) return true;
  const probe = buf.subarray(0, Math.min(buf.length, 4096));
  for (const byte of probe) if (byte === 0) return false;
  return true;
}

/**
 * 创建绑定桥接状态的媒体解析与文件读取控制器。
 */
export function createMediaReader({
  cfg,
  getBot,
  log,
  getCurrentMode,
  getSocialV2,
  getSocialV2State,
  getMessageMediaStore,
  extractMediaFromSegments,
}) {
  const visionInlineConfig = () => (cfg.socialV2 && cfg.socialV2.visionInline) || {};
  function visionWorkerOptions(opts = {}) {
    const vi = visionInlineConfig();
    return visionDecodeLimits({
      maxPixels: opts.maxPixels ?? vi.maxPixels ?? 16_000_000,
      maxRgbaBytes: opts.maxRgbaBytes ?? vi.maxRgbaBytes ?? 64 * 1024 * 1024,
    });
  }
  const visionDecoder = createVisionDecoder({
    maxWorkers: Math.max(1, Math.min(2, Number(visionInlineConfig().decodeConcurrency) || 1)),
    timeoutMs: Number(visionInlineConfig().decodeTimeoutMs) || 15_000,
  });
  async function shrinkForVisionAsync(buffer, opts = {}) {
    return visionDecoder.decode(buffer, { ...opts, ...visionWorkerOptions(opts) });
  }

  function visionInlineConfigFn() {
    return visionInlineConfig();
  }

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.snowluma?.homeDir ? String(cfg.snowluma.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  async function fetchOneBotImage(media, fetchMaxBytes = MAX_MEDIA_BYTES) {
    if (media.kind === 'image' && media.file && isProbablySafeImageFileRef(media.file)) {
      try {
        const info = await getBot().getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          if (base64.length * 3 / 4 <= fetchMaxBytes) {
            const buf = Buffer.from(base64, 'base64');
            if (buf.length > 0 && looksLikeImageBuffer(buf)) {
              const dims = getImageDimensions(buf);
              if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
                log(`get_image 返回的图片像素超限，已跳过（${dims.width}x${dims.height}）`);
              } else {
                return { buffer: buf, mimeType: mimeFromBuffer(buf) };
              }
            }
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          const fetched = await safeFetchBuffer(String(obj.url), fetchMaxBytes);
          const dims = getImageDimensions(fetched.buffer);
          if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
            log(`get_image URL 图片像素超限，已跳过（${dims.width}x${dims.height}）`);
          } else {
            return { buffer: fetched.buffer, mimeType: mimeFromBuffer(fetched.buffer) || mimeFromUrl(obj.url) };
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > fetchMaxBytes) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const buf = fs.readFileSync(obj.file);
            const dims = getImageDimensions(buf);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              log(`本地图片像素超限，已跳过（${dims.width}x${dims.height}）`);
            } else {
              return { buffer: buf, mimeType: mimeFromBuffer(buf) };
            }
          }
        }
      } catch (error) {
        log(`get_image 解析失败: ${error?.message ?? error}`);
      }
    }
    if (media.url) {
      try {
        const fetched = await safeFetchBuffer(String(media.url), fetchMaxBytes);
        const dims = getImageDimensions(fetched.buffer);
        if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
          log(`图片 URL 像素超限，已跳过（${dims.width}x${dims.height}）`);
        } else {
          return { buffer: fetched.buffer, mimeType: mimeFromBuffer(fetched.buffer) || mimeFromUrl(media.url) };
        }
      } catch (error) {
        log(`图片 URL 抓取失败: ${error?.message ?? error}`);
      }
    }
    if (media.fileId && media.fileHash) {
      const owner = Number(cfg.ownerQQ);
      if (Number.isFinite(owner) && owner > 0) {
        try {
          const info = await getBot().getPrivateFileUrl(owner, String(media.fileId), String(media.fileHash));
          const u = String(info?.url ?? info?.data?.url ?? '');
          if (u) {
            const fetched = await safeFetchBuffer(u, fetchMaxBytes);
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              log(`文件图 SDK 回落像素超限，已跳过（${dims.width}x${dims.height}）`);
            } else {
              return { buffer: fetched.buffer, mimeType: mimeFromBuffer(fetched.buffer) || mimeFromUrl(u) };
            }
          }
        } catch (error) {
          log(`文件图 SDK 回落失败: ${error?.message ?? error}`);
        }
      }
    }
    return null;
  }

  async function fetchFaceMedia(media) {
    const faceId = Number(media.faceId);
    if (!Number.isInteger(faceId)) return { text: `[表情#${media.faceId}]` };
    try {
      const face = await getBot().fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), MAX_MEDIA_BYTES);
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              log(`表情图片像素超限，已跳过（${dims.width}x${dims.height}）`);
            } else {
              return { buffer: fetched.buffer, mimeType: mimeFromBuffer(fetched.buffer) || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
            }
          } catch (error) {
            log(`表情图片抓取失败: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : `[表情#${media.faceId}]` };
      }
    } catch (error) {
      log(`fetchFaceEntity 失败: ${error?.message ?? error}`);
    }
    return { text: `[表情#${media.faceId}]` };
  }

  async function resolveMediaList(mediaList, opts = {}) {
    const fetchMaxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_MEDIA_BYTES;
    const parts = [];
    let index = 0;
    let totalBytes = 0;
    const mediaEntries = Array.isArray(mediaList) ? mediaList : [];
    const mediaToFetch = mediaEntries.slice(0, MAX_MEDIA_COUNT);
    const fetchedMedia = await mapBounded(mediaToFetch, Number(opts.downloadConcurrency ?? visionInlineConfig().downloadConcurrency) || 2,
      (media) => media?.kind === 'face' ? fetchFaceMedia(media) : fetchOneBotImage(media, fetchMaxBytes));
    for (const media of mediaEntries) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        parts.push({ type: 'text', text: `[图片/表情 ${index}（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）]` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const fetched = fetchedMedia[index - 1];
        const face = fetched?.error ? { text: `[表情#${media.faceId}]` } : fetched?.value ?? {};
        if (face.buffer) {
          if (totalBytes + face.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[表情${index}（图片总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += face.buffer.length;
          if (face.text) parts.push({ type: 'text', text: face.text });
          parts.push({ type: 'image', mediaType: face.mimeType || 'image/png', data: face.buffer.toString('base64'), name: `face-${media.faceId}.${(face.mimeType || 'png').split('/')[1]}` });
        } else {
          parts.push({ type: 'text', text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const fetched = fetchedMedia[index - 1];
        const img = fetched?.error ? null : fetched?.value;
        if (img?.buffer) {
          let imgBuf = img.buffer;
          let imgMime = img.mimeType || 'image/jpeg';
          if (opts.shrink) {
            try {
              const isSticker = String(media.subType ?? '') === '1';
              const maxEdge = isSticker
                ? (Number(opts.stickerMaxEdge) > 0 ? Number(opts.stickerMaxEdge) : DEFAULT_VISION_STICKER_MAX_EDGE)
                : (Number(opts.maxEdge) > 0 ? Number(opts.maxEdge) : DEFAULT_VISION_INLINE_MAX_EDGE);
              const quality = isSticker
                ? (Number(opts.stickerQuality) > 0 ? Number(opts.stickerQuality) : DEFAULT_VISION_STICKER_QUALITY)
                : (Number(opts.quality) > 0 ? Number(opts.quality) : DEFAULT_VISION_INLINE_QUALITY);
              const maxOutputBytes = Number(opts.maxOutputBytes) > 0
                ? Number(opts.maxOutputBytes)
                : DEFAULT_VISION_INLINE_MAX_OUTPUT_BYTES;
              const shrunk = await shrinkForVisionAsync(imgBuf, { maxEdge, quality, maxOutputBytes });
              if (shrunk) {
                log(`[visionInline] ${shrunk.note}：${Math.round(imgBuf.length / 1024)}KB → ${Math.round(shrunk.buffer.length / 1024)}KB`);
                imgBuf = shrunk.buffer;
                imgMime = shrunk.mimeType;
              } else {
                log('[visionInline] 无法识别图片格式，跳过而不回退原图');
                parts.push({ type: 'text', text: `[图片${index}（格式不支持，已跳过）]` });
                continue;
              }
            } catch (error) {
              log(`[visionInline] 降采样失败，跳过图片而不回退大原图: ${error?.message ?? error}`);
              parts.push({ type: 'text', text: `[图片${index}（解码失败或超出解码预算，已跳过）]` });
              continue;
            }
          }
          if (totalBytes + imgBuf.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[图片${index}（图片总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += imgBuf.length;
          parts.push({ type: 'text', text: `[图片${index}]` });
          parts.push({ type: 'image', mediaType: imgMime, data: imgBuf.toString('base64'), name: `qq-image-${index}.${imgMime.split('/')[1]}` });
        } else {
          parts.push({ type: 'text', text: `[图片${index}（获取失败）]` });
        }
      }
    }
    return parts;
  }

  async function fetchMediaData(mediaList) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    const mediaEntries = Array.isArray(mediaList) ? mediaList : [];
    const mediaToFetch = mediaEntries.slice(0, MAX_MEDIA_COUNT);
    const fetchedMedia = await mapBounded(mediaToFetch, Number(visionInlineConfig().downloadConcurrency) || 2,
      (media) => media?.kind === 'face'
        ? fetchFaceMedia(media)
        : (media?.kind === 'record' || (media?.kind === 'file' && !imageFileExtension(media.name)))
          ? Promise.resolve(null)
          : fetchOneBotImage(media));
    for (const media of mediaEntries) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index, kind: media?.kind === 'face' ? 'face' : 'image', text: `（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const fetched = fetchedMedia[index - 1];
        const face = fetched?.error ? { text: `[表情#${media.faceId}]` } : fetched?.value ?? {};
        if (face.buffer) {
          if (totalBytes + face.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: '（图片总大小超限，已跳过）' });
            continue;
          }
          totalBytes += face.buffer.length;
          out.push({
            index,
            kind: 'face',
            faceId: media.faceId ? String(media.faceId) : undefined,
            mimeType: face.mimeType || 'image/png',
            data: face.buffer.toString('base64'),
            text: face.text || ''
          });
        } else {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: face.text || `[表情#${media.faceId}]` });
        }
      } else if (media.kind === 'record') {
        out.push({ index, kind: 'record', text: '（这是 QQ 语音条；当前精简版未启用语音转写插件）' });
        continue;
      } else {
        if (media.kind === 'file' && !imageFileExtension(media.name)) {
          const hintText = isAudioFile(media.name)
            ? '（这是音频文件；当前精简版未启用语音转写插件）'
            : '（非图片文件，请改用 qq_get_file_content 读取）';
          out.push({ index, kind: 'file', name: media.name ? String(media.name) : undefined, text: hintText });
          continue;
        }
        const fetched = fetchedMedia[index - 1];
        const img = fetched?.error ? null : fetched?.value;
        if (img?.buffer) {
          let buf = img.buffer;
          let mime = img.mimeType || 'image/jpeg';
          try {
            const vi = visionInlineConfig();
            const isSticker = String(media.subType ?? '') === '1';
            const maxEdge = isSticker
              ? (Number(vi.stickerMaxEdge) > 0 ? Number(vi.stickerMaxEdge) : DEFAULT_VISION_STICKER_MAX_EDGE)
              : (Number(vi.detailMaxEdge) > 0 ? Number(vi.detailMaxEdge) : Math.max(Number(vi.maxEdge) || 0, DEFAULT_VISION_DETAIL_MAX_EDGE));
            const quality = isSticker
              ? (Number(vi.stickerQuality) > 0 ? Number(vi.stickerQuality) : DEFAULT_VISION_STICKER_QUALITY)
              : (Number(vi.detailQuality) > 0 ? Number(vi.detailQuality) : DEFAULT_VISION_DETAIL_QUALITY);
            const maxOutputBytes = Number(vi.detailMaxOutputBytes) > 0
              ? Number(vi.detailMaxOutputBytes)
              : DEFAULT_VISION_DETAIL_MAX_OUTPUT_BYTES;
            const shrunk = await shrinkForVisionAsync(buf, { maxEdge, quality, maxOutputBytes });
            if (shrunk) {
              log(`[getImages] ${shrunk.note}：${Math.round(buf.length / 1024)}KB → ${Math.round(shrunk.buffer.length / 1024)}KB`);
              buf = shrunk.buffer;
              mime = shrunk.mimeType;
            } else {
              out.push({ index, kind: 'image', file: media.file ? String(media.file) : undefined, url: media.url ? String(media.url) : undefined, text: '（图片格式不支持，已跳过）' });
              continue;
            }
          } catch (error) {
            log(`[getImages] 降采样失败，跳过图片而不回退大原图: ${error?.message ?? error}`);
            out.push({ index, kind: 'image', file: media.file ? String(media.file) : undefined, url: media.url ? String(media.url) : undefined, text: '（解码失败或超出解码预算，已跳过）' });
            continue;
          }
          if (totalBytes + buf.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'image', file: media.file ? String(media.file) : undefined, url: media.url ? String(media.url) : undefined, text: '（图片总大小超限，已跳过）' });
            continue;
          }
          totalBytes += buf.length;
          out.push({
            index,
            kind: 'image',
            file: media.file ? String(media.file) : undefined,
            url: media.url ? String(media.url) : undefined,
            mimeType: mime,
            data: buf.toString('base64'),
            text: ''
          });
        } else {
          out.push({ index, kind: 'image', file: media.file ? String(media.file) : undefined, url: media.url ? String(media.url) : undefined, text: '（图片获取失败）' });
        }
      }
    }
    return out;
  }

  async function closeVisionDecoder() { await visionDecoder.close(); }

  function mediaHintFor(key, messageRef, mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0 || !messageRef) return '';
    const fileCount = mediaList.filter((m) => m && m.kind === 'file').length;
    const recordCount = mediaList.filter((m) => m && m.kind === 'record').length;
    const audioFileCount = mediaList.filter((m) => m && m.kind === 'file' && isAudioFile(m.name)).length;
    const imageCount = mediaList.length - fileCount - recordCount;
    let hint = '';
    const mcpPrefix = String(cfg.socialV2?.mcpServerName || 'snowluma').trim() || 'snowluma';
    if (imageCount > 0) {
      hint = `\n【图片/表情】本条消息包含 ${imageCount} 个图片/表情（消息ID=${messageRef}）。`;
      if (getCurrentMode() === 'reserved2') {
        hint += `如需要查看/识别，请调用 mcp__${mcpPrefix}__qq_get_message_images，参数 key="${key}", messageId="${messageRef}"。`;
      }
    }
    if (recordCount + audioFileCount > 0) {
      hint += `\n【语音/音频】本条消息包含 ${recordCount + audioFileCount} 段语音或音频文件（消息ID=${messageRef}）。当前精简版未启用语音转写插件，无法直接收听音频内容。`;
    }
    const textFileCount = fileCount - audioFileCount;
    if (textFileCount > 0) {
      hint += `\n【文件】本条消息包含 ${textFileCount} 个文件（消息ID=${messageRef}）：文本类用 mcp__${mcpPrefix}__qq_get_file_content 读取；图片类文件会随唤醒自动内联。`;
    }
    return hint;
  }

  function fileLimit(name, fallback) {
    const v = Number(cfg.socialV2?.file?.[name]);
    return Number.isFinite(v) && v > 0 ? Math.round(v) : fallback;
  }
  function fileMaxBytes() { return fileLimit('maxBytes', FILE_LIMITS.maxBytes); }
  function fileChunkChars() { return fileLimit('chunkChars', FILE_LIMITS.chunkChars); }
  function fileMaxChars() { return fileLimit('maxChars', FILE_LIMITS.maxChars); }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    if (getCurrentMode() === 'reserved2' || getSocialV2().conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return found.media;
          }
        }
      } catch {}
    }
    const byRef = getMessageMediaStore().get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return hit;
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return media;
      }
    }
    return [];
  }

  async function readMessageFile(key, ref, opts = {}) {
    // H6: ownerKey 校验必须前置至任何 OneBot getMessage 回源之前，避免存在性预言机与跨会话 IDOR。
    const owner = String(cfg.ownerQQ ?? '').trim();
    const ownerKey = owner ? `private:${owner}` : '';
    if (!ownerKey || key !== ownerKey) {
      log(`[file] 拒绝非 owner 的文件读取请求 key=${key}`);
      return { ok: false, error: '只允许读取管理员（ownerQQ）发来的文件' };
    }
    let media = findMessageMedia(key, ref).filter((m) => m && m.kind === 'file');
    if (!media.length) {
      try {
        const raw = await getBot().getMessage(String(ref));
        const msgData = raw?.data ?? raw ?? {};
        const isOwnerPrivate = msgData.group_id == null
          && (msgData.message_type == null || msgData.message_type === 'private')
          && (String(msgData.user_id ?? '') === owner || String(msgData.target_id ?? '') === owner);
        if (isOwnerPrivate) {
          const segs = Array.isArray(msgData.message) ? msgData.message : [];
          media = extractMediaFromSegments(segs).filter((m) => m && m.kind === 'file');
          if (media.length) log(`[file] 缓存无 file 段，已回源 OneBot 取到 ${media.length} 个（ref=${ref}）`);
        } else {
          log(`[file] 拒绝非主人私聊的回源消息 ref=${ref}`);
        }
      } catch (error) {
        log(`[file] 回源取消息失败 ref=${ref}: ${error?.message ?? error}`);
      }
    }
    if (!media.length) {
      return { ok: true, files: [], note: '该消息里没有文件（或文件段未被捕获）' };
    }
    const out = [];
    const maxBytes = fileMaxBytes();
    const chunkChars = fileChunkChars();
    const maxChars = fileMaxChars();
    const offset = Math.max(0, Math.round(Number(opts.offset) || 0));
    for (const m of media) {
      const name = String(m.name ?? '').trim();
      const size = Number(m.size) || 0;
      const ext = fileExtensionOf(name);
      const base = { name, size, ext };
      if (!FILE_TEXT_EXTENSIONS.has(ext)) {
        out.push({ ...base, ok: false, reason: `不支持的扩展名 ${ext ? '.' + ext : '(无)'}（只允许文本类文件）` });
        continue;
      }
      if (size > maxBytes) {
        out.push({ ...base, ok: false, reason: `文件 ${Math.round(size / 1024)}KB 超过上限 ${Math.round(maxBytes / 1024)}KB` });
        continue;
      }
      let buf = null;
      let via = '';
      if (m.url) {
        try {
          const fetched = await safeFetchBuffer(String(m.url), maxBytes, { anyType: true });
          buf = fetched.buffer;
          via = 'url';
        } catch (error) {
          log(`[file] 直链下载失败 ${name}: ${error?.message ?? error}`);
        }
      }
      if (!buf && m.fileId && m.fileHash && owner) {
        try {
          const info = await getBot().getPrivateFileUrl(Number(owner), String(m.fileId), String(m.fileHash));
          const u = String(info?.url ?? info?.data?.url ?? '');
          if (u) {
            const fetched = await safeFetchBuffer(u, maxBytes, { anyType: true });
            buf = fetched.buffer;
            via = 'sdk';
          }
        } catch (error) {
          log(`[file] get_private_file_url 失败 ${name}: ${error?.message ?? error}`);
        }
      }
      if (!buf) {
        out.push({ ...base, ok: false, reason: '下载失败（直链与 SDK 两条路都没拿到内容）' });
        continue;
      }
      if (!looksLikeTextBuffer(buf)) {
        out.push({ ...base, ok: false, reason: '内容看起来是二进制，已拒绝' });
        continue;
      }
      let full = buf.toString('utf8').replace(/^\uFEFF/, '');
      const parsedTruncated = full.length > maxChars;
      if (parsedTruncated) full = full.slice(0, maxChars);
      const totalChars = full.length;
      if (offset >= totalChars && totalChars > 0) {
        out.push({
          ...base, ok: false,
          reason: `offset=${offset} 超出文件长度（共 ${totalChars} 字符）；offset 从 0 开始，最大有效值 ${Math.max(0, totalChars - 1)}`,
        });
        continue;
      }
      const after = full.slice(offset);
      const hasMore = after.length > chunkChars || parsedTruncated;
      const text = after.slice(0, chunkChars);
      const nextOffset = offset + text.length;
      out.push({
        ...base, ok: true, via, bytes: buf.length,
        truncated: text.length < after.length,
        text,
        totalChars,
        offset,
        nextOffset: (text.length < after.length) ? nextOffset : null,
        hasMore: hasMore && text.length < after.length,
        parsedTruncated,
      });
      log(`[file] 已读取 ${name}（${buf.length} 字节，途径 ${via}；offset=${offset} 返回 ${text.length}/${totalChars} 字符${text.length < after.length ? '，还有后续' : '，已到末尾'}${parsedTruncated ? '；因解析上限停住' : ''}）`);
    }
    return { ok: true, files: out };
  }

  return {
    visionInlineConfig: visionInlineConfigFn,
    fetchOneBotImage,
    fetchFaceMedia,
    resolveMediaList,
    fetchMediaData,
    closeVisionDecoder,
    mediaHintFor,
    findMessageMedia,
    readMessageFile,
  };
}
