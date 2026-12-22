/**
 * Requests from this server to the ACP client: the client's own methods
 * (`fs/read_text_file`, `terminal/create`, `session/request_permission`,
 * ...). Each gets an id; the client's response comes back through the
 * stdio loop (dispatch.ts hands it to handleResponse) and settles it.
 */

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

/** A request the client answered with an error. */
export class ClientRequestError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Send = (msg: { jsonrpc: '2.0'; id: string; method: string; params: Record<string, unknown> }) => void;

/** How long a request to the client may go unanswered, by default: 30 minutes (a person may be deciding). */
export const CLIENT_REQUEST_TIMEOUT_MS = 30 * 60_000;

export class ClientRpc {
  private next = 1;
  private readonly pending = new Map<string, { method: string; resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private send: Send) {}

  setSend(send: Send): void {
    this.send = send;
  }

  /** Send a request; resolves with its result, rejects with its error, a timeout, or the signal. */
  request<T = any>(method: string, params: Record<string, unknown>, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const id = `almyty-${this.next++}`;
    const timeoutMs = options.timeoutMs ?? CLIENT_REQUEST_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      if (options.signal?.aborted) return reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
      const done = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        done();
        reject(new ClientRequestError(method, -32001, `The editor did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        done();
        reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        method,
        resolve: (v) => {
          done();
          resolve(v);
        },
        reject: (e) => {
          done();
          reject(e);
        },
        timer,
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** A response from the client. False when it answers nothing this server asked. */
  handleResponse(msg: { id: string | number; result?: unknown; error?: RpcError }): boolean {
    const entry = this.pending.get(String(msg.id));
    if (!entry) return false;
    if (msg.error) entry.reject(new ClientRequestError(entry.method, msg.error.code, msg.error.message, msg.error.data));
    else entry.resolve(msg.result ?? null);
    return true;
  }

  /** Fail every request still waiting (the client went away). */
  rejectAll(reason: string): void {
    for (const entry of [...this.pending.values()]) entry.reject(new Error(reason));
  }
}
