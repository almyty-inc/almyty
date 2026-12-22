/**
 * Using an almyty agent from a coding harness (Claude Code, OpenCode, Pi):
 * `-a pi` resolving to Pi, the agent-as-a-skill SKILL.md, and the org slug
 * `gateways` prints.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { AGENT_CONFIGS, detectHomeAgents, filterAgents, findAgentConfig } from '../agents';
import { selectInstallTargetsAuto } from '../target-selector';
import { agentSkillName, renderAgentSkill } from '../agent-skill';
import { AlmytyClient } from '../client';

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'skills-harness-test-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('findAgentConfig', () => {
  it('takes an exact name before a substring: pi is Pi, not GitHub Copilot', () => {
    expect(findAgentConfig('pi', AGENT_CONFIGS)?.name).toBe('Pi');
    expect(findAgentConfig('PI', AGENT_CONFIGS)?.name).toBe('Pi');
  });

  it('then a prefix, then a substring', () => {
    expect(findAgentConfig('claude', AGENT_CONFIGS)?.name).toBe('Claude Code');
    expect(findAgentConfig('claude-code', AGENT_CONFIGS)?.name).toBe('Claude Code');
    expect(findAgentConfig('opencode', AGENT_CONFIGS)?.name).toBe('OpenCode');
    expect(findAgentConfig('droid', AGENT_CONFIGS)?.name).toBe('Droid (Factory)');
    expect(findAgentConfig('copilot', AGENT_CONFIGS)?.name).toBe('GitHub Copilot');
  });

  it('finds nothing for an empty or unknown name', () => {
    expect(findAgentConfig('', AGENT_CONFIGS)).toBeUndefined();
    expect(findAgentConfig('nope-agent', AGENT_CONFIGS)).toBeUndefined();
  });

  it('filterAgents (the .almytyrc whitelist) uses the same rule', () => {
    const targets = AGENT_CONFIGS.map((c) => ({ name: c.name, configDir: '', skillsDir: c.skillsDir }));
    expect(filterAgents(targets, ['pi']).map((t) => t.name)).toEqual(['Pi']);
  });

  it('--agent pi installs into .pi/skills, and only there', () => {
    const targets = selectInstallTargetsAuto({ projectDir: tmpDir, config: {}, agentFlag: ['pi'], home: tmpDir });
    // One folder: Pi reads .pi/skills and .agents/skills both, and warned
    // "Skill conflicts ... collision" on every start when it found the skill twice.
    expect(targets!.map((t) => t.skillsDir)).toEqual([join(tmpDir, '.pi/skills')]);
  });
});

describe('Pi at home scope', () => {
  let project: string;
  let home: string;
  beforeEach(() => {
    project = join(tmpDir, 'project');
    home = join(tmpDir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
  });

  it('with no .pi/ in the project, --agent pi installs into ~/.pi/agent/skills, the folder Pi reads', () => {
    mkdirSync(join(home, '.pi/agent'), { recursive: true });
    const targets = selectInstallTargetsAuto({ projectDir: project, config: {}, agentFlag: ['pi'], home, env: {} });
    expect(targets).toEqual([expect.objectContaining({ name: 'Pi', scope: 'home', skillsDir: join(home, '.pi/agent/skills') })]);
    expect(targets!.map((t) => t.skillsDir)).not.toContain(join(home, '.pi/skills'));
  });

  it('honours PI_CODING_AGENT_DIR', () => {
    const agentDir = join(tmpDir, 'pi-agent');
    mkdirSync(agentDir, { recursive: true });
    const env = { PI_CODING_AGENT_DIR: agentDir };
    expect(detectHomeAgents(home, env).find((a) => a.name === 'Pi')?.skillsDir).toBe(join(agentDir, 'skills'));
    const targets = selectInstallTargetsAuto({ projectDir: project, config: {}, agentFlag: ['pi'], home, env });
    expect(targets!.map((t) => t.skillsDir)).toEqual([join(agentDir, 'skills')]);
  });

  it('a bare ~/.pi (no agent/ inside) is not taken for an installed Pi', () => {
    mkdirSync(join(home, '.pi'), { recursive: true });
    expect(detectHomeAgents(home, {}).map((a) => a.name)).not.toContain('Pi');
  });

  it('every home-scope entry names the folder its agent reads', () => {
    for (const dir of ['.claude', '.codex', '.codeium/windsurf', '.config/opencode', '.config/goose', '.snowflake/cortex', '.pi/agent']) {
      mkdirSync(join(home, dir), { recursive: true });
    }
    const byName = new Map(detectHomeAgents(home, {}).map((a) => [a.name, a.skillsDir]));
    expect(byName.get('Claude Code')).toBe(join(home, '.claude/skills'));
    expect(byName.get('Codex')).toBe(join(home, '.codex/skills'));
    expect(byName.get('Windsurf')).toBe(join(home, '.codeium/windsurf/skills'));
    // OpenCode and Goose read ~/.agents/skills (listed once, under the first of them).
    expect(byName.get('Goose') ?? byName.get('OpenCode')).toBe(join(home, '.agents/skills'));
    expect(byName.get('Cortex')).toBe(join(home, '.snowflake/cortex/skills'));
    expect(byName.get('Pi')).toBe(join(home, '.pi/agent/skills'));
    // Goose and OpenCode both read ~/.agents/skills: one target, not two.
    expect([...byName.values()].filter((d) => d === join(home, '.agents/skills'))).toHaveLength(1);
  });

  it('CODEX_HOME and CLAUDE_CONFIG_DIR move those agents\' home skills', () => {
    const codexHome = join(tmpDir, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const env = { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: '~/claude-cfg' };
    mkdirSync(join(home, 'claude-cfg'), { recursive: true });
    const byName = new Map(detectHomeAgents(home, env).map((a) => [a.name, a.skillsDir]));
    expect(byName.get('Codex')).toBe(join(codexHome, 'skills'));
    expect(byName.get('Claude Code')).toBe(join(home, 'claude-cfg/skills'));
  });
});

describe('renderAgentSkill', () => {
  const skill = renderAgentSkill({
    orgSlug: 'acme',
    agentSlug: 'support-agent',
    name: 'Support Agent',
    description: 'Answers questions about orders and refunds.',
  });

  it('is an agentskills.io SKILL.md named after the agent', () => {
    expect(skill.name).toBe('ask-support-agent');
    expect(skill.fileName).toBe('ask-support-agent');
    const front = skill.content.split('---')[1];
    expect(front).toContain('name: ask-support-agent');
    expect(front).toMatch(/description: ".*Support Agent.*orders and refunds.*"/);
    expect(front).toContain('author: almyty');
  });

  it('tells the harness to ask the agent through @almyty/chat, non-interactively', () => {
    expect(skill.content).toContain('npx -y @almyty/chat acme/support-agent -m "<question>"');
    expect(skill.content).toContain('npx -y @almyty/chat acme/support-agent --stdin');
  });

  it('keeps names within the spec and the ref unquotable', () => {
    expect(agentSkillName('x'.repeat(100)).length).toBeLessThanOrEqual(64);
    const odd = renderAgentSkill({ orgSlug: 'Acme Inc', agentSlug: 'a; rm -rf /', name: 'A\n---\nname: evil' });
    expect(odd.content).toContain('npx -y @almyty/chat acme-inc/a-rm-rf -m');
    expect(odd.content.split('\n').filter((l) => l.startsWith('name:'))).toEqual(['name: ask-a-rm-rf']);
  });
});

describe('AlmytyClient.organizationSlugs', () => {
  it('maps each organization id to its slug from /auth/profile', async () => {
    const fetchMock = vi.fn(async (..._a: any[]) => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { organizationMemberships: [{ organization: { id: 'o1', slug: 'acme' } }] } }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const slugs = await new AlmytyClient('https://api.example.com', 't').organizationSlugs();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/auth/profile');
    expect(slugs.get('o1')).toBe('acme');
  });

  it('is empty, not an error, when the profile cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, text: async () => 'boom' })));
    expect((await new AlmytyClient('https://api.example.com', 't').organizationSlugs()).size).toBe(0);
  });
});
