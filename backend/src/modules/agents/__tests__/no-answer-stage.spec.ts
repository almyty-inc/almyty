import { EMPTY_WORKING_RETRIES, NO_ANSWER_RETRIES, noAnswerNudge, noAnswerRetryCap, noAnswerStage } from '../no-answer';

describe('noAnswerStage', () => {
  it('is working when the last real step called tools', () => {
    expect(noAnswerStage([{ type: 'llm_call', output: { toolCalls: [{ name: 'add_label' }] } }])).toBe('working');
    expect(noAnswerStage([{ type: 'tool_call', output: {} }])).toBe('working');
  });

  it('skips earlier no-answer steps and steps of other kinds', () => {
    expect(
      noAnswerStage([
        { type: 'llm_call', output: { toolCalls: [{ name: 'list_issues' }] } },
        { type: 'verify', output: {} },
        { type: 'llm_call', output: { status: 'no_answer' } },
      ]),
    ).toBe('working');
  });

  it('is answering when nothing ran yet or the model stopped calling tools', () => {
    expect(noAnswerStage([])).toBe('answering');
    expect(noAnswerStage(undefined)).toBe('answering');
    expect(noAnswerStage([{ type: 'llm_call', output: { toolCalls: [] } }])).toBe('answering');
  });
});

describe('noAnswerNudge', () => {
  it('mid-task: continue, never "final answer now" or a ban on tool calls', () => {
    const nudge = noAnswerNudge('empty', 'working');
    expect(nudge).toMatch(/Continue with the task/);
    expect(nudge).not.toMatch(/final answer now/i);
    expect(nudge).not.toMatch(/Do not repeat tool calls/);
  });

  it('at the answer stage: asks for the final answer', () => {
    expect(noAnswerNudge('empty', 'answering')).toMatch(/Write your final answer now/);
    expect(noAnswerNudge('output_limit', 'working')).toMatch(/more concise/);
  });

  it('caps retries by stage', () => {
    expect(noAnswerRetryCap('empty', 'working')).toBe(EMPTY_WORKING_RETRIES);
    expect(noAnswerRetryCap('empty', 'answering')).toBe(NO_ANSWER_RETRIES);
    expect(noAnswerRetryCap('output_limit', 'working')).toBe(NO_ANSWER_RETRIES);
  });
});
