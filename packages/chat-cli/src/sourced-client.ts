/**
 * The API client, saying on every request that it is almyty chat.
 *
 * A run started from here was recorded with no source, so its run page
 * could not say where it came from. The server takes
 * `x-almyty-source: chat_cli` on the agent endpoint (`/:org/:agent/...`)
 * and records it on the run; the run page then reads "Started from:
 * almyty chat". The User-Agent names the CLI and its version.
 */
import { AlmytyClient, type StreamEventHandler } from '@almyty/client';

import { VERSION } from './version.js';

export const RUN_SOURCE_HEADER = 'x-almyty-source';
export const RUN_SOURCE = 'chat_cli';

/** The headers every request from the CLI carries, merged under the caller's own. */
export function sourceHeaders(init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      [RUN_SOURCE_HEADER]: RUN_SOURCE,
      'User-Agent': `almyty-chat/${VERSION}`,
      ...((init.headers as Record<string, string>) || {}),
    },
  };
}

export class SourcedClient extends AlmytyClient {
  override request(path: string, init: RequestInit = {}): Promise<any> {
    return super.request(path, sourceHeaders(init));
  }

  override streamSSE(path: string, handler: StreamEventHandler, signal?: AbortSignal, init: RequestInit = {}): Promise<void> {
    return super.streamSSE(path, handler, signal, sourceHeaders(init));
  }
}
