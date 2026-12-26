// 定位「DSH 安装目录下的 node_modules」—— 供仓库脚本加载 DSH 自身的模块做校验。
//
// 解析顺序：
//   1. 环境变量 DSH_INSTALL_MODULES / DSH_MODULES（应指向 <DSH>/node_modules）
//   2. 从 $DSH_HOME/profiles/<profile>/package.json 用 Node 模块解析反查真实安装位置
//      （profile 依次尝试 DSH_PROFILE、web、default，再兜底扫 profiles 下的其它目录）
//   3. [2026-11-12, DSH 0.2.2] 内置 bundle 被打进 app.asar（/dsh/node_modules/...），
//      profile 的 node_modules 只剩第三方依赖 → 从 asar 解出 @deepseek-ai 与 js-yaml
//      到临时缓存目录（按 asar mtime+size  keyed），返回缓存的 node_modules。
// 全部失败时抛出带指引的错误，不做任何写死路径的回退 —— 宁可显式报错，也不要静默用错版本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import yaml from 'js-yaml';

// ── 0.2.2 的 !!js 自定义标签 ─────────────────────────────────────────────────
// profile 的 cordis.patch.yml 自 0.2.2 起允许 `disabled: !!js <expr>`（平台条件开关）。
// 默认 schema 会直接抛错；而「解析成字符串再 dump」会把标签弄丢、条件语义被破坏。
// 这里用带 represent 的自定义 Type 做**round-trip**：读进来是 JsExpr，写回去仍带 !!js。
class JsExpr {
  constructor(source) { this.source = source; }
}
const JS_TAG_TYPE = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  instanceOf: JsExpr,
  resolve: () => true,
  construct: (s) => new JsExpr(s),
  represent: (o) => o.source,
});
export const DSH_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TAG_TYPE]);
export function loadDshYaml(text) { return yaml.load(text, { schema: DSH_YAML_SCHEMA }); }
export function dumpDshYaml(doc, opts = {}) { return yaml.dump(doc, { ...opts, schema: DSH_YAML_SCHEMA }); }

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

// 这些脚本需要加载的包，任意一个能解析成功即可反推出 node_modules 位置。
const PROBE_SPECIFIERS = ['@deepseek-ai/dsh-persona', 'js-yaml'];

function findNodeModules(resolvedFile) {
  let dir = path.dirname(resolvedFile);
  for (;;) {
    if (path.basename(dir) === 'node_modules') return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function candidateProfiles(home) {
  const names = [];
  const add = (n) => { if (n && !names.includes(n)) names.push(n); };
  add(process.env.DSH_PROFILE);
  add('desktop');
  add('web');
  add('default');
  try {
    for (const e of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (e.isDirectory()) add(e.name);
    }
  } catch { /* profiles 目录不存在时忽略 */ }
  return names;
}

/** 统一探测首选 DSH profile 名（desktop -> web -> default -> 首个含 package.json 的目录）。 */
export function detectPreferredProfile(home = dshHome(), explicit = '') {
  if (explicit) return explicit;
  const envProf = String(process.env.DSH_PROFILE || '').trim();
  const dir = path.join(home, 'profiles');
  try {
    const names = fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, 'package.json')));
    if (envProf && names.includes(envProf)) return envProf;
    for (const pref of ['desktop', 'web', 'default']) if (names.includes(pref)) return pref;
    if (names.length) return names[0];
  } catch { /* profiles 目录不存在时落回默认 */ }
  return envProf || 'desktop';
}

/** 当前真实 profile 目录（0.2.1 起叫 desktop；按候选顺序取第一个有 package.json 的）。 */
export function dshProfileDir() {
  const home = dshHome();
  for (const profile of candidateProfiles(home)) {
    const dir = path.join(home, 'profiles', profile);
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
}

export function dshModulesDir() {
  const override = process.env.DSH_INSTALL_MODULES || process.env.DSH_MODULES;
  if (override) return override;

  const home = dshHome();
  for (const profile of candidateProfiles(home)) {
    const anchor = path.join(home, 'profiles', profile, 'package.json');
    if (!fs.existsSync(anchor)) continue;
    const req = createRequire(anchor);
    for (const spec of PROBE_SPECIFIERS) {
      try {
        const dir = findNodeModules(req.resolve(spec));
        // 0.2.2 起 profile 里可能只剩第三方依赖（js-yaml 能解析但内置包不在）：
        // 必须确认内置包真的在这个 root 里，否则继续找下一个候选。
        if (dir && fs.existsSync(path.join(dir, '@deepseek-ai', 'dsh-persona'))) return dir;
      } catch { /* 换下一个 specifier，再换下一个 profile */ }
    }
  }

  const fromAsar = extractAsarModules();
  if (fromAsar) return fromAsar;

  throw new Error(
    '无法定位 DSH 安装目录下的 node_modules。\n'
    + '  请设置 DSH_INSTALL_MODULES=<DSH 安装目录>/node_modules 后重试；\n'
    + `  或设置 DSH_HOME 指向 DSH 根目录（当前解析为 ${home}）；\n`
    + '  或设置 DSH_ASAR 指向 app.asar（0.2.2 内置包在 asar 内）。'
  );
}

// ── 0.2.2 asar 回退 ──────────────────────────────────────────────────────────

function asarCandidates() {
  const list = [];
  if (process.env.DSH_ASAR) list.push(process.env.DSH_ASAR);
  list.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'));
  list.push('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar');
  list.push('/opt/DeepSeek Harness/resources/app.asar');
  list.push('/usr/lib/deepseek-harness/resources/app.asar');
  return list.filter((p) => fs.existsSync(p));
}

/** 极简 asar 读取：header JSON + 数据区偏移。只解需要的子树，不解全量。 */
function readAsarHeader(buf) {
  const headerSize = buf.readUInt32LE(12);
  const header = JSON.parse(buf.slice(16, 16 + headerSize).toString('utf8').replace(/\0+$/, ''));
  // 数据区起点：header pickle 之后（4 字节对齐）。两种常见布局都试，以能解出 package.json 为准。
  const starts = [16 + headerSize, 8 + buf.readUInt32LE(4)];
  return { header, starts };
}

function extractAsarModules() {
  for (const asarPath of asarCandidates()) {
    try {
      const st = fs.statSync(asarPath);
      const cacheRoot = path.join(os.tmpdir(), `dsh-asar-modules-${st.mtimeMs}-${st.size}`);
      const nm = path.join(cacheRoot, 'node_modules');
      if (fs.existsSync(path.join(nm, '@deepseek-ai', 'dsh-persona', 'package.json'))) return nm;
      const buf = fs.readFileSync(asarPath);
      const { header, starts } = readAsarHeader(buf);
      const nmNode = header?.files?.dsh?.files?.node_modules;
      if (!nmNode?.files) continue;
      const wanted = Object.entries(nmNode.files).filter(([name]) => name === '@deepseek-ai' || name === 'js-yaml');
      if (!wanted.length) continue;
      let dataStart = null;
      for (const s of starts) {
        const probe = nmNode.files['js-yaml']?.files?.['package.json'] ?? wanted[0][1]?.files?.['package.json'];
        if (probe?.offset === undefined) { dataStart = s; break; }
        try {
          JSON.parse(buf.slice(s + Number(probe.offset), s + Number(probe.offset) + probe.size).toString('utf8'));
          dataStart = s;
          break;
        } catch { /* 试下一种布局 */ }
      }
      if (dataStart === null) continue;
      const writeFile = (node, rel) => {
        if (node.files) {
          for (const [k, v] of Object.entries(node.files)) writeFile(v, path.join(rel, k));
        } else if (node.offset !== undefined && !node.unpacked) {
          const dst = path.join(nm, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, buf.slice(dataStart + Number(node.offset), dataStart + Number(node.offset) + node.size));
        }
      };
      for (const [name, node] of wanted) writeFile(node, name);
      if (fs.existsSync(path.join(nm, '@deepseek-ai', 'dsh-persona', 'package.json'))) return nm;
    } catch { /* 换下一个 asar 候选 */ }
  }
  return null;
}
