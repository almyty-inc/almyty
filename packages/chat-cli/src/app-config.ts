/**
 * What a terminal app built for a channel knows about itself.
 *
 * A Terminal app channel compiles this client with its configuration baked
 * in (backend agent-channels/app-build.processor.ts, terminalAppConfig): the
 * agent, the API of the deployment that built it, the channel, the public
 * chat address it reaches the agent on, and the channel's look. With that
 * present the client is that app: it talks to that one agent as a visitor,
 * with no almyty account, under the channel's visitor rules.
 *
 * The build sets `globalThis.__ALMYTY_APP__` before this client's first
 * line runs. ALMYTY_APP_CONFIG (the same JSON) does the same without a
 * compile, for trying an app's configuration from source.
 */

export interface AppBranding {
  appName: string;
  primaryColor?: string | null;
  greeting?: string | null;
  theme?: string | null;
  aiDisclosure?: string | null;
}

export interface AppConfig {
  v: 1;
  apiUrl: string;
  channelId: string;
  /** The public chat address (`/public/chat/<chatSlug>`) the agent answers visitors on. */
  chatSlug: string;
  agent: { id: string; name: string; ref?: string };
  branding: AppBranding;
  version?: string | null;
}

const SLUG = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const COLOR = /^#[0-9a-fA-F]{3,8}$/;

/** A baked configuration, checked; null when it is absent or not one this client can use. */
export function parseAppConfig(raw: unknown): AppConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, any>;
  if (c.v !== 1) return null;
  if (typeof c.apiUrl !== 'string' || !/^https?:\/\/[^\s]+$/.test(c.apiUrl)) return null;
  if (typeof c.chatSlug !== 'string' || !SLUG.test(c.chatSlug)) return null;
  if (typeof c.channelId !== 'string' || !c.channelId) return null;
  const agent = c.agent && typeof c.agent === 'object' ? c.agent : {};
  const branding = c.branding && typeof c.branding === 'object' ? c.branding : {};
  const name = typeof agent.name === 'string' && agent.name ? agent.name : 'Assistant';
  return {
    v: 1,
    apiUrl: c.apiUrl.replace(/\/+$/, ''),
    channelId: c.channelId,
    chatSlug: c.chatSlug,
    agent: { id: String(agent.id ?? ''), name, ...(typeof agent.ref === 'string' ? { ref: agent.ref } : {}) },
    branding: {
      appName: typeof branding.appName === 'string' && branding.appName.trim() ? branding.appName.trim() : name,
      primaryColor: typeof branding.primaryColor === 'string' && COLOR.test(branding.primaryColor) ? branding.primaryColor : null,
      greeting: typeof branding.greeting === 'string' ? branding.greeting : null,
      theme: typeof branding.theme === 'string' ? branding.theme : null,
      aiDisclosure: typeof branding.aiDisclosure === 'string' ? branding.aiDisclosure : null,
    },
    version: typeof c.version === 'string' ? c.version : null,
  };
}

/** The configuration this process was built with, or null for the plain `almyty chat` client. */
export function readAppConfig(
  scope: Record<string, any> = globalThis as Record<string, any>,
  env: Record<string, string | undefined> = process.env,
): AppConfig | null {
  const baked = scope.__ALMYTY_APP__;
  if (baked) return parseAppConfig(baked);
  if (env.ALMYTY_APP_CONFIG) {
    try {
      return parseAppConfig(JSON.parse(env.ALMYTY_APP_CONFIG));
    } catch {
      return null;
    }
  }
  return null;
}
