import React, { createContext, useContext, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import Spinner from 'ink-spinner';
import type { AgentInfo } from '@almyty/client';

import { linkSuffix, parseInline } from './markdown.js';
import { columns, estimateLines as estimateMessageLines, selectWindow, wrapAtWords } from './viewport.js';

// ── Types ───────────────────────────────────────────────────────

export interface Message {
  role: 'user' | 'agent' | 'error' | 'info' | 'tool' | 'coding';
  text: string;
}

// ── Simple markdown rendering ───────────────────────────────────

/**
 * The colour the transcript's accents use: headings, bullets, the reply
 * gutter, the spinner. A terminal app built for a channel provides its
 * branding colour; the plain CLI keeps its own.
 */
export const DEFAULT_ACCENT = '#8b5cf6';
export const AccentContext = createContext<string>(DEFAULT_ACCENT);

export function MarkdownText({ children }: { children: string; prefix?: string; prefixColor?: string }) {
  const accent = useContext(AccentContext);
  const lines = children.split('\n');
  const elements: React.ReactElement[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.trimStart().startsWith('```')) {
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        inCode = false;
        elements.push(
          <Box key={`code-${i}`} flexDirection="column" paddingLeft={1} paddingRight={1} marginTop={1} marginBottom={1}>
            {codeLines.map((cl, j) => (
              <Text key={j} color="white" backgroundColor="#333">{`  ${cl}  `}</Text>
            ))}
          </Box>
        );
      }
      continue;
    }

    if (inCode) { codeLines.push(line); continue; }

    // Headers
    const hm = line.match(/^(#{1,6})\s+(.*)/);
    if (hm) {
      elements.push(<Text key={i} bold color={accent}><InlineFormat text={hm[2]} /></Text>);
      continue;
    }

    // A rule: a line of three or more dashes, stars or underscores.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      elements.push(<Text key={i} dimColor>{'─'.repeat(24)}</Text>);
      continue;
    }

    // Quote
    const qm = line.match(/^\s*>\s?(.*)/);
    if (qm) {
      elements.push(<Text key={i}><Text dimColor>│ </Text><Text italic><InlineFormat text={qm[1]} /></Text></Text>);
      continue;
    }

    // Unordered list
    const ulm = line.match(/^(\s*)[*+-]\s+(.*)/);
    if (ulm) {
      elements.push(<Text key={i}>{ulm[1]}<Text color={accent}>•</Text> <InlineFormat text={ulm[2]} /></Text>);
      continue;
    }

    // Ordered list
    const olm = line.match(/^(\s*)(\d+)[.)]\s+(.*)/);
    if (olm) {
      elements.push(<Text key={i}>{olm[1]}<Text dimColor>{olm[2]}.</Text> <InlineFormat text={olm[3]} /></Text>);
      continue;
    }

    // Blank
    if (!line.trim()) {
      elements.push(<Text key={i}> </Text>);
      continue;
    }

    elements.push(<Text key={i}><InlineFormat text={line} /></Text>);
  }

  return <Box flexDirection="column">{elements}</Box>;
}

/** One line's inline markdown (markdown.ts), styled: bold, italic, code, strikethrough and links. */
export function InlineFormat({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((span, idx) => {
        if (span.code) {
          return <Text key={idx} backgroundColor="#333" color="white">{` ${span.text} `}</Text>;
        }
        const suffix = linkSuffix(span);
        return (
          <Text key={idx} bold={span.bold} italic={span.italic} strikethrough={span.strike} underline={!!span.href}>
            {span.text}
            {suffix && <Text dimColor>{suffix}</Text>}
          </Text>
        );
      })}
    </>
  );
}

/** Kept for callers of the old helper: the same spans, rendered without a wrapper. */
export function boldify(text: string): React.ReactElement {
  return <InlineFormat text={text} />;
}

// ── Message window (bounded to the terminal) ────────────────────

/**
 * Re-exported so callers do not have to know the arithmetic moved.
 * Takes a message rather than text, which is how it has always read.
 */
export function estimateLines(msg: Message, cols: number): number {
  return estimateMessageLines(msg.text, cols);
}

export function MessageWindow({ messages, loading, loadingLabel, maxRows, scrollOffset = 0, streaming }: {
  messages: Message[];
  loading: boolean;
  loadingLabel: string;
  maxRows: number;
  scrollOffset?: number;
  /** Assistant text arriving right now, drawn below the transcript. */
  streaming?: string;
}) {
  const cols = columns(process.stdout.columns);
  const streamRows = streaming ? estimateMessageLines(streaming, cols) : 0;
  const { startIdx, endIdx, hiddenBefore, hiddenAfter } = selectWindow(messages, {
    rows: maxRows,
    cols,
    // The spinner and the text still arriving both need room.
    reservedRows: (loading && scrollOffset === 0 ? 2 : 0) + streamRows,
    scrollOffset,
  });

  const visible = messages.slice(startIdx, endIdx);

  return (
    <Box flexDirection="column">
      {hiddenBefore > 0 && (
        <Box paddingLeft={2}>
          <Text dimColor>↑ {hiddenBefore} earlier · scroll to see more</Text>
        </Box>
      )}
      {visible.map((msg, i) => (
        <MessageView key={startIdx + i} msg={msg} />
      ))}
      {streaming && scrollOffset === 0 && <MessageView msg={{ role: 'agent', text: streaming }} />}
      {loading && scrollOffset === 0 && <LoadingIndicator label={loadingLabel} />}
      {hiddenAfter > 0 && (
        <Box paddingLeft={2}>
          <Text dimColor>↓ {hiddenAfter} newer · scroll to see more</Text>
        </Box>
      )}
    </Box>
  );
}

// ── Components ──────────────────────────────────────────────────

/**
 * The banner's description lines: up to two, broken at words, the second
 * ending in an ellipsis when there is more. The box's border and padding
 * take four columns.
 */
export function headerDescriptionLines(description: string | null | undefined, stdoutColumns?: number): string[] {
  if (!description?.trim()) return [];
  return wrapAtWords(description, columns(stdoutColumns) - 4, 2);
}

export function Header({ agent, conversationId }: { agent: AgentInfo; conversationId?: string | null }) {
  const convSuffix = conversationId ? `  ${conversationId.slice(0, 8)}` : '';
  return (
    <Box borderStyle="round" borderColor="#555" paddingX={1} flexDirection="column">
      <Text wrap="truncate">{`⚡ almyty · ${agent.name}  ${agent.mode || ''}${convSuffix}`}</Text>
      {headerDescriptionLines(agent.description, process.stdout.columns).map((line, i) => (
        <Text key={i} dimColor wrap="truncate">{line}</Text>
      ))}
    </Box>
  );
}

/** "1 tool", "3 tools". */
export function toolCount(n: number): string {
  return `${n} tool${n === 1 ? '' : 's'}`;
}

export function MessageView({ msg }: { msg: Message }) {
  const accent = useContext(AccentContext);
  switch (msg.role) {
    case 'user':
      return (
        <Box marginTop={1}>
          <Text>❯ {msg.text}</Text>
        </Box>
      );
    case 'agent':
      return (
        <Box marginTop={1} paddingLeft={2} flexDirection="column">
          <Text color={accent}>│</Text>
          <Box paddingLeft={2}><MarkdownText>{msg.text}</MarkdownText></Box>
        </Box>
      );
    case 'tool':
      return (
        <Box paddingLeft={2}>
          <Text dimColor>│ ▸ {msg.text}</Text>
        </Box>
      );
    case 'error':
      return (
        <Box marginTop={1} paddingLeft={2}>
          <Text color="red">│ {msg.text}</Text>
        </Box>
      );
    case 'info':
      return (
        <Box paddingLeft={2}>
          <Text dimColor>│ {msg.text}</Text>
        </Box>
      );
    case 'coding':
      // Coding-session output: distinct cyan gutter so streamed CLI output
      // reads apart from agent/chat messages.
      return (
        <Box paddingLeft={2} flexDirection="column">
          {msg.text.replace(/(?<!\n)\n+$/, '').split('\n').map((line, i) => (
            <Text key={i} wrap="truncate-end">
              <Text color="#22d3ee">▍ </Text>
              <Text dimColor>{line || ' '}</Text>
            </Text>
          ))}
        </Box>
      );
    default:
      return null;
  }
}

export function LoadingIndicator({ label }: { label: string }) {
  const accent = useContext(AccentContext);
  return (
    <Box marginTop={1} paddingLeft={2}>
      <Text color={accent}><Spinner type="dots" /></Text>
      <Text dimColor> {label}</Text>
    </Box>
  );
}

// ── Agent selector ──────────────────────────────────────────────

export function AgentSelector({ agents, onSelect }: { agents: AgentInfo[]; onSelect: (a: AgentInfo) => void }) {
  const [cursor, setCursor] = useState(0);

  useInput((input, key) => {
    if (key.upArrow) setCursor(c => (c - 1 + agents.length) % agents.length);
    if (key.downArrow) setCursor(c => (c + 1) % agents.length);
    if (key.return) onSelect(agents[cursor]);
  });

  return (
    <Box flexDirection="column" paddingTop={1}>
      <Text dimColor>  Select an agent:</Text>
      <Text> </Text>
      {agents.map((ag, i) => (
        <Box key={ag.id} paddingLeft={2}>
          <Text color={i === cursor ? '#8b5cf6' : undefined}>
            {i === cursor ? '❯' : ' '}{' '}
          </Text>
          <Text bold={i === cursor}>{ag.name}</Text>
          <Text dimColor> {ag.mode}</Text>
        </Box>
      ))}
      {agents[cursor]?.description && (
        <Box paddingLeft={4} paddingTop={1}>
          <Text dimColor>{agents[cursor].description}</Text>
        </Box>
      )}
    </Box>
  );
}

// ── Coding mode ─────────────────────────────────────────────────

/**
 * Visible mode banner while a coding session is active: input routes to the
 * session, /esc detaches, /code-stop kills it.
 */
export function CodingModeIndicator({ agent, runner }: { agent: string; runner: string }) {
  return (
    <Box paddingX={1}>
      <Text backgroundColor="#0891B2" color="black"> coding </Text>
      <Text color="#22d3ee"> {agent}@{runner}</Text>
      <Text dimColor>  input goes to the session · /esc detach · /code-stop stop</Text>
    </Box>
  );
}

// ── Generic choice selector (runner x CLI picks for /code) ──────

export interface Choice {
  key: string;
  label: string;
  hint?: string;
}

export function ChoiceSelector({ title, choices, onSelect }: {
  title: string;
  choices: Choice[];
  onSelect: (c: Choice) => void;
}) {
  const [cursor, setCursor] = useState(0);

  useInput((input, key) => {
    if (key.upArrow) setCursor(c => (c - 1 + choices.length) % choices.length);
    if (key.downArrow) setCursor(c => (c + 1) % choices.length);
    if (key.return) onSelect(choices[cursor]);
  });

  return (
    <Box flexDirection="column" paddingTop={1}>
      <Text dimColor>  {title}</Text>
      <Text> </Text>
      {choices.map((choice, i) => (
        <Box key={choice.key} paddingLeft={2}>
          <Text color={i === cursor ? '#8b5cf6' : undefined}>
            {i === cursor ? '❯' : ' '}{' '}
          </Text>
          <Text bold={i === cursor}>{choice.label}</Text>
          {choice.hint && <Text dimColor> {choice.hint}</Text>}
        </Box>
      ))}
    </Box>
  );
}
