import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * Every place spend is summed, capped or compared goes through one shared
 * helper (common/money.ts, common/cost-caps.ts, common/cost-sql.ts), so a
 * new total cannot quietly add two currencies together or hold a EUR spend
 * to a dollar limit. This reads the source: a new `SUM(... totalCost)`, a
 * `totalCost * 100` cap comparison, a `.totalCost +=`, or a bare comparison
 * against a cap field anywhere else fails here, naming the line.
 */
const SRC_ROOT = join(__dirname, '..', '..');
const BACKEND = join(SRC_ROOT, '..');
const EE_ROOT = join(BACKEND, 'ee');

/** The helpers themselves, and the entity's legacy in-memory helpers that nothing totals from. */
const ALLOWED = new Set([
  'src/common/money.ts',
  'src/common/cost-caps.ts',
  'src/common/cost-sql.ts',
]);

function sources(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return ['node_modules', '__tests__', 'migrations', 'test', 'entities'].includes(name) ? [] : sources(path);
    }
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

const RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: 'a SUM over a cost column (use common/cost-sql.ts)', pattern: /SUM\([^)]*(totalCost|"costs"|nonUsdCost)/ },
  { name: 'a dollar total turned into cents for a cap (use common/cost-caps.ts)', pattern: /totalCost(\s*\?\?\s*0)?\)?\s*\*\s*100\b/ },
  { name: 'a total grown by hand (use addSpend in common/money.ts)', pattern: /\.totalCost\s*\+=/ },
  {
    name: 'a bare comparison against a cap (use capTrip or budgetReached in common/cost-caps.ts)',
    pattern: /(>=|<=|[^=>]>|<)\s*[A-Za-z_.?!()]*\b(maxCostCents|maxTotalCost|budgetLimit|limitCents|dailyCents|monthlyCents|ceilingPerRun)\b/,
  },
];

export function offendersIn(files: string[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    const rel = relative(BACKEND, file);
    if (ALLOWED.has(rel)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      if (/^\s*\*/.test(code)) return;
      for (const rule of RULES) {
        if (rule.pattern.test(code)) out.push(`${rel}:${i + 1}: ${rule.name}: ${line.trim()}`);
      }
    });
  }
  return out;
}

describe('every cost sum, cap and comparison goes through the shared currency helpers', () => {
  it('finds none outside them', () => {
    const files = [...sources(join(SRC_ROOT, 'modules')), ...sources(join(SRC_ROOT, 'common')), ...sources(EE_ROOT)];
    expect(files.length).toBeGreaterThan(100);
    expect(offendersIn(files)).toEqual([]);
  });

  it('would catch each of them', () => {
    const { writeFileSync, mkdtempSync } = require('fs');
    const { tmpdir } = require('os');
    const dir = mkdtempSync(join(tmpdir(), 'cost-guard-'));
    const probe = join(dir, 'probe.ts');
    writeFileSync(
      probe,
      [
        "qb.select('COALESCE(SUM(run.totalCost), 0)', 'total');",
        'if ((run.totalCost ?? 0) * 100 >= limits.maxCostCents) stop();',
        'run.totalCost += response.cost;',
        'if (spent >= budget.limitCents) stop();',
      ].join('\n'),
    );
    expect(offendersIn([probe])).toHaveLength(5);
  });
});
