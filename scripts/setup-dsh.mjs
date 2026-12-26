#!/usr/bin/env node
// setup-dsh.mjs — 在目标设备上安装 qq-bridge 的 DSH 端配置
//
// 功能：
//   1. 安装两套 agent preset：qq-chat、qq-chat-v2
//      （DSH 0.1.7 机制：作为 qq-agent-presets bundle 的 patch 层插入
//        @deepseek-ai/dsh-agent-preset 行；~/.dsh/.agent-presets/ 目录已不再被读取）
//   2. 在 DSH profile 的 cordis.patch.yml 中挂载三个 MCP server：
//      mcp-snowluma / mcp-snowluma-host / mcp-web-search-safe
//   3. 在 profile package.json 中注册两个 bundle：qq-mode-console、qq-agent-presets
//
// 用法：
//   node scripts/setup-dsh.mjs [profile]
//
// 默认 profile 自动探测（desktop 优先；0.2.1 起真实 profile 叫 desktop，旧名 web）；
// 可用 argv[2] 显式指定，环境变量 DSH_HOME 指定 DSH 根目录。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';
import { BUNDLE_DIR, PRESETS, patchFileFor, renderPatch } from './build-agent-preset-patches.mjs';
import { loadDshYaml, dumpDshYaml, detectPreferredProfile } from './dsh-modules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const cliArgs = process.argv.slice(2);
const IS_RESTORE = cliArgs.includes('--restore');
const POSITIONAL_PROFILE = cliArgs.find((a) => !a.startsWith('-'));
const PROFILE = POSITIONAL_PROFILE || detectPreferredProfile(DSH_HOME);

// A profile is a directory name, never a path (same boundary as DSH itself).
if (PROFILE === '.' || PROFILE === '..' || PROFILE === 'node_modules'
    || /[\\/\x00-\x1f<>:"|?*]/.test(PROFILE) || /[. ]$/.test(PROFILE)) {
  fatal(`invalid profile name: ${JSON.stringify(PROFILE)}`);
}

function log(msg) {
  console.log(`[setup-dsh] ${msg}`);
}

function fatal(msg) {
  console.error(`[setup-dsh] ERROR: ${msg}`);
  process.exit(1);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/**
 * 备份一个即将被覆盖的文件。
 *
 * 为什么不用 `flag: 'wx'`（写一次就永不更新）：那样第一次安装会留下一个备份，
 * 之后每次 setup 都静默跳过 —— 用户后来手工改过的内容再被覆盖时，桌上那份备份
 * 早已过期，等于「有备份但救不回来」。改为每次覆盖前打时间戳快照，只保留最近 N 份。
 */
function backupBeforeOverwrite(file, keep = 5) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.bak-${stamp}`;
  try {
    fs.copyFileSync(file, dest);
  } catch (error) {
    log(`⚠️ 备份失败（${file}）：${error?.message ?? error}；继续但请自行确认原内容`);
    return null;
  }
  try {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.bak-`;
    const snaps = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
    // 时间戳升序 ⇒ 前面的是最旧的，只保留最后 keep 份
    for (const f of snaps.slice(0, Math.max(0, snaps.length - keep))) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {}
  return dest;
}

// ── agent preset：DSH 0.1.7 机制 ─────────────────────────────────────────────
//
// 0.1.5：preset 是 ~/.dsh/.agent-presets/<preset>/ 下的目录，DSH 启动时扫目录装载。
// 0.1.7：注册表既不扫目录也不接受 preset 路径；preset 是一条普通 loader 行
//        （@deepseek-ai/dsh-agent-preset，config.plugins 内联子行列表），
//        由 bundle 的 patch 文件插入。因此这里做两件事：
//          ① 把 qq-agent-presets bundle 注册进 profile（link: 依赖 + bundles + junction）；
//          ② 从仓库权威源（dsh/agent-presets/<preset>/）重新生成 patch 文件。
//        旧目录不再写入、也不删除（见 reportLegacyPresetDir）。
const BUNDLE_NAMES = ['qq-mode-console', 'qq-agent-presets', 'dsh-memosync', 'qq-fleet-console'];
const BACKUP_DIR = path.join(DSH_HOME, 'backups', `peer-fleet-setup-${PROFILE}`);
const BACKUP_MANIFEST = path.join(BACKUP_DIR, 'manifest.json');
const BACKUP_NM_DIR = path.join(BACKUP_DIR, 'node_modules-backup');

function inspectPathEntry(p) {
  try {
    const lst = fs.lstatSync(p);
    let realTarget = null;
    try { realTarget = fs.realpathSync(p); } catch {}
    return { exists: true, isLink: lst.isSymbolicLink(), isDirectory: lst.isDirectory(), realTarget };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, isLink: false, isDirectory: false, realTarget: null };
    throw error;
  }
}

function ensureInitialBackup() {
  if (fs.existsSync(BACKUP_MANIFEST)) return;
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  if (!fs.existsSync(profileDir)) return;
  ensureDir(BACKUP_DIR);
  ensureDir(BACKUP_NM_DIR);
  const files = {};
  for (const name of ['package.json', 'cordis.patch.yml']) {
    const src = path.join(profileDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(BACKUP_DIR, name));
      files[name] = true;
    } else {
      files[name] = false;
    }
  }
  const links = [];
  for (const b of BUNDLE_NAMES) {
    const pluginPath = path.join(DSH_HOME, 'plugins', b);
    const nmPath = path.join(profileDir, 'node_modules', b);
    const pInfo = inspectPathEntry(pluginPath);
    const nInfo = inspectPathEntry(nmPath);
    let nmBackedUp = false;
    if (nInfo.exists && !nInfo.isLink && nInfo.isDirectory) {
      fs.cpSync(nmPath, path.join(BACKUP_NM_DIR, b), { recursive: true });
      nmBackedUp = true;
    }
    links.push({ name: b, kind: 'plugin', linkPath: pluginPath, ...pInfo });
    links.push({ name: b, kind: 'node_modules', linkPath: nmPath, backedUpDir: nmBackedUp, ...nInfo });
  }
  fs.writeFileSync(BACKUP_MANIFEST, `${JSON.stringify({
    createdAt: new Date().toISOString(),
    dshHome: DSH_HOME,
    profileDir,
    profile: PROFILE,
    files,
    links,
  }, null, 2)}\n`, 'utf8');
  log(`已自动备份 DSH profile (${PROFILE}) 至: ${BACKUP_DIR}`);
}

function restoreBackup() {
  if (!fs.existsSync(BACKUP_MANIFEST)) {
    fatal(`未找到备份清单（${BACKUP_MANIFEST}），无法执行 --restore`);
  }
  const manifest = JSON.parse(fs.readFileSync(BACKUP_MANIFEST, 'utf8'));
  const profileDir = manifest.profileDir;
  for (const name of ['package.json', 'cordis.patch.yml']) {
    const dst = path.join(profileDir, name);
    const src = path.join(BACKUP_DIR, name);
    if (manifest.files?.[name] && fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      log(`已还原 ${dst}`);
    } else if (manifest.files?.[name] === false && fs.existsSync(dst)) {
      fs.rmSync(dst, { force: true });
      log(`已移除安装前不存在的 ${dst}`);
    }
  }
  for (const b of BUNDLE_NAMES) {
    const nmEntry = (manifest.links || []).find((l) => l.name === b && l.kind === 'node_modules');
    const pluginEntry = (manifest.links || []).find((l) => l.name === b && l.kind === 'plugin');
    const nmPath = nmEntry?.linkPath || path.join(profileDir, 'node_modules', b);
    const pluginPath = pluginEntry?.linkPath || path.join(DSH_HOME, 'plugins', b);
    try {
      fs.lstatSync(nmPath);
      fs.rmSync(nmPath, { recursive: true, force: true });
    } catch {}
    if (nmEntry?.backedUpDir) {
      const savedDir = path.join(BACKUP_NM_DIR, b);
      if (fs.existsSync(savedDir)) {
        fs.cpSync(savedDir, nmPath, { recursive: true });
        log(`已还原实体目录 ${nmPath}`);
      }
    } else if (nmEntry?.exists && nmEntry.isLink && nmEntry.realTarget) {
      ensureDir(path.dirname(nmPath));
      fs.symlinkSync(nmEntry.realTarget, nmPath, process.platform === 'win32' ? 'junction' : 'dir');
      log(`已还原链接 ${nmPath} -> ${nmEntry.realTarget}`);
    }
    if (pluginEntry && !pluginEntry.exists) {
      try {
        fs.lstatSync(pluginPath);
        fs.rmSync(pluginPath, { recursive: true, force: true });
        log(`已清理临时插件目录 ${pluginPath}`);
      } catch {}
    } else if (pluginEntry?.exists && pluginEntry.isLink && pluginEntry.realTarget) {
      try {
        fs.lstatSync(pluginPath);
        fs.rmSync(pluginPath, { recursive: true, force: true });
      } catch {}
      ensureDir(path.dirname(pluginPath));
      fs.symlinkSync(pluginEntry.realTarget, pluginPath, process.platform === 'win32' ? 'junction' : 'dir');
      log(`已还原插件链接 ${pluginPath} -> ${pluginEntry.realTarget}`);
    }
  }
  log('Restore done. Restart DeepSeek Harness to apply.');
}

/** 把 qq-agent-presets 物化到 <DSH_HOME>/plugins/qq-agent-presets，避免把本机绝对路径写回仓库。 */
function materializeAgentPresetsBundle() {
  const destDir = path.join(DSH_HOME, 'plugins', 'qq-agent-presets');
  const presetsDir = path.join(destDir, 'presets');
  try {
    const existing = fs.lstatSync(destDir);
    if (existing.isSymbolicLink()) {
      log(`bundle qq-agent-presets 存在旧符号链接，切换为物化副本: ${destDir}`);
      fs.rmSync(destDir, { recursive: true, force: true });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') fatal(`failed to inspect qq-agent-presets dir: ${error?.message ?? error}`);
  }
  ensureDir(presetsDir);
  for (const name of ['package.json', 'qq-tool-restrict.mjs', 'README.md']) {
    const src = path.join(BUNDLE_DIR, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(destDir, name));
  }
  const nodeBin = runtimeNode();
  const workspaceRoot = path.resolve(REPO_ROOT, '..');
  for (const name of PRESETS) {
    const content = renderPatch(name, {
      resolvePaths: true,
      nodeBin,
      repoRoot: REPO_ROOT,
      workspaceRoot,
    });
    const outFile = path.join(presetsDir, `${name}.patch.yml`);
    const prev = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
    if (prev !== content) {
      fs.writeFileSync(outFile, content, 'utf8');
      log(`preset patch 已物化: ${outFile}`);
    } else {
      log(`preset patch 已是最新: ${outFile}`);
    }
  }
  ensureDirLink(
    path.join(DSH_HOME, 'profiles', PROFILE, 'node_modules', 'qq-agent-presets'),
    destDir,
    'bundle qq-agent-presets node_modules link',
  );
  return destDir;
}

/**
 * 旧机制的安装目录：0.1.7 起 DSH 完全不再读它。
 *
 * 这里**只报告、不删除**——里面可能是用户手改过的人设（仓库源文件救不回来）。
 * 顺带对比仓库源：一致说明没丢东西，不一致说明用户改的那份已不再生效，需要人工合并。
 */
function reportLegacyPresetDir() {
  const legacy = path.join(DSH_HOME, '.agent-presets');
  if (!fs.existsSync(legacy)) return;
  log(`注意：${legacy} 是 DSH 0.1.5 的 preset 安装目录，0.1.7 起不再被读取（保留未删，可自行备份后清理）`);
  for (const name of PRESETS) {
    const installed = path.join(legacy, name, 'agent.cordis.yml');
    if (!fs.existsSync(installed)) continue;
    const source = path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
    const same = fs.existsSync(source) && fs.readFileSync(installed, 'utf8') === fs.readFileSync(source, 'utf8');
    log(same
      ? `  · ${name}：旧目录副本与仓库源一致（无内容丢失）`
      : `  ⚠️ ${name}：旧目录副本与仓库源**不一致**——那份手改内容不会再生效，请人工合并到 dsh/agent-presets/${name}/agent.cordis.yml`);
  }
}

function yamlSingleQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

// 由桥接托管的 MCP 条目 id：脚本对这三个 id 拥有所有权，可安全地按 id 增删。
const MANAGED_MCP_IDS = ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe'];

// Resolve DSH's installed runtime, not whichever node happens to run setup.
function runtimeNode() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const installed = path.join(
    localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime',
    'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
  return fs.existsSync(installed) ? installed : process.execPath;
}

function mcpEntries() {
  const node = runtimeNode();
  const servers = {
    'mcp-snowluma': { serverName: 'snowluma', script: path.join(REPO_ROOT, 'src', 'mcp-snowluma-safe.js'), toolCallTimeoutMs: 725000 },
    'mcp-snowluma-host': { serverName: 'snowluma-host', script: path.join(REPO_ROOT, 'src', 'mcp-host-server.js') },
    'mcp-web-search-safe': { serverName: 'web-search-safe', script: path.join(REPO_ROOT, 'src', 'mcp-web-search-safe.js') },
  };
  let out = '# === qq-bridge MCP BEGIN ===\n';
  out += '# 由 scripts/setup-dsh.mjs 维护；这段区块会被整体替换，请勿手工编辑内部条目。\n';
  for (const [id, s] of Object.entries(servers)) {
    out += `- insert:\n`;
    out += `    - id: ${id}\n`;
    out += `      name: '@deepseek-ai/dsh-mcp-client'\n`;
    out += `      config:\n`;
    out += `        serverName: ${s.serverName}\n`;
    out += `        transport: stdio\n`;
    out += `        command: ${yamlSingleQuote(node)}\n`;
    out += `        args:\n`;
    out += `          - ${yamlSingleQuote(s.script)}\n`;
    // qq_wait_for_messages 最长可等 10 分钟；DSH 默认 60s 会提前掐断工具调用。
    if (s.toolCallTimeoutMs) out += `        toolCallTimeoutMs: ${s.toolCallTimeoutMs}\n`;
  }
  out += '# === qq-bridge MCP END ===\n';
  return out;
}

function prepareCordisPatch() {
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  const original = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
  const lines = original.replace(/^\uFEFF/, '').split(/\r?\n/);
  // Repair only the historical invalid *root* [] followed by block operations.
  // A nested [] or a line inside a literal scalar is user data and must survive.
  const first = lines.findIndex((line) => line.trim() && !line.trimStart().startsWith('#'));
  if (first >= 0 && lines[first].trim() === '[]'
      && lines.slice(first + 1).some((line) => /^-\s/.test(line))) {
    lines.splice(first, 1);
  }
  let doc;
  try { doc = loadDshYaml(lines.join('\n')) ?? []; }
  catch (error) { fatal(`failed to parse ${patchFile}; file unchanged: ${error.message}`); }
  if (!Array.isArray(doc)) fatal(`${patchFile} must contain a YAML array; file unchanged`);
  let removed = 0;
  const kept = [];
  for (const operation of doc) {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      fatal(`invalid patch operation in ${patchFile}; file unchanged`);
    }
    if (!Object.hasOwn(operation, 'insert')) { kept.push(operation); continue; }
    if (!Array.isArray(operation.insert)) fatal(`insert must be an array in ${patchFile}; file unchanged`);
    const entries = operation.insert.filter((entry) => {
      if (!MANAGED_MCP_IDS.includes(entry?.id)) return true;
      removed++;
      return false;
    });
    // Retain shared insert parents and their selectors/other operation fields.
    if (entries.length || Object.keys(operation).length > 1) kept.push({ ...operation, insert: entries });
  }
  const text = (kept.length ? `${dumpDshYaml(kept, { lineWidth: -1, noRefs: true })}\n` : '') + mcpEntries();
  return { patchFile, original, text, removed };
}

function patchCordis({ patchFile, original, text, removed }) {
  ensureDir(path.dirname(patchFile));
  // Parsing/serialization normalizes formatting; keep the original text (including comments).
  if (original && original !== text) {
    backupBeforeOverwrite(patchFile);
  }
  const temporary = `${patchFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, patchFile);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  log(`cordis.patch.yml: MCP 条目已同步（清理旧条目 ${removed} 条，写入 ${MANAGED_MCP_IDS.length} 条）`);
}

/**
 * 建一个指向本仓库的目录链接（Windows 用 junction，免管理员权限）。
 *
 * 链接已存在时校验指向：指向本仓库 ⇒ 跳过（幂等）；指向别处/悬空 ⇒ 重建。
 * 指向别处说明用户手工挪过文件，这里按"重装"处理并明确打印。
 */
function ensureDirLink(linkPath, targetDir, label) {
  if (!fs.existsSync(targetDir)) fatal(`${label} 源目录不存在: ${targetDir}`);
  ensureDir(path.dirname(linkPath));

  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') fatal(`failed to inspect ${label}: ${error?.message ?? error}`);
  }

  if (existing) {
    if (!existing.isSymbolicLink()) {
      const savedDir = path.join(BACKUP_NM_DIR, path.basename(linkPath));
      if (existing.isDirectory() && fs.existsSync(savedDir)) {
        log(`${label} 原为实体目录（已备份），切换为链接: ${linkPath}`);
        fs.rmSync(linkPath, { recursive: true, force: true });
        existing = null;
      } else {
        fatal(`${label} 已存在且不是符号链接/junction: ${linkPath}。请先手工移走或删除，然后重跑。`);
      }
    }
  }
  if (existing) {
    let sameTarget = false;
    try {
      const target = fs.realpathSync(linkPath);
      const expected = fs.realpathSync(targetDir);
      sameTarget = process.platform === 'win32'
        ? String(target).toLowerCase() === String(expected).toLowerCase()
        : String(target) === String(expected);
    } catch {}
    if (sameTarget) {
      log(`${label} 已存在且指向本仓库: ${linkPath}`);
      return linkPath;
    }
    log(`${label} 存在但指向别处/失效，重建: ${linkPath}`);
    fs.rmSync(linkPath, { recursive: true, force: true });
  }

  try {
    if (process.platform === 'win32') {
      fs.symlinkSync(targetDir, linkPath, 'junction');
    } else {
      fs.symlinkSync(targetDir, linkPath, 'dir');
    }
    log(`${label} 已创建: ${linkPath}`);
  } catch (e) {
    fatal(`failed to create ${label}: ${e.message}`);
  }
  return linkPath;
}

/**
 * 把仓库里的 bundle 包接进 profile。
 *
 * 两层链接，与 `dsh plugin install`（pnpm）物化出的形态一致：
 *   ~/.dsh/plugins/<name>  → 仓库目录（人工可读的"安装位"）
 *   <profile>/node_modules/<name> → ~/.dsh/plugins/<name>（Node 解析路径）
 * 第二层必须自己建：preset 子行按 profile 目录解析裸说明符
 * （qq-agent-presets/qq-tool-restrict.mjs），缺了它 preset 会整条挂载失败。
 */
function ensureBundle(name) {
  if (name === 'qq-agent-presets') return materializeAgentPresetsBundle();
  const repoDir = path.join(REPO_ROOT, 'plugins', name);
  const linkDir = ensureDirLink(path.join(DSH_HOME, 'plugins', name), repoDir, `bundle ${name} link`);
  ensureDirLink(path.join(DSH_HOME, 'profiles', PROFILE, 'node_modules', name), linkDir, `bundle ${name} node_modules link`);
  return linkDir;
}

function patchProfilePackage(links) {
  const profileDir = path.join(DSH_HOME, 'profiles', PROFILE);
  const pkgFile = path.join(profileDir, 'package.json');
  ensureDir(profileDir);
  let pkg = { name: `dsh-profile-${PROFILE}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  if (fs.existsSync(pkgFile)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    } catch (e) {
      fatal(`failed to parse ${pkgFile}: ${e.message}`);
    }
  }
  pkg.name = pkg.name || `dsh-profile-${PROFILE}`;
  pkg.private = pkg.private !== false;
  if (!pkg.dependencies || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) pkg.dependencies = {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  if (!Array.isArray(pkg.dsh.profile.bundles)) pkg.dsh.profile.bundles = [];
  for (const [name, linkDir] of Object.entries(links)) {
    const linkVal = `link:${linkDir.replace(/\\/g, '/')}`;
    if (pkg.dependencies[name] !== linkVal) {
      pkg.dependencies[name] = linkVal;
      log(`package.json dependency ${name} -> ${linkVal}`);
    }
    if (!pkg.dsh.profile.bundles.includes(name)) {
      pkg.dsh.profile.bundles.push(name);
      log(`package.json bundle added: ${name}`);
    }
  }
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  log(`profile package.json ensured: ${pkgFile}`);
}

function ensureLocalModeFile() {
  const stateDir = process.env.QQ_BRIDGE_STATE_DIR
    ? path.resolve(process.env.QQ_BRIDGE_STATE_DIR)
    : path.join(REPO_ROOT, 'state');
  const modeFile = path.join(stateDir, 'mode.json');
  if (fs.existsSync(modeFile)) {
    log(`state/mode.json already exists; leave as-is (current mode may be user-configured)`);
    return;
  }
  ensureDir(stateDir);
  // DSH 0.1.5 起不再有 'router-standard' preset；留空表示「用 DSH 自己声明的默认 preset」，
  // 由 bridge.js 的 resolvePresetName() 兜底（硬编码已下线的名字只会换来每次启动的误导性告警）。
  fs.writeFileSync(modeFile, `${JSON.stringify({ mode: 'reserved2', closedAgentPreset: '' }, null, 2)}\n`, 'utf8');
  log(`state/mode.json created with mode=reserved2 (fallback if DSH settings are not available)`);
}

// qq-mode-console / qq-agent-presets 以 link: 依赖注册进 profile package.json 后，DSH 首次启动
// 需要先安装一次才能解析这些 bundle（否则 cold start 报 "cannot resolve profile bundle"）。
// dsh CLI 可用时自动执行。
function autoInstallProfileBundles() {
  if (process.env.QQ_BRIDGE_SKIP_DSH_INSTALL === '1') {
    log('auto-install skipped: QQ_BRIDGE_SKIP_DSH_INSTALL=1');
    return;
  }
  const windows = process.platform === 'win32';
  // Node cannot spawn npm's .cmd shim directly. Keep the shell command constant;
  // the validated (no quotes/control chars) profile travels through one quoted
  // environment expansion, with delayed expansion disabled to preserve '!'.
  const cmd = windows ? (process.env.ComSpec || 'cmd.exe') : 'dsh';
  const args = windows
    ? ['/d', '/v:off', '/s', '/c', 'dsh.cmd plugin --profile "%QQ_BRIDGE_SETUP_PROFILE%" install']
    : ['plugin', '--profile', PROFILE, 'install'];
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    windowsVerbatimArguments: windows,
    ...(windows ? { env: { ...process.env, QQ_BRIDGE_SETUP_PROFILE: PROFILE } } : {}),
  });
  if (r.error) {
    log(`auto-install failed to start/complete（${r.error.code || r.error.message}）。`);
    log(`若 DSH 启动报“cannot resolve profile bundle”，请手动执行：dsh plugin --profile ${PROFILE} install`);
    return;
  }
  if (r.status === 0) {
    log(`dsh plugin --profile ${PROFILE} install: OK`);
  } else {
    log(`dsh plugin --profile ${PROFILE} install 返回退出码 ${r.status}（若 DSH 启动报 bundle 解析失败，请手动重跑该命令）`);
  }
}

if (IS_RESTORE) {
  restoreBackup();
  process.exit(0);
}

// Validate the existing YAML before changing any presets or configuration.
const cordisPatch = prepareCordisPatch();
// Pre-validate all presets before modifying <DSH_HOME> files.
for (const name of PRESETS) {
  renderPatch(name, {
    resolvePaths: true,
    nodeBin: runtimeNode(),
    repoRoot: REPO_ROOT,
    workspaceRoot: path.resolve(REPO_ROOT, '..'),
  });
}
ensureInitialBackup();
patchCordis(cordisPatch);
const links = {};
for (const name of BUNDLE_NAMES) links[name] = ensureBundle(name);
patchProfilePackage(links);
reportLegacyPresetDir();
ensureLocalModeFile();
autoInstallProfileBundles();
log('Done. Restart DSH (or reload the profile) so the new presets/MCP take effect.');
