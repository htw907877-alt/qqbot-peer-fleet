// 视觉内联用的图片降采样：把「可能好几 MB 的动图」变成「一张几十 KB 的 JPEG」。
//
// 背景（2026-10-30 实测，`\.dsh\_probes\qq-sticker-debug.mjs`）：
// QQ 的动画表情（段类型 image + sub_type=1）经网关 get_image 取回的是**原始文件**。
// 小表情碰巧是几十 KB 的静态 JPEG，但真动图是 GIF89a —— 实测一张
// file_size = 8,118,662 字节（7.9 MB）、1052×1870，直接撞上 MAX_MEDIA_BYTES(4MB)，
// 而且即便放行，8MB 走 base64 也不划算（体积翻 1.33 倍、还占内存）。
//
// 模型需要的是「这一帧画的是什么」，不是动画过程。所以：
//   GIF  → 只解第 0 帧
//   JPEG → 解码后重压
//   PNG  → 解码后重压
// 统一缩到 maxEdge 边长、编码成 JPEG。实测输出 20~60 KB。
//
// 依赖全部是纯 JS、无原生编译（这台机器只有 1.3 GB 可用内存，且没管理员权限）：
//   omggif ~38 KB / jpeg-js ~76 KB / pngjs ~650 KB
import { GifReader } from 'omggif';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

export const DEFAULT_VISION_MAX_PIXELS = 16_000_000;
export const DEFAULT_VISION_MAX_RGBA_BYTES = 64 * 1024 * 1024;

/** 在解码器分配 RGBA 前检查图片预算；返回可用于诊断的规范化选项。 */
export function visionDecodeLimits({ maxPixels = DEFAULT_VISION_MAX_PIXELS, maxRgbaBytes = DEFAULT_VISION_MAX_RGBA_BYTES } = {}) {
  const pixels = Number(maxPixels);
  const bytes = Number(maxRgbaBytes);
  if (!Number.isSafeInteger(pixels) || pixels < 1 || !Number.isSafeInteger(bytes) || bytes < 4) {
    throw new RangeError('图片像素/RGBA 内存上限必须是正安全整数');
  }
  return { maxPixels: pixels, maxRgbaBytes: bytes };
}

function checkDimensions(width, height, limits) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('图片尺寸无效');
  }
  if (width * height > limits.maxPixels || width * height * 4 > limits.maxRgbaBytes) {
    throw new Error(`图片像素/解码内存超限（${width}x${height}，上限 ${limits.maxPixels} 像素 / ${limits.maxRgbaBytes} RGBA 字节）`);
  }
}

/** 解码前解析 PNG IHDR / JPEG SOF 帧头尺寸，防止超高压缩比图像炸弹在 checkDimensions 前触发 OOM。 */
export function parsePngDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export function parseJpegDimensions(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    // 规范允许任意多个连续 0xFF 填充字节
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) return null;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS 之前未找到 SOF
    if (offset + 2 > buf.length) return null;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (len < 7 || offset + 7 > buf.length) return null;
      return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
    }
    offset += len;
  }
  return null;
}

export function parseWebpDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const fourcc = buf.toString('ascii', 12, 16);
  if (fourcc === 'VP8X' && buf.length >= 30) {
    return {
      width: 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16),
      height: 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16)
    };
  }
  if (fourcc === 'VP8L' && buf.length >= 25) {
    const bits = [buf[21], buf[22], buf[23], buf[24]];
    return {
      width: 1 + (((bits[1] & 0x3f) << 8) | bits[0]),
      height: 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6))
    };
  }
  if (fourcc === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff
    };
  }
  return null;
}

// 用魔数判断真实格式，不信扩展名（QQ 的 .suf / .jpg 都不可靠）
export function imageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif'; // GIF8
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// QQ 把原图/大图以 file 消息段投递；按扩展名识别图片文件，
// 供视觉路径纳入（下载侧仍做魔数校验，扩展名只作路由）。
export const IMAGE_FILE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp']);
export function imageFileExtension(name) {
  const base = String(name ?? '').trim().toLowerCase();
  const i = base.lastIndexOf('.');
  if (i < 0 || i === base.length - 1) return '';
  const ext = base.slice(i + 1);
  return IMAGE_FILE_EXTENSIONS.has(ext) ? ext : '';
}

// 区域平均（Box Filter）缩放：对文字截图/小字角标保留笔画连续性，避免最近邻抽样丢笔。
function downscaleRGBA(rgba, width, height, maxEdge) {
  const longest = Math.max(width, height);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const dw = Math.max(1, Math.round(width * scale));
  const dh = Math.max(1, Math.round(height * scale));
  if (scale === 1) return { data: rgba, width, height };
  const xRatio = width / dw;
  const yRatio = height / dh;
  const out = Buffer.allocUnsafe(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.ceil((y + 1) * yRatio)));
    const dstRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.ceil((x + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const srcRow = sy * width;
        for (let sx = sx0; sx < sx1; sx++) {
          const si = (srcRow + sx) * 4;
          r += rgba[si];
          g += rgba[si + 1];
          b += rgba[si + 2];
          a += rgba[si + 3];
          count += 1;
        }
      }
      const di = (dstRow + x) * 4;
      out[di] = Math.round(r / count);
      out[di + 1] = Math.round(g / count);
      out[di + 2] = Math.round(b / count);
      out[di + 3] = Math.round(a / count);
    }
  }
  return { data: out, width: dw, height: dh };
}

/**
 * 把任意受支持的图片压成一张小 JPEG。
 * @returns {{ buffer: Buffer, mimeType: string, note: string } | null}
 *          无法识别时返回 null（桥接视觉路径跳过；不回退未经预算约束的原始大图）。
 */
export function shrinkForVision(buffer, { maxEdge = 512, quality = 82, maxOutputBytes = 0, maxPixels, maxRgbaBytes } = {}) {
  const kind = imageKind(buffer);
  if (!kind) return null;
  const limits = visionDecodeLimits({ maxPixels, maxRgbaBytes });

  let rgba = null;
  let width = 0;
  let height = 0;
  let from = '';

  if (kind === 'webp') {
    const hdr = parseWebpDimensions(buffer);
    if (!hdr) throw new Error('无法在解码前解析 WebP 帧头尺寸，已按 fail-closed 拦截');
    checkDimensions(hdr.width, hdr.height, limits);
    const maxWebpBytes = 512 * 1024;
    if (buffer.length > maxWebpBytes) {
      throw new Error(`WebP 体积超限（${buffer.length} > ${maxWebpBytes} 字节），已按 fail-closed 拦截`);
    }
    return {
      buffer: Buffer.from(buffer),
      mimeType: 'image/webp',
      note: `WebP ${hdr.width}x${hdr.height} 透传`
    };
  }

  if (kind === 'gif') {
    const reader = new GifReader(buffer);
    width = reader.width;
    height = reader.height;
    checkDimensions(width, height, limits);
    rgba = Buffer.alloc(width * height * 4);
    // 只解第 0 帧。GIF 帧是叠加的，第 0 帧就是"最完整的那张底图"。
    reader.decodeAndBlitFrameRGBA(0, rgba);
    from = `GIF第1帧 ${width}x${height}`;
  } else if (kind === 'jpeg') {
    const hdr = parseJpegDimensions(buffer);
    if (!hdr) throw new Error('无法在解码前解析 JPEG 帧头尺寸，已按 fail-closed 拦截');
    checkDimensions(hdr.width, hdr.height, limits);
    const dec = jpeg.decode(buffer, { useTArray: true });
    width = dec.width;
    height = dec.height;
    checkDimensions(width, height, limits);
    rgba = Buffer.from(dec.data.buffer, dec.data.byteOffset, dec.data.byteLength);
    from = `JPEG ${width}x${height}`;
  } else if (kind === 'png') {
    const hdr = parsePngDimensions(buffer);
    if (!hdr) throw new Error('无法在解码前解析 PNG IHDR 尺寸，已按 fail-closed 拦截');
    checkDimensions(hdr.width, hdr.height, limits);
    const dec = PNG.sync.read(buffer);
    width = dec.width;
    height = dec.height;
    checkDimensions(width, height, limits);
    rgba = dec.data;
    from = `PNG ${width}x${height}`;
  }

  const scaled = downscaleRGBA(rgba, width, height, maxEdge);
  let currentQ = Math.max(40, Math.min(95, Math.round(Number(quality) || 82)));
  let encoded = jpeg.encode({ data: scaled.data, width: scaled.width, height: scaled.height }, currentQ);
  const outputLimit = Number(maxOutputBytes) || 0;
  if (outputLimit > 0 && encoded.data.length > outputLimit) {
    const steps = [Math.min(currentQ - 10, 75), 65, 55];
    for (const nextQ of steps) {
      if (nextQ >= currentQ || nextQ < 40) continue;
      currentQ = nextQ;
      encoded = jpeg.encode({ data: scaled.data, width: scaled.width, height: scaled.height }, currentQ);
      if (encoded.data.length <= outputLimit) break;
    }
  }
  return {
    buffer: Buffer.from(encoded.data),
    mimeType: 'image/jpeg',
    note: `${from} → ${scaled.width}x${scaled.height} JPEG`
  };
}
