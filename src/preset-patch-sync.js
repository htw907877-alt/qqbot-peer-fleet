// preset-patch-sync —— 控制台保存/还原人设后，自动重建 bundle patch 并同步部署副本。
//
// 背景（TODO 候选后续 #1，2026-11-12 接线）：DSH 0.1.7+ 以 bundle patch 内嵌的 persona
// 为权威；控制台原来只写源文件 + 遗留安装副本，**不生成 patch**，DSH 仍用旧人设，
// 需手工跑 scripts/build-agent-preset-patches.mjs + 同步 + 重启。接线后保存即生成+同步，
// 但**仍须重启 DSH 生效**（patch 在 host 启动时加载）——响应里的 requiresRestart 不变。
//
// 仓库内产物保持可移植占位符版（不带 --resolve-paths）；写入部署副本时才将
// __NODE_BIN__ / __REPO_ROOT__ / __WORKSPACE_ROOT__ 解析为本机真实路径。
// 若 deployDir 软链回仓库源目录，则跳过覆盖以免把本机路径写进 Git 跟踪文件。
// 失败 fail-open：源文件已保存成功，patch 生成失败只告警不阻断（DSH 继续使用旧 persona）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectPreferredProfile } from '../scripts/dsh-modules.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 部署副本目录（优先 DSH物化目录，其次 preferred profile node_modules）。不存在时跳过同步。 */
export function defaultDeployDir(opts = {}) {
  const dshHome = opts.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const materialized = path.join(dshHome, 'plugins', 'qq-agent-presets', 'presets');
  if (fs.existsSync(materialized)) return materialized;
  const profile = detectPreferredProfile(dshHome, opts.profile || '');
  return path.join(dshHome, 'profiles', profile, 'node_modules', 'qq-agent-presets', 'presets');
}

function resolvePlaceholders(text, { nodeBin, repoRoot, workspaceRoot }) {
  return String(text)
    .replaceAll('__NODE_BIN__', () => String(nodeBin))
    .replaceAll('__REPO_ROOT__', () => String(repoRoot))
    .replaceAll('__WORKSPACE_ROOT__', () => String(workspaceRoot));
}

/**
 * 重建 patch 并同步部署副本。spawn/node 可注入以便离线测试。
 * @returns {{ok:boolean, built:boolean, synced:boolean, error:string|null}}
 */
export function rebuildAndSyncPatches(opts = {}) {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const workspaceRoot = opts.workspaceRoot ?? path.resolve(repoRoot, '..');
  const deployDir = opts.deployDir ?? defaultDeployDir(opts);
  const spawn = opts.spawn ?? spawnSync;
  const node = opts.node ?? process.execPath;
  const out = { ok: false, built: false, synced: false, error: null };
  try {
    const r = spawn(node, [path.join(repoRoot, 'scripts', 'build-agent-preset-patches.mjs')], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60000, windowsHide: true,
    });
    if (r.error || r.status !== 0) {
      const detail = String(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').slice(-2).join(' ');
      out.error = `patch 生成失败：${detail}`;
      return out;
    }
    out.built = true;
    const srcDir = path.join(repoRoot, 'plugins', 'qq-agent-presets', 'presets');
    if (fs.existsSync(deployDir)) {
      const srcReal = fs.realpathSync(srcDir);
      const deployReal = fs.realpathSync(deployDir);
      const isSameDir = process.platform === 'win32'
        ? srcReal.toLowerCase() === deployReal.toLowerCase()
        : srcReal === deployReal;
      if (isSameDir) {
        out.ok = true;
        return out;
      }
      for (const f of fs.readdirSync(srcDir).filter((f) => f.endsWith('.patch.yml'))) {
        const raw = fs.readFileSync(path.join(srcDir, f), 'utf8');
        const resolved = resolvePlaceholders(raw, { nodeBin: node, repoRoot, workspaceRoot });
        fs.writeFileSync(path.join(deployDir, f), resolved, 'utf8');
      }
      out.synced = true;
    }
    out.ok = true;
  } catch (error) {
    out.error = String(error?.message ?? error);
  }
  return out;
}
