import { createBackend } from './backend/index.js';
import type { LedgerBackend } from './backend/types.js';
import { AviseTools } from './tools.js';
import { ensureDbDir, resolvePaths, type ResolvedPaths } from './paths.js';
import { loadPolicy } from './policy.js';

export interface AviseContext {
  backend: LedgerBackend;
  tools: AviseTools;
  paths: ResolvedPaths;
}

export function createContext(opts: { db?: string } = {}): AviseContext {
  const paths = resolvePaths(opts);
  ensureDbDir(paths.dbPath);
  const backend = createBackend({ kind: 'local', dbPath: paths.dbPath });
  return { backend, tools: new AviseTools(backend, loadPolicy(paths.aviseDir)), paths };
}
