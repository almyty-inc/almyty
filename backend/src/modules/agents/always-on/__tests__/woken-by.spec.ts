import { wokenByLine } from '../always-on.service';

/** Every always-on run row read "You are always on, and something…"; it now says what woke it. */
describe('wokenByLine', () => {
  it('says what woke the run, and how many more wakes rode on it', () => {
    expect(wokenByLine([{ summary: 'the timer (every 60 minutes)', payload: {} } as any])).toBe('Woken by the timer (every 60 minutes)');
    expect(
      wokenByLine([
        { summary: 'Webhook "GitHub": opened, "Refund never arrived"', payload: { text: '{}' } } as any,
        { summary: 'the timer (every 60 minutes)', payload: {} } as any,
      ]),
    ).toBe('Woken by Webhook "GitHub": opened, "Refund never arrived" (and 1 more)');
    expect(wokenByLine([{ summary: 'your owner wrote on Slack', payload: { ownerMessage: { text: 'check issue 3' } } } as any])).toBe('Woken by your owner: check issue 3');
    expect(wokenByLine([])).toBe('Woken');
  });
});
