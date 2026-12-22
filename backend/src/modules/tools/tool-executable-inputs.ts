import { runnerDataInputs, runnerExecutableInputs, runnerWorkspacePathInputs } from '../runner/runner-capabilities';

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
