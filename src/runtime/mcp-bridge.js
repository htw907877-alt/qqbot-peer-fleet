// Pure-Node external tools bridge for DirectAgentRuntime:
// Hosts only the native Node.js SQLite FTS5 memory engine (5 frozen basic-memory tools)
// with zero Python subprocesses and zero platform-specific side effects.

import fs from 'node:fs';
import path from 'node:path';
import { checkProtectedMemoryWrite } from '../mcp-basic-memory-slim.js';
import { createNativeMemoryEngine } from './native-memory-tools.js';

export const FROZEN_BASIC_MEMORY_TOOLS = Object.freeze([
  {
    baseName: 'search_notes',
    description: 'Search notes/observations/relations in this project. Supports phrases, AND/OR/NOT, tag:name, tags, after_date, and semantic/hybrid search.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (phrases, AND/OR/NOT, tag:name) or null' },
        project: { type: 'string', description: 'Target project name (optional)' },
        page: { type: 'integer', description: '1-based page number (default 1)' },
        page_size: { type: 'integer', description: 'Results per page (default 10)' },
        search_type: { type: 'string', description: 'Mode: text, title, permalink, vector, semantic, hybrid' },
        after_date: { type: 'string', description: 'Filter notes after date (e.g. "7d", "2026-01-01")' },
        tags: { type: 'string', description: 'Filter by tags (list or comma string)' },
        compact: { type: 'boolean', description: 'Omit note bodies/excerpts in results' },
        output_format: { type: 'string', description: 'Output format: "text" or "json"' },
      },
      required: ['query'],
    },
  },
  {
    baseName: 'grep',
    description: 'Search note content by keyword (default) or meaning (semantic=true). Use context_lines (0-10, not with semantic) for compact match windows.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Literal keyword or semantic query pattern' },
        project: { type: 'string', description: 'Target project name (optional)' },
        semantic: { type: 'boolean', description: 'Rank by meaning instead of exact keyword' },
        context_lines: { type: 'integer', description: 'Surrounding lines 0-10 (not with semantic=true)' },
        max_matches: { type: 'integer', description: 'Max matching lines per note (1-100, default 10)' },
      },
      required: ['pattern'],
    },
  },
  {
    baseName: 'read_note',
    description: 'Read a markdown note by exact title, permalink, or memory:// URL. Optionally pass line_start/line_end or include_content=false for metadata only.',
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Exact title, permalink, or memory:// URL' },
        project: { type: 'string', description: 'Target project name (optional)' },
        line_start: { type: 'integer', description: '1-based inclusive start line' },
        line_end: { type: 'integer', description: '1-based inclusive end line' },
        include_content: { type: 'boolean', description: 'Include markdown body (false for metadata only)' },
      },
      required: ['identifier'],
    },
  },
  {
    baseName: 'write_note',
    description: 'Create a markdown note (title, content, directory required). Errors if it exists unless overwrite=true; use edit_note for incremental edits.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Note title (drives permalink)' },
        content: { type: 'string', description: 'Markdown body content' },
        directory: { type: 'string', description: 'Relative directory under project root (use /)' },
        project: { type: 'string', description: 'Target project name (optional)' },
        note_type: { type: 'string', description: 'Frontmatter type (default "note")' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter/frontmatter tags' },
        overwrite: { type: 'boolean', description: 'Replace existing note if true' },
      },
      required: ['title', 'content', 'directory'],
    },
  },
  {
    baseName: 'edit_note',
    description: 'Edit a note in place by exact title/permalink. operation: append, prepend, find_replace (needs find_text), replace_section/insert_before_section/insert_after_section (needs section).',
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Exact title, permalink, or memory:// URL' },
        operation: { type: 'string', description: 'append, prepend, find_replace, replace_section, insert_before_section, insert_after_section' },
        content: { type: 'string', description: 'Markdown body content' },
        project: { type: 'string', description: 'Target project name (optional)' },
        section: { type: 'string', description: 'Markdown heading (e.g. "## Notes")' },
        find_text: { type: 'string', description: 'Exact text to replace (for find_replace)' },
        expected_replacements: { type: 'integer', description: 'Required match count for find_replace (default 1)' },
        replace_subsections: { type: 'boolean', description: 'Span nested subheadings in replace_section (default true)' },
        expected_checksum: { type: 'string', description: 'Expected note checksum for optimistic lock' },
      },
      required: ['identifier', 'operation', 'content'],
    },
  },
]);

/**
 * Create a pure-Node external tools bridge providing the 5 native SQLite FTS5 memory tools.
 */
export function createExternalMcpBridge({
  botId = 'bot1',
  workspaceRoot = process.cwd(),
  basicMemory = {},
  nativeMemory = undefined,
  log = () => {},
} = {}) {
  const idLower = String(botId || 'bot1').toLowerCase();
  const isBot2 = idLower === 'bot2' || idLower === 'gemini';
  const bmPrefix = isBot2 ? 'mcp__basic-memory-bot2__' : 'mcp__basic-memory__';
  const bmProject = String(basicMemory.project || (isBot2 ? 'bot2' : 'bot1')).trim();
  const bmDataDir = String(
    basicMemory.dataDir || path.join(workspaceRoot, '.dsh', isBot2 ? 'bm-data-peer-bot2' : 'bm-data-peer-bot1')
  ).trim();
  const bmignoreFile = String(basicMemory.bmignoreFile || path.join(bmDataDir, '.bmignore')).trim();

  const wantNative = nativeMemory !== undefined ? nativeMemory === true : basicMemory.native !== false;
  const enabled = basicMemory.enabled !== false && wantNative && (basicMemory.native === true || fs.existsSync(bmDataDir));

  const engine = enabled
    ? createNativeMemoryEngine({
      project: bmProject,
      dataDir: bmDataDir,
      bmignoreFile,
      log,
    })
    : null;

  if (enabled) {
    log(`[mcp-bridge] 原生记忆后端已启用：native-node (project=${bmProject}, dir=${bmDataDir})`);
  }

  const tools = [];
  const handlers = new Map();

  if (engine) {
    for (const def of FROZEN_BASIC_MEMORY_TOOLS) {
      const fullName = `${bmPrefix}${def.baseName}`;
      tools.push({
        name: fullName,
        description: def.description,
        inputSchema: def.inputSchema,
      });
      handlers.set(fullName, async (rawArgs, opts) => {
        const argsObj = rawArgs && typeof rawArgs === 'object' ? { ...rawArgs } : {};
        if (!argsObj.project) argsObj.project = bmProject;
        const blocked = checkProtectedMemoryWrite(def.baseName, argsObj);
        if (blocked) {
          return { content: [{ type: 'text', text: blocked }], isError: true };
        }
        return engine.execute(def.baseName, argsObj, opts);
      });
    }
  }

  return {
    tools,
    hasTool: (name) => handlers.has(name),
    execute: (name, args, opts) => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`未注册的外部工具：${name}`);
      return fn(args, opts);
    },
    status: () => ({
      basicMemory: {
        enabled,
        backend: enabled ? 'native-node' : 'off',
        running: enabled,
        project: bmProject,
      },
    }),
    close: () => {
      engine?.close?.();
    },
  };
}
