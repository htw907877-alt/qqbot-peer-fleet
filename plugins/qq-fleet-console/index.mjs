/**
 * DSH Cordis plugin wrapper for qqbot-peer-fleet's unified dual-bot Fleet Console.
 * Fail-open: errors are logged to logs/qq-fleet-console.log and never crash DSH.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveDefaultWorkspace() {
  if (process.env.DSH_WORKSPACE_DIR) return path.resolve(process.env.DSH_WORKSPACE_DIR);
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, '..', '..', '..');
    if (fs.existsSync(path.join(candidate, 'qqbot-peer-fleet')) || fs.existsSync(path.join(candidate, 'peer-fleet')) || fs.existsSync(path.join(candidate, 'qq-bridge'))) {
      return candidate;
    }
  } catch {}
  return path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
}

const DEFAULT_WORKSPACE = resolveDefaultWorkspace();
const LOG_FILE = path.join(DEFAULT_WORKSPACE, 'logs', 'qq-fleet-console.log');

function logPlugin(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const line = `[${new Date().toISOString()}] [qq-fleet-console] ${msg}\n`;
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch {}
}

export const name = 'qq-fleet-console';
export const inject = [];

function resolveRepoRoot(workspaceRoot) {
  try {
    const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    if (fs.existsSync(path.join(candidate, 'src', 'fleet-console.js'))) return candidate;
  } catch {}
  for (const name of ['qqbot-peer-fleet', 'peer-fleet', 'qq-bridge']) {
    const dir = path.join(workspaceRoot, name);
    if (fs.existsSync(path.join(dir, 'src', 'fleet-console.js'))) return dir;
  }
  return path.join(workspaceRoot, 'qqbot-peer-fleet');
}

export function apply(ctx, config = {}) {
  const workspaceRoot = String(config?.workspaceRoot || DEFAULT_WORKSPACE);
  const qqBridgeRoot = resolveRepoRoot(workspaceRoot);
  const fleetEntry = path.join(qqBridgeRoot, 'src', 'fleet-console.js');
  const port = config?.port === undefined ? 3202 : Number(config.port);

  let disposed = false;
  let instance = null;

  (async () => {
    try {
      const { createFleetConsoleServer } = await import(pathToFileURL(fleetEntry).href);
      if (disposed) return;
      const srv = createFleetConsoleServer({
        root: qqBridgeRoot,
        workspaceRoot,
        port,
      });
      const info = await srv.start();
      if (disposed) {
        await srv.close().catch(() => {});
        return;
      }
      instance = srv;
      logPlugin(`已随 DSH 启动总控制台：${info.url}`);
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        logPlugin(`端口 ${port} 已被占用，跳过重复绑定`);
      } else {
        logPlugin(`启动失败（已降级跳过）：${err?.message ?? err}`);
      }
    }
  })();

  const cleanup = () => {
    disposed = true;
    const target = instance;
    instance = null;
    if (target) {
      target.close().then(() => logPlugin('已随 DSH 退出关闭总控制台')).catch(() => {});
    }
  };
  if (typeof ctx?.on === 'function') {
    try { ctx.on('dispose', cleanup); } catch {}
  }
  return cleanup;
}
