// P-Opt2: bounded downloads, decode budgets and worker isolation; offline only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { createVisionDecoder, mapBounded } from '../src/vision-image-async.js';
import { parseJpegDimensions, shrinkForVision, visionDecodeLimits } from '../src/vision-image.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
function png(width, height) { const image = new PNG({ width, height }); image.data.fill(0x80); return PNG.sync.write(image); }
const tinyPng = png(3, 2);
test('worker output matches sync implementation and close rejects new work', async () => {
  const decoder = createVisionDecoder({ maxWorkers: 1, timeoutMs: 5000 });
  try {
    const actual = await decoder.decode(tinyPng, { maxEdge: 2 });
    const expected = shrinkForVision(tinyPng, { maxEdge: 2 });
    assert.equal(actual.mimeType, 'image/jpeg'); assert.deepEqual(actual.buffer, expected.buffer); assert.equal(actual.note, expected.note);
  } finally { await decoder.close(); }
  await assert.rejects(decoder.decode(tinyPng), /关闭/);
});
test('corrupt input does not kill following jobs', async () => {
  const decoder = createVisionDecoder({ maxWorkers: 1, timeoutMs: 5000 });
  try {
    await assert.rejects(decoder.decode(Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.alloc(30)])), /.+/);
    assert.equal((await decoder.decode(tinyPng)).mimeType, 'image/jpeg');
  } finally { await decoder.close(); }
});
test('pixel/RGBA limits reject before decode and invalid budgets fail closed', () => {
  const huge = png(1024, 1024);
  assert.throws(() => shrinkForVision(huge, { maxPixels: 1024 * 1024 - 1 }), /pixel|memory|pixels|RGBA|decode/i);
  assert.throws(() => shrinkForVision(huge, { maxRgbaBytes: 1024 * 1024 * 4 - 1 }), /pixel|memory|pixels|RGBA|decode/i);
  assert.throws(() => visionDecodeLimits({ maxPixels: Number.MAX_VALUE }), /整数/);
});
test('mapBounded caps concurrency, preserves order and isolates errors', async () => {
  let active = 0, maxActive = 0;
  const result = await mapBounded([40, 10, 20, 1], 2, async (delay, index) => {
    active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, delay)); active--;
    if (index === 2) throw new Error('fixture'); return index;
  });
  assert.equal(maxActive, 2); assert.deepEqual(result.map(x => x.value), [0, 1, undefined, 3]); assert.match(result[2].error.message, /fixture/);
});
test('resolveMediaList bounds downloads and preserves image order', async () => {
  let active = 0, maxActive = 0;
  const h = await bridgeHarness({ globals: { safeFetchBuffer: async url => {
    const index = Number(String(url).match(/(\d+)\.png$/)[1]); active++; maxActive = Math.max(maxActive, active);
    await new Promise(r => setTimeout(r, index === 0 ? 40 : 5)); active--; return { buffer: tinyPng };
  } } });
  try {
    const media = [0,1,2,3].map(i => ({ kind: 'image', file: '', url: 'https://public.invalid/' + i + '.png' }));
    const parts = await h.resolveMediaList(media, { shrink: true, downloadConcurrency: 2 });
    assert.equal(maxActive, 2); assert.equal(parts.filter(p => p.type === 'image').length, 4);
    assert.deepEqual(Array.from(parts.filter(p => p.type === 'image'), p => p.name), ['qq-image-1.jpeg','qq-image-2.jpeg','qq-image-3.jpeg','qq-image-4.jpeg']);
  } finally { await h.close(); }
});
test('decode budget rejection never falls back to raw original', async () => {
  const huge = png(256, 256);
  const h = await bridgeHarness({ config: { socialV2: { visionInline: { maxPixels: 1024, maxRgbaBytes: 4096, decodeTimeoutMs: 5000 } } }, globals: { safeFetchBuffer: async url => ({ buffer: String(url).includes('huge') ? huge : tinyPng }) } });
  try {
    const out = await h.fetchMediaData([{ kind:'image',file:'',url:'https://public.invalid/huge.png' },{kind:'image',file:'',url:'https://public.invalid/ok.png'}]);
    assert.equal(out[0].data, undefined); assert.ok(out[0].text.length > 0); assert.equal(out[1].mimeType, 'image/jpeg'); assert.ok(out[1].data.length < 1000);
  } finally { await h.close(); }
});
test('real large PNG worker leaves main thread timers responsive', async () => {
  const image = png(1200,1200); const decoder = createVisionDecoder({maxWorkers:1,timeoutMs:15000});
  let ticks=0; const timer=setInterval(()=>{ticks++;},10); const start=performance.now();
  try {
    const task=decoder.decode(image,{maxEdge:512}); await new Promise(r=>setTimeout(r,80)); assert.ok(ticks>=3);
    const result=await task; assert.match(result.note,/512x512/); console.log('worker bytes='+image.length+' ms='+Math.round(performance.now()-start)+' ticks='+ticks);
  } finally { clearInterval(timer); await decoder.close(); }
});
test('P1-2: WebP safe passthrough and fail-closed size/dimension guards', () => {
  const miniWebp = Buffer.alloc(30);
  miniWebp.write('RIFF', 0, 'ascii');
  miniWebp.writeUInt32LE(22, 4);
  miniWebp.write('WEBP', 8, 'ascii');
  miniWebp.write('VP8L', 12, 'ascii');
  miniWebp.writeUInt32LE(10, 16);
  miniWebp[20] = 0x2f;
  miniWebp[21] = 9; // width = 10
  miniWebp[22] = 0;
  miniWebp[23] = 1; // height = 5
  miniWebp[24] = 0;
  const ok = shrinkForVision(miniWebp);
  assert.equal(ok.mimeType, 'image/webp');
  assert.match(ok.note, /WebP 10x5/);
  assert.deepEqual(ok.buffer, miniWebp);

  const oversizedWebp = Buffer.concat([miniWebp, Buffer.alloc(520 * 1024)]);
  assert.throws(() => shrinkForVision(oversizedWebp), /体积超限/);
});

test('box-filter downscaling preserves 1px thin strokes', () => {
  const w = 400;
  const h = 200;
  const image = new PNG({ width: w, height: h });
  image.data.fill(255);
  for (let y = 0; y < h; y++) {
    const idx = (y * w + 1) * 4;
    image.data[idx] = 0;
    image.data[idx + 1] = 0;
    image.data[idx + 2] = 0;
    image.data[idx + 3] = 255;
  }
  const src = PNG.sync.write(image);
  const out = shrinkForVision(src, { maxEdge: 100, quality: 92 });
  assert.equal(out.mimeType, 'image/jpeg');
  assert.match(out.note, /100x50 JPEG/);
  const dec = jpeg.decode(out.buffer, { useTArray: true });
  const rAtEdge = dec.data[(25 * dec.width + 0) * 4];
  assert.ok(rAtEdge < 235, `1px black stroke should darken downscaled edge pixel (got r=${rAtEdge})`);
});

test('maxOutputBytes steps down JPEG quality on high-entropy images', () => {
  const w = 640;
  const h = 480;
  const image = new PNG({ width: w, height: h });
  let seed = 0x12345678;
  for (let i = 0; i < image.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    image.data[i] = seed & 0xff;
    image.data[i + 1] = (seed >>> 8) & 0xff;
    image.data[i + 2] = (seed >>> 16) & 0xff;
    image.data[i + 3] = 255;
  }
  const src = PNG.sync.write(image);
  const uncapped = shrinkForVision(src, { maxEdge: 640, quality: 95 });
  const capped = shrinkForVision(src, { maxEdge: 640, quality: 95, maxOutputBytes: 45 * 1024 });
  assert.ok(capped.buffer.length < uncapped.buffer.length, `expected capped (${capped.buffer.length}) < uncapped (${uncapped.buffer.length})`);
});

test('tiered resolution keeps stickers at 512px and upgrades screenshots to 1280px/1600px', async () => {
  const widePng = png(2000, 1000);
  const h = await bridgeHarness({
    globals: {
      safeFetchBuffer: async () => ({ buffer: widePng }),
    },
  });
  try {
    const media = [
      { kind: 'image', subType: '1', file: '', url: 'https://public.invalid/s.png' },
      { kind: 'image', subType: '0', file: '', url: 'https://public.invalid/p.png' },
    ];
    const inlineParts = await h.resolveMediaList(media, { shrink: true });
    const inlineImgs = inlineParts.filter((p) => p.type === 'image');
    assert.equal(inlineImgs.length, 2);
    assert.deepEqual(parseJpegDimensions(Buffer.from(inlineImgs[0].data, 'base64')), { width: 512, height: 256 });
    assert.deepEqual(parseJpegDimensions(Buffer.from(inlineImgs[1].data, 'base64')), { width: 1280, height: 640 });

    const detailOut = await h.fetchMediaData(media);
    assert.equal(detailOut.length, 2);
    assert.deepEqual(parseJpegDimensions(Buffer.from(detailOut[0].data, 'base64')), { width: 512, height: 256 });
    assert.deepEqual(parseJpegDimensions(Buffer.from(detailOut[1].data, 'base64')), { width: 1600, height: 800 });
  } finally {
    await h.close();
  }
});

