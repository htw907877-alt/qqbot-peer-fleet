#!/usr/bin/env node
// build-agent-preset-patches.mjs — 把 dsh/agent-presets/<preset>/ 的 preset 源文件
// 渲染成 DSH 0.1.7 的 bundle patch 文件（plugins/qq-agent-presets/presets/<preset>.patch.yml）。
//
// 背景（为什么需要「生成」这一步）：
//   0.1.5：preset = ~/.dsh/.agent-presets/<preset>/{preset.yml,agent.cordis.yml} 目录，DSH 扫目录。
//   0.1.7：注册表既不扫目录也不接受 preset 路径，preset 变成一条普通 loader 行
//          （@deepseek-ai/dsh-agent-preset），它的 config.plugins 必须是**内联的行列表**，
//          只能由 bundle 的 patch 文件插入。于是同一份行列表必然存在两种表示：
//            源（人写/控制台改）：dsh/agent-presets/<preset>/{preset.yml,agent.cordis.yml}
//            装（DSH 读）：      plugins/qq-agent-presets/presets/<preset>.patch.yml
//          本脚本是两者之间**唯一**的转换器：源是唯一权威，产物是纯生成物（文件头写明「请勿手工编辑」）。
//          setup-dsh.mjs 在安装时会重新生成；test-agent-preset-patches.mjs 用 --check 钉住不漂移。
//
// 用法：
//   node scripts/build-agent-preset-patches.mjs           # 生成/刷新 patch 文件
//   node scripts/build-agent-preset-patches.mjs --check    # 只校验产物与源一致（不一致 exit 1）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
import { QQ_WAKE_STATIC_RULES } from '../src/qq-wake-static-rules.mjs';
export { QQ_WAKE_STATIC_RULES };

/** 由桥接托管的 preset（顺序即 patch 层顺序）。 */
export const PRESETS = ['qq-chat', 'qq-chat-v2', 'qq-chat-gemini'];

/** preset 行 id：与 config.id（桥接解析的 preset 名）区分开，方便在 profile patch 里按行定位。 */
export function presetRowId(name) {
  return `preset-${name}`;
}

/**
 * 守卫行的引用方式：从 profile 目录可解析的裸说明符。
 *
 * 子行 name 按声明它的 loader 上下文解析（profile 目录），不是按 patch 文件或 preset 目录；
 * bundle patch 的「相对路径锚定」只作用于 insert 行自身（见 dsh-app-boot 的
 * anchorInsertedPluginNames），走不进 preset 行的 config.plugins。因此这里用
 * `<bundle 包名>/<子路径>`：profile package.json 以 link: 依赖声明该包，
 * node_modules junction 由 setup-dsh.mjs 或 dev_heal_links 维护。
 */
export const GUARD_SPECIFIER = 'qq-agent-presets/qq-tool-restrict.mjs';

/** 源里允许出现的相对行名 → 新机制下的等价引用。其它相对名一律报错（避免静默装不上）。 */
const RELATIVE_ROW_REWRITES = new Map([
  ['./qq-tool-restrict.mjs', GUARD_SPECIFIER],
]);

export const BUNDLE_DIR = path.join(REPO_ROOT, 'plugins', 'qq-agent-presets');
export function patchFileFor(name) {
  return path.join(BUNDLE_DIR, 'presets', `${name}.patch.yml`);
}
function sourceDirFor(name) {
  return path.join(REPO_ROOT, 'dsh', 'agent-presets', name);
}

/** 把同一份静态协议内联到 qq-chat-v2，禁止源文件维护第二份副本。 */
export function inlineWakeStaticRules(rows) {
  for (const row of rows) {
    if (row.id !== 'persona' || typeof row.config?.prefix !== 'string') continue;
    if (row.config.prefix.includes('{{QQ_WAKE_STATIC_RULES}}')) {
      row.config.prefix = row.config.prefix.replaceAll('{{QQ_WAKE_STATIC_RULES}}', () => QQ_WAKE_STATIC_RULES);
    }
  }
}

function readYaml(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`读取失败 ${file}：${error?.message ?? error}`);
  }
  try {
    return yaml.load(text);
  } catch (error) {
    throw new Error(`${file} 不是合法 YAML：${error?.message ?? error}`);
  }
}

/**
 * 校验并改写行列表：只允许已知的相对行名（守卫），其余相对名视为错误。
 * @param {unknown} rows agent.cordis.yml 解析出的行列表
 * @param {string} preset preset 名（诊断用）
 * @returns {object[]} 可写进 patch 的行列表（深拷贝后的新对象）
 */
function normalizeRows(rows, preset) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`${preset}: agent.cordis.yml 必须是「非空的插件行列表」（顶层数组）`);
  }
  const seen = new Set();
  const walk = (list, at) => list.map((row, index) => {
    const label = `${preset}: ${at} 第 ${index + 1} 行`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${label} 不是插件行（应为带 name 的映射）`);
    if (typeof row.name !== 'string' || row.name === '') throw new Error(`${label} 缺少 name`);
    if (typeof row.id !== 'string' || row.id === '') throw new Error(`${label} 缺少 id`);
    if (seen.has(row.id)) throw new Error(`${preset}: 行 id 重复：${row.id}`);
    seen.add(row.id);
    const next = { ...row };
    if (next.name.startsWith('.') || path.isAbsolute(next.name)) {
      const rewrite = RELATIVE_ROW_REWRITES.get(next.name);
      if (rewrite === undefined) {
        throw new Error(`${label}: 相对/绝对插件名 ${JSON.stringify(next.name)} 在 0.1.7 下会按 profile 目录解析，`
          + '必须改写为「bundle 包名/子路径」或去掉；请在 build-agent-preset-patches.mjs 里显式登记改写规则');
      }
      next.name = rewrite;
    }
    if (row.group === true) {
      if (!Array.isArray(row.config)) throw new Error(`${label} 是 group 行但 config 不是行列表`);
      next.config = walk(row.config, `${at}/${row.id}`);
    }
    return next;
  });
  const normalized = walk(rows, 'plugins');
  for (const required of ['persona', 'qq-tool-restrict']) {
    if (!seen.has(required)) throw new Error(`${preset}: 行列表缺少 ${required} 行（安全/人格边界不允许缺失）`);
  }
  return normalized;
}

/**
 * 生成前硬校验：把三次已发生的事故钉成结构性断言，任何一次重建都不许再退化。
 *   2026-10-17  persona.suffix 里的 {{cwd}} 不在 DSH 变量白名单 → unknown prompt variable，
 *               整个回合失败、机器人在 QQ 里完全不出声（实测 96 次连续失败）。
 *   2026-11-01  QQ 侧 memosync 只挂在已安装抄本、源里没有 → 重建后自动采集/长期检索静默消失。
 *   2026-10-31  compaction-basic 四个调优参数只在已装抄本里 → 重建后压缩频率翻 2.7 倍，
 *               且桥接会现读 thresholdRatio（HANDOFF-20261031 L688），连带改桥接行为。
 * 只钉「不会因提示词改写措辞而误报」的结构项，不检查正文里的具体字句。
 * setup-dsh.mjs 的 regeneratePresetPatches() 与 --check 都会经过这里，所以同步前会先拦住。
 */
export function assertSafePreset(name, plugins, content) {
  const persona = plugins.find((r) => r.id === 'persona');
  const suffix = persona?.config?.suffix;
  if (typeof suffix === 'string') {
    const illegal = [...suffix.matchAll(/\{\{[^}]*\}\}/g)]
      .map((m) => m[0]).filter((v) => v !== '{{model}}');
    if (illegal.length > 0) {
      throw new Error(`${name}: persona.suffix 含非法 prompt 变量 ${illegal.join(', ')}；`
        + 'DSH 变量表只认 {{model}}，其它会报 unknown prompt variable 并让整个回合失败');
    }
  }
  if (content.includes('{{cwd}}')) {
    throw new Error(`${name}: 产物含 {{cwd}}；该变量已导致 2026-10-17 连续 96 回合不出声，禁止生成`);
  }
  if (name !== 'qq-chat-v2' && name !== 'qq-chat-gemini') return;
  if (plugins.filter((r) => r.id === 'memosync').length !== 1) {
    throw new Error(`${name}: memosync 行必须恰好 1 条；缺了 QQ 侧自动采集与长期检索会整块静默失效（HANDOFF §4.6）`);
  }
  const compaction = plugins.find((r) => r.id === 'compaction');
  const basic = Array.isArray(compaction?.config)
    ? compaction.config.find((r) => r.id === 'compaction-basic')?.config : null;
  if (typeof basic?.thresholdRatio !== 'number' || typeof basic?.summarizationProvider !== 'string') {
    throw new Error(`${name}: compaction-basic 缺 thresholdRatio / summarizationProvider 调优参数；`
      + '桥接会现读 thresholdRatio，缺了会改变压缩触发点与桥接行为');
  }
}

/** 渲染一个 preset 的 patch 文件内容。 */
export function renderPatch(name, {
  resolvePaths = false,
  nodeBin = process.execPath,
  repoRoot = REPO_ROOT,
  workspaceRoot = path.resolve(REPO_ROOT, '..'),
} = {}) {
  const dir = sourceDirFor(name);
  const meta = readYaml(path.join(dir, 'preset.yml'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error(`${name}: preset.yml 必须是映射`);
  for (const field of ['name', 'description', 'order']) {
    if (meta[field] === undefined) throw new Error(`${name}: preset.yml 缺少 ${field}`);
  }
  const sourceRows = readYaml(path.join(dir, 'agent.cordis.yml'));
  if (name === 'qq-chat-v2' || name === 'qq-chat-gemini') inlineWakeStaticRules(sourceRows);
  const plugins = normalizeRows(sourceRows, name);
  const row = {
    id: presetRowId(name),
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: name,
      name: meta.name,
      description: meta.description,
      order: meta.order,
      plugins,
    },
  };
  const header = [
    `# 本文件由 scripts/build-agent-preset-patches.mjs 生成，请勿手工编辑。`,
    `# 源：dsh/agent-presets/${name}/preset.yml + agent.cordis.yml（人格正文与工具面都在那里改）。`,
    `# 作用：把 ${name} 作为一条 @deepseek-ai/dsh-agent-preset 行插入 profile（DSH 0.1.7+ 的 preset 机制）。`,
    `# 守卫行 qq-tool-restrict 用裸说明符 ${GUARD_SPECIFIER}：子行 name 按 profile 目录解析，`,
    `# 该包以 link: 依赖注册在 profile package.json（node_modules junction 由 setup-dsh.mjs 维护）。`,
    '',
  ].join('\n');
  // lineWidth: -1 —— 长行不折行，产物与源逐字对应，diff 只反映真实改动。
  let content = `${header}${yaml.dump([{ insert: [row] }], { lineWidth: -1, noRefs: true })}`;
  if (resolvePaths) {
    content = content
      .replaceAll('__NODE_BIN__', () => String(nodeBin))
      .replaceAll('__REPO_ROOT__', () => String(repoRoot))
      .replaceAll('__WORKSPACE_ROOT__', () => String(workspaceRoot));
  }
  assertSafePreset(name, plugins, content);
  return content;
}

/** 生成（或校验）全部 patch 文件。@returns {{file:string,changed:boolean}[]} */
export function buildPatches({
  check = false,
  resolvePaths = false,
  nodeBin = process.execPath,
  repoRoot = REPO_ROOT,
  workspaceRoot = path.resolve(REPO_ROOT, '..'),
  log = () => {},
} = {}) {
  const results = [];
  for (const name of PRESETS) {
    const file = patchFileFor(name);
    const content = renderPatch(name, { resolvePaths, nodeBin, repoRoot, workspaceRoot });
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const normalizeEol = (s) => (s === null ? null : s.replace(/\r\n/g, '\n'));
    const changed = normalizeEol(current) !== normalizeEol(content);
    if (changed && !check) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
    }
    log(`${changed ? (check ? '✗ 需重新生成' : '✓ 已生成') : '· 已是最新'} ${path.relative(REPO_ROOT, file)}`);
    results.push({ file, changed });
  }
  return results;
}

// 直接执行时：默认生成可移植占位符版，--resolve-paths 替换为本机路径，--check 只校验。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const resolvePaths = process.argv.includes('--resolve-paths');
  const results = buildPatches({ check, resolvePaths, log: (line) => console.log(`[preset-patches] ${line}`) });
  const stale = results.filter((r) => r.changed);
  if (check && stale.length > 0) {
    console.error(`[preset-patches] ERROR: ${stale.length} 个 patch 文件与源不一致；请运行 node scripts/build-agent-preset-patches.mjs`);
    process.exit(1);
  }
  console.log('[preset-patches] Done');
}
