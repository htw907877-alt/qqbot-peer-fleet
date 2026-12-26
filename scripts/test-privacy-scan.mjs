import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(__dirname, 'privacy-scan.mjs');

function runScanner(extraArgs = []) {
  const res = spawnSync(process.execPath, [SCANNER, ...extraArgs, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout || '');
  } catch (err) {
    throw new Error(`privacy-scan JSON parse failed (status=${res.status}): ${res.stdout}\n${res.stderr}\n${err.message}`);
  }
  return { status: res.status, stderr: res.stderr, json };
}

test('privacy-scan: clean repository passes with 0 findings', () => {
  const { status, json } = runScanner();
  assert.equal(status, 0, `expected exit 0, got ${status}; findings=${JSON.stringify(json.findings)}`);
  assert.equal(json.findings.length, 0);
});

test('privacy-scan: catches real leaks while ignoring refined benign patterns', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-pscan-'));
  try {
    const sample = [
      '// benign lines (must NOT trigger)',
      "const cfg = { secret: base.peer.secret ? '***' : '' };",
      'const ts = normalizePendingThoughtExpiresAtV2(Date.now());',
      'const placeholder = "group:100000001";',
      '',
      '// real leak lines (MUST trigger)',
      'const realGroup = 284719365;',
      '// raw path: C:\\Users\\alice\\secret.txt',
      'const winPath = "C:\\\\Users\\\\bob\\\\token.txt";',
      'const quoted = { apiKey: "sk-proj-RealSecret1234567890" };',
      'API_KEY=sk_live_RealSecret1234567890',
      'const highEntropy = "Ab9xK2mP7qR4tV8wZ1cF5hJ3nL6pQ0sU9yB2";',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'sample.js'), sample, 'utf8');

    const { status, json } = runScanner(['--root', tmpDir]);
    assert.equal(status, 1, `expected exit 1 on synthetic leaks, got ${status}`);

    const rules = json.findings.map((f) => f.rule);
    const lines = json.findings.map((f) => f.line);

    // Real leak categories must all be caught
    assert.ok(rules.some((r) => r.includes('QQ 号/群号')), `missing QQ rule in ${JSON.stringify(rules)}`);
    assert.ok(rules.some((r) => r.includes('Windows 用户目录')), `missing Windows path rule in ${JSON.stringify(rules)}`);
    assert.ok(rules.some((r) => r.includes('凭据赋值')), `missing credential assignment rule in ${JSON.stringify(rules)}`);
    assert.ok(rules.some((r) => r.includes('高熵串')), `missing high-entropy token rule in ${JSON.stringify(rules)}`);

    // Verify exact line coverage for raw/escaped Windows paths and quoted/unquoted creds
    assert.ok(lines.includes(7), `expected line 7 (QQ) in findings: ${JSON.stringify(json.findings)}`);
    assert.ok(lines.includes(8), `expected line 8 (raw Windows path) in findings: ${JSON.stringify(json.findings)}`);
    assert.ok(lines.includes(9), `expected line 9 (escaped Windows path) in findings: ${JSON.stringify(json.findings)}`);
    assert.ok(lines.includes(10), `expected line 10 (quoted apiKey) in findings: ${JSON.stringify(json.findings)}`);
    assert.ok(lines.includes(11), `expected line 11 (unquoted API_KEY) in findings: ${JSON.stringify(json.findings)}`);
    assert.ok(lines.includes(12), `expected line 12 (high-entropy token) in findings: ${JSON.stringify(json.findings)}`);

    // Benign lines (2, 3, 4) must NOT trigger
    for (const benignLine of [2, 3, 4]) {
      assert.ok(
        !lines.includes(benignLine),
        `benign line ${benignLine} unexpectedly flagged: ${JSON.stringify(json.findings.filter((f) => f.line === benignLine))}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
