import { readFileSync } from 'fs';
import { join } from 'path';

import { closestToolNames, toolNotFoundMessage } from '../closest-tool-names';

/**
 * Staging 2026-12-22: the model called `github_repos_repos_get_content`, a
 * guessed name, and got "Tool ... not found" with nothing to go on. The
 * error now names the closest real tools, so it recovers in one step.
 */
const TOOLS = ['github_repos_get_content', 'github_repos_list_commits', 'github_issues_list_for_repo', 'slack_chat_post_message', 'open_meteo_get_v1_forecast'];

describe('closestToolNames', () => {
  it('finds the real tool behind a guessed name first', () => {
    expect(closestToolNames('github_repos_repos_get_content', TOOLS)[0]).toBe('github_repos_get_content');
    expect(closestToolNames('githubReposGetContent', TOOLS)[0]).toBe('github_repos_get_content');
    expect(closestToolNames('open_meteo_forecast', TOOLS)[0]).toBe('open_meteo_get_v1_forecast');
  });

  it('offers at most three, and nothing for a name like none of them', () => {
    expect(closestToolNames('github_repos', TOOLS).length).toBeLessThanOrEqual(3);
    expect(closestToolNames('billing_refund', TOOLS)).toEqual([]);
    expect(closestToolNames('', TOOLS)).toEqual([]);
  });
});

describe('toolNotFoundMessage', () => {
  it('says which real tools are closest', () => {
    expect(toolNotFoundMessage('github_repos_repos_get_content', TOOLS)).toMatch(/^Tool 'github_repos_repos_get_content' not found\. Did you mean 'github_repos_get_content'/);
  });

  it('reads as before when nothing is close', () => {
    expect(toolNotFoundMessage('billing_refund', TOOLS)).toBe("Tool 'billing_refund' not found");
    expect(toolNotFoundMessage('billing_refund', TOOLS, 'Use search_tools to find it.')).toBe("Tool 'billing_refund' not found. Use search_tools to find it.");
  });

  it('is what a run answers a call to a tool it does not have, direct and through get_tool', () => {
    const src = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    expect(src).toContain("toolCall.error = toolNotFoundMessage(callName, tools.map((t) => t.name.replace(/[^a-zA-Z0-9_-]/g, '_')));");
    expect(src).toContain("if (!tool) return { error: toolNotFoundMessage(toolName, tools.map(nameOf), 'Use search_tools to find it.') };");
  });
});
