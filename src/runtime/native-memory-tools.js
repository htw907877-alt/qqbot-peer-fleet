// Pure Node.js (node:sqlite + FTS5) memory tools engine:
// Implements the 5 basic-memory tool contracts (search_notes / grep / read_note / write_note / edit_note)
// with zero Python dependencies.
//
// Guarantees:
// 1. Atomic writes (unique sibling temp + retry rename) preserving backup snapshot integrity;
// 2. All 6 edit_note operations with CommonMark section 4.5 fence-aware heading parsing,
//    replace_subsections, and expected_checksum optimistic locking;
// 3. Resolves title / permalink / memory:// / relative path / slug;
// 4. Enforces checkProtectedMemoryWrite (blocking memory/ and inbox directories) and .bmignore rules.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import yaml from 'js-yaml';
import { checkProtectedMemoryWrite } from '../mcp-basic-memory-slim.js';
import { renameWithRetry } from '../core/file-store.js';

const DEFAULT_IGNORED_DIRS = new Set([
  'memory',
  'qq-inbox',
  'gemini-inbox',
  'bot1-inbox',
  'bot2-inbox',
  'node_modules',
  '__pycache__',
  'build',
  'dist',
  'venv',
  'env',
]);

const WIN_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FTS_TOKENS_PER_TERM = 32;
const MAX_FTS_OR_BIGRAMS = 48;
const STOP_CJK_CHARS = new Set(Array.from(
  '的了在是我有和就不人都一个上也很到说要去你会着没有看好这那吧吗呢啊呀哦嗯哈呀啦嘛呗哇为与及或但而如果因为所以怎么什么可以已经还是就是只是今天明天昨天时间日子'
));

function loadBmignoreDirs(filePath) {
  const dirs = [];
  if (!filePath || !fs.existsSync(filePath)) return dirs;
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      let clean = line.replace(/\\/g, '/').replace(/^\*\*\//, '').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
      if (clean.endsWith('/**')) clean = clean.slice(0, -3);
      if (clean && !clean.includes('*') && !clean.includes('?') && !clean.includes('/')) {
        dirs.push(clean.toLowerCase());
      }
    }
  } catch {}
  return dirs;
}

const MAX_CATALOG_FALLBACK_NOTES = 400;
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;

export function slugifyPermalinkPart(input) {
  return String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[：:；;，,。！？!?、·（）()【】\[\]「」『』《》<>""''`~@#$%^&*+=|\\]/g, '')
    .replace(/[\s_—–]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Tokenize CJK runs into bigrams (+ short whole words) merged with ASCII tokens for SQLite FTS5. */
export function tokenizeForFts(text) {
  const s = String(text ?? '').toLowerCase();
  if (!s.trim()) return '';
  const tokens = [];
  const parts = s.match(/[\u4e00-\u9fff]+|[a-z0-9_]+/gi) || [];
  for (const part of parts) {
    if (/^[\u4e00-\u9fff]+$/.test(part)) {
      if (part.length === 1) {
        tokens.push(part);
      } else {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.push(part.slice(i, i + 2));
        }
        if (part.length >= 2 && part.length <= 4) {
          tokens.push(part);
        }
      }
    } else if (part.length >= 1) {
      tokens.push(part);
    }
  }
  return tokens.join(' ');
}

export function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/** Split YAML frontmatter and body (CRLF/LF safe; leaves horizontal rules untouched). */
export function splitFrontmatter(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
  if (!m) {
    return { hasFrontmatter: false, frontmatterRaw: '', frontmatterBlock: '', meta: {}, body: text, eol: text.includes('\r\n') ? '\r\n' : '\n' };
  }
  const eol = m[1].includes('\r\n') ? '\r\n' : '\n';
  const fmContent = m[2];
  const meta = parseFrontmatterYamlSafe(fmContent);
  if (fmContent.trim() !== '' && Object.keys(meta).length === 0) {
    return { hasFrontmatter: false, frontmatterRaw: '', frontmatterBlock: '', meta: {}, body: text, eol: text.includes('\r\n') ? '\r\n' : '\n' };
  }
  return {
    hasFrontmatter: true,
    frontmatterRaw: fmContent,
    frontmatterBlock: m[0],
    meta,
    body: text.slice(m[0].length),
    eol,
  };
}

function parseFrontmatterYamlSafe(fmText) {
  try {
    const parsed = yaml.load(fmText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  const meta = {};
  const lines = String(fmText ?? '').split(/\r?\n/);
  let currentListKey = null;
  for (const line of lines) {
    const listMatch = /^\s*-\s+(.+?)\s*$/.exec(line);
    if (listMatch && currentListKey) {
      if (!Array.isArray(meta[currentListKey])) meta[currentListKey] = [];
      meta[currentListKey].push(listMatch[1].replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim();
    const val = kv[2].trim();
    if (!val) {
      currentListKey = key;
      meta[key] = [];
    } else {
      currentListKey = null;
      if (val.startsWith('[') && val.endsWith(']')) {
        meta[key] = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
      } else {
        meta[key] = val.replace(/^['"]|['"]$/g, '');
      }
    }
  }
  return meta;
}

function normalizeTags(raw) {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t ?? '').trim().replace(/^#/, '')).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[,\s]+/).map((t) => t.trim().replace(/^#/, '')).filter(Boolean);
  }
  return [];
}

function parseDateMs(raw) {
  if (!raw) return 0;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : 0;
  const s = String(raw).trim();
  const rel = /^(\d+)\s*([dhwm])$/i.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === 'h' ? 3600_000 : unit === 'd' ? 86400_000 : unit === 'w' ? 7 * 86400_000 : 30 * 86400_000;
    return Date.now() - n * mult;
  }
  const iso = Date.parse(s);
  return Number.isFinite(iso) ? iso : 0;
}

export function atomicWriteNote(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmpPath, filePath, 4);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/** Parse Markdown ATX headings following CommonMark section 4.5 fence rules. */
export function parseMarkdownHeadings(body) {
  const lines = String(body ?? '').split(/\r?\n/);
  const headings = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = fenceMatch[2] || '';
      if (!inFence) {
        if (!(marker[0] === '`' && rest.includes('`'))) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          continue;
        }
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(rest)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (inFence) continue;
    const hm = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      headings.push({
        lineIndex: i,
        level: hm[1].length,
        rawLine: line,
        text: hm[2].trim(),
      });
    }
  }
  return { lines, headings };
}

function normalizeHeadingMatch(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s*#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Execute one of the 6 edit_note body operations preserving target EOL style. */
export function applyNoteEditOperation(body, {
  operation,
  content = '',
  section = '',
  find_text = '',
  expected_replacements = 1,
  replace_subsections = true,
  eol = '\n',
} = {}) {
  const op = String(operation ?? '').trim().toLowerCase();
  const targetEol = eol === '\r\n' ? '\r\n' : '\n';
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const insertContent = String(content ?? '').replace(/\r\n/g, '\n');
  const toTargetEol = (s) => (targetEol === '\r\n' ? s.replace(/\n/g, '\r\n') : s);

  if (op === 'append') {
    const sep = text && !text.endsWith('\n') ? '\n' : '';
    const extra = text.trim() ? `${sep}\n` : '';
    return toTargetEol(`${text}${extra}${insertContent}${insertContent.endsWith('\n') ? '' : '\n'}`);
  }

  if (op === 'prepend') {
    const leadingNl = text.startsWith('\n') ? '\n' : '';
    const restText = leadingNl ? text.slice(1) : text;
    const sep = insertContent && !insertContent.endsWith('\n') ? '\n' : '';
    const extra = restText.trim() ? `${sep}\n` : sep;
    return toTargetEol(`${leadingNl}${insertContent}${extra}${restText}`);
  }

  if (op === 'find_replace') {
    const needle = String(find_text ?? '').replace(/\r\n/g, '\n');
    if (!needle) throw new Error('find_replace 必须提供非空的 find_text');
    const expected = Math.max(1, Math.trunc(Number(expected_replacements) || 1));
    let count = 0;
    let pos = 0;
    while (true) {
      const idx = text.indexOf(needle, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + needle.length;
    }
    if (count === 0) {
      throw new Error(`find_replace 未找到目标文本：${needle.slice(0, 80)}`);
    }
    if (count !== expected) {
      throw new Error(`find_replace 匹配次数不符：期望 ${expected} 次，实际找到 ${count} 次（请扩大 find_text 上下文或指定 expected_replacements）`);
    }
    return toTargetEol(text.split(needle).join(insertContent));
  }

  if (op === 'replace_section' || op === 'insert_before_section' || op === 'insert_after_section') {
    const rawSection = String(section ?? '').trim();
    const explicitLevelMatch = /^(#{1,6})\s+/.exec(rawSection);
    const wantedLevel = explicitLevelMatch ? explicitLevelMatch[1].length : 0;
    const wanted = normalizeHeadingMatch(rawSection);
    if (!wanted) throw new Error(`${op} 必须提供非空的 section 标题`);
    const { lines, headings } = parseMarkdownHeadings(text);
    const matchedIndices = [];
    for (let i = 0; i < headings.length; i += 1) {
      const h = headings[i];
      if (normalizeHeadingMatch(h.text) !== wanted) continue;
      if (wantedLevel > 0 && h.level !== wantedLevel) continue;
      matchedIndices.push(i);
    }
    if (matchedIndices.length === 0) {
      throw new Error(`未找到匹配章节标题：${section}`);
    }
    if (matchedIndices.length > 1) {
      throw new Error(`找到 ${matchedIndices.length} 个同名章节「${section}」，存在歧义（请指定带 # 级数的唯一标题或改用 find_replace 并附带上下文）`);
    }
    const targetIdx = matchedIndices[0];
    const target = headings[targetIdx];

    const spanSubsections = op === 'replace_section' ? replace_subsections !== false : true;
    let endLine = lines.length;
    for (let i = targetIdx + 1; i < headings.length; i += 1) {
      const next = headings[i];
      if (spanSubsections ? next.level <= target.level : true) {
        endLine = next.lineIndex;
        break;
      }
    }

    const hadTrailingNewline = text.endsWith('\n');
    const replacementLines = insertContent.replace(/\n$/, '').split('\n');
    let nextLines;
    if (op === 'insert_before_section') {
      nextLines = [
        ...lines.slice(0, target.lineIndex),
        ...replacementLines,
        '',
        ...lines.slice(target.lineIndex),
      ];
    } else if (op === 'insert_after_section') {
      let insertAt = endLine;
      while (insertAt > target.lineIndex + 1 && lines[insertAt - 1].trim() === '') {
        insertAt -= 1;
      }
      nextLines = [
        ...lines.slice(0, insertAt),
        '',
        ...replacementLines,
        ...lines.slice(insertAt),
      ];
    } else {
      const startsWithHeading = /^#{1,6}\s+/.test(insertContent.trimStart());
      const startLine = startsWithHeading ? target.lineIndex : target.lineIndex + 1;
      nextLines = [
        ...lines.slice(0, startLine),
        ...replacementLines,
        ...(endLine < lines.length ? [''] : []),
        ...lines.slice(endLine),
      ];
    }
    let joined = nextLines.join('\n');
    if (hadTrailingNewline && !joined.endsWith('\n')) {
      joined += '\n';
    }
    return toTargetEol(joined);
  }

  throw new Error(`不支持的 edit_note operation：${operation}（仅支持 append / prepend / find_replace / replace_section / insert_before_section / insert_after_section）`);
}

function sanitizeFilename(title) {
  let clean = String(title ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  clean = clean.slice(0, 80).replace(/[. ]+$/g, '');
  if (!clean) return `note-${Date.now()}`;
  if (WIN_RESERVED_NAME_RE.test(clean)) clean = `_${clean}`;
  return clean;
}

function formatDateYmd(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600_000);
  return d.toISOString().slice(0, 10);
}

function parseSearchQuery(rawQuery) {
  const raw = String(rawQuery ?? '').trim();
  if (!raw) return { phrases: [], excludePhrases: [], mustTags: [], excludeTerms: [], includeTerms: [], isOr: false, raw: '' };

  const phrases = [];
  const excludePhrases = [];
  const mustTags = [];
  const excludeTerms = [];
  const includeTerms = [];
  let isOr = false;

  const tokenRe = /-"([^"]+)"|"([^"]+)"|(\S+)/g;
  let negateNext = false;
  let m;
  while ((m = tokenRe.exec(raw)) !== null) {
    if (m[1] !== undefined) {
      const clean = m[1].trim().toLowerCase();
      if (clean) excludePhrases.push(clean);
      negateNext = false;
      continue;
    }
    if (m[2] !== undefined) {
      const clean = m[2].trim();
      if (clean) {
        if (negateNext) excludePhrases.push(clean.toLowerCase());
        else phrases.push(clean);
      }
      negateNext = false;
      continue;
    }
    const tok = m[3];
    if (tok === 'AND') { negateNext = false; continue; }
    if (tok === 'OR') { isOr = true; negateNext = false; continue; }
    if (tok === 'NOT') { negateNext = true; continue; }
    if (tok.startsWith('tag:') && tok.length > 4) {
      mustTags.push(tok.slice(4).toLowerCase());
      negateNext = false;
      continue;
    }
    const isNegativeNumber = /^-\d+(?:\.\d+)?$/.test(tok);
    if (negateNext || (tok.startsWith('-') && tok.length > 1 && !isNegativeNumber)) {
      excludeTerms.push((tok.startsWith('-') ? tok.slice(1) : tok).toLowerCase());
      negateNext = false;
      continue;
    }
    includeTerms.push(tok);
    negateNext = false;
  }

  if (includeTerms.length === 0 && phrases.length === 0 && mustTags.length === 0 && (excludeTerms.length > 0 || excludePhrases.length > 0)) {
    return {
      phrases: [],
      excludePhrases: [],
      mustTags: [],
      excludeTerms: [],
      includeTerms: [raw],
      isOr: false,
      raw,
    };
  }

  return { phrases, excludePhrases, mustTags, excludeTerms, includeTerms, isOr, raw };
}

function buildExcerpt(body, terms, maxLen = 280) {
  const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleanBody) return '';
  const lower = cleanBody.toLowerCase();
  let bestPos = -1;
  for (const t of terms) {
    if (!t) continue;
    const idx = lower.indexOf(t.toLowerCase());
    if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos < 0) {
    return cleanBody.slice(0, maxLen) + (cleanBody.length > maxLen ? '…' : '');
  }
  const start = Math.max(0, bestPos - 60);
  const end = Math.min(cleanBody.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < cleanBody.length ? '…' : '';
  return `${prefix}${cleanBody.slice(start, end)}${suffix}`;
}

export function createNativeMemoryEngine({
  project = 'notes',
  dataDir = '',
  ignoredDirs = DEFAULT_IGNORED_DIRS,
  bmignoreFile = '',
  log = () => {},
} = {}) {
  const proj = String(project || 'notes').trim() || 'notes';
  const rootDir = path.resolve(String(dataDir || '.'));
  const ignoreSet = new Set(Array.from(ignoredDirs, (d) => String(d).toLowerCase()));
  for (const extraDir of [
    ...loadBmignoreDirs(bmignoreFile),
    ...loadBmignoreDirs(path.join(rootDir, '.bmignore')),
  ]) {
    ignoreSet.add(extraDir);
  }

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE notes (
      rel_path TEXT PRIMARY KEY,
      abs_path TEXT NOT NULL,
      title TEXT NOT NULL,
      permalink TEXT NOT NULL,
      note_type TEXT NOT NULL,
      status TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      created_date TEXT NOT NULL,
      created_ms INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      checksum TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE notes_fts USING fts5(
      rel_path UNINDEXED,
      title_tok,
      tags_tok,
      permalink_tok,
      body_tok
    );
  `);

  const upsertNoteStmt = db.prepare(`
    INSERT INTO notes (rel_path, abs_path, title, permalink, note_type, status, tags_json, created_date, created_ms, mtime_ms, size_bytes, checksum, body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(rel_path) DO UPDATE SET
      abs_path=excluded.abs_path, title=excluded.title, permalink=excluded.permalink,
      note_type=excluded.note_type, status=excluded.status, tags_json=excluded.tags_json,
      created_date=excluded.created_date, created_ms=excluded.created_ms,
      mtime_ms=excluded.mtime_ms, size_bytes=excluded.size_bytes,
      checksum=excluded.checksum, body=excluded.body
  `);
  const deleteNoteStmt = db.prepare('DELETE FROM notes WHERE rel_path = ?');
  const deleteFtsStmt = db.prepare('DELETE FROM notes_fts WHERE rel_path = ?');
  const insertFtsStmt = db.prepare('INSERT INTO notes_fts (rel_path, title_tok, tags_tok, permalink_tok, body_tok) VALUES (?, ?, ?, ?, ?)');
  const selectAllMetaStmt = db.prepare('SELECT rel_path, mtime_ms, size_bytes FROM notes');

  const noteCache = new Map();

  function isPathInsideRoot(candidate, baseRoot) {
    const isWin = process.platform === 'win32';
    const normCand = isWin ? candidate.toLowerCase() : candidate;
    const normRoot = isWin ? baseRoot.toLowerCase() : baseRoot;
    const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
    return normCand === normRoot || normCand.startsWith(rootWithSep);
  }

  function assertSafePath(targetPath) {
    const resolved = path.resolve(targetPath);
    if (!isPathInsideRoot(resolved, rootDir)) {
      throw new Error('拒绝访问：路径越界至项目目录之外');
    }
    if (fs.existsSync(rootDir)) {
      const realRoot = fs.realpathSync(rootDir);
      let probe = resolved;
      while (!fs.existsSync(probe)) {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
      if (fs.existsSync(probe)) {
        const realProbe = fs.realpathSync(probe);
        if (!isPathInsideRoot(realProbe, realRoot)) {
          throw new Error('拒绝访问：检测到符号链接或 Junction 指向项目目录之外');
        }
      }
    }
    return resolved;
  }

  function defaultPermalinkFor(relPath, title) {
    const relNoExt = relPath.replace(/\.md$/i, '');
    const segs = relNoExt.split('/').filter(Boolean);
    const dirPart = segs.slice(0, -1).map((s) => slugifyPermalinkPart(s) || s.toLowerCase()).join('/');
    const leaf = slugifyPermalinkPart(title || '')
      || slugifyPermalinkPart(segs[segs.length - 1] || '')
      || path.basename(relPath, '.md').toLowerCase();
    return [proj, dirPart, leaf].filter(Boolean).join('/');
  }

  function indexSingleFile(relPath, absPath, stat) {
    const raw = fs.readFileSync(absPath, 'utf8');
    const split = splitFrontmatter(raw);
    const stem = path.basename(relPath, '.md');
    const title = String(split.meta.title ?? stem).trim() || stem;
    const permalink = String(split.meta.permalink ?? defaultPermalinkFor(relPath, title)).trim();
    const noteType = String(split.meta.type ?? split.meta.note_type ?? 'note').trim() || 'note';
    const status = String(split.meta.status ?? '').trim();
    const tags = normalizeTags(split.meta.tags);
    const createdRaw = split.meta.created ?? split.meta.date ?? '';
    const createdDate = createdRaw instanceof Date
      ? formatDateYmd(createdRaw.getTime())
      : (String(createdRaw || '').trim() || formatDateYmd(stat.mtimeMs));
    const createdMs = parseDateMs(createdDate) || Math.trunc(stat.mtimeMs);
    const checksum = sha256Short(raw);
    const mtimeMs = Math.trunc(stat.mtimeMs);

    const rec = {
      relPath,
      absPath,
      title,
      permalink,
      noteType,
      status,
      tags,
      createdDate,
      createdMs,
      mtimeMs,
      sizeBytes: stat.size,
      checksum,
      body: split.body,
      raw,
    };

    upsertNoteStmt.run(
      relPath, absPath, title, permalink, noteType, status,
      JSON.stringify(tags), createdDate, createdMs, mtimeMs, stat.size, checksum, split.body
    );
    deleteFtsStmt.run(relPath);
    insertFtsStmt.run(
      relPath,
      tokenizeForFts(title),
      tokenizeForFts(tags.join(' ')),
      tokenizeForFts(permalink),
      tokenizeForFts(split.body)
    );
    noteCache.set(relPath, rec);
    return rec;
  }

  function syncIndex() {
    if (!fs.existsSync(rootDir)) return { total: 0, updated: 0, removed: 0 };
    let realRoot;
    try { realRoot = fs.realpathSync(rootDir); } catch { return { total: 0, updated: 0, removed: 0 }; }
    const isWin = process.platform === 'win32';
    const normKey = (p) => (isWin ? p.toLowerCase() : p);
    const visitedDirs = new Set([normKey(realRoot)]);
    const MAX_WALK_DEPTH = 24;
    const existing = new Map();
    for (const row of selectAllMetaStmt.all()) {
      existing.set(row.rel_path, { mtimeMs: row.mtime_ms, sizeBytes: row.size_bytes });
    }
    const seen = new Set();
    let updated = 0;

    function walk(dir, depth = 0) {
      if (depth > MAX_WALK_DEPTH) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        if (ent.isSymbolicLink()) continue;
        const abs = path.join(dir, ent.name);
        let lst;
        try { lst = fs.lstatSync(abs); } catch { continue; }
        if (lst.isSymbolicLink()) continue;
        let realAbs;
        try { realAbs = fs.realpathSync(abs); } catch { continue; }
        if (!isPathInsideRoot(realAbs, realRoot)) {
          log(`[native-memory:${proj}] 跳过越界路径 ${ent.name}`);
          continue;
        }
        if (ent.isDirectory()) {
          if (depth === 0 && ignoreSet.has(ent.name.toLowerCase())) continue;
          if (ignoreSet.has(ent.name.toLowerCase()) && ent.name.toLowerCase() !== proj.toLowerCase()) continue;
          const rk = normKey(realAbs);
          if (visitedDirs.has(rk)) continue;
          visitedDirs.add(rk);
          walk(abs, depth + 1);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
          const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
          seen.add(rel);
          let st;
          try { st = fs.statSync(abs); } catch { continue; }
          const prev = existing.get(rel);
          if (!prev || prev.mtimeMs !== Math.trunc(st.mtimeMs) || prev.sizeBytes !== st.size) {
            try {
              indexSingleFile(rel, abs, st);
              updated += 1;
            } catch (err) {
              log(`[native-memory:${proj}] 索引跳过 ${rel}: ${err?.message ?? err}`);
            }
          }
        }
      }
    }

    walk(rootDir, 0);

    let removed = 0;
    for (const rel of existing.keys()) {
      if (!seen.has(rel)) {
        deleteNoteStmt.run(rel);
        deleteFtsStmt.run(rel);
        noteCache.delete(rel);
        removed += 1;
      }
    }
    return { total: noteCache.size, updated, removed };
  }

  function resolveIdentifier(rawId) {
    syncIndex();
    let id = String(rawId ?? '').trim();
    if (!id) return null;
    try {
      if (/%[0-9a-f]{2}/i.test(id)) id = decodeURIComponent(id);
    } catch {}
    id = id.replace(/\\/g, '/').replace(/^memory:\/\//i, '').replace(/^\/+|\/+$/g, '');
    const idLower = id.toLowerCase();
    const idNoExt = idLower.replace(/\.md$/i, '');
    const idStrippedProj = idNoExt.replace(new RegExp(`^(?:${proj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|main)/`, 'i'), '');
    const idSlug = slugifyPermalinkPart(idStrippedProj.split('/').pop() || idStrippedProj);

    const all = Array.from(noteCache.values());

    for (const rec of all) {
      const pLow = rec.permalink.toLowerCase();
      const pNoProj = pLow.replace(/^(?:[^/]+)\//, '');
      if (pLow === idLower || pLow === idNoExt || pNoProj === idStrippedProj || pNoProj === idNoExt) {
        return rec;
      }
    }
    for (const rec of all) {
      const rLow = rec.relPath.toLowerCase();
      const rNoExt = rLow.replace(/\.md$/i, '');
      if (rLow === idLower || rNoExt === idNoExt || rNoExt === idStrippedProj) {
        return rec;
      }
    }
    for (const rec of all) {
      if (rec.title.toLowerCase() === idLower || rec.title.toLowerCase() === idStrippedProj) {
        return rec;
      }
    }
    for (const rec of all) {
      const stem = path.basename(rec.relPath, '.md').toLowerCase();
      if (stem === idNoExt || stem === idStrippedProj) {
        return rec;
      }
    }
    if (idSlug) {
      for (const rec of all) {
        const titleSlug = slugifyPermalinkPart(rec.title);
        const permLeaf = slugifyPermalinkPart(rec.permalink.split('/').pop() || '');
        const stemSlug = slugifyPermalinkPart(path.basename(rec.relPath, '.md'));
        if (titleSlug === idSlug || permLeaf === idSlug || stemSlug === idSlug) {
          return rec;
        }
      }
    }
    const suffixMatches = all.filter((rec) => {
      const rNoExt = rec.relPath.toLowerCase().replace(/\.md$/i, '');
      const pLow = rec.permalink.toLowerCase();
      return rNoExt.endsWith(`/${idStrippedProj}`) || pLow.endsWith(`/${idStrippedProj}`);
    });
    if (suffixMatches.length === 1) return suffixMatches[0];
    return null;
  }

  function matchesMetadataFilters(rec, { tags, note_types, status, after_date, mustTags } = {}) {
    const reqTags = [...normalizeTags(tags), ...normalizeTags(mustTags)].map((t) => t.toLowerCase());
    if (reqTags.length > 0) {
      const noteTags = new Set(rec.tags.map((t) => t.toLowerCase()));
      for (const rt of reqTags) {
        if (!noteTags.has(rt)) return false;
      }
    }
    if (note_types) {
      const allowed = (Array.isArray(note_types) ? note_types : String(note_types).split(','))
        .map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      if (allowed.length > 0 && !allowed.includes(rec.noteType.toLowerCase())) return false;
    }
    if (status && String(status).trim()) {
      if (rec.status.toLowerCase() !== String(status).trim().toLowerCase()) return false;
    }
    if (after_date) {
      const cutoff = parseDateMs(after_date);
      if (cutoff > 0 && Math.max(rec.createdMs, rec.mtimeMs) < cutoff) return false;
    }
    return true;
  }

  function searchNotes(args = {}) {
    syncIndex();
    const rawQuery = args.query == null ? '' : String(args.query).trim();
    const page = Math.max(1, Math.trunc(Number(args.page) || 1));
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(Number(args.page_size) || DEFAULT_PAGE_SIZE)));
    const searchType = String(args.search_type || 'hybrid').trim().toLowerCase();
    const outputFormat = String(args.output_format || 'text').trim().toLowerCase();
    const compact = args.compact === true;

    const parsed = parseSearchQuery(rawQuery);
    const filterOpts = {
      tags: args.tags,
      note_types: args.note_types,
      status: args.status,
      after_date: args.after_date,
      mustTags: parsed.mustTags,
    };

    const allFiltered = Array.from(noteCache.values()).filter((rec) => {
      if (!matchesMetadataFilters(rec, filterOpts)) return false;
      const hay = `${rec.title}\n${rec.permalink}\n${rec.tags.join(' ')}\n${rec.body}`.toLowerCase();
      for (const ex of parsed.excludeTerms) {
        if (ex && hay.includes(ex)) return false;
      }
      for (const exp of (parsed.excludePhrases || [])) {
        if (exp && hay.includes(exp)) return false;
      }
      for (const ph of parsed.phrases) {
        if (ph && !hay.includes(ph.toLowerCase())) return false;
      }
      return true;
    });

    const scored = [];
    let highConfidenceTotal = 0;
    const positiveTerms = [...parsed.phrases, ...parsed.includeTerms];

    if (positiveTerms.length === 0) {
      for (const rec of allFiltered) {
        scored.push({ rec, score: Math.max(rec.createdMs, rec.mtimeMs) / 1e12, lowConfidence: false });
      }
      highConfidenceTotal = scored.length;
    } else if (searchType === 'title' || searchType === 'permalink') {
      const qLow = positiveTerms.join(' ').toLowerCase();
      for (const rec of allFiltered) {
        const field = (searchType === 'title' ? rec.title : rec.permalink).toLowerCase();
        let score = 0;
        if (field === qLow) score += 100;
        else if (field.includes(qLow)) score += 50;
        for (const t of positiveTerms) {
          if (field.includes(t.toLowerCase())) score += 15;
        }
        if (score > 0) {
          scored.push({ rec, score, lowConfidence: false });
          highConfidenceTotal += 1;
        }
      }
    } else {
      const allowedSet = new Set(allFiltered.map((r) => r.relPath));
      const ftsScores = new Map();

      const termClauses = positiveTerms
        .map((t) => tokenizeForFts(t).split(/\s+/).filter(Boolean).slice(0, MAX_FTS_TOKENS_PER_TERM))
        .filter((arr) => arr.length > 0)
        .map((toks) => `(${toks.map((tk) => `"${tk.replace(/"/g, '')}"`).join(' AND ')})`);

      const runFtsQuery = (expr, weight = 1.0) => {
        if (!expr) return;
        try {
          const rows = db.prepare(`
            SELECT rel_path, -bm25(notes_fts, 0.0, 6.0, 4.0, 3.0, 1.0) AS rank
            FROM notes_fts
            WHERE notes_fts MATCH ?
            ORDER BY rank DESC
            LIMIT 120
          `).all(expr);
          for (const row of rows) {
            if (!allowedSet.has(row.rel_path)) continue;
            const prev = ftsScores.get(row.rel_path) || 0;
            const weighted = (Number(row.rank) || 0.1) * weight;
            ftsScores.set(row.rel_path, Math.max(prev, weighted));
          }
        } catch {}
      };

      if (termClauses.length > 0) {
        runFtsQuery(termClauses.join(parsed.isOr ? ' OR ' : ' AND '), 1.0);
        if (!parsed.isOr && termClauses.length > 1 && ftsScores.size < 3) {
          runFtsQuery(termClauses.join(' OR '), 0.7);
        }
        if (ftsScores.size < 3) {
          const longCjkBigrams = [];
          const seenBg = new Set();
          for (const t of positiveTerms) {
            const cjkRuns = String(t).match(/[\u4e00-\u9fff]{4,}/g) || [];
            for (const run of cjkRuns) {
              for (let i = 0; i < run.length - 1; i += 1) {
                const bg = run.slice(i, i + 2);
                if (!seenBg.has(bg) && longCjkBigrams.length < MAX_FTS_OR_BIGRAMS) {
                  seenBg.add(bg);
                  longCjkBigrams.push(bg);
                }
              }
            }
          }
          if (longCjkBigrams.length >= 2) {
            runFtsQuery(longCjkBigrams.map((bg) => `"${bg}"`).join(' OR '), 0.55);
            for (const rec of allFiltered) {
              if (!ftsScores.has(rec.relPath)) continue;
              const hayTitle = `${rec.title} ${rec.tags.join(' ')}`;
              let matchedBg = 0;
              let titleBg = 0;
              for (const bg of longCjkBigrams) {
                if (hayTitle.includes(bg)) { matchedBg += 1; titleBg += 1; }
                else if (rec.body.includes(bg)) { matchedBg += 1; }
              }
              if (matchedBg >= 2) {
                ftsScores.set(rec.relPath, (ftsScores.get(rec.relPath) || 0) + matchedBg * 4 + titleBg * 3);
              }
            }
          }
        }
      }

      const needRelaxed = ftsScores.size === 0;
      const cleanCjkChars = needRelaxed
        ? [...new Set((positiveTerms.join('').match(/[\u4e00-\u9fff]/g) || []).filter((ch) => !STOP_CJK_CHARS.has(ch)))]
        : [];
      const minCharMatches = Math.max(2, Math.ceil(cleanCjkChars.length * 0.5));

      for (const rec of allFiltered) {
        let score = ftsScores.get(rec.relPath) || 0;
        const titleLow = rec.title.toLowerCase();
        const tagsLow = rec.tags.join(' ').toLowerCase();
        const bodyLow = rec.body.toLowerCase();
        let literalHits = 0;
        for (const t of positiveTerms) {
          const tl = t.toLowerCase();
          if (!tl) continue;
          if (titleLow.includes(tl)) { score += 12; literalHits += 1; }
          if (tagsLow.includes(tl)) { score += 8; literalHits += 1; }
          if (bodyLow.includes(tl)) { score += 3; literalHits += 1; }
        }
        let lowConfidence = false;
        if (score === 0 && literalHits === 0 && needRelaxed && cleanCjkChars.length >= 2) {
          let matchedChars = 0;
          let overlap = 0;
          for (const ch of cleanCjkChars) {
            if (titleLow.includes(ch) || tagsLow.includes(ch)) {
              matchedChars += 1;
              overlap += 2;
            } else if (bodyLow.includes(ch)) {
              matchedChars += 1;
              overlap += 0.6;
            }
          }
          if (matchedChars >= minCharMatches && overlap >= 2.5) {
            score = overlap * 0.35;
            lowConfidence = true;
          }
        }
        if (score > 0 || literalHits > 0) {
          scored.push({ rec, score, lowConfidence });
          if (!lowConfidence) highConfidenceTotal += 1;
        }
      }
    }

    scored.sort((a, b) => (b.score - a.score) || (b.rec.mtimeMs - a.rec.mtimeMs));
    const total = scored.length;
    const offset = (page - 1) * pageSize;
    const slice = scored.slice(offset, offset + pageSize);

    const wantCatalogFallback = (
      (searchType === 'semantic' || searchType === 'vector' || highConfidenceTotal < 3)
      && allFiltered.length > 0
      && allFiltered.length <= MAX_CATALOG_FALLBACK_NOTES
      && page === 1
      && positiveTerms.length > 0
    );
    const hitSet = new Set(slice.map((s) => s.rec.relPath));
    const catalogExtras = wantCatalogFallback
      ? allFiltered
        .filter((r) => !hitSet.has(r.relPath))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 40)
        .map((r) => ({ title: r.title, permalink: r.permalink, date: r.createdDate, tags: r.tags.slice(0, 5) }))
      : [];

    if (outputFormat === 'json') {
      return JSON.stringify({
        project: proj,
        query: rawQuery,
        total,
        page,
        page_size: pageSize,
        results: slice.map(({ rec, score }) => ({
          title: rec.title,
          permalink: rec.permalink,
          file_path: rec.relPath,
          type: rec.noteType,
          created: rec.createdDate,
          tags: rec.tags,
          score: +score.toFixed(2),
          ...(compact ? {} : { excerpt: buildExcerpt(rec.body, positiveTerms) }),
        })),
        ...(catalogExtras.length ? { catalog_candidates: catalogExtras } : {}),
      }, null, 2);
    }

    const lines = [`# Search Results: ${rawQuery || '(all)'}`, `*project: ${proj} | matches: ${total} | page: ${page}*`, ''];
    if (slice.length === 0) {
      lines.push('未找到直接词法匹配的笔记。');
    } else {
      for (const { rec } of slice) {
        lines.push(`### ${rec.title}`);
        lines.push(`- permalink: ${rec.permalink}`);
        lines.push(`- path: ${rec.relPath} | date: ${rec.createdDate}${rec.tags.length ? ` | tags: ${rec.tags.join(', ')}` : ''}`);
        if (!compact) {
          const ex = buildExcerpt(rec.body, positiveTerms);
          if (ex) lines.push(`> ${ex.replace(/\n+/g, ' ')}`);
        }
        lines.push('');
      }
    }
    if (catalogExtras.length > 0) {
      lines.push('---');
      lines.push('### 候选笔记目录（供语义联想后直接调用 read_note 读取）');
      for (const item of catalogExtras) {
        lines.push(`- ${item.title} (${item.date}) -> \`${item.permalink}\`${item.tags.length ? ` [${item.tags.join(', ')}]` : ''}`);
      }
    }
    return lines.join('\n').trim();
  }

  function grepNotes(args = {}) {
    syncIndex();
    const pattern = String(args.pattern ?? '').trim();
    if (!pattern) return '错误：grep 必须提供非空的 pattern';
    const semantic = args.semantic === true;
    if (semantic) {
      return searchNotes({ query: pattern, search_type: 'semantic', page_size: Math.min(20, Number(args.max_matches) || 10) });
    }
    const ctxLines = Math.max(0, Math.min(10, Math.trunc(Number(args.context_lines) || 0)));
    const maxPerNote = Math.max(1, Math.min(100, Math.trunc(Number(args.max_matches) || 10)));
    const patLower = pattern.toLowerCase();

    const out = [`# Grep Results: ${pattern}`, `*project: ${proj}*`, ''];
    let matchedNotes = 0;
    let totalHits = 0;

    const sortedNotes = Array.from(noteCache.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const rec of sortedNotes) {
      const lines = rec.raw.split(/\r?\n/);
      const hits = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(patLower)) {
          hits.push(i);
          if (hits.length >= maxPerNote) break;
        }
      }
      if (hits.length === 0) continue;
      matchedNotes += 1;
      totalHits += hits.length;
      out.push(`### ${rec.title} (\`${rec.permalink}\`)`);
      const emitted = new Set();
      for (const idx of hits) {
        const from = Math.max(0, idx - ctxLines);
        const to = Math.min(lines.length - 1, idx + ctxLines);
        for (let ln = from; ln <= to; ln += 1) {
          if (emitted.has(ln)) continue;
          emitted.add(ln);
          const mark = ln === idx ? '>' : ' ';
          out.push(`${mark} L${ln + 1}: ${lines[ln]}`);
        }
      }
      out.push('');
      if (matchedNotes >= 25) break;
    }

    if (matchedNotes === 0) {
      return `未在项目 ${proj} 中找到包含 "${pattern}" 的行。`;
    }
    out.splice(2, 0, `*matched notes: ${matchedNotes} | matched lines: ${totalHits}*`);
    return out.join('\n').trim();
  }

  function readNote(args = {}) {
    const id = String(args.identifier ?? '').trim();
    if (!id) throw new Error('read_note 必须提供 identifier');
    const rec = resolveIdentifier(id);
    if (!rec) {
      return {
        isError: true,
        text: `未找到笔记：${id}（请先用 search_notes 或 grep 确认标题或 permalink）`,
      };
    }
    assertSafePath(rec.absPath);
    const includeContent = args.include_content !== false;
    const header = [
      `# ${rec.title}`,
      `- permalink: ${rec.permalink}`,
      `- path: ${rec.relPath}`,
      `- type: ${rec.noteType} | created: ${rec.createdDate} | checksum: ${rec.checksum}`,
      ...(rec.tags.length ? [`- tags: ${rec.tags.join(', ')}`] : []),
    ].join('\n');

    if (!includeContent) return { isError: false, text: header };

    const allLines = rec.raw.split(/\r?\n/);
    const start = args.line_start != null ? Math.max(1, Math.trunc(Number(args.line_start) || 1)) : 1;
    const end = args.line_end != null ? Math.min(allLines.length, Math.max(start, Math.trunc(Number(args.line_end) || allLines.length))) : allLines.length;
    const sliced = allLines.slice(start - 1, end).join('\n');
    const rangeMeta = (args.line_start != null || args.line_end != null)
      ? `\n- lines: ${start}-${end} / ${allLines.length}`
      : '';
    return {
      isError: false,
      text: `${header}${rangeMeta}\n\n${sliced}`,
    };
  }

  function writeNote(args = {}) {
    const blocked = checkProtectedMemoryWrite('write_note', args);
    if (blocked) return { isError: true, text: blocked };

    const rawTitle = args.title;
    const rawDir = args.directory !== undefined ? args.directory : args.folder;
    if (rawTitle !== undefined && typeof rawTitle !== 'string') {
      throw new Error('write_note 参数 title 必须为字符串');
    }
    if (rawDir !== undefined && typeof rawDir !== 'string') {
      throw new Error('write_note 参数 directory 必须为字符串');
    }
    const title = String(rawTitle ?? '').trim();
    const content = String(args.content ?? '');
    const directory = String(rawDir ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
    if (!title) throw new Error('write_note 必须提供 title');
    if (!directory) throw new Error('write_note 必须提供 directory（例如 notes）');
    const dirSegments = directory.split('/');
    for (const seg of dirSegments) {
      if (
        !seg
        || seg === '.'
        || seg === '..'
        || seg.startsWith('.')
        || /[. ]$/.test(seg)
        || /[<>:"|?*\u0000-\u001f]/.test(seg)
        || WIN_RESERVED_NAME_RE.test(seg)
      ) {
        throw new Error(`非法目录名：${directory}`);
      }
      if (ignoreSet.has(seg.toLowerCase())) {
        return {
          isError: true,
          text: `拒绝写入：目录 ${seg}/ 属于系统保护或 .bmignore 排除目录，禁止通过 write_note 写入`,
        };
      }
    }

    const fileName = `${sanitizeFilename(title)}.md`;
    const relPath = `${directory}/${fileName}`;
    const postSanitizeBlocked = checkProtectedMemoryWrite('write_note', {
      path: relPath,
      directory,
      title: fileName,
    });
    if (postSanitizeBlocked) return { isError: true, text: postSanitizeBlocked };

    const absPath = assertSafePath(path.join(rootDir, relPath));
    const exists = fs.existsSync(absPath);
    if (exists && args.overwrite !== true) {
      return {
        isError: true,
        text: `笔记已存在：${relPath}（如需覆盖请传 overwrite=true，或改用 edit_note 增量修改）`,
      };
    }

    const noteType = String(args.note_type || 'note').trim() || 'note';
    const tags = normalizeTags(args.tags);
    const createdDate = formatDateYmd(Date.now());
    const permalink = defaultPermalinkFor(relPath, title);

    const trimmedContent = content.replace(/^\uFEFF/, '').trimStart();
    const existingFm = splitFrontmatter(trimmedContent);
    let finalText;
    if (existingFm.hasFrontmatter && Object.keys(existingFm.meta).length > 0) {
      finalText = trimmedContent.endsWith('\n') ? trimmedContent : `${trimmedContent}\n`;
    } else {
      const fmObj = {
        title,
        type: noteType,
        permalink,
        created: createdDate,
        ...(tags.length ? { tags } : {}),
      };
      const fmYaml = yaml.dump(fmObj, { lineWidth: -1, noRefs: true }).trimEnd();
      finalText = `---\n${fmYaml}\n---\n\n${content.replace(/^\r?\n+/, '')}${content.endsWith('\n') ? '' : '\n'}`;
    }

    atomicWriteNote(absPath, finalText);
    const st = fs.statSync(absPath);
    const rec = indexSingleFile(relPath, absPath, st);
    return {
      isError: false,
      text: `${exists ? '已覆盖更新笔记' : '已创建笔记'}：${rec.title}\n- permalink: ${rec.permalink}\n- path: ${rec.relPath}\n- checksum: ${rec.checksum}`,
    };
  }

  function editNote(args = {}) {
    const blocked = checkProtectedMemoryWrite('edit_note', args);
    if (blocked) return { isError: true, text: blocked };

    const id = String(args.identifier ?? '').trim();
    if (!id) throw new Error('edit_note 必须提供 identifier');
    const rec = resolveIdentifier(id);
    if (!rec) {
      return { isError: true, text: `未找到待编辑笔记：${id}` };
    }
    const pathBlocked = checkProtectedMemoryWrite('edit_note', { path: rec.relPath, permalink: rec.permalink });
    if (pathBlocked) return { isError: true, text: pathBlocked };

    assertSafePath(rec.absPath);
    const raw = fs.readFileSync(rec.absPath, 'utf8');
    const currentChecksum = sha256Short(raw);
    if (args.expected_checksum) {
      const expected = String(args.expected_checksum).trim().toLowerCase();
      const fullSha = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      if (expected !== currentChecksum && expected !== fullSha) {
        return {
          isError: true,
          text: `乐观锁校验失败：期望 checksum=${expected}，当前实际=${currentChecksum}（请重新 read_note 后重试）`,
        };
      }
    }

    const split = splitFrontmatter(raw);
    const nextBody = applyNoteEditOperation(split.body, {
      operation: args.operation,
      content: args.content,
      section: args.section,
      find_text: args.find_text,
      expected_replacements: args.expected_replacements,
      replace_subsections: args.replace_subsections,
      eol: split.eol,
    });
    const fmPrefix = split.hasFrontmatter
      ? (/\r?\n$/.test(split.frontmatterBlock) ? split.frontmatterBlock : `${split.frontmatterBlock}${split.eol}`)
      : '';
    const finalText = split.hasFrontmatter ? `${fmPrefix}${nextBody}` : nextBody;
    atomicWriteNote(rec.absPath, finalText);
    const st = fs.statSync(rec.absPath);
    const updated = indexSingleFile(rec.relPath, rec.absPath, st);
    return {
      isError: false,
      text: `已更新笔记：${updated.title}（operation=${args.operation}）\n- permalink: ${updated.permalink}\n- path: ${updated.relPath}\n- checksum: ${updated.checksum}`,
    };
  }

  async function execute(baseName, args = {}) {
    try {
      switch (baseName) {
        case 'search_notes':
          return { content: [{ type: 'text', text: searchNotes(args) }], isError: false };
        case 'grep':
          return { content: [{ type: 'text', text: grepNotes(args) }], isError: false };
        case 'read_note': {
          const r = readNote(args);
          return { content: [{ type: 'text', text: r.text }], isError: r.isError };
        }
        case 'write_note': {
          const r = writeNote(args);
          return { content: [{ type: 'text', text: r.text }], isError: r.isError };
        }
        case 'edit_note': {
          const r = editNote(args);
          return { content: [{ type: 'text', text: r.text }], isError: r.isError };
        }
        default:
          return { content: [{ type: 'text', text: `不支持的原生记忆工具：${baseName}` }], isError: true };
      }
    } catch (err) {
      return { content: [{ type: 'text', text: `记忆工具 ${baseName} 失败：${err?.message ?? err}` }], isError: true };
    }
  }

  function close() {
    try { db.close(); } catch {}
    noteCache.clear();
  }

  return {
    project: proj,
    rootDir,
    syncIndex,
    resolveIdentifier,
    execute,
    stats: () => ({ project: proj, indexedNotes: noteCache.size, rootDir }),
    close,
  };
}
