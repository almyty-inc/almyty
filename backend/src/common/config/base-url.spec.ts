import { ConfigService } from '@nestjs/config';

import { getBaseUrl, getFrontendUrl } from './base-url';

function config(env: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) => env[key] ?? defaultValue,
  } as unknown as ConfigService;
}

describe('getBaseUrl', () => {
  it('reads BASE_URL', () => {
    expect(getBaseUrl(config({ BASE_URL: 'https://api.example', NODE_ENV: 'production' }))).toBe('https://api.example');
  });

  it('falls back to API_BASE_URL', () => {
    expect(getBaseUrl(config({ API_BASE_URL: 'https://api2.example', NODE_ENV: 'production' }))).toBe(
      'https://api2.example',
    );
  });

  it('prefers BASE_URL over API_BASE_URL', () => {
    expect(getBaseUrl(config({ BASE_URL: 'https://a.example', API_BASE_URL: 'https://b.example' }))).toBe(
      'https://a.example',
    );
  });

  it('strips one trailing slash', () => {
    expect(getBaseUrl(config({ BASE_URL: 'https://api.example/' }))).toBe('https://api.example');
    expect(getBaseUrl(config({ BASE_URL: 'https://api.example//' }))).toBe('https://api.example/');
  });

  it('defaults to localhost in development and test', () => {
    expect(getBaseUrl(config({ NODE_ENV: 'development' }))).toBe('http://localhost:3000');
    expect(getBaseUrl(config({ NODE_ENV: 'test' }))).toBe('http://localhost:3000');
    // NODE_ENV unset counts as development.
    expect(getBaseUrl(config({}))).toBe('http://localhost:3000');
  });

  it('throws in any other environment, naming the missing variable', () => {
    for (const env of ['production', 'staging']) {
      expect(() => getBaseUrl(config({ NODE_ENV: env }))).toThrow(/BASE_URL environment variable is required/);
    }
  });
});

describe('getFrontendUrl', () => {
  it('reads FRONTEND_URL', () => {
    expect(getFrontendUrl(config({ FRONTEND_URL: 'https://app.example', NODE_ENV: 'production' }))).toBe(
      'https://app.example',
    );
  });

  it('strips one trailing slash', () => {
    expect(getFrontendUrl(config({ FRONTEND_URL: 'https://app.example/' }))).toBe('https://app.example');
    expect(getFrontendUrl(config({ FRONTEND_URL: 'https://app.example//' }))).toBe('https://app.example/');
  });

  it('defaults to localhost in development and test', () => {
    expect(getFrontendUrl(config({ NODE_ENV: 'development' }))).toBe('http://localhost:3002');
    expect(getFrontendUrl(config({ NODE_ENV: 'test' }))).toBe('http://localhost:3002');
    expect(getFrontendUrl(config({}))).toBe('http://localhost:3002');
  });

  it('throws in any other environment, naming the missing variable', () => {
    for (const env of ['production', 'staging']) {
      expect(() => getFrontendUrl(config({ NODE_ENV: env }))).toThrow(/FRONTEND_URL environment variable is required/);
    }
  });
});
