// 有界、可取消的图片解码调度。默认一张 worker，避免并发大图把内存翻倍。
import { Worker } from 'node:worker_threads';

export function createVisionDecoder({ maxWorkers = 1, timeoutMs = 15_000, maxQueue = 16 } = {}) {
  const workers = Math.max(1, Math.min(2, Math.trunc(Number(maxWorkers)) || 1));
  const timeout = Math.max(1000, Math.min(60_000, Number(timeoutMs) || 15_000));
  const maxQueueLen = Math.max(1, Math.min(64, Math.trunc(Number(maxQueue)) || 16));
  const queue = [];
  const slots = Array.from({ length: workers }, () => ({ worker: null, busy: false, generation: 0 }));
  let closed = false;
  let nextId = 0;

  function decode(buffer, options = {}) {
    if (closed) return Promise.reject(new Error('图片解码器已关闭'));
    if (queue.length >= maxQueueLen) return Promise.reject(new Error(`图片解码队列已满（上限 ${maxQueueLen}），已跳过`));
    return new Promise((resolve, reject) => {
      // transfer 输入的 ArrayBuffer，避免为每张原图再复制一份 base64 字符串。
      const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const job = { id: ++nextId, data, options, resolve, reject };
      queue.push(job);
      drain();
    });
  }

  function drain() {
    if (closed) return;
    for (const slot of slots) {
      if (slot.busy || queue.length === 0) continue;
      const job = queue.shift();
      run(slot, job);
    }
  }

  function run(slot, job) {
    slot.busy = true;
    slot.rejectCurrent = job.reject;
    const generation = ++slot.generation;
    let settled = false;
    const worker = new Worker(new URL('./vision-image-worker.js', import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 }
    });
    slot.worker = worker;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeAllListeners();
      void worker.terminate();
      if (slot.generation === generation) { slot.worker = null; slot.busy = false; slot.rejectCurrent = null; }
      if (error) job.reject(error); else job.resolve(result);
      drain();
    };
    const timer = setTimeout(() => finish(new Error(`图片 worker 解码超时（${timeout}ms）`)), timeout);
    worker.once('message', (message) => {
      if (message?.id !== job.id) return finish(new Error('图片 worker 返回了错误任务编号'));
      if (message.error) return finish(new Error(message.error));
      const result = message.result ? { ...message.result, buffer: Buffer.from(message.result.buffer) } : null;
      finish(null, result);
    });
    worker.once('error', (error) => finish(error));
    worker.once('exit', (code) => { if (!settled) finish(new Error(`图片 worker 异常退出（${code}）`)); });
    worker.postMessage({ id: job.id, buffer: job.data, options: job.options }, [job.data]);
  }

  async function close() {
    if (closed) return;
    closed = true;
    // Worker 进入 CPU 密集同步解码后 terminate() 不一定立即完成；桥接关闭无需等线程退出。

    const error = new Error('图片解码器已关闭');
    for (const job of queue.splice(0)) job.reject(error);
    for (const slot of slots) {
      slot.generation += 1;
      if (slot.worker) void slot.worker.terminate();
      slot.worker = null;
      slot.busy = false;
    }
  }

  return { decode, close, get pending() { return queue.length + slots.filter((s) => s.busy).length; } };
}

/** 保持输入顺序的有界并发；单项错误只落到自己的结果，不取消其它下载。 */
export async function mapBounded(items, limit, mapper) {
  const values = Array.from(items);
  const results = new Array(values.length);
  const concurrency = Math.max(1, Math.min(4, Math.trunc(Number(limit)) || 1));
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= values.length) return;
      try { results[index] = { value: await mapper(values[index], index) }; }
      catch (error) { results[index] = { error }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
}
