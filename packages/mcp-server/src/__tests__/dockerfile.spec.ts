import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The Docker MCP Catalog builds this image and lists its tools without a
// token, which needs ALMYTY_START_WITHOUT_TOKEN (first shipped in 1.5.18).
const dockerfile = readFileSync(join(__dirname, '..', '..', 'Dockerfile'), 'utf8');

function pinned(): number[] {
  const m = dockerfile.match(/^ARG MCP_SERVER_VERSION=(\d+)\.(\d+)\.(\d+)$/m);
  expect(m).not.toBeNull();
  return m!.slice(1).map(Number);
}

describe('Dockerfile', () => {
  it('pins a release that can start without a token', () => {
    const [maj, min, patch] = pinned();
    const atLeast = maj > 1 || (maj === 1 && (min > 5 || (min === 5 && patch >= 18)));
    expect(atLeast).toBe(true);
  });

  it('starts without a token', () => {
    expect(dockerfile).toMatch(/^ENV ALMYTY_START_WITHOUT_TOKEN=1$/m);
  });
});
