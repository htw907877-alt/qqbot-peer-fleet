// DSH 工具名抽取：**唯一实现**，供
//   · `scripts/scan-dsh-tool-names.mjs`（人工/升级时对账，打印清单）
//   · `scripts/test-preset-local-tools.mjs`（登记期断言，防拼错假名）
// 共同使用。
//
// 为什么要抽成模块：这两处过去各有一份实现，而测试那份是**模糊**的
// （`\bname:\s*['"]x['"]` 全文件乱扫 + 只认少数包名前缀 + 只读包根目录的
// cordis.patch.yml）。结果 0.2.0 对账时把 10 个**真实存在**的工具名误判成
// 「假名」——`dsh-mcp-resources` 与 `dsh-experimental-tool-agent-team` 不匹配它
// 的包名白名单，`subagent_codex` 写在 `dsh-web-app/presets/*.patch.yml` 而不是
// 包根。误判方向是危险的：它会逼人把真名字从守卫名单里删掉。
//
// 抽取规则（都要求**就近锚定**，不把 `systemPrompt.section({ name: 'tool:read' })`
// 这类非工具名当工具）：
//   ① `.register(defineTool({ … name: "X" … }))` —— DSH 所有工具包的注册形状
//   ② `toolName: "X"` / `toolName: z.string().default("X")` —— 配置化工具名
//      （dsh-tool-subagent 的 subagent / subagent_fork 就是这样声明的）
//   ③ YAML patch 里的 `toolName: X` 行（任意层级 *.patch.yml，含 presets/ 子目录）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dshModulesDir, dshProfileDir } from './dsh-modules.mjs';

/** 名字形态：小写字母开头，允许下划线与连字符，长度合理。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;

/** DSH 自带包所在目录（`<node_modules>/@deepseek-ai`）。 */
export function dshPackagesDir() {
  return process.env.DSH_TOOL_PACKAGES || path.join(dshModulesDir(), '@deepseek-ai');
}

/** 用户安装的第三方插件目录（也会注册工具：plugin-guard / 超级注入器等）。 */
export function dshPluginDirs() {
  const home = process.env.DSH_HOME
    || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : null);
  return [home ? path.join(home, 'plugins') : null].filter((p) => p && fs.existsSync(p));
}

/**
 * [2026-11-12, DSH 0.2.2] profile bundles 里的非 @deepseek-ai 插件包目录
 * （dsh-ops / dsh-ntr / dshmarket 等也注册工具：incident_resolved / schedule_* 等）。
 * 0.2.2 把内置包打进 asar 后，只扫 @deepseek-ai 会漏掉这些真实名字 → 误判假名。
 */
export function profileBundleDirs() {
  const profile = dshProfileDir();
  if (!profile) return [];
  let bundles = [];
  try { bundles = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))?.dsh?.profile?.bundles ?? []; } catch { return []; }
  const nm = path.join(profile, 'node_modules');
  return bundles
    .filter((b) => typeof b === 'string' && !b.startsWith('@deepseek-ai/'))
    .map((b) => path.join(nm, b))
    .filter((p) => fs.existsSync(p));
}

function walkFiles(dir, out = [], depth = 0, maxDepth = 5) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < maxDepth) walkFiles(full, out, depth + 1, maxDepth); }
    else out.push(full);
  }
  return out;
}

/** 从一个 JS/TS 源文件里抽取工具名。 */
function extractFromSource(text, source, add) {
  for (const m of text.matchAll(/\.register\(\s*defineTool\(\{[\s\S]{0,400}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  for (const m of text.matchAll(/\btoolName:\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/\btoolName:\s*[^;\n]*?\.default\(\s*["']([^"']+)["']/g)) add(m[1], source);
  // 独立的一次性工具文件（defineTool 不挂在 .register( 上时的兜底）
  for (const m of text.matchAll(/defineTool\(\{[\s\S]{0,200}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
}

/** 从 YAML patch 里抽取配置化的工具名。 */
function extractFromPatch(text, source, add) {
  for (const m of text.matchAll(/^\s*(?:-\s*)?toolName:\s*([^\s#]+)\s*$/gm)) {
    add(m[1].replace(/^['"]|['"]$/g, ''), source);
  }
}

/**
 * 抽取已安装 DSH（及其插件）里出现的全部工具名。
 *
 * @param options.packagesDir - `@deepseek-ai` 目录；缺省按 {@link dshPackagesDir} 解析。
 * @param options.pluginDirs - 第三方插件目录列表；缺省按 {@link dshPluginDirs} 解析。
 * @returns `{ names: Map<name, Set<source>>, packages: string[], cache: object }`。
 *          `packages` 是实际扫过的包/插件名，便于诊断「一个都没扫到」。
 *          缓存以全部候选文件和 profile package.json 的内容为指纹；损坏/不可写均回退真实扫描。
 */
export function collectDshToolNames({ packagesDir, pluginDirs, profileDir, bundleDirs, cacheFile } = {}) {
  const roots = [];
  const pkgRoot = packagesDir ?? dshPackagesDir();
  if (fs.existsSync(pkgRoot)) roots.push({ dir: pkgRoot, filter: /^dsh-/ });
  for (const dir of pluginDirs ?? dshPluginDirs()) {
    // 旧备份也算输入：它们中的名字曾被当成真实工具名，不能因缓存而漏扫。
    roots.push({ dir, filter: null });
  }
  const activeProfile = profileDir === undefined ? dshProfileDir() : profileDir;
  const bundles = bundleDirs === undefined ? profileBundleDirs() : bundleDirs;
  for (const dir of bundles) {
    roots.push({ dir: path.dirname(dir), filter: new RegExp(`^${path.basename(dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) });
  }

  const targets = [];
  for (const { dir, filter } of roots) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory() && (!filter || filter.test(e.name))) targets.push({ name: e.name, dir: path.join(dir, e.name) });
    }
  }
  const files = [];
  for (const { name, dir } of targets) {
    for (const file of walkFiles(dir)) {
      const relevant = /\.(js|mjs|cjs)$/.test(file) || file.endsWith('.d.ts') || /\.patch\.ya?ml$/.test(file);
      if (!relevant) continue;
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      files.push({ file, name, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  // 必须包含全部候选文件，而不只是“与工具相关”的文件：删除/新增任一候选都使缓存失效。
  const allCandidates = targets.flatMap(({ dir }) => walkFiles(dir));
  const anchors = [activeProfile && path.join(activeProfile, 'package.json'), ...allCandidates].filter(Boolean);
  const key = createHash('sha256');
  key.update('dsh-tool-names-v1\0');
  for (const file of [...new Set(anchors)].sort()) {
    key.update(`${file}\0`);
    try { key.update(fs.readFileSync(file)); } catch { key.update('UNREADABLE'); }
    key.update('\0');
  }
  const fingerprint = key.digest('hex');
  const destination = cacheFile === false ? null : cacheFile || path.join(os.tmpdir(), `qq-dsh-tool-names-${process.getuid?.() ?? process.env.USERNAME ?? 'user'}.json`);
  let temporary = null;
  try {
    try {
      const cached = JSON.parse(fs.readFileSync(destination, 'utf8'));
      if (cached.version === 1 && cached.fingerprint === fingerprint) {
        return {
          names: new Map(Object.entries(cached.names).map(([name, sources]) => [name, new Set(sources)])),
          packages: cached.packages,
          cache: { hit: true, file: destination, fingerprint },
        };
      }
    } catch { /* 不存在、损坏或不可写都只是失去缓存，不放宽真实扫描。 */ }
  } finally {
    // 同名缓存被其它进程替换时，绝不删除对方已经写好的文件。
    try { if (temporary) fs.unlinkSync(temporary); } catch {}
  }

  const names = new Map();
  const add = (name, source) => {
    if (!TOOL_NAME_RE.test(name)) return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(source);
  };
  for (const { file, name } of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (/\.patch\.ya?ml$/.test(file)) extractFromPatch(text, name, add);
    else extractFromSource(text, name, add);
  }
  const result = { names, packages: targets.map((target) => target.name), cache: { hit: false, file: destination, fingerprint } };
  if (destination) {
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      temporary = `${destination}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, fingerprint, packages: result.packages, names: Object.fromEntries([...names].map(([name, sources]) => [name, [...sources]])) }), { mode: 0o600 });
      fs.renameSync(temporary, destination);
    } catch { /* 缓存失败不得把成功的真实扫描变成测试失败。 */ }
    finally { try { if (temporary) fs.unlinkSync(temporary); } catch {} }
  }
  return result;
}

/** 便利包装：只要名字集合。 */
export function dshToolNameSet(options) {
  return new Set(collectDshToolNames(options).names.keys());
}

/** 测试与升级诊断用：返回底层抽取器，不暴露可变的生产缓存。 */
export const __toolNameInternals = { extractFromSource, extractFromPatch };

/**
 * 「危险语义」判定：与本地执行 / 文件 / 进程 / 派生 agent / 宿主运行期相关的名字。
 * 守卫**必须**覆盖它们。纯模型侧无害工具由 {@link SAFE_MODEL_TOOLS} 显式排除。
 *
 * 这是**发现用**的启发式（宁可多报，人工再判），不是安全边界本身；
 * 边界是守卫的 restrict 名单 + 执行期白名单。
 */
export const DANGER_TOOL_RE = /(pwsh|bash|shell|exec|spawn|process|terminal|pty|read|write|edit|file|fs_|glob|grep|patch|str_replace|subagent|agent_|teammate|workflow|ralph|job|skill|present|goal|plan|todo|memory|snapshot|rollback|incident|plugin|cordis|dsh_|dev_|import|install|reload|inject|stage|config|workspace|session|export|office|slash|command|schedule|voice|speech|team|mcp_resource)/;

/** 明确无害、允许出现在仿真会话 schema 里的模型侧工具。 */
export const SAFE_MODEL_TOOLS = new Set(['ask_user_question', 'todo_write']);
