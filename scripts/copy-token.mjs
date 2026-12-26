#!/usr/bin/env node
// copy-token.mjs — Copy console access token to clipboard without printing secrets.
//
// Usage:
//   npm run token                # copy Fleet Console token (state/fleet-console-token)
//   npm run token -- --bot1      # copy Bot 1 console token
//   npm run token -- --bot2      # copy Bot 2 console token
//   node scripts/copy-token.mjs --bot1 --print   # explicitly print raw token to stdout

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from '../src/core/file-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function argVal(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : '';
}

function resolveTokenSource(root, target) {
  if (target === 'bot1') {
    const cfg = readJsonSafe(path.join(root, 'config.json'), {});
    const file = path.join(root, 'state', 'console-token');
    const explicit = String(cfg?.consoleToken ?? '').trim();
    if (explicit) return { token: explicit, label: 'Bot 1', source: 'config.json (consoleToken)' };
    if (fs.existsSync(file)) {
      const val = fs.readFileSync(file, 'utf8').trim();
      if (val) return { token: val, label: 'Bot 1', source: path.relative(root, file) };
    }
    return { token: '', label: 'Bot 1', source: path.relative(root, file) };
  }
  if (target === 'bot2') {
    const bot2Dir = fs.existsSync(path.join(root, 'bots', 'bot2', 'config.json'))
      ? path.join(root, 'bots', 'bot2')
      : (fs.existsSync(path.join(root, 'bots', 'gemini', 'config.json'))
        ? path.join(root, 'bots', 'gemini')
        : path.join(root, 'bots', 'bot2'));
    const cfg = readJsonSafe(path.join(bot2Dir, 'config.json'), {});
    const file = path.join(bot2Dir, 'state', 'console-token');
    const explicit = String(cfg?.consoleToken ?? '').trim();
    if (explicit) return { token: explicit, label: 'Bot 2', source: `${path.relative(root, path.join(bot2Dir, 'config.json'))} (consoleToken)` };
    if (fs.existsSync(file)) {
      const val = fs.readFileSync(file, 'utf8').trim();
      if (val) return { token: val, label: 'Bot 2', source: path.relative(root, file) };
    }
    return { token: '', label: 'Bot 2', source: path.relative(root, file) };
  }
  const file = path.join(root, 'state', 'fleet-console-token');
  if (fs.existsSync(file)) {
    const val = fs.readFileSync(file, 'utf8').trim();
    if (val) return { token: val, label: '双 Bot 总控制台', source: path.relative(root, file) };
  }
  return { token: '', label: '双 Bot 总控制台', source: path.relative(root, file) };
}

function copyToClipboard(text) {
  const candidates = process.platform === 'win32'
    ? [{ cmd: 'clip', args: [] }]
    : (process.platform === 'darwin'
      ? [{ cmd: 'pbcopy', args: [] }]
      : [
        { cmd: 'wl-copy', args: [] },
        { cmd: 'xclip', args: ['-selection', 'clipboard'] },
        { cmd: 'xsel', args: ['--clipboard', '--input'] },
      ]);

  for (const c of candidates) {
    const r = spawnSync(c.cmd, c.args, { input: text, encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0) return { ok: true, cmd: c.cmd };
  }
  return { ok: false };
}

const argv = process.argv.slice(2);
const rootArg = argVal(argv, '--root');
const root = rootArg ? path.resolve(rootArg) : DEFAULT_ROOT;
const printRaw = argv.includes('--print');
const target = argv.includes('--bot1') ? 'bot1' : (argv.includes('--bot2') ? 'bot2' : 'fleet');

const info = resolveTokenSource(root, target);
if (!info.token) {
  console.error(`[token] 尚未找到 ${info.label} 的访问令牌（预期位置：${info.source}）。`);
  console.error('[token] 请先启动对应服务（例如运行 npm run up），服务首次启动时会自动生成令牌。');
  process.exit(1);
}

if (printRaw) {
  process.stdout.write(info.token + '\n');
  process.exit(0);
}

const copied = copyToClipboard(info.token);
if (copied.ok) {
  console.log(`✅ 已将 ${info.label} 控制台访问令牌复制到剪贴板（来源：${info.source}），回到浏览器直接 Ctrl+V 粘贴即可。`);
  process.exit(0);
}

console.error(`⚠️ 当前环境未找到可用的剪贴板命令，未回显令牌明文。请直接打开文件复制：${path.resolve(root, info.source)}`);
process.exit(1);
