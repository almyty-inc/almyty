/**
 * A hosted environment's tools say where they run: in the caller's
 * workspace on the environment, by its name. Filmed on staging, the
 * builder showed "Execute a one-shot shell command on the runner host"
 * under `env.northwind-shop.shell.exec`, which runs on no runner.
 */
jest.mock('../../tools/tool-quota', () => ({ assertToolQuota: jest.fn(async () => undefined) }));

import { RunnerCapabilityPublisher } from '../runner-capability.publisher';
import { RUNNER_CAPABILITIES, hostedCapabilityDescription } from '../runner-capabilities';
import { HostedToolDescriptions1791002700000 } from '../../../migrations/1791002700000-HostedToolDescriptions';

function fakeTools() {
  const saved: any[] = [];
  const repo: any = {
    createQueryBuilder: () => {
      const qb: any = { where: () => qb, getMany: async () => [], delete: () => qb, from: () => qb, execute: async () => ({ affected: 0 }) };
      return qb;
    },
    create: (x: any) => ({ ...x }),
    save: async (x: any) => {
      saved.push(x);
      return x;
    },
  };
  const mgr: any = { getRepository: () => repo };
  repo.manager = { transaction: (cb: (m: any) => any) => cb(mgr) };
  return { repo, saved };
}

describe('hosted environment tool descriptions', () => {
  it.each(RUNNER_CAPABILITIES.map((c) => [c.method, c] as const))('%s names the environment, not a runner', (_m, cap) => {
    const text = hostedCapabilityDescription(cap, 'northwind-shop');
    expect(text).toContain('hosted environment northwind-shop');
    expect(text).not.toMatch(/runner host|this runner/i);
    expect(text).not.toContain('{env}');
  });

  it('publishes env.<name>.shell.exec with the hosted description, and a runner keeps its own', async () => {
    const { repo, saved } = fakeTools();
    const publisher = new RunnerCapabilityPublisher(repo);
    await publisher.publishEnvironment({ id: 'env-1', name: 'northwind-shop', organizationId: 'org-1', ownerUserId: 'u-1', visibility: 'private', teamId: null });
    const shell = saved.find((t) => t.name === 'env.northwind-shop.shell.exec');
    expect(shell.description).toBe('Execute a one-shot shell command in your own workspace on the hosted environment northwind-shop. Captures stdout/stderr and exit code.');

    saved.length = 0;
    await publisher.publish({ id: 'r-1', name: 'laptop', organizationId: 'org-1', ownerUserId: 'u-1', visibility: 'org', teamId: null } as any);
    expect(saved.find((t) => t.name === 'runner.laptop.shell.exec').description).toMatch(/^Execute a one-shot shell command on the runner host\./);
  });

  it('rewrites the rows already published for an environment', async () => {
    const updates: any[][] = [];
    const queryRunner: any = {
      query: jest.fn(async (sql: string, params?: any[]) => {
        if (sql.startsWith('SELECT')) {
          return [
            { id: 't-1', method: 'shell.exec', envName: 'northwind-shop' },
            { id: 't-2', method: 'runner.info', envName: 'northwind-shop' },
            { id: 't-3', method: 'process.spawn', envName: 'northwind-shop' },
          ];
        }
        updates.push(params!);
        return [];
      }),
    };
    await new HostedToolDescriptions1791002700000().up(queryRunner);
    expect(updates).toEqual([
      [expect.stringContaining('on the hosted environment northwind-shop'), 't-1'],
      [expect.stringContaining('on the hosted environment northwind-shop'), 't-2'],
    ]);
  });
});
