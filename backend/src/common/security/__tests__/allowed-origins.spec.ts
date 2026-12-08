import { dashboardAllowedOrigins } from '../allowed-origins';

const LOCAL = ['http://localhost:3002', 'http://127.0.0.1:3002'];

function lookup(env: Record<string, string | undefined>) {
  return (name: string) => env[name];
}

describe('dashboardAllowedOrigins', () => {
  it('splits CORS_ALLOWED_ORIGINS on commas, trimming and dropping empty entries', () => {
    const origins = dashboardAllowedOrigins(
      lookup({ CORS_ALLOWED_ORIGINS: ' https://a.example , ,https://b.example ' }),
      'production',
    );
    expect([...origins]).toEqual(['https://a.example', 'https://b.example']);
  });

  it('adds FRONTEND_URL and ADMIN_URL when set', () => {
    const origins = dashboardAllowedOrigins(
      lookup({ FRONTEND_URL: 'https://app.example', ADMIN_URL: 'https://admin.example' }),
      'production',
    );
    expect([...origins].sort()).toEqual(['https://admin.example', 'https://app.example']);
  });

  it('adds nothing for unset variables', () => {
    expect(dashboardAllowedOrigins(lookup({}), 'production').size).toBe(0);
    expect(dashboardAllowedOrigins(() => null, 'production').size).toBe(0);
  });

  it('adds the local dev server outside production', () => {
    for (const env of ['development', 'test', 'staging', undefined]) {
      const origins = dashboardAllowedOrigins(lookup({ FRONTEND_URL: 'https://app.example' }), env);
      expect([...origins].sort()).toEqual(['http://127.0.0.1:3002', 'http://localhost:3002', 'https://app.example']);
    }
  });

  it('has no localhost origin in production', () => {
    const origins = dashboardAllowedOrigins(
      lookup({ CORS_ALLOWED_ORIGINS: 'https://a.example', FRONTEND_URL: 'https://app.example' }),
      'production',
    );
    for (const o of LOCAL) expect(origins.has(o)).toBe(false);
    expect([...origins].sort()).toEqual(['https://a.example', 'https://app.example']);
  });
});
