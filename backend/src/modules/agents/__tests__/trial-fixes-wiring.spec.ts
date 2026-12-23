import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The pieces of the trial fixes are only worth anything wired in: each is
 * a unit with its own spec, and these read the sources that must use them.
 */

const source = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');

/** Each `emitEvent(..., '<type>', { ... })` call's object literal, as text. */
function emits(text: string, type: string): string[] {
  const out: string[] = [];
  const marker = `'${type}', {`;
  let at = text.indexOf(marker);
  while (at !== -1) {
    let depth = 0;
    let end = at + marker.length - 1;
    for (; end < text.length; end++) {
      if (text[end] === '{') depth++;
      else if (text[end] === '}' && --depth === 0) break;
    }
    out.push(text.slice(at, end + 1));
    at = text.indexOf(marker, end);
  }
  return out;
}

describe('the step processor streams tool details', () => {
  const processor = source('agent-step-processor.ts');

  it('every tool.started carries the masked arguments', () => {
    const started = emits(processor, 'tool.started');
    expect(started.length).toBeGreaterThan(0);
    for (const e of started) expect(e).toContain('startedDetails(');
  });

  it('every tool.result carries status and a masked result preview', () => {
    const results = emits(processor, 'tool.result');
    expect(results.length).toBeGreaterThanOrEqual(10);
    const missing = results.filter((e) => !e.includes('resultDetails('));
    // A decided lost-outcome write tells the model the decision, not a result.
    expect(missing.every((e) => e.includes('decision'))).toBe(true);
  });
});

describe('an explorer run is read-only where it runs', () => {
  const processor = source('agent-step-processor.ts');

  it('sees the read-only agent and holds only read tools', () => {
    expect(processor).toMatch(/isReadOnlyRun\(run\) \? readOnlyAgent\(run\.agent\) : run\.agent/);
    expect(processor).toMatch(/isReadOnlyRun\(run\) \? readOnlyTools\(executable\) : executable/);
  });

  it('is started read-only with the explorer brief and its tool-call cap', () => {
    expect(source('autonomous-strategy.runner.ts')).toMatch(/explorerBrief\(task, toolCallCap\), limits, \{ actAs: explorer\.key, readOnly: true, toolCallCap \}/);
  });

  it('is held to its tool-call cap where its calls are made', () => {
    const processor = source('agent-step-processor.ts');
    expect(processor).toMatch(/const allToolDefs = explorerCapReached\(run\) \? \[\]/);
    expect(processor).toMatch(/if \(explorerCapReached\(run\)\) \{\s*const refused =/);
  });
});

describe('children never outlive their parent', () => {
  it('the runtime cancels the children of every run that ends', () => {
    const runtime = source('agent-runtime.service.ts');
    expect(runtime).toMatch(/onRunWritten\(\(written\) => \{\s*if \(!runEndedBy\(written\)\) return;\s*return this\.cancelChildrenOf\(written\.after\.id\)/);
    expect(runtime).toMatch(/onModuleDestroy\(\): void \{\s*this\.stopWatchingRunEnds\?\.\(\)/);
  });

  it("the events helper forwards a child's events up", () => {
    expect(source('agent-runtime-events.helper.ts')).toMatch(/next = forwardedEvent\(next\.type, next\.data, forward\.tag\)/);
  });
});
