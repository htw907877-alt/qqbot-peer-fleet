// 轻量级 basic-memory MCP stdio 包装器（P2-1）：
// 在不删减属性定义与校验约束的前提下，仅压缩 5 个核心记忆工具的冗长 docstring，
// 降低每次对话请求固定携带的 Tool Schema 字节与 Token 开销。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE_TOOL_DESCRIPTIONS = {
  search_notes: 'Search notes/observations/relations in this project. Supports phrases, AND/OR/NOT, tag:name, tags, after_date, and semantic/hybrid search.',
  grep: 'Search note content by keyword (default) or meaning (semantic=true). Use context_lines (0-10, not with semantic) for compact match windows.',
  read_note: 'Read a markdown note by exact title, permalink, or memory:// URL. Optionally pass line_start/line_end or include_content=false for metadata only.',
  write_note: 'Create a markdown note (title, content, directory required). Errors if it exists unless overwrite=true; use edit_note for incremental edits.',
  edit_note: 'Edit a note in place by exact title/permalink. operation: append, prepend, find_replace (needs find_text), replace_section/insert_before_section/insert_after_section (needs section).',
};

const CORE_PROP_DESCRIPTIONS = {
  query: 'Search query (phrases, AND/OR/NOT, tag:name) or null',
  project: 'Target project name (optional)',
  project_id: 'Project UUID (optional)',
  search_all_projects: 'Search all accessible projects',
  projects: 'List of project names/IDs to search',
  page: '1-based page number (default 1)',
  page_size: 'Results per page (default 10)',
  search_type: 'Mode: text, title, permalink, vector, semantic, hybrid',
  output_format: 'Output format: "text" or "json"',
  note_types: 'Filter by frontmatter type',
  entity_types: 'Filter: entity, observation, relation',
  categories: 'Filter observation categories',
  after_date: 'Filter notes after date (e.g. "7d", "2026-01-01")',
  metadata_filters: 'Frontmatter filter object',
  tags: 'Filter by tags (list or comma string)',
  status: 'Filter by frontmatter status',
  min_similarity: 'Minimum semantic similarity threshold',
  valid_at: 'Point-in-time date/timestamp filter',
  valid_overlaps: 'PostgreSQL-style valid range filter',
  time_kind: 'Valid-time field: effective, valid, occurred, due, mentioned',
  compact: 'Omit note bodies/excerpts in results',
  identifier: 'Exact title, permalink, or memory:// URL',
  line_start: '1-based inclusive start line',
  line_end: '1-based inclusive end line',
  include_content: 'Include markdown body (false for metadata only)',
  title: 'Note title (drives permalink)',
  content: 'Markdown body content',
  directory: 'Relative directory under project root (use /)',
  workspace: 'Workspace slug or ID (optional)',
  note_type: 'Frontmatter type (default "note")',
  metadata: 'Extra frontmatter fields to merge',
  overwrite: 'Replace existing note if true',
  expected_checksum: 'Expected note checksum for optimistic lock',
  operation: 'append, prepend, find_replace, replace_section, insert_before_section, insert_after_section',
  section: 'Markdown heading (e.g. "## Notes")',
  find_text: 'Exact text to replace (for find_replace)',
  expected_replacements: 'Required match count for find_replace (default 1)',
  replace_subsections: 'Span nested subheadings in replace_section (default true)',
  pattern: 'Literal keyword or semantic query pattern',
  semantic: 'Rank by meaning instead of exact keyword',
  context_lines: 'Surrounding lines 0-10 (not with semantic=true)',
  max_matches: 'Max matching lines per note (1-100, default 10)',
};

function trimFirstSentence(text, maxLen = 80) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return clean;
  if (clean.length <= maxLen) return clean;
  const dot = clean.search(/[.!?。！？](\s|$)/);
  if (dot > 0 && dot + 1 <= maxLen) return clean.slice(0, dot + 1);
  return `${clean.slice(0, maxLen - 3)}...`;
}

/**
 * 精简单个 basic-memory MCP 工具定义，严格保留输入 Schema 校验结构与必需字段。
 * @param {object} tool
 * @returns {object}
 */
export function slimBasicMemoryTool(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  const name = String(tool.name ?? '');
  if (!(name in CORE_TOOL_DESCRIPTIONS)) {
    if (typeof tool.description === 'string' && tool.description.length > 120) {
      return { ...tool, description: trimFirstSentence(tool.description, 120) };
    }
    return tool;
  }

  const out = {
    ...tool,
    description: CORE_TOOL_DESCRIPTIONS[name],
  };

  if (tool.inputSchema && typeof tool.inputSchema === 'object') {
    const schema = { ...tool.inputSchema };
    if (schema.properties && typeof schema.properties === 'object') {
      const nextProps = {};
      for (const [propKey, propVal] of Object.entries(schema.properties)) {
        if (!propVal || typeof propVal !== 'object') {
          nextProps[propKey] = propVal;
          continue;
        }
        const cloned = { ...propVal };
        if (typeof cloned.title === 'string' && cloned.title.toLowerCase().replace(/\s+/g, '_') === propKey.toLowerCase()) {
          delete cloned.title;
        }
        if (propKey in CORE_PROP_DESCRIPTIONS) {
          cloned.description = CORE_PROP_DESCRIPTIONS[propKey];
        } else if (typeof cloned.description === 'string') {
          cloned.description = trimFirstSentence(cloned.description, 80);
        }
        nextProps[propKey] = cloned;
      }
      schema.properties = nextProps;
    }
    out.inputSchema = schema;
  }
  return out;
}

/**
 * 精简 JSON-RPC tools/list 响应载荷中的 tools 数组。
 * @param {object} msg
 * @returns {object}
 */
export function slimToolsListResponse(msg) {
  if (!msg || typeof msg !== 'object' || !Array.isArray(msg.result?.tools)) {
    return msg;
  }
  return {
    ...msg,
    result: {
      ...msg.result,
      tools: msg.result.tools.map((t) => slimBasicMemoryTool(t)),
    },
  };
}

const PROTECTED_WRITE_TOOLS = new Set([
  'write_note',
  'edit_note',
  'delete_note',
  'move_note',
  'patch_note',
]);

const PROTECTED_ARG_FIELDS = [
  'directory',
  'folder',
  'destination_path',
  'destination_folder',
  'new_path',
  'path',
  'file_path',
  'identifier',
  'permalink',
  'url',
  'title',
];

const PROTECTED_DIR_RE = /(?:^|\/)(?:(?:qq|gemini|bot1|bot2)\/)?(?:memory|qq-inbox|gemini-inbox|bot1-inbox|bot2-inbox)(?:\/|$)/;
const PROTECTED_NAME_RE = /(?:^|\/)(?:continuity-card(?:-\d+)?|facts(?:-\d+)?|ephemeral|raw-events)(?:\.(?:md|json|jsonl))?$/;

const PROTECTED_MEMORY_BLOCK_MSG = '拒绝写入：memory/ 与 inbox 目录（continuity-card、facts、ephemeral、聊天流水等）由后台自动维护，严禁通过 Basic Memory 工具修改或覆盖；请将日记/长文档写入 notes/ 目录。';

function normMemoryArg(val, { stripFilenameChars = false } = {}) {
  let s = String(val ?? '').trim();
  if (!s) return '';
  for (let i = 0; i < 2; i += 1) {
    if (!/%[0-9a-f]{2}/i.test(s)) break;
    try {
      const dec = decodeURIComponent(s);
      if (dec === s) break;
      s = dec;
    } catch {
      break;
    }
  }
  s = s
    .replace(/\\/g, '/')
    .replace(/^memory:\/\//i, '')
    .replace(/\/+/g, '/');
  if (stripFilenameChars) {
    s = s
      .split('/')
      .map((seg) => seg.replace(/[<>:"|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim())
      .join('/');
  }
  s = path.posix.normalize(s);
  s = s
    .split('/')
    .map((seg) => seg.replace(/[. ]+$/g, ''))
    .join('/');
  return s
    .replace(/^(?:\.\.\/|\.\/|\/)+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function collectCandidateStrings(raw, out = [], depth = 0) {
  if (raw === null || raw === undefined || depth > 4) return out;
  if (typeof raw === 'string') {
    if (raw.trim()) out.push(raw);
    return out;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) collectCandidateStrings(item, out, depth + 1);
    const joined = raw.map((item) => String(item ?? '')).join('/');
    if (joined.trim()) out.push(joined);
    return out;
  }
  const coerced = String(raw).trim();
  if (coerced && coerced !== '[object Object]') out.push(coerced);
  return out;
}

/**
 * 拦截针对 Memory V2 自动维护目录（memory/ 与 inbox 目录）的 Basic Memory 写/改/删操作。
 * 同步防御数组类型混淆、URL 编码、Windows 尾随点/空格及文件名清洗前特殊尾字符绕过。
 * @param {string} toolName
 * @param {object} args
 * @returns {string|null} 被拦截时返回错误提示，否则返回 null
 */
export function checkProtectedMemoryWrite(toolName, args) {
  const base = String(toolName ?? '').split('__').pop().trim().toLowerCase();
  if (!PROTECTED_WRITE_TOOLS.has(base)) return null;
  if (!args || typeof args !== 'object') return null;
  for (const field of PROTECTED_ARG_FIELDS) {
    const candidates = collectCandidateStrings(args[field]);
    for (const raw of candidates) {
      for (const stripFilenameChars of [false, true]) {
        const norm = normMemoryArg(raw, { stripFilenameChars });
        if (!norm) continue;
        if (PROTECTED_DIR_RE.test(norm) || PROTECTED_NAME_RE.test(norm)) {
          return PROTECTED_MEMORY_BLOCK_MSG;
        }
      }
    }
  }
  return null;
}

function runCli() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    process.stderr.write('Usage: node mcp-basic-memory-slim.js <command> [args...]\n');
    process.exit(2);
  }

  const child = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });

  const pendingToolsListIds = new Set();
  const trackPendingId = (id) => {
    if (id === undefined || id === null) return;
    const key = String(id);
    if (pendingToolsListIds.size >= 64) {
      const oldest = pendingToolsListIds.values().next().value;
      if (oldest !== undefined) pendingToolsListIds.delete(oldest);
    }
    pendingToolsListIds.add(key);
  };

  let stdinBuf = Buffer.alloc(0);
  const forwardStdinLine = (rawLineBuf, withNewline) => {
    let end = rawLineBuf.length;
    while (end > 0 && rawLineBuf[end - 1] === 0x0d) end -= 1;
    const trimmedBuf = rawLineBuf.subarray(0, end);
    if (trimmedBuf.length > 0 && trimmedBuf[0] === 0x7b) {
      const lineStr = trimmedBuf.toString('utf8');
      if (lineStr.includes('tools/list') || lineStr.includes('tools/call')) {
        try {
          const req = JSON.parse(lineStr);
          if (req?.method === 'tools/list' && req.id !== undefined) {
            trackPendingId(req.id);
          } else if (req?.method === 'tools/call') {
            const blocked = checkProtectedMemoryWrite(req.params?.name, req.params?.arguments);
            if (blocked) {
              if (req.id !== undefined) {
                const reply = {
                  jsonrpc: '2.0',
                  id: req.id,
                  result: { content: [{ type: 'text', text: blocked }], isError: true },
                };
                process.stdout.write(`${JSON.stringify(reply)}\n`);
              }
              return;
            }
          }
        } catch {}
      }
    }
    child.stdin.write(rawLineBuf);
    if (withNewline) child.stdin.write('\n');
  };

  process.stdin.on('data', (chunk) => {
    stdinBuf = stdinBuf.length ? Buffer.concat([stdinBuf, chunk]) : chunk;
    let nl;
    while ((nl = stdinBuf.indexOf(0x0a)) !== -1) {
      const lineBuf = stdinBuf.subarray(0, nl);
      stdinBuf = stdinBuf.subarray(nl + 1);
      forwardStdinLine(lineBuf, true);
    }
  });

  const finishStdin = () => {
    if (stdinBuf.length > 0) {
      forwardStdinLine(stdinBuf, false);
      stdinBuf = Buffer.alloc(0);
    }
    try { child.stdin.end(); } catch {}
  };

  process.stdin.on('end', finishStdin);
  process.stdin.on('close', finishStdin);

  const emitLine = (rawLineBuf) => {
    let end = rawLineBuf.length;
    while (end > 0 && rawLineBuf[end - 1] === 0x0d) end -= 1;
    const trimmedBuf = rawLineBuf.subarray(0, end);
    if (pendingToolsListIds.size > 0 && trimmedBuf.length > 0 && trimmedBuf[0] === 0x7b) {
      try {
        const msg = JSON.parse(trimmedBuf.toString('utf8'));
        if (msg && msg.id !== undefined && pendingToolsListIds.has(String(msg.id)) && Array.isArray(msg.result?.tools)) {
          pendingToolsListIds.delete(String(msg.id));
          const slimmed = slimToolsListResponse(msg);
          process.stdout.write(`${JSON.stringify(slimmed)}\n`);
          return;
        }
      } catch {}
    }
    process.stdout.write(rawLineBuf);
    process.stdout.write('\n');
  };

  let stdoutBuf = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    stdoutBuf = stdoutBuf.length ? Buffer.concat([stdoutBuf, chunk]) : chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf(0x0a)) !== -1) {
      const lineBuf = stdoutBuf.subarray(0, nl);
      stdoutBuf = stdoutBuf.subarray(nl + 1);
      emitLine(lineBuf);
    }
  });

  child.on('error', (err) => {
    process.stderr.write(`[mcp-basic-memory-slim] spawn error: ${err?.message ?? err}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (stdoutBuf.length > 0) {
      emitLine(stdoutBuf);
      stdoutBuf = Buffer.alloc(0);
    }
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      try { child.kill(sig); } catch {}
      process.exit(1);
    });
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(process.argv[1]);
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return argvReal.toLowerCase() === selfReal.toLowerCase();
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
}

if (isMainModule()) {
  runCli();
}
