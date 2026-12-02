import axios from 'axios';
import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { validateUrlAllowingPrivate } from '../../../common/security/url-validator';
import { callLlmProviderHttp, llmCallOptionsFor } from '../providers/safe-request';

jest.mock('axios', () => ({ __esModule: true, default: jest.fn() }));

/**
 * LLM_ALLOW_PRIVATE_URLS opens private addresses for any address a
 * customer typed in (your own server, a Privatemode proxy next to
 * almyty). It must never open the cloud metadata service: a key sent
 * there, or its answer read back, is the classic SSRF prize.
 */
describe('private URLs allowed, cloud metadata still refused', () => {
  const saved = process.env.LLM_ALLOW_PRIVATE_URLS;
  beforeEach(() => {
    process.env.LLM_ALLOW_PRIVATE_URLS = 'true';
    (axios as unknown as jest.Mock).mockClear();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.LLM_ALLOW_PRIVATE_URLS;
    else process.env.LLM_ALLOW_PRIVATE_URLS = saved;
  });

  const METADATA = [
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata/computeMetadata/v1/',
    'http://100.100.100.200/latest/meta-data/',
    'http://169.254.170.2/v2/credentials',
    'http://[::ffff:169.254.169.254]/',
    'http://metadata.azure.com/metadata/instance',
  ];

  it.each(METADATA)('validateUrlAllowingPrivate refuses %s', (url) => {
    expect(validateUrlAllowingPrivate(url)).toMatchObject({ valid: false, error: expect.stringMatching(/metadata/) });
  });

  it('still allows the private addresses it exists for', () => {
    for (const url of ['http://10.0.0.5:8080/v1', 'http://privatemode-proxy:8080/v1', 'http://localhost:11434', 'http://192.168.1.20/v1']) {
      expect(validateUrlAllowingPrivate(url).valid).toBe(true);
    }
  });

  it.each(METADATA)('a Privatemode provider pointed at %s never makes the call', async (apiUrl) => {
    const provider = Object.assign(new LlmProvider(), { type: LlmProviderType.PRIVATEMODE, configuration: { apiUrl } });
    expect(llmCallOptionsFor(provider).allowPrivateUrls).toBe(true);
    await expect(callLlmProviderHttp({ url: `${apiUrl}chat/completions`, method: 'POST' }, llmCallOptionsFor(provider))).rejects.toThrow(
      /metadata/,
    );
    expect(axios).not.toHaveBeenCalled();
  });

  it('an organization-approved host is not a way to the metadata service either', async () => {
    await expect(
      callLlmProviderHttp({ url: 'http://169.254.169.254/latest/meta-data/', method: 'GET' }, { egressApprovedHost: '169.254.169.254' }),
    ).rejects.toThrow(/metadata/);
  });
});
