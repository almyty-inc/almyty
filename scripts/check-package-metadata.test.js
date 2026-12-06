'use strict';

// node --test scripts/check-package-metadata.test.js
//
// Runs check-package-metadata.js against a fixture packages/ tree. The
// script resolves the repo from its own location, so it is copied into the
// fixture's scripts/.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = 'check-package-metadata.js';

const good = (dir, extra = {}) => ({
  name: `@almyty/${dir}`,
  version: '1.0.0',
  description: 'Does one thing.',
  keywords: ['almyty', 'cli'],
  homepage: `https://docs.almyty.com/cli/${dir}`,
  repository: { type: 'git', url: 'git+https://github.com/almyty-inc/almyty.git', directory: `packages/${dir}` },
  bugs: { url: 'https://github.com/almyty-inc/almyty/issues' },
  license: 'Apache-2.0',
  ...extra,
});

const readme = (dir) => `# @almyty/${dir}\n\n\`\`\`bash\nnpm i -g @almyty/${dir}\n\`\`\`\n\nDocs: https://docs.almyty.com/cli/${dir}\n`;

function fixture(t, packages) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'package-metadata-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(__dirname, SCRIPT), path.join(root, 'scripts', SCRIPT));
  for (const [dir, files] of Object.entries(packages)) {
    const pkgDir = path.join(root, 'packages', dir);
    fs.mkdirSync(pkgDir, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(pkgDir, rel), typeof body === 'string' ? body : JSON.stringify(body));
    }
  }
  return root;
}

function run(root) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', SCRIPT)], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('the repository passes', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, SCRIPT)], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
});

test('a complete package passes, and a private one is ignored', (t) => {
  const r = run(fixture(t, {
    agents: { 'package.json': good('agents'), 'README.md': readme('agents') },
    'cli-tests': { 'package.json': { name: '@almyty/cli-tests', private: true } },
  }));
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /1 published packages/);
});

test('a homepage on the website instead of the docs fails', (t) => {
  const r = run(fixture(t, {
    agents: { 'package.json': good('agents', { homepage: 'https://almyty.com' }), 'README.md': readme('agents') },
  }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /homepage is "https:\/\/almyty\.com", expected a page on https:\/\/docs\.almyty\.com/);
});

test('a repository without the package directory fails', (t) => {
  const pkg = good('agents', { repository: { type: 'git', url: 'git+https://github.com/almyty-inc/almyty.git' } });
  const r = run(fixture(t, { agents: { 'package.json': pkg, 'README.md': readme('agents') } }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /repository\.directory is "", expected "packages\/agents"/);
});

test('missing keywords, bugs and description each fail', (t) => {
  const pkg = good('agents', { keywords: undefined, bugs: undefined, description: '' });
  const r = run(fixture(t, { agents: { 'package.json': pkg, 'README.md': readme('agents') } }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /keywords are missing/);
  assert.match(r.out, /bugs is ""/);
  assert.match(r.out, /description is empty/);
});

test('a license that disagrees with the LICENSE file fails', (t) => {
  const r = run(fixture(t, {
    n8n: { 'package.json': good('n8n'), 'README.md': readme('n8n'), LICENSE: 'MIT License\n\nCopyright (c) 2026 almyty\n' },
  }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /license is "Apache-2\.0", the LICENSE file says MIT/);
});

test('a README without install steps or the docs link fails', (t) => {
  const r = run(fixture(t, {
    agents: { 'package.json': good('agents'), 'README.md': '# @almyty/agents\n\nRuns agents.\n' },
  }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /does not say how to install it/);
  assert.match(r.out, /does not link the homepage https:\/\/docs\.almyty\.com\/cli\/agents/);
});

test('a missing README fails', (t) => {
  const r = run(fixture(t, { agents: { 'package.json': good('agents') } }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /README\.md is missing/);
});
