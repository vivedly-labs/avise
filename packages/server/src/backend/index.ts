import { LocalBackend } from './local.js';
import { RemoteBackend } from './remote.js';
import type { BackendConfig, LedgerBackend } from './types.js';

export { LocalBackend } from './local.js';
export {
  RelayError,
  RelayMethodUnavailableError,
  RelayUnreachableError,
  RemoteBackend,
  withoutTrailingSlashes,
  type RemoteBackendOptions,
} from './remote.js';
export {
  RELAY_RPC_PREFIX,
  WIRE_METHODS,
  wireMethod,
  type ActsAsRule,
  type Exposure,
  type RelayRequest,
  type RelayResponse,
  type WireMethod,
} from './wire.js';
export type { BackendConfig, LedgerBackend } from './types.js';

/**
 * Builds the backend named by `config`.
 *
 * `local` is the SQLite ledger that `--db <path>` selects; `remote` is a relay
 * that `--relay <url> --token <tok>` selects. The switch is exhaustive, so
 * adding a kind to `BackendConfig` makes the compiler point here rather than
 * failing at runtime.
 */
export function createBackend(config: BackendConfig): LedgerBackend {
  if (config.kind === 'local') return LocalBackend.open(config.dbPath);
  if (config.kind === 'remote') return new RemoteBackend({ url: config.url, token: config.token });

  // Unreachable while those are the only kinds, and kept for a config that
  // reached here from outside TypeScript — a policy file, say.
  const kind = (config as { kind?: unknown }).kind;
  throw new Error(
    `avise: unknown ledger backend kind ${JSON.stringify(kind)}. ` +
      'Pass --db <path> for the local SQLite ledger, or --relay <url> --token <tok> for a relay.',
  );
}
