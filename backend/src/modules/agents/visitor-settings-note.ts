import type { AgentRun } from '../../entities/agent-run.entity';

/**
 * The [VISITOR SETTINGS] part of a run's prompt: the numbers the visitor of
 * a web chat set for themselves (gateways/channels/web-chat-extras.ts),
 * which the hosted chat puts on every run that visitor starts
 * (`run.metadata.visitorSettings`). Each line names the setting's key, so
 * the agent can pass the value to a tool argument of the same name, and
 * says whether the visitor saved it or it is the default.
 *
 * Only numbers within the channel's own min and max reach here, and the
 * labels are the operator's, so nothing a visitor typed is quoted. '' when
 * the run carries none.
 */
export function visitorSettingsNote(run: Pick<AgentRun, 'metadata'>): string {
  const items = run.metadata?.visitorSettings;
  if (!Array.isArray(items) || items.length === 0) return '';
  const lines: string[] = [];
  for (const it of items) {
    if (!it || typeof it.key !== 'string' || typeof it.value !== 'number' || !Number.isFinite(it.value)) continue;
    const label = typeof it.label === 'string' && it.label ? it.label : it.key;
    const unit = typeof it.unit === 'string' && it.unit ? ` ${it.unit}` : '';
    const source = it.source === 'saved' ? 'saved by this person' : 'default, not changed by this person';
    lines.push(`- ${label}: ${it.value}${unit} (${it.key} = ${it.value}; ${source})`);
  }
  if (!lines.length) return '';
  return (
    '[VISITOR SETTINGS]\n' +
    'The person you are talking to has these settings. Use them unless their message gives a different value:\n' +
    lines.join('\n')
  );
}
