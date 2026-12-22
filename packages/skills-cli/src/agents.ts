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
 * Where an agent keeps skills at home scope, when that is not simply
 * `~/<skillsDir>`. `skillsDir` gets the home directory and the
 * environment (several agents move their home with a variable);
 * `detectDirs` are the directories under $HOME whose presence means the
 * agent is installed (default: the project `detectDirs`).
 */
export interface HomeScope {
  detectDirs?: string[];
  skillsDir: (home: string, env: NodeJS.ProcessEnv) => string;
}

export interface AgentConfig {
  name: string;
  detectDirs: string[];
  skillsDir: string;
  home?: HomeScope;
}

/** `$VAR` when set (a leading `~` expanded), else `~/<fallback>`. */
function envDir(env: NodeJS.ProcessEnv, name: string, home: string, fallback: string): string {
  const value = env[name]?.trim();
  if (!value) return join(home, fallback);
  return value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value;
}

/** `$XDG_CONFIG_HOME`, else `~/.config`. */
function configHome(env: NodeJS.ProcessEnv, home: string): string {
  return env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
}

/**
 * Known agent configurations (30+ agents).
 * Aligned with Vercel's skills CLI.
 * See: https://github.com/vercel-labs/skills/blob/main/src/agents/definitions.ts
 *
 * `home` is set where an agent's home-scope skills folder is not
 * `~/<skillsDir>`: an install there would land in a folder the agent
 * never reads (Pi's was `~/.pi/skills`; Pi reads `~/.pi/agent/skills`).
 */
export const AGENT_CONFIGS: AgentConfig[] = [
  // --- Major agents ---
  {
    name: 'Claude Code',
    detectDirs: ['.claude'],
    skillsDir: '.claude/skills',
    // CLAUDE_CONFIG_DIR moves ~/.claude.
    home: { skillsDir: (home, env) => join(envDir(env, 'CLAUDE_CONFIG_DIR', home, '.claude'), 'skills') },
  },
  { name: 'Cursor', detectDirs: ['.cursor', '.cursorrc'], skillsDir: '.agents/skills' },
  { name: 'GitHub Copilot', detectDirs: ['.github/copilot'], skillsDir: '.agents/skills' },
  {
    name: 'Windsurf',
    detectDirs: ['.windsurf'],
    skillsDir: '.windsurf/skills',
    // Windsurf keeps its home config under ~/.codeium/windsurf.
    home: { detectDirs: ['.codeium/windsurf'], skillsDir: (home) => join(home, '.codeium/windsurf/skills') },
  },
  // Codex reads skills from `.codex/skills/<skill>/SKILL.md` for repo-
  // local skills (and `$CODEX_HOME/skills/...`, default ~/.codex/skills,
  // for user-scoped). The agentskills.io universal `.agents/skills/`
  // path is NOT consulted by Codex, so installs targeted at `.agents/`
  // never appeared in the running agent. Source: Codex curated skill
  // docs (~/.codex/vendor_imports/skills/skills/.curated/*/SKILL.md).
  {
    name: 'Codex',
    detectDirs: ['.codex'],
    skillsDir: '.codex/skills',
    home: { skillsDir: (home, env) => join(envDir(env, 'CODEX_HOME', home, '.codex'), 'skills') },
  },
  // --- Additional agents ---
  // Amp keeps its config in ~/.config/amp and reads ~/.agents/skills.
  { name: 'Amp', detectDirs: ['.amp'], skillsDir: '.agents/skills', home: { detectDirs: ['.amp', '.config/amp'], skillsDir: (home) => join(home, '.agents/skills') } },
  { name: 'Augment', detectDirs: ['.augment'], skillsDir: '.augment/skills' },
  { name: 'Cline', detectDirs: ['.cline'], skillsDir: '.agents/skills' },
  { name: 'CodeBuddy', detectDirs: ['.codebuddy'], skillsDir: '.codebuddy/skills' },
  { name: 'Command Code', detectDirs: ['.commandcode'], skillsDir: '.commandcode/skills' },
  { name: 'Continue', detectDirs: ['.continue'], skillsDir: '.continue/skills' },
  {
    name: 'Cortex',
    detectDirs: ['.cortex'],
    skillsDir: '.cortex/skills',
    // Snowflake Cortex Code keeps its home config under ~/.snowflake/cortex.
    home: { detectDirs: ['.snowflake/cortex'], skillsDir: (home) => join(home, '.snowflake/cortex/skills') },
  },
  { name: 'Droid (Factory)', detectDirs: ['.factory'], skillsDir: '.factory/skills' },
  { name: 'Gemini CLI', detectDirs: ['.gemini'], skillsDir: '.agents/skills' },
  {
    name: 'Goose',
    detectDirs: ['.goose'],
    skillsDir: '.goose/skills',
    // Goose's home config is $XDG_CONFIG_HOME/goose, and it reads ~/.agents/skills.
    home: { detectDirs: ['.config/goose'], skillsDir: (home) => join(home, '.agents/skills') },
  },
  { name: 'Junie', detectDirs: ['.junie'], skillsDir: '.junie/skills' },
  { name: 'Kilo Code', detectDirs: ['.kilocode'], skillsDir: '.kilocode/skills' },
  { name: 'Kiro CLI', detectDirs: ['.kiro'], skillsDir: '.kiro/skills' },
  { name: 'Kode', detectDirs: ['.kode'], skillsDir: '.kode/skills' },
  { name: 'MCPJam', detectDirs: ['.mcpjam'], skillsDir: '.mcpjam/skills' },
  {
    name: 'Mistral Vibe',
    detectDirs: ['.vibe'],
    skillsDir: '.vibe/skills',
    home: { skillsDir: (home, env) => join(envDir(env, 'VIBE_HOME', home, '.vibe'), 'skills') },
  },
  { name: 'Mux', detectDirs: ['.mux'], skillsDir: '.mux/skills' },
  {
    name: 'OpenCode',
    detectDirs: ['.opencode'],
    skillsDir: '.agents/skills',
    // OpenCode's home config is $XDG_CONFIG_HOME/opencode; it reads ~/.agents/skills.
    home: { detectDirs: ['.opencode', '.config/opencode'], skillsDir: (home) => join(home, '.agents/skills') },
  },
  { name: 'OpenHands', detectDirs: ['.openhands'], skillsDir: '.openhands/skills' },
  {
    name: 'Pi',
    detectDirs: ['.pi'],
    skillsDir: '.pi/skills',
    // Pi reads ~/.pi/agent/skills (or $PI_CODING_AGENT_DIR/skills) and
    // ~/.agents/skills, never ~/.pi/skills:
    // https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/skills.md
    home: {
      detectDirs: ['.pi/agent'],
      skillsDir: (home, env) => join(envDir(env, 'PI_CODING_AGENT_DIR', home, '.pi/agent'), 'skills'),
    },
  },
  { name: 'Qoder', detectDirs: ['.qoder'], skillsDir: '.qoder/skills' },
  {
    name: 'Qwen Code',
    detectDirs: ['.qwen'],
    skillsDir: '.qwen/skills',
    home: { skillsDir: (home, env) => join(envDir(env, 'QWEN_HOME', home, '.qwen'), 'skills') },
  },
  { name: 'Roo Code', detectDirs: ['.roo'], skillsDir: '.roo/skills' },
  { name: 'Trae', detectDirs: ['.trae'], skillsDir: '.trae/skills' },
  { name: 'Zencoder', detectDirs: ['.zencoder'], skillsDir: '.zencoder/skills' },
];

/** The folder an agent reads home-scope skills from. */
export function homeSkillsDir(config: AgentConfig, home: string, env: NodeJS.ProcessEnv = process.env): string {
  return config.home ? config.home.skillsDir(home, env) : join(home, config.skillsDir);
}

/**
 * Whether the agent is installed for this user: one of its home config
 * folders exists, or the variable that moves its home is set to one that does.
 */
export function homeDetected(config: AgentConfig, home: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dirs = config.home?.detectDirs ?? config.detectDirs;
  if (dirs.some((dir) => existsSync(join(home, dir)))) return true;
  if (dirs.some((dir) => dir.startsWith('.config/') && existsSync(join(configHome(env, home), dir.slice('.config/'.length))))) return true;
  // A home moved by a variable (PI_CODING_AGENT_DIR, CODEX_HOME, ...):
  // the folder it points at exists.
  if (config.home) {
    const moved = config.home.skillsDir(home, env);
    if (moved !== config.home.skillsDir(home, {}) && existsSync(join(moved, '..'))) return true;
  }
  return false;
}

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
export function detectHomeAgents(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): AgentTarget[] {
  const agents: AgentTarget[] = [];
  const seenSkillsDirs = new Set<string>();

  for (const config of AGENT_CONFIGS) {
    if (!homeDetected(config, home, env)) continue;

    // Home-scope install path: most agents read `~/<skillsDir>`
    // (`.codex/skills` → `<home>/.codex/skills`); the ones that do not
    // say where they do read (`home` in AGENT_CONFIGS, e.g. Pi's
    // `~/.pi/agent/skills`).
    const fullSkillsDir = homeSkillsDir(config, home, env);
    if (seenSkillsDirs.has(fullSkillsDir)) continue;
    seenSkillsDirs.add(fullSkillsDir);

    agents.push({
      name: config.name,
      configDir: (config.home?.detectDirs ?? config.detectDirs)[0],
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
