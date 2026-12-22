import { runnerDataInputs, runnerExecutableInputs, runnerWorkspacePathInputs } from '../runner/runner-capabilities';
import { matchDelimited } from '../../common/security/linear-text';
import { isGroupedArguments } from './executors/argument-shape';
import { operationHeaderParams } from './operation-header-params';

/**
 * The inputs of a tool that pattern checks for command and SQL injection
 * and for path traversal skip: `command` on a runner's or hosted
 * environment's `shell.exec`, the command the tool exists to run, and
 * `input`, the text written to its standard input, which no shell reads.
 *
 * The input sanitizer and the security-scanner plugin keep scanning every
 * other input. A command that chains with `&&`, pipes into `wc`, quotes a
 * string or reads `../README.md` is what a shell tool is for; a file
 * written through stdin may hold backticks and `$(...)` as text. Flagging
 * those refused real commands an agent sent. What guards these tools is
 * the runner's sandbox, its binary and deny policies, and ask-first
 * approvals.
 *
 * Declared on the capability definition (runner-capabilities.ts), not
 * matched by tool name, so a tool row published before the declaration
 * existed is covered too.
 */
export function executableInputs(tool: { runnerConfig?: { method?: string | null; [key: string]: unknown } | null }): string[] {
  if (!tool.runnerConfig) return [];
  const method = tool.runnerConfig.method;
  return [...runnerExecutableInputs(method), ...runnerDataInputs(method)];
}

/**
 * The inputs of a tool that are a path relative to its workspace root
 * (`cwd` on `shell.exec`). The path-traversal pattern skips them; the tool
 * executor refuses one that resolves outside the root (escapesWorkspace).
 */
export function workspacePathInputs(tool: { runnerConfig?: { method?: string | null; [key: string]: unknown } | null }): string[] {
  return tool.runnerConfig ? runnerWorkspacePathInputs(tool.runnerConfig.method) : [];
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** What httpBodyInputs reads of a tool: the dispatch fields, in the executor's order. */
export interface HttpBodyTool {
  runnerConfig?: unknown;
  memoryConfig?: unknown;
  configuration?: { mcp?: unknown; [key: string]: unknown } | null;
  llmConfig?: { providerId?: unknown; promptTemplate?: unknown; [key: string]: unknown } | null;
  sdkConfig?: unknown;
  code?: string | null;
  httpConfig?: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    queryParams?: Record<string, string>;
    bodyTemplate?: string;
  } | null;
  graphqlConfig?: unknown;
  soapConfig?: unknown;
  grpcConfig?: unknown;
  operation?: {
    method?: string;
    endpoint?: string;
    parameters?: { path?: Record<string, any>; query?: Record<string, any>; header?: Record<string, any>; body?: any } | null;
    api?: { type?: string } | null;
  } | null;
}

/**
 * `{name}` placeholders in a template string, read both ways the HTTP
 * executor reads them: `{\w+}` (httpConfig paths, templates) and
 * matchDelimited (an operation's endpoint), so none is missed.
 */
function placeholders(template: string | null | undefined): string[] {
  if (!template) return [];
  const names = new Set<string>(Array.from(template.matchAll(/\{(\w+)\}/g), (m) => m[1]));
  for (const p of matchDelimited(template, '{', '}')) names.add(p.slice(1, -1));
  return [...names];
}

/**
 * The top-level inputs of an HTTP or API tool call that are sent as the
 * request body (JSON, form or multipart): the text of a GitHub comment,
 * an issue description, a Slack message. Such a value goes to the API as
 * data; no shell on our side or the runner's ever reads it, so the
 * command-injection patterns skip it. A Markdown comment with `cat x` in
 * backticks was refused as command injection.
 *
 * Every other check still runs on these inputs (SQL, XSS, XXE, SSRF,
 * template, path traversal), and every check still runs on the inputs
 * that build the URL: a path parameter, a query parameter, a header.
 *
 * Follows the executor's dispatch (tool-executor.service.ts) and its
 * split of arguments into path/query/header/body (tool-http.executor.ts),
 * so an input counts as body only where that executor puts it there. Any
 * other kind of tool (runner, MCP, script, GraphQL, SOAP, gRPC) gets none.
 */
export function httpBodyInputs(tool: HttpBodyTool, parameters: Record<string, any> | null | undefined): string[] {
  if (!parameters || typeof parameters !== 'object') return [];
  if (
    tool.runnerConfig ||
    tool.memoryConfig ||
    tool.configuration?.mcp ||
    (tool.llmConfig?.providerId && tool.llmConfig?.promptTemplate) ||
    tool.sdkConfig ||
    tool.code
  ) {
    return [];
  }

  if (tool.httpConfig) {
    const cfg = tool.httpConfig;
    if (!WRITE_METHODS.has(String(cfg.method ?? '').toUpperCase())) return [];
    const inUrlOrHeaders = new Set<string>([
      ...placeholders(cfg.path),
      ...Object.values(cfg.queryParams ?? {}).flatMap((v) => placeholders(String(v))),
      ...Object.values(cfg.headers ?? {}).flatMap((v) => placeholders(String(v))),
    ]);
    const inBody = cfg.bodyTemplate ? new Set(placeholders(cfg.bodyTemplate)) : null;
    return Object.keys(parameters).filter((key) => !inUrlOrHeaders.has(key) && (inBody ? inBody.has(key) : true));
  }

  if (tool.graphqlConfig || tool.soapConfig || tool.grpcConfig) return [];

  const operation = tool.operation;
  if (!operation || operation.api?.type !== 'openapi') return [];
  if (!WRITE_METHODS.has(String(operation.method ?? '').toUpperCase())) return [];

  if (isGroupedArguments(parameters, operation)) {
    return parameters.body !== undefined && parameters.body !== null ? ['body'] : [];
  }
  if (!operation.parameters?.body) return [];
  const notBody = new Set<string>([
    ...placeholders(operation.endpoint),
    ...operationHeaderParams(operation).map(([name]) => name),
    ...Object.keys(operation.parameters?.query ?? {}),
  ]);
  return Object.keys(parameters).filter((key) => !notBody.has(key));
}
