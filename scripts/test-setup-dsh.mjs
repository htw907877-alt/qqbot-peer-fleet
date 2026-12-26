import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { rebuildAndSyncPatches } from '../src/preset-patch-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SETUP_SCRIPT = path.join(__dirname, 'setup-dsh.mjs');
const REPO_PRESETS_DIR = path.join(REPO_ROOT, 'plugins', 'qq-agent-presets', 'presets');
const EXPECTED_BUNDLES = ['qq-mode-console', 'qq-agent-presets', 'dsh-memosync', 'qq-fleet-console'];
const EXPECTED_MCPS = ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe'];
const PLACEHOLDERS = ['__NODE_BIN__', '__REPO_ROOT__', '__WORKSPACE_ROOT__'];

function snapshotDirFiles(dir) {
  const map = new Map();
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) {
      map.set(name, fs.readFileSync(full, 'utf8'));
    }
  }
  return map;
}

test('setup-dsh: installs bundles and materialized presets into isolated DSH_HOME without dirtying repo (idempotent)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-setup-dsh-'));
  const fakeDshHome = path.join(tmpDir, 'dsh-home');
  const fakeStateDir = path.join(tmpDir, 'state');
  const beforeRepoPresets = snapshotDirFiles(REPO_PRESETS_DIR);

  const runSetup = () => spawnSync(process.execPath, [SETUP_SCRIPT, 'desktop'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      DSH_HOME: fakeDshHome,
      QQ_BRIDGE_STATE_DIR: fakeStateDir,
      QQ_BRIDGE_SKIP_DSH_INSTALL: '1',
    },
  });

  try {
    // First install
    const r1 = runSetup();
    assert.equal(r1.status, 0, `first setup-dsh failed:\n${r1.stdout}\n${r1.stderr}`);

    // Profile cordis.patch.yml contains the 3 managed MCP servers
    const cordisFile = path.join(fakeDshHome, 'profiles', 'desktop', 'cordis.patch.yml');
    assert.ok(fs.existsSync(cordisFile), 'cordis.patch.yml missing');
    const cordisDoc = yaml.load(fs.readFileSync(cordisFile, 'utf8'));
    assert.ok(Array.isArray(cordisDoc), 'cordis.patch.yml must be YAML array');
    const mcpIds = cordisDoc.flatMap((op) => (Array.isArray(op?.insert) ? op.insert.map((e) => e?.id) : []));
    for (const id of EXPECTED_MCPS) {
      assert.ok(mcpIds.includes(id), `missing MCP id ${id} in ${JSON.stringify(mcpIds)}`);
    }

    // Profile package.json registers all 4 bundles
    const pkgFile = path.join(fakeDshHome, 'profiles', 'desktop', 'package.json');
    assert.ok(fs.existsSync(pkgFile), 'profile package.json missing');
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    for (const b of EXPECTED_BUNDLES) {
      assert.ok(pkg.dependencies?.[b]?.startsWith('link:'), `missing link: dep for ${b}`);
      assert.ok(pkg.dsh?.profile?.bundles?.includes(b), `missing bundle entry for ${b}`);
      const nmPath = path.join(fakeDshHome, 'profiles', 'desktop', 'node_modules', b);
      assert.ok(fs.existsSync(nmPath), `missing profile node_modules link for ${b}`);
    }

    // Materialized preset patches exist, parse as YAML, and contain zero unresolved placeholders
    const installedPresetsDir = path.join(fakeDshHome, 'plugins', 'qq-agent-presets', 'presets');
    assert.ok(fs.existsSync(installedPresetsDir), 'materialized presets dir missing');
    const presetFiles = fs.readdirSync(installedPresetsDir).filter((f) => f.endsWith('.patch.yml')).sort();
    assert.ok(presetFiles.length >= 3, `expected >=3 materialized patches, got ${presetFiles.length}`);
    for (const f of presetFiles) {
      const text = fs.readFileSync(path.join(installedPresetsDir, f), 'utf8');
      for (const ph of PLACEHOLDERS) {
        assert.ok(!text.includes(ph), `unresolved placeholder ${ph} in materialized ${f}`);
      }
      const parsed = yaml.load(text);
      assert.ok(Array.isArray(parsed) && parsed.length > 0, `invalid YAML in materialized ${f}`);
    }

    // Repo patch files must stay byte-for-byte identical (no host path leakage into Git)
    const afterRepoPresets = snapshotDirFiles(REPO_PRESETS_DIR);
    assert.deepEqual([...afterRepoPresets.keys()], [...beforeRepoPresets.keys()]);
    for (const [name, content] of beforeRepoPresets.entries()) {
      assert.equal(afterRepoPresets.get(name), content, `repo patch file modified by setup-dsh: ${name}`);
    }

    // Isolated mode.json created in fakeStateDir
    const modeFile = path.join(fakeStateDir, 'mode.json');
    assert.ok(fs.existsSync(modeFile), 'isolated mode.json missing');
    const modeData = JSON.parse(fs.readFileSync(modeFile, 'utf8'));
    assert.equal(modeData.mode, 'reserved2');

    // Second install must be idempotent
    const r2 = runSetup();
    assert.equal(r2.status, 0, `second setup-dsh failed:\n${r2.stdout}\n${r2.stderr}`);
    const afterRepoPresets2 = snapshotDirFiles(REPO_PRESETS_DIR);
    for (const [name, content] of beforeRepoPresets.entries()) {
      assert.equal(afterRepoPresets2.get(name), content, `repo patch file modified on second setup-dsh: ${name}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('setup-dsh: backs up existing profile & real node_modules dir and faithfully restores via --restore', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-setup-restore-'));
  const fakeDshHome = path.join(tmpDir, 'dsh-home');
  const fakeStateDir = path.join(tmpDir, 'state');
  const profileDir = path.join(fakeDshHome, 'profiles', 'desktop');
  const realModDir = path.join(profileDir, 'node_modules', 'qq-mode-console');
  fs.mkdirSync(realModDir, { recursive: true });

  const origPkg = JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { 'qq-mode-console': 'link:/original/path' },
    dsh: { profile: { bundles: ['qq-mode-console'] } },
  }, null, 2) + '\n';
  const origCordis = '- insert:\n    - id: custom-entry\n      name: custom-plugin\n';
  const origMarker = '{"original":true}\n';
  fs.writeFileSync(path.join(profileDir, 'package.json'), origPkg, 'utf8');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), origCordis, 'utf8');
  fs.writeFileSync(path.join(realModDir, 'package.json'), origMarker, 'utf8');

  const env = {
    ...process.env,
    DSH_HOME: fakeDshHome,
    QQ_BRIDGE_STATE_DIR: fakeStateDir,
    QQ_BRIDGE_SKIP_DSH_INSTALL: '1',
  };

  try {
    const install = spawnSync(process.execPath, [SETUP_SCRIPT, 'desktop'], { cwd: REPO_ROOT, encoding: 'utf8', env });
    assert.equal(install.status, 0, `install failed:\n${install.stdout}\n${install.stderr}`);
    assert.ok(fs.lstatSync(realModDir).isSymbolicLink(), 'expected qq-mode-console to be switched to symlink');

    const restore = spawnSync(process.execPath, [SETUP_SCRIPT, 'desktop', '--restore'], { cwd: REPO_ROOT, encoding: 'utf8', env });
    assert.equal(restore.status, 0, `restore failed:\n${restore.stdout}\n${restore.stderr}`);

    assert.equal(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), origPkg);
    assert.equal(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), origCordis);
    assert.equal(fs.lstatSync(realModDir).isSymbolicLink(), false, 'expected real directory restored');
    assert.equal(fs.readFileSync(path.join(realModDir, 'package.json'), 'utf8'), origMarker);
    assert.equal(fs.existsSync(path.join(fakeDshHome, 'plugins', 'qq-agent-presets')), false, 'expected temp materialized bundle removed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('preset-patch-sync: resolves placeholders into deployDir while keeping repo patches portable', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-patch-sync-'));
  const deployDir = path.join(tmpDir, 'presets');
  fs.mkdirSync(deployDir, { recursive: true });
  const beforeRepoPresets = snapshotDirFiles(REPO_PRESETS_DIR);
  try {
    const res = rebuildAndSyncPatches({ repoRoot: REPO_ROOT, deployDir });
    assert.equal(res.ok, true, `rebuildAndSyncPatches failed: ${res.error}`);
    assert.equal(res.built, true);
    assert.equal(res.synced, true);

    const syncedFiles = fs.readdirSync(deployDir).filter((f) => f.endsWith('.patch.yml')).sort();
    assert.ok(syncedFiles.length >= 3);
    for (const f of syncedFiles) {
      const text = fs.readFileSync(path.join(deployDir, f), 'utf8');
      for (const ph of PLACEHOLDERS) {
        assert.ok(!text.includes(ph), `unresolved placeholder ${ph} in synced ${f}`);
      }
      const parsed = yaml.load(text);
      assert.ok(Array.isArray(parsed) && parsed.length > 0);
    }

    const afterRepoPresets = snapshotDirFiles(REPO_PRESETS_DIR);
    assert.deepEqual([...afterRepoPresets.keys()], [...beforeRepoPresets.keys()]);
    for (const [name, content] of beforeRepoPresets.entries()) {
      assert.equal(afterRepoPresets.get(name), content, `repo patch file modified by rebuildAndSyncPatches: ${name}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
