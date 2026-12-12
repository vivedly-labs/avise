import { LocalBackend } from './local.js';
import type { BackendConfig, LedgerBackend } from './types.js';

export { LocalBackend } from './local.js';
export type { BackendConfig, LedgerBackend } from './types.js';

/**
 * Builds the backend named by `config`.
 *
 * Only one kind remains. The `remote` kind was a relay reached over MCP, and
 * it went when MCP did; the switch is kept rather than collapsed into a direct
 * call so that adding a kind to `BackendConfig` makes the compiler point here
 * instead of failing at runtime.
 */
export function createBackend(config: BackendConfig): LedgerBackend {
  if (config.kind === 'local') return LocalBackend.open(config.dbPath);

  // Unreachable while that is the only kind, and kept for a config that
  // reached here from outside TypeScript -- a policy file, say.
  const kind = (config as { kind?: unknown }).kind;
  throw new Error(
    `avise: unknown ledger backend kind ${JSON.stringify(kind)}. ` +
      'Pass --db <path> for the local SQLite ledger.',
  );
}
