/**
 * Agent directory detection and mapping.
 *
 * Detects which AI coding agents are present in the current project
 * by looking for their config directories. Skills are installed into
 * agent-specific skill directories.
 *
 * Agent list aligned with https://github.com/vercel-labs/skills
 */

import { existsSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/**
 * Where an install ends up. `project` means the skill is bound to
 * this directory's `.x/skills/` so only this checkout sees it;
 * `home` means it's installed at the user's home-scope dir
 * (e.g. `~/.codex/skills/`) and every project shares it. `custom`
 * means the caller specified a `--path` and we don't track scope.
 */
export type InstallScope = 'project' | 'home' | 'custom';

export interface AgentTarget {
  name: string;
  configDir: string;
  skillsDir: string;
  scope?: InstallScope;
}

/**
 * Known agent configurations (30+ agents).
 * Aligned with Vercel's skills CLI.
 * See: https://github.com/vercel-labs/skills/blob/main/src/agents.ts
 */
export const AGENT_CONFIGS: Array<{
  name: string;
  detectDirs: string[];
  skillsDir: string;
}> = [
  // --- Major agents ---
  { name: 'Claude Code', detectDirs: ['.claude'], skillsDir: '.claude/skills' },
  { name: 'Cursor', detectDirs: ['.cursor', '.cursorrc'], skillsDir: '.agents/skills' },
  { name: 'GitHub Copilot', detectDirs: ['.github/copilot'], skillsDir: '.agents/skills' },
  { name: 'Windsurf', detectDirs: ['.windsurf'], skillsDir: '.windsurf/skills' },
  // Codex reads skills from `.codex/skills/<skill>/SKILL.md` for repo-
  // local skills (and `$CODEX_HOME/skills/...`, default ~/.codex/skills,
  // for user-scoped). The agentskills.io universal `.agents/skills/`
  // path is NOT consulted by Codex, so installs targeted at `.agents/`
  // never appeared in the running agent. Source: Codex curated skill
  // docs (~/.codex/vendor_imports/skills/skills/.curated/*/SKILL.md).
  { name: 'Codex', detectDirs: ['.codex'], skillsDir: '.codex/skills' },
  // --- Additional agents ---
  { name: 'Amp', detectDirs: ['.amp'], skillsDir: '.agents/skills' },
  { name: 'Augment', detectDirs: ['.augment'], skillsDir: '.augment/skills' },
  { name: 'Cline', detectDirs: ['.cline'], skillsDir: '.agents/skills' },
  { name: 'CodeBuddy', detectDirs: ['.codebuddy'], skillsDir: '.codebuddy/skills' },
  { name: 'Command Code', detectDirs: ['.commandcode'], skillsDir: '.commandcode/skills' },
  { name: 'Continue', detectDirs: ['.continue'], skillsDir: '.continue/skills' },
  { name: 'Cortex', detectDirs: ['.cortex'], skillsDir: '.cortex/skills' },
  { name: 'Droid (Factory)', detectDirs: ['.factory'], skillsDir: '.factory/skills' },
  { name: 'Gemini CLI', detectDirs: ['.gemini'], skillsDir: '.agents/skills' },
  { name: 'Goose', detectDirs: ['.goose'], skillsDir: '.goose/skills' },
  { name: 'Junie', detectDirs: ['.junie'], skillsDir: '.junie/skills' },
  { name: 'Kilo Code', detectDirs: ['.kilocode'], skillsDir: '.kilocode/skills' },
  { name: 'Kiro CLI', detectDirs: ['.kiro'], skillsDir: '.kiro/skills' },
  { name: 'Kode', detectDirs: ['.kode'], skillsDir: '.kode/skills' },
  { name: 'MCPJam', detectDirs: ['.mcpjam'], skillsDir: '.mcpjam/skills' },
  { name: 'Mistral Vibe', detectDirs: ['.vibe'], skillsDir: '.vibe/skills' },
  { name: 'Mux', detectDirs: ['.mux'], skillsDir: '.mux/skills' },
  { name: 'OpenCode', detectDirs: ['.opencode'], skillsDir: '.agents/skills' },
  { name: 'OpenHands', detectDirs: ['.openhands'], skillsDir: '.openhands/skills' },
  { name: 'Pi', detectDirs: ['.pi'], skillsDir: '.pi/skills' },
  { name: 'Qoder', detectDirs: ['.qoder'], skillsDir: '.qoder/skills' },
  { name: 'Qwen Code', detectDirs: ['.qwen'], skillsDir: '.qwen/skills' },
  { name: 'Roo Code', detectDirs: ['.roo'], skillsDir: '.roo/skills' },
  { name: 'Trae', detectDirs: ['.trae'], skillsDir: '.trae/skills' },
  { name: 'Zencoder', detectDirs: ['.zencoder'], skillsDir: '.zencoder/skills' },
];

/**
 * Detect which AI agents are configured in the given project directory.
 * Project-scope only — for home-scope detection see detectHomeAgents.
 */
export function detectAgents(projectDir: string): AgentTarget[] {
  const agents: AgentTarget[] = [];
  const seenSkillsDirs = new Set<string>();

  for (const config of AGENT_CONFIGS) {
    const detected = config.detectDirs.some(dir =>
      existsSync(join(projectDir, dir))
    );

    if (detected) {
      const fullSkillsDir = join(projectDir, config.skillsDir);
      // Avoid duplicates when multiple agents share the same skills dir
      if (!seenSkillsDirs.has(fullSkillsDir)) {
        seenSkillsDirs.add(fullSkillsDir);
        agents.push({
          name: config.name,
          configDir: config.detectDirs[0],
          skillsDir: fullSkillsDir,
          scope: 'project',
        });
      }
    }
  }

  return agents;
}

/**
 * Detect agents the user has installed globally (home-scope) — i.e.
 * `~/.codex/`, `~/.claude/`, etc. exist regardless of cwd. The
 * skillsDir returned is the home-scope path (`~/.codex/skills/`),
 * which Codex and Claude Code both read for cross-project skills.
 *
 * Mirrors the project-scope detection: same detectDirs but anchored
 * at $HOME instead of the project root. The shared `.agents/skills/`
 * universal convention is intentionally NOT emitted here — that
 * convention is repo-local (it lives next to the project's source
 * so the team sees it under version control); if a user wants
 * universal installs they can use --path explicitly.
 */
export function detectHomeAgents(home: string = homedir()): AgentTarget[] {
  const agents: AgentTarget[] = [];
  const seenSkillsDirs = new Set<string>();

  for (const config of AGENT_CONFIGS) {
    const detected = config.detectDirs.some(dir =>
      existsSync(join(home, dir))
    );

    if (!detected) continue;

    // Home-scope install path: replace the project-prefixed
    // skillsDir with a home-prefixed equivalent. Most agents store
    // skills under <configDir>/skills, so just join home with the
    // skillsDir from AGENT_CONFIGS — that's already the right
    // structure (e.g., `.codex/skills` → `<home>/.codex/skills`).
    const fullSkillsDir = join(home, config.skillsDir);
    if (seenSkillsDirs.has(fullSkillsDir)) continue;
    seenSkillsDirs.add(fullSkillsDir);

    agents.push({
      name: config.name,
      configDir: config.detectDirs[0],
      skillsDir: fullSkillsDir,
      scope: 'home',
    });
  }

  return agents;
}

/**
 * If no agents are detected, return defaults:
 * - .claude/skills/ (Claude Code native)
 * - .agents/skills/ (cross-client standard per agentskills.io spec)
 */
export function getDefaultTargets(projectDir: string): AgentTarget[] {
  return [
    {
      name: 'Claude Code',
      configDir: '.claude',
      skillsDir: join(projectDir, '.claude/skills'),
    },
    {
      name: 'Universal (.agents/skills)',
      configDir: '.agents',
      skillsDir: join(projectDir, '.agents/skills'),
    },
  ];
}

/**
 * Get ALL detected targets plus cross-client .agents/skills/.
 * Used by watch/daemon mode to ensure maximum coverage.
 */
export function getAllTargets(projectDir: string): AgentTarget[] {
  const detected = detectAgents(projectDir);
  const seenDirs = new Set(detected.map(a => a.skillsDir));

  // Always include cross-client .agents/skills/ if not already covered
  const universalDir = join(projectDir, '.agents/skills');
  if (!seenDirs.has(universalDir)) {
    detected.push({
      name: 'Universal (.agents/skills)',
      configDir: '.agents',
      skillsDir: universalDir,
    });
  }

  return detected;
}

/**
 * The agents a list of names asks for: per name, the one findAgentConfig
 * picks (exact, then prefix, then substring), so `pi` is Pi and not
 * GitHub Copilot.
 */
export function filterAgents(agents: AgentTarget[], filter: string[]): AgentTarget[] {
  const picked = new Set<AgentTarget>();
  for (const f of filter) {
    const agent = findAgentConfig(f, agents);
    if (agent) picked.add(agent);
  }
  return agents.filter((a) => picked.has(a));
}

/**
 * The known agent a `--agent` filter names: an exact (case-insensitive)
 * name first, then a name it starts, then a name containing it. Substring
 * alone sent `-a pi` to GitHub Copilot ("copilot" contains "pi").
 * Spaces, dashes and parentheses are ignored: `claude-code`, `droid`.
 */
export function findAgentConfig<T extends { name: string }>(filter: string, configs: T[]): T | undefined {
  const norm = (s: string) => s.toLowerCase().replace(/[\s\-()]/g, '');
  const wanted = norm(filter);
  if (!wanted) return undefined;
  return (
    configs.find((c) => norm(c.name) === wanted) ??
    configs.find((c) => norm(c.name).startsWith(wanted)) ??
    configs.find((c) => norm(c.name).includes(wanted))
  );
}

/**
 * Ensure a skills directory exists.
 */
export function ensureSkillsDir(skillsDir: string): void {
  mkdirSync(skillsDir, { recursive: true });
}
