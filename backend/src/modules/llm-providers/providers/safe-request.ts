import { BadRequestException } from '@nestjs/common';
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import {
  validateUrl,
  validateUrlAllowingPrivate,
  ollamaPrivateUrlsAllowed,
  customLlmPrivateUrlsAllowed,
} from '../../../common/security/url-validator';
import { agentsExempting, ssrfSafeHttpAgent, ssrfSafeHttpsAgent } from '../../../common/security/ssrf-safe-agent';
import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';

/**
 * Single entry point for every outbound HTTP call to an LLM
 * provider. Every `callOpenAI` / `callAnthropic` / `callGoogle` /
 * `callCohere` / `callHuggingFace` / `callCustomProvider` path, plus
 * the model-discovery helpers in `llm-providers.service`, routes
 * through this helper instead of calling `axios` directly.
 *
 * Why it exists: provider URLs come from `provider.getApiUrl()`,
 * which is user-supplied at provider-save time. Without a gate, a
 * user could create a "Custom" or "OpenAI-compat" provider with
 * apiUrl set to:
 *
 *   http://169.254.169.254/...      (AWS metadata service)
 *   http://localhost:6379/...       (internal Redis)
 *   http://127.0.0.1:4000/_admin    (loopback service)
 *   http://[::1]/...                (IPv6 loopback)
 *   file:///etc/passwd              (non-http schemes)
 *
 * …and every chat completion / model refresh would fire the
 * request at that internal endpoint with the provider's real
 * Authorization header attached — leaking the API key plus
 * whatever the internal service responds with.
 *
 * This helper validates the outgoing URL, enforces content-size
 * caps, and disables redirects so a public endpoint can't 302
 * past the validator into an internal host.
 *
 * The function wrapper (rather than `axios.create()`) is
 * deliberate: the backend test setup replaces `axios` with a
 * simple mock object that doesn't implement `.create()`, so an
 * instance-based gate would break every spec. Routing through the
 * global `axios` function keeps the single-mock-point contract.
 */
const LLM_HTTP_DEFAULTS: AxiosRequestConfig = {
  // 20 MB is generous for streaming chat completions + tool calls
  // but caps a malicious or runaway response body.
  maxContentLength: 20 * 1024 * 1024,
  maxBodyLength: 20 * 1024 * 1024,
  // Never follow redirects across the SSRF gate. A provider that
  // legitimately 302s must be configured with its final URL.
  maxRedirects: 0,
  // DNS-pinning agents: re-validate the resolved IP so a provider name
  // that rebinds to an internal/metadata address is refused at connect.
  httpAgent: ssrfSafeHttpAgent,
  httpsAgent: ssrfSafeHttpsAgent,
};

export interface LlmCallOptions {
  /**
   * Relax the private/loopback/link-local range bans for this single
   * call. ONLY ever set through llmCallOptionsFor() — i.e. for OLLAMA
   * providers when the self-hosting escape hatch
   * OLLAMA_ALLOW_PRIVATE_URLS=true is active. Even then the URL must
   * still be a credential-free http(s) URL, redirects stay disabled,
   * and the response-size caps still apply.
   */
  allowPrivateUrls?: boolean;
  /**
   * The one private host this organization allowlisted for this provider,
   * stamped on the row by the save-time gate. Lets the pinning lookup
   * make an exception for that name and nothing else, so allowlisting a
   * NAME works rather than only an address.
   */
  egressApprovedHost?: string;
}

/**
 * Per-provider SSRF posture for an outbound LLM call. Every provider
 * type gets the full validateUrl() gate; Ollama providers additionally
 * honor OLLAMA_ALLOW_PRIVATE_URLS=true (self-hosted deployments running
 * Ollama on localhost / a private network). LLM_ALLOW_PRIVATE_URLS=true
 * does the same for any address the customer typed in: your own server
 * (custom), or a vendor's base replaced by one they run next to almyty,
 * such as the Privatemode proxy. Hosted deployments leave both unset, so
 * tenant-supplied private URLs stay blocked. Neither ever opens the cloud
 * metadata service (validateUrlAllowingPrivate and agentsExempting refuse
 * it by name and by resolved address). Prefer the organization's egress
 * allowlist, which opens one host rather than every private address.
 */
export function llmCallOptionsFor(provider: LlmProvider): LlmCallOptions {
  const typedAddress = provider.type === LlmProviderType.CUSTOM || !!provider.configuration?.apiUrl;
  return {
    allowPrivateUrls:
      (provider.type === LlmProviderType.OLLAMA && ollamaPrivateUrlsAllowed()) ||
      (provider.type !== LlmProviderType.OLLAMA && typedAddress && customLlmPrivateUrlsAllowed()),
    egressApprovedHost: provider.configuration?.egressApprovedHost,
  };
}

/** Resolve baseURL+url the way axios does and run the SSRF gate. */
function assertLlmUrlAllowed(config: AxiosRequestConfig, opts?: LlmCallOptions): string {
  if (!config.url) {
    throw new BadRequestException('The provider URL is missing');
  }

  let target: string;
  try {
    target = new URL(config.url, config.baseURL || undefined).toString();
  } catch {
    throw new BadRequestException(`Invalid provider URL: ${config.url}`);
  }

  // An allowlisted host passes the string gate too: the organization has
  // said this one is theirs, and refusing it here would make the stamp
  // meaningless. The relaxed validator still refuses non-HTTP schemes and
  // credentials in the URL, so this is one range, not an open door.
  let approvedHere = false;
  if (opts?.egressApprovedHost) {
    try {
      approvedHere = new URL(target).hostname.toLowerCase() === opts.egressApprovedHost.toLowerCase();
    } catch {
      approvedHere = false;
    }
  }

  const validation = opts?.allowPrivateUrls || approvedHere
    ? validateUrlAllowingPrivate(target)
    : validateUrl(target);
  if (!validation.valid) {
    throw new BadRequestException(
      `Refused to reach the provider URL: ${validation.error}`,
    );
  }
  return target;
}

/**
 * The transport half of the gate, for the URL `assertLlmUrlAllowed` passed.
 *
 * The DNS-pinning agents refuse connections that resolve to private
 * addresses, so when private URLs are explicitly allowed (the Ollama /
 * custom-provider escape hatches) localhost:11434 would pass the string
 * check and then be refused at connect time. The relaxation is scoped to
 * the one host this request is for -- `agentsExempting(host)` -- rather
 * than dropping pinning altogether, so it cannot reach any other name.
 * Redirects stay refused either way.
 */
function transportFor(target: string, opts?: LlmCallOptions): AxiosRequestConfig {
  if (opts?.allowPrivateUrls) {
    return { ...LLM_HTTP_DEFAULTS, ...agentsExempting(new URL(target).hostname) };
  }
  // One allowlisted host gets an exception; every other name resolved
  // through these agents is pinned as strictly as before.
  if (opts?.egressApprovedHost) {
    return { ...LLM_HTTP_DEFAULTS, ...agentsExempting(opts.egressApprovedHost) };
  }
  return LLM_HTTP_DEFAULTS;
}

/**
 * Merge a call's config over the defaults without letting it switch the
 * gate off: a caller-supplied `maxRedirects` or agent would silently undo
 * the redirect refusal or the DNS pin.
 */
function gatedConfig(config: AxiosRequestConfig, opts?: LlmCallOptions): AxiosRequestConfig {
  const transport = transportFor(assertLlmUrlAllowed(config, opts), opts);
  return {
    ...transport,
    ...config,
    maxRedirects: transport.maxRedirects,
    httpAgent: transport.httpAgent,
    httpsAgent: transport.httpsAgent,
  };
}

export async function callLlmProviderHttp<T = any>(
  config: AxiosRequestConfig,
  opts?: LlmCallOptions,
): Promise<AxiosResponse<T>> {
  return axios(gatedConfig(config, opts));
}

/**
 * Streaming variant of callLlmProviderHttp. Same SSRF validation
 * and redirect policy, but returns the raw response with
 * `responseType: 'stream'` so the caller can consume SSE chunks
 * incrementally. The caller is responsible for parsing the SSE
 * format and closing the stream.
 */
export async function callLlmProviderHttpStream<T = any>(
  config: AxiosRequestConfig,
  opts?: LlmCallOptions,
): Promise<AxiosResponse<T>> {
  try {
    return await axios({
      ...gatedConfig(config, opts),
      responseType: 'stream',
    });
  } catch (error: any) {
    await readStreamedErrorBody(error);
    throw error;
  }
}

/** The most of a refused stream's body that is read: a vendor's error is a few hundred bytes. */
const ERROR_BODY_LIMIT = 64 * 1024;
const ERROR_BODY_WAIT_MS = 5_000;

/**
 * A refused streaming call carries its body as a stream, so every reader of
 * `error.response.data` (the logs, `extractUpstreamErrorMessage`, the
 * provider's lastError, the run's error) saw a stream object and the vendor's
 * reason was lost: a Mistral 400 read only "Request failed with status code
 * 400". Read the body, parse it when it is JSON, put it back on the error,
 * and add the vendor's message to the error's own.
 */
export async function readStreamedErrorBody(error: any): Promise<void> {
  const response = error?.response;
  const data = response?.data;
  if (!data || typeof data.on !== 'function') return;
  const text = await new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(() => {
      data.destroy?.();
      done();
    }, ERROR_BODY_WAIT_MS);
    data.on('data', (chunk: Buffer | string) => {
      if (size >= ERROR_BODY_LIMIT) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      chunks.push(buf.subarray(0, ERROR_BODY_LIMIT - size));
      size += buf.length;
    });
    data.on('end', done);
    data.on('error', done);
  });
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : text;
  } catch {
    // Not JSON: the text is the body.
  }
  response.data = parsed;
  const reason = vendorReason(parsed);
  if (reason && typeof error.message === 'string' && !error.message.includes(reason)) {
    error.message = `${error.message}: ${reason}`;
  }
}

/** The vendor's own words in an error body: `{ error: { message } }`, `{ message }`, `{ error: '...' }` or plain text. */
function vendorReason(body: unknown): string | null {
  const b = body as any;
  const candidate = [b?.error?.message, b?.message, typeof b?.error === 'string' ? b.error : undefined, typeof b === 'string' ? b : undefined]
    .find((c) => typeof c === 'string' && c.trim().length > 0);
  // A key a vendor echoes back never reaches a log or a run's error.
  return candidate ? String(candidate).replace(/(sk-[a-zA-Z0-9_-]{20,}|ey[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._-]+)/g, '[REDACTED]').trim().slice(0, 500) : null;
}
