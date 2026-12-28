import * as fs from 'fs';
import * as path from 'path';
import { builtinModules } from 'module';

/**
 * Lazy `require('pkg')` calls in runtime code only fail when that code path
 * runs, and the production image installs with `npm ci --omit=dev`. A package
 * that is missing from `dependencies` (or only present transitively) passes
 * every test and then crashes the API on the deployment that enables it:
 * S3 storage did exactly that. Every bare package required from src must be
 * a declared runtime dependency.
 */
const SRC = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.resolve(SRC, '..', 'package.json'), 'utf8'));
const declared = new Set<string>([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.optionalDependencies ?? {}),
]);
const builtins = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

// Strings that look like requires but are not resolved from this package:
// sandbox examples and user-SDK templates.
const NOT_OURS = new Set(['foo']);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'test') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

function packageName(spec: string): string {
  const name = spec.replace(/^node:/, '');
  return name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];
}

describe('runtime requires are declared dependencies', () => {
  it('every bare require() in src is in dependencies', () => {
    const missing: string[] = [];
    for (const file of walk(SRC)) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(/require\(\s*'([^'./$][^']*)'\s*\)/g)) {
        const name = packageName(match[1]);
        if (builtins.has(name) || declared.has(name) || NOT_OURS.has(name)) continue;
        missing.push(`${name} (${path.relative(SRC, file)})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('declares the S3 packages that object storage loads', () => {
    expect(declared.has('@aws-sdk/client-s3')).toBe(true);
    expect(declared.has('@aws-sdk/s3-request-presigner')).toBe(true);
  });
});
