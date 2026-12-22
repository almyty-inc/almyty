import type { Repository } from 'typeorm';

import { addCosts, addSpend, Costs, parseCosts, subtractCosts, usdOf } from '../../common/money';
import type { AgentRun } from '../../entities/agent-run.entity';
import type { HostedModelCall } from '../../entities/hosted-model-call.entity';
import type { RoleCost } from './autonomous-strategy.runner';

/**
 * What the coding CLIs a run launched on a hosted machine spent through the
 * model pass-through (model-pass-through.service.ts), in the run's cost.
 *
 * The pass-through records each call against the run that holds the
 * workspace (`hosted_model_calls.runId`). The run's own row is not touched
 * there: a step that is running the CLI holds the run in memory and its
 * commit would write the old totals back over any increment. Instead each
 * step commit reads the run's machine spend as a whole and adds what is new
 * since the last commit (`metadata.machineSpend` is what was added so far),
 * so a commit that is refused and redone counts it once, and the run's
 * total, its tokens and "Cost by role" (a "Machine: <CLI>" line per CLI)
 * add up.
 */

/** The "Cost by role" key of a CLI's machine spend. */
export const MACHINE_ROLE_PREFIX = 'machine:';

/** The CLI a pass-through call came from, by its User-Agent; null when it does not say. */
export function clientOfUserAgent(userAgent: unknown): string | null {
  const ua = typeof userAgent === 'string' ? userAgent.toLowerCase() : '';
  if (!ua) return null;
  if (ua.startsWith('claude-cli') || ua.includes('claude-code')) return 'Claude Code';
  if (ua.includes('codex')) return 'Codex';
  if (ua.includes('opencode')) return 'OpenCode';
  if (ua.includes('gemini-cli') || ua.includes('geminicli')) return 'Gemini CLI';
  if (ua.includes('cursor')) return 'Cursor';
  if (ua.includes('copilot')) return 'Copilot';
  if (ua.includes('aider')) return 'Aider';
  if (/(^|[\s/(])pi([\s/)]|$)/.test(ua) || ua.startsWith('pi-')) return 'Pi';
  return null;
}

interface MachineSpendRow {
  client: string | null;
  costs: Record<string, number> | string | null;
  totalCost: number | string | null;
  inputTokens: number | string | null;
  outputTokens: number | string | null;
  calls: number | string | null;
}

/** What has been added to a run from its machine spend so far. */
interface MachineSpendMark {
  costs: Costs;
  tokens: number;
}

/**
 * Bring the run's machine spend up to date in memory, for the commit that
 * follows to write. Never throws: spend that cannot be read now is read on
 * the next commit.
 */
export async function syncMachineSpend(
  run: AgentRun,
  calls: Pick<Repository<HostedModelCall>, 'createQueryBuilder'> | undefined,
): Promise<void> {
  if (!calls || !run?.id) return;
  let rows: MachineSpendRow[];
  try {
    rows = await calls
      .createQueryBuilder('c')
      .select('c.client', 'client')
      .addSelect('c.costs', 'costs')
      .addSelect('c.totalCost', 'totalCost')
      .addSelect('c.inputTokens', 'inputTokens')
      .addSelect('c.outputTokens', 'outputTokens')
      .addSelect('1', 'calls')
      .where('c.runId = :runId', { runId: run.id })
      .andWhere('c.organizationId = :organizationId', { organizationId: run.organizationId })
      .getRawMany();
  } catch {
    return;
  }
  if (!rows || rows.length === 0) return;
  applyMachineSpend(run, rows);
}

/** The arithmetic of syncMachineSpend, on the rows it read. */
export function applyMachineSpend(run: AgentRun, rows: MachineSpendRow[]): void {
  const lines = new Map<string, RoleCost>();
  let total: Costs = {};
  let tokens = 0;
  for (const row of rows) {
    const name = row.client || 'Coding CLI';
    const key = `${MACHINE_ROLE_PREFIX}${name}`;
    const line = lines.get(key) ?? { name: `Machine: ${name}`, purpose: 'machine', kind: 'model', cost: 0, costs: {}, tokens: 0, calls: 0 };
    const costs = Object.keys(parseCosts(row.costs)).length > 0 ? parseCosts(row.costs) : parseCosts({ USD: Number(row.totalCost) || 0 });
    const used = (Number(row.inputTokens) || 0) + (Number(row.outputTokens) || 0);
    line.costs = addCosts(line.costs, costs);
    line.cost = usdOf(line.costs);
    line.tokens += used;
    line.calls += Number(row.calls) || 1;
    lines.set(key, line);
    total = addCosts(total, costs);
    tokens += used;
  }
  const metadata = (run.metadata = run.metadata ?? {});
  const before: MachineSpendMark = metadata.machineSpend ?? { costs: {}, tokens: 0 };
  addSpend(run, subtractCosts(total, before.costs));
  run.totalTokens = (run.totalTokens ?? 0) + (tokens - (Number(before.tokens) || 0));
  const roleCosts: Record<string, RoleCost> = (metadata.roleCosts = metadata.roleCosts ?? {});
  for (const [key, line] of lines) roleCosts[key] = line;
  metadata.machineSpend = { costs: total, tokens } satisfies MachineSpendMark;
}
