/**
 * What filming a coding agent in the terminal chat showed (staging,
 * 2026-12-23): the summary said "10 steps" where the run page said 21; a
 * waking hosted workspace drew red "shell.exec failed" lines; the status
 * line said "1 tools"; and the banner cut the agent's description off
 * mid-word.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import type { StreamEvent } from '@almyty/client';

import { render } from './helpers/ink-render.js';
import { Header, headerDescriptionLines, toolCount } from '../components.js';
import { BUSY_LABEL, WAKING_LABEL, drain, initialStreamState, reduceStreamEvent, stepsFromRun } from '../stream.js';
import { wrapAtWords, displayWidth } from '../viewport.js';
import { runTurn, type TurnTarget } from '../turn.js';

const ev = (type: string, data: Record<string, unknown> = {}): StreamEvent => ({ type, data });

describe('step count', () => {
  it("is the run's step list, as the run page counts it, not the turn counter", () => {
    const steps = Array.from({ length: 21 }, () => ({ type: 'tool_call' }));
    expect(stepsFromRun({ currentStep: 10, steps, stepCount: 21 })).toBe(21);
    expect(stepsFromRun({ currentStep: 10, steps })).toBe(21);
    expect(stepsFromRun({ currentStep: 10 })).toBe(10);
  });

  it("takes the finished run's count over the stream's count of turns", async () => {
    const target = {
      startRun: async () => ({ id: 'r1', status: 'running' }),
      streamRun: async (_id: string, handler: (e: StreamEvent) => void) => {
        for (let i = 0; i < 10; i++) handler(ev('step.completed', {}));
        handler(ev('run.completed', { output: 'done' }));
        return { id: 'r1', status: 'completed', output: 'done', currentStep: 10, stepCount: 21, steps: [] };
      },
      cancelRun: async () => {},
    } as unknown as TurnTarget;
    const result = await runTurn(target, 'fix it', { mode: 'autonomous' });
    expect(result.usage.steps).toBe(21);
  });
});

describe('a hosted machine waking', () => {
  it('says "Waking the machine…" once, never a red failed line, then the call result', () => {
    let s = initialStreamState();
    s = reduceStreamEvent(s, ev('tool.started', { tool: 'env.shop.shell.exec' }));
    s = reduceStreamEvent(s, ev('tool.result', { tool: 'env.shop.shell.exec', success: false, waking: true }));
    s = reduceStreamEvent(s, ev('tool.result', { tool: 'env.shop.shell.exec', success: false, waking: true }));
    expect(s.label).toBe(WAKING_LABEL);
    s = reduceStreamEvent(s, ev('step.completed', { status: 'sleeping', reason: 'machine' }));
    expect(s.label).toBe(WAKING_LABEL);
    s = reduceStreamEvent(s, ev('tool.result', { tool: 'env.shop.shell.exec', success: true, executionTime: 900 }));
    const lines = drain(s).activities;
    expect(lines.filter((a) => a.role === 'error')).toEqual([]);
    expect(lines.filter((a) => a.text === WAKING_LABEL)).toHaveLength(1);
    expect(lines[lines.length - 1]).toMatchObject({ role: 'info', text: expect.stringMatching(/env\.shop\.shell\.exec ok/) });
  });

  it('still says Sleeping for a wait the agent asked for', () => {
    const s = reduceStreamEvent(initialStreamState(), ev('step.completed', { status: 'sleeping' }));
    expect(s.label).toBe('Sleeping');
  });

  it('says the workspace is in use by another run, not that the machine is waking', () => {
    let s = initialStreamState();
    s = reduceStreamEvent(s, ev('tool.result', { tool: 'env.shop.shell.exec', success: false, waking: false, busy: true }));
    expect(s.label).toBe(BUSY_LABEL);
    s = reduceStreamEvent(s, ev('step.completed', { status: 'sleeping', reason: 'workspace_busy' }));
    expect(s.label).toBe(BUSY_LABEL);
    const lines = drain(s).activities;
    expect(lines.filter((a) => a.text === WAKING_LABEL)).toEqual([]);
    expect(lines.filter((a) => a.text === BUSY_LABEL)).toHaveLength(1);
    expect(lines.filter((a) => a.role === 'error')).toEqual([]);
  });
});

describe('tool count', () => {
  it('says 1 tool, 2 tools', () => {
    expect(toolCount(1)).toBe('1 tool');
    expect(toolCount(2)).toBe('2 tools');
  });
});

describe('the banner description', () => {
  const description = 'Fixes GitHub issues in the northwind-shop repo with one open-weight model: reads the issue, writes the fix and the tests, opens a pull request.';

  it('wraps onto a second line at a word and ends with an ellipsis when it does not fit', () => {
    const lines = wrapAtWords(description, 60, 2);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(60);
    expect(lines[1].endsWith(' …')).toBe(true);
    // Every word shown is a whole word of the description.
    const words = new Set(description.split(' '));
    for (const w of lines.join(' ').replace(' …', '').split(' ')) expect(words.has(w)).toBe(true);
  });

  it('stays on one line when it fits, with nothing added', () => {
    expect(wrapAtWords('Same job, one model', 60)).toEqual(['Same job, one model']);
  });

  it('cuts a word wider than the line', () => {
    const [line] = wrapAtWords('x'.repeat(30), 10, 1);
    expect(line).toBe('xxxxxxxxx…');
  });

  it('renders both lines in the header, inside the box', () => {
    const lines = headerDescriptionLines(description, 64);
    expect(lines).toHaveLength(2);
    const columns = process.stdout.columns;
    Object.defineProperty(process.stdout, 'columns', { value: 64, configurable: true });
    try {
      const frame = render(<Header agent={{ id: '1', name: 'Open coder (DeepSeek)', mode: 'autonomous', description }} />).lastFrame()!;
      expect(frame).toContain(lines[0]);
      expect(frame).toContain(lines[1]);
    } finally {
      Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
    }
  });
});
