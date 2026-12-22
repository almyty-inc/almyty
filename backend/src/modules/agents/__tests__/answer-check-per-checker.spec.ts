import { readFileSync } from 'fs';
import { join } from 'path';

import { AgentVerifierHelper, checkerVerdicts } from '../agent-verifier.helper';
import { LLM_CALL_CEILING_MS } from '../../llm-providers/call-timeout';

/**
 * An answer check with checkers on three vendors (staging, Ask Northwind):
 *  - the Mistral checker always errored "raw.trim is not a function": its
 *    reply's content was a list of chunks, read as a string;
 *  - checkers reading a week of hourly forecasts timed out at 30000ms, the
 *    provider's timeout, which for a call that is not streamed bounds the
 *    whole reply;
 *  - "Cost by role" showed one "Answer check" line for all of them: the
 *    verify step kept one token count and each checker's name and verdict
 *    only.
 */
const response = (content: unknown, over: Record<string, unknown> = {}) => ({
  message: { content, finishReason: 'stop' },
  usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 },
  cost: 0.002,
  costs: { USD: 0.002 },
  model: 'mistral-large-4',
  ...over,
});

describe('a checker whose reply is a list of chunks (Mistral)', () => {
  it('gives its verdict instead of an error', async () => {
    const chat = jest.fn().mockResolvedValue(
      response([
        { type: 'thinking', thinking: [{ type: 'text', text: 'checking' }] },
        { type: 'text', text: '{"verdict":"fail","failures":[{"rule":"the date is wrong","evidence":"date: 2026-12-21"}]}' },
      ]),
    );
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel(
      { target: 'It rained on 2026-12-20.', checkers: [{ name: 'Mistral', providerId: 'p-mistral', model: 'mistral-large-4' }] },
      'org-1',
    );
    expect(panel.checkers[0].verdict).toBe('fail');
    expect(panel.checkers[0].error).toBeUndefined();
    expect(panel.failures[0].rule).toBe('the date is wrong');
  });

  it('reads an empty chunk list as an empty reply, not a crash', async () => {
    const chat = jest.fn().mockResolvedValue(response([]));
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel({ target: 'x', checkers: [{ name: 'm', providerId: 'p' }] }, 'org-1');
    expect(panel.checkers[0]).toMatchObject({ verdict: 'error', error: 'the checker gave an empty reply' });
  });

  it('every model reply in the agents module is read through one helper', () => {
    // A string assumption on `message.content` came back in each place a reply is read.
    for (const file of ['agent-verifier.helper.ts', 'agent-step-processor.ts', 'autonomous-strategy.runner.ts', 'agent-context-compactor.helper.ts', 'no-answer.ts', 'agent-collaboration.helper.ts', 'agent-node-executor.ts', join('strategies', 'orchestrator.service.ts')]) {
      const src = readFileSync(join(__dirname, '..', file), 'utf8');
      expect(src).toContain("import { replyText } from '");
      expect(src).not.toMatch(/message\??\.content\?\.trim\(\)|message\??\.content \|\| ''|message\??\.content \?\? ''/);
    }
  });
});

describe("a checker's call", () => {
  it('may wait as long as any call may, not the 30s a streamed step is allowed between chunks', async () => {
    const chat = jest.fn().mockResolvedValue(response('{"verdict":"pass","failures":[]}'));
    await new AgentVerifierHelper({ chat } as any).runPanel({ target: 'x', checkers: [{ providerId: 'p' }] }, 'org-1');
    expect(chat.mock.calls[0][1].timeoutMs).toBe(LLM_CALL_CEILING_MS);
  });
});

describe('each checker says what it spent', () => {
  const panelOf = async () => {
    const chat = jest.fn(async (providerId: string) =>
      providerId === 'p-deepseek'
        ? response('{"verdict":"pass","failures":[]}', { model: 'deepseek-chat', cost: 0.0004, costs: { USD: 0.0004 }, usage: { inputTokens: 9000, outputTokens: 120, totalTokens: 9120 } })
        : response('{"verdict":"pass","failures":[]}', { model: 'mistral-large-4', cost: 0.0031, costs: { USD: 0.0031 }, usage: { inputTokens: 9100, outputTokens: 300, totalTokens: 9400 } }),
    );
    return new AgentVerifierHelper({ chat } as any).runPanel(
      {
        target: 'x',
        checkers: [
          { name: 'DeepSeek', providerId: 'p-deepseek', model: 'deepseek-chat' },
          { name: 'Mistral', providerId: 'p-mistral', model: 'mistral-large-4' },
        ],
      },
      'org-1',
    );
  };

  it('on the panel, with the totals still their sums', async () => {
    const panel = await panelOf();
    expect(panel.checkers).toEqual([
      expect.objectContaining({ checker: 'DeepSeek', model: 'deepseek-chat', providerId: 'p-deepseek', cost: 0.0004, costs: { USD: 0.0004 }, inputTokens: 9000, outputTokens: 120 }),
      expect.objectContaining({ checker: 'Mistral', model: 'mistral-large-4', providerId: 'p-mistral', cost: 0.0031, costs: { USD: 0.0031 }, inputTokens: 9100, outputTokens: 300 }),
    ]);
    expect(panel.cost).toBeCloseTo(0.0035, 10);
    expect(panel.costs).toEqual({ USD: 0.0035 });
    expect(panel.tokens).toBe(18520);
    expect(panel.inputTokens).toBe(18100);
    expect(panel.outputTokens).toBe(420);
  });

  it('on the verify step: model, provider, tokens and cost per checker', async () => {
    expect(checkerVerdicts(await panelOf())).toEqual([
      { checker: 'DeepSeek', verdict: 'pass', model: 'deepseek-chat', providerId: 'p-deepseek', cost: 0.0004, costs: { USD: 0.0004 }, tokens: { input: 9000, output: 120 } },
      { checker: 'Mistral', verdict: 'pass', model: 'mistral-large-4', providerId: 'p-mistral', cost: 0.0031, costs: { USD: 0.0031 }, tokens: { input: 9100, output: 300 } },
    ]);
  });

  it('says nothing it does not know: a checker that never answered has no spend', () => {
    expect(checkerVerdicts({ checkers: [{ checker: 'c', verdict: 'error', error: 'boom' }] })).toEqual([{ checker: 'c', verdict: 'error', error: 'boom' }]);
  });
});
