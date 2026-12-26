// 单张图片 worker：压缩字节只进此线程，RGBA/JPEG 解码不阻塞桥接主循环。
import { parentPort } from 'node:worker_threads';
import { shrinkForVision } from './vision-image.js';

parentPort.on('message', (job) => {
  try {
    const buffer = Buffer.from(job.buffer);
    const result = shrinkForVision(buffer, job.options);
    const payload = result ? { ...result, buffer: result.buffer.buffer.slice(result.buffer.byteOffset, result.buffer.byteOffset + result.buffer.byteLength) } : null;
    parentPort.postMessage({ id: job.id, result: payload }, payload ? [payload.buffer] : []);
  } catch (error) {
    parentPort.postMessage({ id: job.id, error: error?.message ?? String(error) });
  }
});
