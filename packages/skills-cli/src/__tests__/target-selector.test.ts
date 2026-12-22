/**
 * Tests for target-selector.ts — the auto path of selectInstallTargets.
 * The interactive @clack picker isn't covered (would require stdin
 * fakes); the auto path covers --all / --agent / --path / --yes /
 * .almytyrc precedence and is what runs in CI / scripted use.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { selectInstallTargetsAuto } from '../target-selector';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'skills-selector-test-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('selectInstallTargetsAuto', () => {
  it('--path overrides every other source', () => {
    mkdirSync(join(tmpDir, '.codex'), { recursive: true });
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: { skillsDir: '/some/.almytyrc/path' },
      pathFlag: ['./custom-a', './custom-b'],
    });
    expect(targets).not.toBeNull();
    expect(targets!.map((t) => t.skillsDir)).toEqual([
      join(tmpDir, 'custom-a'),
      join(tmpDir, 'custom-b'),
    ]);
    // Detected codex must NOT also be added when --path is explicit.
    expect(targets!.some((t) => t.name === 'Codex')).toBe(false);
  });

  it('--path accepts comma-separated values in one flag', () => {
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      pathFlag: './a,./b ./c',
    });
    expect(targets!.map((t) => t.skillsDir)).toEqual([
      join(tmpDir, 'a'),
      join(tmpDir, 'b'),
      join(tmpDir, 'c'),
    ]);
  });

  it('--all installs to every DETECTED agent + universal (not all known)', () => {
    mkdirSync(join(tmpDir, '.codex'), { recursive: true });
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });

    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      all: true,
    });
    const names = targets!.map((t) => t.name).sort();
    expect(names).toContain('Codex');
    expect(names).toContain('Claude Code');
    expect(names).toContain('Universal (.agents/skills)');
    // Critically: agents that are NOT detected must not be in the
    // result. `--all` installs everywhere you actually use, not
    // to every dir we know about.
    expect(names).not.toContain('Windsurf');
    expect(names).not.toContain('Goose');
  });

  it("--agent '*' installs to every known agent regardless of detection", () => {
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      agentFlag: '*',
    });
    const names = targets!.map((t) => t.name);
    expect(names).toContain('Codex');
    expect(names).toContain('Windsurf');
    expect(names).toContain('Goose');
    expect(targets!.length).toBeGreaterThan(10);
  });

  it('--agent codex resolves Codex to .codex/skills (regression)', () => {
    // Pin a clean home so the real `~/.codex/` on the test runner
    // doesn't shift the resolution to home scope.
    const fakeHome = mkdtempSync(join(tmpdir(), 'skills-fake-home-'));
    try {
      const targets = selectInstallTargetsAuto({
        projectDir: tmpDir,
        config: {},
        agentFlag: 'codex',
        home: fakeHome,
      });
      const codex = targets!.find((t) => t.name === 'Codex');
      expect(codex).toBeDefined();
      expect(codex!.skillsDir).toBe(join(tmpDir, '.codex/skills'));
      expect(codex!.scope).toBe('project');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('--agent codex with home-detected and no project picks home scope', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'skills-fake-home-'));
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    try {
      const targets = selectInstallTargetsAuto({
        projectDir: tmpDir,
        config: {},
        agentFlag: 'codex',
        home: fakeHome,
      });
      const codex = targets!.find((t) => t.name === 'Codex');
      expect(codex).toBeDefined();
      expect(codex!.skillsDir).toBe(join(fakeHome, '.codex/skills'));
      expect(codex!.scope).toBe('home');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('--global picks home-scope even when project scope is detected', () => {
    mkdirSync(join(tmpDir, '.codex'), { recursive: true });
    const fakeHome = mkdtempSync(join(tmpdir(), 'skills-fake-home-'));
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    try {
      const targets = selectInstallTargetsAuto({
        projectDir: tmpDir,
        config: {},
        agentFlag: 'codex',
        global: true,
        home: fakeHome,
      });
      const codex = targets!.find((t) => t.name === 'Codex');
      expect(codex!.skillsDir).toBe(join(fakeHome, '.codex/skills'));
      expect(codex!.scope).toBe('home');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('--all --global combines project- and home-detected', () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    const fakeHome = mkdtempSync(join(tmpdir(), 'skills-fake-home-'));
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    try {
      const targets = selectInstallTargetsAuto({
        projectDir: tmpDir,
        config: {},
        all: true,
        global: true,
        home: fakeHome,
      });
      const claude = targets!.find((t) => t.name === 'Claude Code');
      const codex = targets!.find((t) => t.name === 'Codex');
      expect(claude!.scope).toBe('project');
      expect(claude!.skillsDir).toBe(join(tmpDir, '.claude/skills'));
      expect(codex!.scope).toBe('home');
      expect(codex!.skillsDir).toBe(join(fakeHome, '.codex/skills'));
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('--agent supports multiple values, and writes only the named agents\' folders', () => {
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      agentFlag: ['codex', 'claude'],
      home: tmpDir,
    });
    expect(targets!.map((t) => t.skillsDir).sort()).toEqual([join(tmpDir, '.claude/skills'), join(tmpDir, '.codex/skills')]);
    // No universal .agents/skills alongside: an agent that reads both its
    // own folder and .agents/skills (Pi) loaded the skill twice.
    expect(targets!.map((t) => t.name)).not.toContain('Universal (.agents/skills)');
  });

  it('--agent with no match throws', () => {
    expect(() =>
      selectInstallTargetsAuto({
        projectDir: tmpDir,
        config: {},
        agentFlag: 'this-does-not-exist',
      }),
    ).toThrow(/No known agents matched/);
  });

  it('.almytyrc skillsDir overrides detection', () => {
    mkdirSync(join(tmpDir, '.codex'), { recursive: true });
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: { skillsDir: './rc-path' },
    });
    expect(targets).toHaveLength(1);
    expect(targets![0].name).toBe('custom (.almytyrc)');
    expect(targets![0].skillsDir).toBe(join(tmpDir, 'rc-path'));
    expect(targets![0].scope).toBe('custom');
  });

  it('--yes uses detected agents + universal when in TTY', () => {
    mkdirSync(join(tmpDir, '.codex'), { recursive: true });
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      yes: true,
    });
    const names = targets!.map((t) => t.name);
    expect(names).toContain('Codex');
    expect(names).toContain('Universal (.agents/skills)');
  });

  it('--yes with no detection falls back to defaults + universal', () => {
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      yes: true,
    });
    const names = targets!.map((t) => t.name);
    // getDefaultTargets() returns Claude Code + Universal already.
    expect(names).toContain('Claude Code');
    expect(names).toContain('Universal (.agents/skills)');
  });

  it('asks for the picker when prompting is possible and no flag resolved a target', () => {
    // Deterministic now that interactivity is an input rather than a
    // read of process.stdin.isTTY, which differs between a developer's
    // terminal and CI and made this test assert two different things.
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      interactive: true,
    });
    expect(targets).toBeNull();
  });

  it('never asks for the picker when prompting is impossible', () => {
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      interactive: false,
    });
    expect(targets).not.toBeNull();
    expect(targets!.map((t) => t.name)).toContain('Universal (.agents/skills)');
  });

  it('dedupes targets that map to the same skillsDir', () => {
    // Cursor + Cline both map to .agents/skills/. With `--agent '*'`
    // the result still has each name listed once but the skillsDir
    // values are unique.
    const targets = selectInstallTargetsAuto({
      projectDir: tmpDir,
      config: {},
      agentFlag: '*',
    });
    const dirs = targets!.map((t) => t.skillsDir);
    expect(new Set(dirs).size).toBe(dirs.length);
  });
});
