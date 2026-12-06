#!/usr/bin/env node
// npm page gate for every published @almyty/* package.
//
// What npmjs.com shows for a package comes from its package.json and its
// README, and nothing checks either at publish time. This keeps them
// complete: for each package under packages/* that is not "private":
//
//   - description and keywords (including "almyty") are set;
//   - homepage is the package's page on docs.almyty.com, not the website;
//   - repository points at this repo with the package's own directory, so
//     npm links to the right folder;
//   - bugs points at this repo's issues;
//   - license matches the package's LICENSE file when it has one (the n8n
//     node is MIT), Apache-2.0 otherwise;
//   - the README says how to install it and links the homepage.
//
// No dependencies, just Node's fs. Exits 0 when every package passes, 1
// with a report otherwise.

'use strict';

const fs = require('fs');
const path = require('path');

const packagesDir = path.join(__dirname, '..', 'packages');

const REPO_URL = 'git+https://github.com/almyty-inc/almyty.git';
const ISSUES_URL = 'https://github.com/almyty-inc/almyty/issues';
const DOCS = 'https://docs.almyty.com';
const INSTALL = /\bnpm (?:i|install)\b|\bnpx\b/;

function expectedLicense(dir) {
  const file = path.join(dir, 'LICENSE');
  if (!fs.existsSync(file)) return 'Apache-2.0';
  const head = fs.readFileSync(file, 'utf8').slice(0, 200);
  if (/^MIT License/m.test(head)) return 'MIT';
  if (/Apache License/.test(head)) return 'Apache-2.0';
  return null; // a license file this check does not know; trust package.json
}

function findings(name, dirName, pkg, dir) {
  const out = [];
  if (!String(pkg.description || '').trim()) out.push('description is empty');
  if (!Array.isArray(pkg.keywords) || !pkg.keywords.length) out.push('keywords are missing');
  else if (!pkg.keywords.includes('almyty')) out.push('keywords do not include "almyty"');

  const home = String(pkg.homepage || '');
  if (home !== DOCS && !home.startsWith(`${DOCS}/`)) out.push(`homepage is "${home}", expected a page on ${DOCS}`);

  const repo = pkg.repository || {};
  if (typeof repo !== 'object' || repo.type !== 'git' || repo.url !== REPO_URL) {
    out.push(`repository is not { type: "git", url: "${REPO_URL}" }`);
  }
  if (repo.directory !== `packages/${dirName}`) {
    out.push(`repository.directory is "${repo.directory || ''}", expected "packages/${dirName}"`);
  }

  const bugs = typeof pkg.bugs === 'string' ? pkg.bugs : (pkg.bugs || {}).url;
  if (bugs !== ISSUES_URL) out.push(`bugs is "${bugs || ''}", expected ${ISSUES_URL}`);

  const license = expectedLicense(dir);
  if (!pkg.license) out.push('license is missing');
  else if (license && pkg.license !== license) out.push(`license is "${pkg.license}", the LICENSE file says ${license}`);

  const readmePath = path.join(dir, 'README.md');
  if (!fs.existsSync(readmePath)) {
    out.push('README.md is missing');
  } else {
    const readme = fs.readFileSync(readmePath, 'utf8');
    if (!INSTALL.test(readme)) out.push('README.md does not say how to install it (no npm i / npm install / npx)');
    if (home && !readme.includes(home)) out.push(`README.md does not link the homepage ${home}`);
  }
  return out.map((f) => `${name} (packages/${dirName}): ${f}`);
}

function main() {
  let entries;
  try {
    entries = fs.readdirSync(packagesDir, { withFileTypes: true });
  } catch (err) {
    console.error(`check-package-metadata: cannot read ${packagesDir}: ${err.message}`);
    return 1;
  }
  const problems = [];
  let checked = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (err) {
      problems.push(`packages/${entry.name}/package.json: cannot parse: ${err.message}`);
      continue;
    }
    if (pkg.private === true) continue;
    checked++;
    problems.push(...findings(pkg.name || entry.name, entry.name, pkg, dir));
  }
  if (problems.length) {
    console.error(`check-package-metadata: ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  ${p}`);
    return 1;
  }
  console.log(`check-package-metadata: ${checked} published packages have complete npm metadata and READMEs.`);
  return 0;
}

process.exit(main());
