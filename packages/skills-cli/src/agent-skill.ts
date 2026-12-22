/**
 * An almyty agent as a skill (agentskills.io SKILL.md): installed into a
 * coding agent (Claude Code, OpenCode, Pi, ...), it tells that agent when to
 * ask the almyty agent and how -- `npx @almyty/chat <org>/<agent> -m`,
 * which answers one question on stdout and exits, signed in through the
 * shared ~/.almyty credentials. The almyty agent runs with its own tools,
 * memory and limits; nothing of it is copied into the skill.
 */

export interface AgentSkillInput {
  orgSlug: string;
  agentSlug: string;
  name: string;
  description?: string | null;
}

/** A name as a kebab slug: a-z0-9 and single dashes. */
export function slugify(value: string): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The skill's name and directory: `ask-<agent-slug>`, at most 64 characters as the spec allows. */
export function agentSkillName(agentSlug: string): string {
  return `ask-${slugify(agentSlug)}`.slice(0, 64).replace(/-+$/g, '');
}

/** One line, without control characters, capped. */
function oneLine(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = (value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A YAML double-quoted scalar. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** A word for a bash example: a ref is a-z0-9 / and -, so it never needs quoting. */
function safeRef(orgSlug: string, agentSlug: string): string {
  return `${slugify(orgSlug)}/${slugify(agentSlug)}`;
}

export function renderAgentSkill(input: AgentSkillInput): { name: string; fileName: string; content: string } {
  const name = agentSkillName(input.agentSlug);
  const ref = safeRef(input.orgSlug, input.agentSlug);
  const agentName = oneLine(input.name, 120) || ref;
  const about = oneLine(input.description ?? '', 600);
  const description = oneLine(
    `Ask the almyty agent "${agentName}" and use its answer.${about ? ` ${about}` : ''} ` +
      `Use when a question is in its area; it answers with its own tools and data.`,
    1024,
  );

  const lines = [
    '---',
    `name: ${name}`,
    `description: ${yamlString(description)}`,
    'metadata:',
    '  author: almyty',
    '  generated: "true"',
    `  agent: ${yamlString(ref)}`,
    '---',
    '',
    `# Ask ${agentName}`,
    '',
    about || `An almyty agent (${ref}).`,
    '',
    '## How to ask',
    '',
    'Run this and use what it prints as the answer. It answers one question and exits.',
    '',
    '```bash',
    `npx -y @almyty/chat ${ref} -m "<question>"`,
    '```',
    '',
    'For a long question, or one with quotes in it, pipe it in:',
    '',
    '```bash',
    `printf '%s' "<question>" | npx -y @almyty/chat ${ref} --stdin`,
    '```',
    '',
    'Add `--json` for one JSON object with the answer, its cost and the conversation id.',
    '',
    '## Notes',
    '',
    '- Each call starts a new conversation: put everything the agent needs to know in the question.',
    '- The agent works with its own tools and data in almyty. Do not try to call those systems yourself.',
    '- Signing in is one-time: `npx @almyty/auth login`. If the call says you are not signed in, ask the user to run it.',
    '',
  ];
  return { name, fileName: name, content: lines.join('\n') };
}
