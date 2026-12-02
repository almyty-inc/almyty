/**
 * Thin re-export from the shared @almyty/client credential resolver.
 * Keeps `./auth.js` imports working across the mcp-server codebase.
 */

export {
  resolveCredentials,
  resolveCredentialsOrExit,
  loadCredentials,
  CREDENTIALS_FILE,
} from '@almyty/client';
export type { StoredCredentials } from '@almyty/client';

/** ALMYTY_START_WITHOUT_TOKEN=1 (or true/yes): start without a credential, for catalogs that read the tool list. */
export function startWithoutToken(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(String(env.ALMYTY_START_WITHOUT_TOKEN ?? '').trim());
}
