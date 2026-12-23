import { toolDisplayName } from './tool-display-name';
/**
 * A tool's name for people, the way the dashboard shows it
 * (frontend/src/lib/tool-names.ts): the operation's own summary when the
 * spec has one ("Issue a refund for an order"), else the operation part of
 * the machine name in words ("Create refund"). Used where the server writes
 * a sentence a person reads: an approval request's reason.
 */
export interface NamedTool {
  name: string;
  description?: string | null;
  api?: { name?: string | null } | null;
  operation?: {
    name?: string | null;
    description?: string | null;
    operationId?: string | null;
    method?: string | null;
    endpoint?: string | null;
    api?: { name?: string | null } | null;
  } | null;
  /** `displayName`: the name tool generation chose for people (tool-display-name.ts). */
  metadata?: { displayName?: string | null; [key: string]: unknown } | null;
  /** The tool's own columns: both null on a tool made by hand, not from an API. */
  apiId?: string | null;
  operationId?: string | null;
}

/** `value` without any leading or trailing `ch`, with no regex to backtrack. */
function trimChar(value: string, ch: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === ch) start++;
  while (end > start && value[end - 1] === ch) end--;
  return value.slice(start, end);
}

function machinePrefix(apiName: string): string {
  return trimChar(apiName.toLowerCase().replace(/[^a-z0-9]+/g, '_'), '_');
}

function humanize(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.\s]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

function looksLikeMachineName(value: string): boolean {
  // gmail.users.messages.send (a Google method id) is one too.
  return !/\s/.test(value) && (/[_-]|[a-z][A-Z]/.test(value) || /^[\w$]+(?:\.[\w$]+)+$/.test(value));
}

/** The first sentence of a description, when it is short enough to be a name. */
function shortSentence(description: string | null | undefined): string | null {
  // Descriptions are often markdown (Google's: "in the `To`, `Cc` ... headers"); a name has none.
  const text = (description ?? '').replace(/`|\*\*/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const end = text.search(/[.!?](\s|$)/);
  let sentence = end >= 0 ? text.slice(0, end) : text;
  sentence = sentence.trim();
  return sentence && sentence.length <= 90 ? sentence : null;
}

export function readableToolName(tool: NamedTool): string {
  // The name tool generation chose for people, as the dashboard reads it first.
  const chosen = typeof tool.metadata?.displayName === 'string' ? tool.metadata.displayName.trim() : '';
  if (chosen) return chosen;
  // A tool made by hand (no API, no operation) carries the name its maker
  // gave it; its description is a sentence about what it does, and an
  // approval card titled with that sentence read as prose, not a tool.
  if (tool.apiId === null && tool.operationId === null) {
    return looksLikeMachineName(tool.name) ? humanize(tool.name) : tool.name;
  }
  // A summary is a name here, so a sentence's closing full stop goes.
  let summary = tool.operation?.name?.trim();
  while (summary && summary.endsWith('.')) summary = summary.slice(0, -1);
  if (summary && !looksLikeMachineName(summary) && !/^[A-Z]+ \//.test(summary) && !/^[\w-]+(\/[\w-]+)+$/.test(summary)) return summary;
  // No summary: the operation's id or method and path in words ("Get issue"),
  // before its description, whose first sentence is often generic text.
  if (tool.operation && (tool.operation.operationId || tool.operation.endpoint)) {
    const named = toolDisplayName({ name: tool.operation.name, operationId: tool.operation.operationId, method: tool.operation.method, endpoint: tool.operation.endpoint });
    if (named && !looksLikeMachineName(named)) return named;
  }
  // A spec without summaries (Google's, HubSpot's) still describes each
  // operation: "Lists the messages in the user's mailbox."
  const described = shortSentence(tool.operation?.description) ?? shortSentence(tool.description);
  if (described) return described;
  const apiName = tool.api?.name ?? tool.operation?.api?.name ?? '';
  const prefix = apiName ? machinePrefix(apiName) : '';
  let rest = tool.name;
  if (prefix && rest.toLowerCase().startsWith(`${prefix}_`) && rest.length > prefix.length + 1) rest = rest.slice(prefix.length + 1);
  return looksLikeMachineName(rest) ? humanize(rest) : rest;
}
