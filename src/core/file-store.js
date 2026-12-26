/**
 * Shared JSON / text file IO with UTF-8 BOM tolerance and atomic rename.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Read and parse JSON cleanly, tolerating UTF-8 BOM. Throws when required=true on error. */
export function readJsonSafe(file, fallback = null, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/** Read a config JSON file and enforce that its top-level value is a plain object. */
export function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

/** Rename a file with bounded backoff on transient Windows locking errors. */
export function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

/** Atomically write a UTF-8 text file via unique temporary sibling + rename. */
export function atomicWriteText(file, text, { mode = 0o600, beforeRename = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    if (typeof beforeRename === 'function') beforeRename(tmp);
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

/** Atomically write a JSON value using atomicWriteText. */
export function atomicWriteJsonFile(file, obj, { compact = false, mode = 0o600, beforeRename = null } = {}) {
  const payload = JSON.stringify(obj, null, compact ? 0 : 2) + '\n';
  atomicWriteText(file, payload, { mode, beforeRename });
}
