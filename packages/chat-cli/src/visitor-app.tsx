/**
 * A terminal app built for a channel: the agent under the channel's name,
 * for a visitor with no almyty account.
 *
 * Smaller than `almyty chat` on purpose. There is one agent and no
 * organization behind the person typing, so there is no agent picker, no
 * runners and no coding sessions: a branded header, the conversation, and
 * an email code first when the channel asks for one. The transport is the
 * public chat API (visitor.ts).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import TextInput from 'ink-text-input';

import type { AppConfig } from './app-config.js';
import { AccentContext, DEFAULT_ACCENT, MessageWindow, type Message } from './components.js';
import { EXIT } from './exit-codes.js';
import { readStdin } from './headless.js';
import { plainInline } from './markdown.js';
import { usableRows } from './viewport.js';
import {
  VisitorClient,
  VisitorError,
  askAsVisitor,
  fileSessionStore,
  sessionPath,
  type VisitorBranding,
  type VisitorMe,
} from './visitor.js';
import type { ChatArgs } from './args.js';

/** Rows the header, prompt and hint line take. */
const CHROME_ROWS = 8;

/** Sign-in modes a terminal can do. */
const TERMINAL_AUTH = new Set(['public_link', 'email_otp']);

/** The look the app shows: the live branding over what the build baked in. */
export function appLook(config: AppConfig, live: VisitorBranding | null): {
  name: string;
  accent: string;
  greeting: string | null;
  disclosure: string | null;
} {
  const color = live?.primaryColor || config.branding.primaryColor;
  return {
    name: live?.appName || config.branding.appName || config.agent.name,
    accent: color && /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : DEFAULT_ACCENT,
    greeting: (live?.greeting ?? config.branding.greeting) || null,
    disclosure: (live?.aiDisclosure ?? config.branding.aiDisclosure) || null,
  };
}

/** What to tell someone the channel refused, in a sentence. */
export function visitorErrorText(err: unknown): string {
  if (err instanceof VisitorError) {
    if (err.status === 429 && err.retryAfterSeconds) return `${err.message} (try again in ${err.retryAfterSeconds}s)`;
    return err.message;
  }
  const message = (err as Error)?.message ?? String(err);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network/i.test(message)) {
    return 'Cannot reach the service. Check your internet connection and try again.';
  }
  return message;
}

type Phase = 'email' | 'code' | 'chat';

export function VisitorApp({ config, client, look, me }: {
  config: AppConfig;
  client: VisitorClient;
  look: ReturnType<typeof appLook>;
  me: VisitorMe;
}) {
  const { exit } = useApp();
  const needsSignIn = me.authMode === 'email_otp' && !me.authenticated;
  const [phase, setPhase] = useState<Phase>(needsSignIn ? 'email' : 'chat');
  const [email, setEmail] = useState('');
  const [messages, setMessages] = useState<Message[]>(() => {
    const intro: Message[] = [];
    if (needsSignIn) intro.push({ role: 'info', text: 'Enter your email address. We will send you a code to sign in.' });
    else if (look.greeting) intro.push({ role: 'agent', text: look.greeting });
    return intro;
  });
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [label, setLabel] = useState('Thinking');
  const [streaming, setStreaming] = useState('');
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [rows, setRows] = useState(process.stdout.rows);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const onResize = () => setRows(process.stdout.rows);
    process.stdout.on('resize', onResize);
    return () => { process.stdout.off('resize', onResize); };
  }, []);

  const add = useCallback((msg: Message) => setMessages((m) => [...m, msg]), []);

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
        return;
      }
      if (input) { setInput(''); return; }
      exit();
      return;
    }
    if (key.ctrl && ch === 'd') exit();
  });

  const submit = useCallback(async (raw: string) => {
    const text = raw.trim();
    setInput('');
    if (!text || loading) return;

    if (phase === 'email') {
      setLoading(true);
      setLabel('Sending a code');
      try {
        await client.startEmail(text);
        setEmail(text);
        setPhase('code');
        add({ role: 'info', text: `We sent a code to ${text}. Enter it here.` });
      } catch (err) {
        add({ role: 'error', text: visitorErrorText(err) });
      } finally {
        setLoading(false);
      }
      return;
    }

    if (phase === 'code') {
      setLoading(true);
      setLabel('Checking the code');
      try {
        await client.verifyEmail(email, text);
        setPhase('chat');
        add({ role: 'info', text: `Signed in as ${email}.` });
        if (look.greeting) add({ role: 'agent', text: look.greeting });
      } catch (err) {
        add({ role: 'error', text: visitorErrorText(err) });
      } finally {
        setLoading(false);
      }
      return;
    }

    if (text.startsWith('/')) {
      const command = text.slice(1).toLowerCase();
      if (command === 'quit' || command === 'exit' || command === 'q') { exit(); return; }
      if (command === 'new') {
        setConversationId(null);
        setMessages(look.greeting ? [{ role: 'agent', text: look.greeting }] : []);
        add({ role: 'info', text: 'Started a new conversation.' });
        return;
      }
      if (command === 'help' || command === '?') {
        add({ role: 'info', text: '/new starts a new conversation · /quit leaves · Ctrl-C stops waiting for an answer' });
        return;
      }
      add({ role: 'error', text: `Unknown command ${text}. Type /help.` });
      return;
    }

    add({ role: 'user', text });
    setLoading(true);
    setLabel('Thinking');
    setStreaming('');
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const turn = await askAsVisitor(client, text, {
        conversationId,
        signal: ac.signal,
        hooks: { partial: setStreaming, label: setLabel },
      });
      if (turn.conversationId) setConversationId(turn.conversationId);
      if (turn.text) add({ role: 'agent', text: turn.text });
      if (turn.status === 'failed') add({ role: 'error', text: turn.error ?? 'The agent could not answer that.' });
      if (turn.status === 'cancelled') add({ role: 'info', text: 'Stopped waiting. The answer may still appear in this conversation later.' });
    } catch (err) {
      add({ role: 'error', text: visitorErrorText(err) });
    } finally {
      abortRef.current = null;
      setStreaming('');
      setLoading(false);
    }
  }, [phase, email, loading, conversationId, client, look.greeting, add, exit]);

  const prompt = phase === 'email' ? 'email' : phase === 'code' ? 'code' : '❯';

  return (
    <AccentContext.Provider value={look.accent}>
      <Box flexDirection="column">
        <Box borderStyle="round" borderColor={look.accent} paddingX={1} flexDirection="column">
          <Text bold color={look.accent} wrap="truncate">{look.name}</Text>
          {look.disclosure && <Text dimColor wrap="truncate">{plainInline(look.disclosure)}</Text>}
        </Box>
        <MessageWindow
          messages={messages}
          loading={loading}
          loadingLabel={label}
          maxRows={usableRows(rows, CHROME_ROWS)}
          streaming={streaming}
        />
        <Box marginTop={1}>
          <Text color={look.accent}>{prompt} </Text>
          {!loading && (
            <TextInput
              value={input}
              onChange={setInput}
              onSubmit={submit}
              placeholder={phase === 'chat' ? `Message ${look.name}` : ''}
            />
          )}
        </Box>
        <Text dimColor>{phase === 'chat' ? '/new new conversation · /quit leave · Ctrl-C stop' : 'Ctrl-C leave'}</Text>
      </Box>
    </AccentContext.Provider>
  );
}

/** `--help` for a built app: its own name, and only what it does. */
export function appHelpText(config: AppConfig, name: string): string {
  return `${name}${config.version ? ` ${config.version}` : ''}

Chat with ${name} in your terminal.

Usage:
  <this program> [options]

Options:
  -m, --message <text>   Ask one question, print the answer, exit.
      --stdin            Read the question from stdin.
      --json             Print the answer as one JSON object.
      --no-color         Never colour the output.
  -h, --help             Show this.
  -v, --version          Print the version.

In the chat: /new starts a new conversation, /quit leaves.
`;
}

/**
 * Run as the app the build baked in. Exits the process when done.
 */
export async function runApp(config: AppConfig, args: ChatArgs): Promise<void> {
  if (args.version) {
    console.log(config.version || '0.0.0');
    return;
  }

  const storePath = sessionPath(config.channelId);
  const client = new VisitorClient(config, fileSessionStore(storePath));

  let live: VisitorBranding | null = null;
  try {
    live = await client.branding();
  } catch (err) {
    if (args.help) {
      console.log(appHelpText(config, appLook(config, null).name));
      return;
    }
    console.error(visitorErrorText(err));
    process.exit(err instanceof VisitorError && err.status === 404 ? EXIT.NOT_FOUND : EXIT.ERROR);
  }
  const look = appLook(config, live);
  if (args.help) {
    console.log(appHelpText(config, look.name));
    return;
  }

  let me: VisitorMe;
  try {
    me = await client.me();
  } catch (err) {
    console.error(visitorErrorText(err));
    process.exit(EXIT.ERROR);
  }
  if (!TERMINAL_AUTH.has(me.authMode) || !me.available) {
    console.error(`${look.name} asks people to sign in a way this terminal app cannot. Use its web chat instead.`);
    process.exit(EXIT.AUTH);
  }

  const headless =
    args.message !== undefined || args.json || args.stdin || process.stdin.isTTY !== true || process.stdout.isTTY !== true;

  if (headless) {
    if (me.authMode === 'email_otp' && !me.authenticated) {
      console.error(`${look.name} asks for an email code first. Run it in a terminal once to sign in.`);
      process.exit(EXIT.AUTH);
    }
    const message = args.message ?? (await readStdin(process.stdin as unknown as AsyncIterable<Buffer>));
    if (!message.trim()) {
      console.error('Nothing to ask. Pass --message "<question>", or pipe it in.');
      process.exit(EXIT.USAGE);
    }
    try {
      const turn = await askAsVisitor(client, message.trim(), { conversationId: args.resume });
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ status: turn.status, output: turn.text, conversationId: turn.conversationId, runId: turn.runId ?? null, ...(turn.error ? { error: turn.error } : {}) })}\n`);
      } else {
        if (turn.text) process.stdout.write(`${turn.text}\n`);
        if (turn.error) process.stderr.write(`${turn.error}\n`);
      }
      process.exit(turn.status === 'completed' ? EXIT.OK : EXIT.FAILED);
    } catch (err) {
      console.error(visitorErrorText(err));
      process.exit(EXIT.ERROR);
    }
  }

  if (args.color === false) process.env.FORCE_COLOR = '0';
  const { waitUntilExit } = render(<VisitorApp config={config} client={client} look={look} me={me} />, { exitOnCtrlC: false });
  await waitUntilExit();
}
