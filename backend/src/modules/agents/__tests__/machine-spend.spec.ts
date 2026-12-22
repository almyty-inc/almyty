import { readFileSync } from 'fs';
import { join } from 'path';

import { applyMachineSpend, clientOfUserAgent, syncMachineSpend } from '../machine-spend';

/**
 * Claude Code in a hosted pod spent through the model pass-through, and the
 * run that launched it showed none of it (trial, 2026-12-22). Each step
 * commit now adds the run's machine spend, once, to its total, its tokens
 * and "Cost by role".
 */
const row = (client: string | null, usd: number, input = 1000, output = 100) => ({ client, costs: { USD: usd }, totalCost: usd, inputTokens: input, outputTokens: output, calls: 1 });

function run(): any {
  return { id: 'run-1', organizationId: 'org-1', totalCost: 0.02, costs: { USD: 0.02 }, totalTokens: 500, metadata: { roleCosts: { main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.02, costs: { USD: 0.02 }, tokens: 500, calls: 1 } } } };
}

describe('machine spend on a run', () => {
  it('adds the CLI calls to the run total, its tokens and a "Machine: Claude Code" line', () => {
    const r = run();
    applyMachineSpend(r, [row('Claude Code', 0.1), row('Claude Code', 0.05)]);
    expect(r.costs).toEqual({ USD: 0.17 });
    expect(r.totalCost).toBeCloseTo(0.17, 10);
    expect(r.totalTokens).toBe(500 + 2200);
    expect(r.metadata.roleCosts['machine:Claude Code']).toEqual({
      name: 'Machine: Claude Code', purpose: 'machine', kind: 'model', cost: 0.15, costs: { USD: 0.15 }, tokens: 2200, calls: 2,
    });
    expect(r.metadata.roleCosts.main.cost).toBe(0.02);
  });

  it('counts each call once over several commits, adding only what is new', () => {
    const r = run();
    applyMachineSpend(r, [row('Claude Code', 0.1)]);
    applyMachineSpend(r, [row('Claude Code', 0.1)]);
    expect(r.costs).toEqual({ USD: 0.12 });
    applyMachineSpend(r, [row('Claude Code', 0.1), row('Codex', 0.03)]);
    expect(r.costs).toEqual({ USD: 0.15 });
    expect(Object.keys(r.metadata.roleCosts).sort()).toEqual(['machine:Claude Code', 'machine:Codex', 'main']);
    expect(r.totalTokens).toBe(500 + 2200);
  });

  it('keeps each currency apart', () => {
    const r = run();
    applyMachineSpend(r, [{ ...row('Claude Code', 0), costs: { EUR: 0.04 }, totalCost: 0 }]);
    expect(r.costs).toEqual({ USD: 0.02, EUR: 0.04 });
  });

  it('reads the run\'s calls and leaves the run alone when there are none or the read fails', async () => {
    const r = run();
    const qb: any = { select: () => qb, addSelect: () => qb, where: jest.fn(() => qb), andWhere: jest.fn(() => qb), getRawMany: jest.fn(async () => []) };
    await syncMachineSpend(r, { createQueryBuilder: () => qb } as any);
    expect(qb.where).toHaveBeenCalledWith('c.runId = :runId', { runId: 'run-1' });
    expect(qb.andWhere).toHaveBeenCalledWith('c.organizationId = :organizationId', { organizationId: 'org-1' });
    expect(r.costs).toEqual({ USD: 0.02 });
    qb.getRawMany = jest.fn(async () => { throw new Error('db down'); });
    await expect(syncMachineSpend(r, { createQueryBuilder: () => qb } as any)).resolves.toBeUndefined();
    await expect(syncMachineSpend(r, undefined)).resolves.toBeUndefined();
  });

  it.each([
    ['claude-cli/2.1.3 (external, cli)', 'Claude Code'],
    ['codex_cli_rs/0.50.0', 'Codex'],
    ['opencode/1.0.0', 'OpenCode'],
    ['pi/0.9 (node)', 'Pi'],
    ['axios/1.7', null],
    [undefined, null],
  ])('names the CLI of %j as %j', (ua, name) => {
    expect(clientOfUserAgent(ua)).toBe(name);
  });

  it('every step commit brings the machine spend up to date (wired, not just written)', () => {
    const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    const commit = source.indexOf('private async commitStep(');
    expect(commit).toBeGreaterThan(-1);
    expect(source.slice(commit, commit + 400)).toContain('await syncMachineSpend(run, this.s.hostedModelCalls);');
    const runtime = readFileSync(join(__dirname, '..', 'agent-runtime.service.ts'), 'utf8');
    expect(runtime).toContain('@InjectRepository(HostedModelCall)');
  });
});
