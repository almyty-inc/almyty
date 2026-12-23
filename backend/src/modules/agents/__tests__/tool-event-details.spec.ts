import { TOOL_RESULT_PREVIEW_BYTES, cutToBytes, maskArguments, maskSecretText, resultDetails, resultText, startedDetails } from '../tool-event-details';

/**
 * `tool.started` carried only the tool's name and `tool.result` no result,
 * so ACP, the chat CLI and Try it could not show which command ran or what
 * it printed. They now carry the arguments and a bounded preview of the
 * result, both masked: secrets, then personal data.
 */

const identity = async (values: any[]) => values;
// Made-up secrets, built at run time so secret scanners do not read them as real ones.
const fake = (...parts: string[]) => parts.join('');
const GH = fake('ghp', '_', 'abcdefghijklmnopqrstuvwxyz0123');
const GH_SHORT = fake('ghp', '_', '0123456789abcdefghij0123');
const SK = fake('sk', '-live-123');
const SK_LONG = fake('sk', '-', 'abcdefghijklmnopqrstuv');
const JWT = ['eyJhbGciOi', 'eyJzdWIiOi', 'c2lnbmF0dXJl'].join('.');

describe('tool.started details', () => {
  it('carries the arguments, with secrets masked and internal fields dropped', async () => {
    const out = await startedDetails(
      {
        command: `git push https://x-access-token:${GH}@github.com/o/r.git && curl -H "Authorization: ${fake("Bear", "er")} ${SK}" x`,
        cwd: 'repo',
        env: { GITHUB_TOKEN: fake('ghp', '_realtoken'), LANG: 'C' },
        apiKey: 'k-123',
        _approvalId: 'appr-1',
      },
      identity,
    );
    const args = out.arguments as any;
    expect(args.cwd).toBe('repo');
    expect(args.apiKey).toBe('********');
    expect(args.env.GITHUB_TOKEN).toBe('********');
    expect(args.env.LANG).toBe('C');
    expect(args._approvalId).toBeUndefined();
    expect(args.command).not.toContain(GH);
    expect(args.command).not.toContain(SK);
    expect(args.command).toContain('git push');
  });

  it("hides personal data under the organization's filter and the built-in detector", async () => {
    const orgFilter = jest.fn(async (values: any[]) => JSON.parse(JSON.stringify(values).replace(/Northwind/g, '[ORG]')));
    const out = (await startedDetails({ to: 'ava@example.com', note: 'Northwind order' }, orgFilter)).arguments as any;
    expect(orgFilter).toHaveBeenCalled();
    expect(out.note).toBe('[ORG] order');
    expect(out.to).not.toContain('ava@example.com');
  });

  it('hides the arguments altogether when the filter fails', async () => {
    const out = await startedDetails({ command: 'ls' }, async () => {
      throw new Error('plugin down');
    });
    expect(out.arguments).toBe('[hidden]');
  });
});

describe('tool.result details', () => {
  it('carries a command result as its output, with status', async () => {
    const out = await resultDetails({ result: { stdout: 'M src/cart.ts\n', stderr: 'warning: x', exitCode: 0 } }, identity);
    expect(out).toEqual({ status: 'ok', result: 'M src/cart.ts\n\n[stderr]\nwarning: x\n[exit code 0]', truncated: false, resultBytes: expect.any(Number) });
  });

  it('bounds the preview and says it was cut', async () => {
    const big = 'x'.repeat(TOOL_RESULT_PREVIEW_BYTES * 3);
    const out = await resultDetails({ result: big }, identity);
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(out.result!, 'utf8')).toBeLessThanOrEqual(TOOL_RESULT_PREVIEW_BYTES);
    expect(out.resultBytes).toBe(TOOL_RESULT_PREVIEW_BYTES * 3);
  });

  it('masks secrets in the result and the error', async () => {
    const out = await resultDetails({ result: { token: 'abc', body: `export API_KEY=${SK_LONG}` }, error: `auth failed: ${fake("Bear", "er")} ${JWT}` }, identity);
    expect(out.status).toBe('error');
    expect(out.result).not.toContain(SK_LONG);
    expect(out.error).not.toContain(JWT);
  });

  it('says a call is waiting (a machine starting, an approval) and carries no result', async () => {
    expect(await resultDetails({ waiting: true }, identity)).toEqual({ status: 'waiting' });
  });

  it('hides personal data in the preview', async () => {
    const out = await resultDetails({ result: 'customer: ava@example.com' }, identity);
    expect(out.result).not.toContain('ava@example.com');
  });
});

describe('helpers', () => {
  it('cuts on a character boundary', () => {
    const cut = cutToBytes('ééé', 3);
    expect(cut).toEqual({ text: 'é', truncated: true, bytes: 6 });
  });
  it('reads results as text', () => {
    expect(resultText(null)).toBe('');
    expect(resultText('plain')).toBe('plain');
    expect(resultText({ a: 1 })).toBe('{"a":1}');
    expect(resultText({ data: { stdout: 'out', exitCode: 1 } })).toBe('out\n[exit code 1]');
  });
  it('masks well-known tokens in text', () => {
    expect(maskSecretText(`password=hunter2 ${GH_SHORT}`)).toBe('password=[redacted] [redacted]');
    expect(maskArguments({ headers: { 'X-Api-Key': 'k' } })).toEqual({ headers: { 'X-Api-Key': '********' } });
  });
});

describe('maskSecretText: env lines', () => {
  it('masks a value whose variable is named like a secret, and keeps the rest', () => {
    const out = maskSecretText('HOME=/home/me\nGITHUB_TOKEN=abc123\nAWS_SECRET_ACCESS_KEY=wJalr\n  export DB_PASSWORD="hunter2"\nSESSION_ID=s1\nPATH=/usr/bin\nEMPTY_KEY=');
    expect(out).toBe('HOME=/home/me\nGITHUB_TOKEN=[redacted]\nAWS_SECRET_ACCESS_KEY=[redacted]\n  export DB_PASSWORD=[redacted]\nSESSION_ID=[redacted]\nPATH=/usr/bin\nEMPTY_KEY=');
  });

describe('maskSecretText: source code', () => {
  it('leaves code whose secret-named keys hold calls, property accesses, templates and identifiers', () => {
    const source = [
      "const body = { email: String(input.email ?? ''), password: String(input.password ?? '') };",
      'const token = process.env.API_TOKEN;',
      "const secret = config.get('secret');",
      'const headers = { authorization: `Bearer ${token}` };',
      'if (password === confirm) return { token: await sign(body), apiKey: input.apiKey };',
      'return fetch(url, { headers, password: pwd, token });',
      'interface Login { password: string; token?: string }',
      "def connect(password=None, token=os.environ['TOKEN']):",
    ].join('\n');
    expect(maskSecretText(source)).toBe(source);
  });

  it('leaves obvious placeholders in test fixtures', () => {
    const fixture = "const user = { email: 'ada@example.com', password: 'test-password' };\nawait login({ password: 'changeme', token: 'fake-token' });";
    expect(maskSecretText(fixture)).toBe(fixture);
  });

  it('still masks real values: quoted literals, compact pairs, token shapes inside code', () => {
    expect(maskSecretText("const db = { password: 'hunter2x' };")).toBe("const db = { password: '[redacted]' };");
    expect(maskSecretText('{"token": "q8Zr2Lx0Pw"}')).toBe('{"token": "[redacted]"}');
    expect(maskSecretText('GET /login?password=hunter&user=a')).toBe('GET /login?password=[redacted]&user=a');
    expect(maskSecretText(`const auth = '${GH_SHORT}';`)).not.toContain('ghp_');
  });
});
});