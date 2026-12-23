/**
 * Device-local sync settings and bookkeeping. Kept tiny and free of imports
 * so main.ts can use it without pulling the sync engine into startup.
 */

export interface SyncConfig {
  /** owner/name */
  repo: string;
  /** Folder inside the repository holding the day files; '' for the root. */
  folder: string;
  /** Branch the day branches are squashed into. */
  base: string;
  token: string;
  /** Present when the token came from signing in with a GitHub App that issues expiring tokens. */
  refreshToken?: string;
  /** Epoch ms when `token` stops working, if it expires. */
  tokenExpiresAt?: number;
  /** GitHub login, for display. */
  user: string;
}

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const CONFIG_KEY = 'quicktodo.sync.config';
export const META_KEY = 'quicktodo.sync.meta';
export const DELETED_KEY = 'quicktodo.sync.deleted';

/** Day branches are named `todo/YYYY-MM-DD`. */
export const BRANCH_PREFIX = 'todo/';

function storage(): KeyValue | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadConfig(kv: KeyValue | null = storage()): SyncConfig | null {
  try {
    const c = JSON.parse(kv?.getItem(CONFIG_KEY) ?? 'null') as SyncConfig | null;
    return c && typeof c.repo === 'string' && typeof c.token === 'string' ? c : null;
  } catch {
    return null;
  }
}

export function saveConfig(config: SyncConfig | null, kv: KeyValue | null = storage()): void {
  try {
    if (config) kv?.setItem(CONFIG_KEY, JSON.stringify(config));
    else {
      kv?.removeItem(CONFIG_KEY);
      kv?.removeItem(META_KEY);
      kv?.removeItem(DELETED_KEY);
    }
  } catch {
    /* ignore */
  }
}

export function loadDeleted(kv: KeyValue | null = storage()): string[] {
  try {
    const list = JSON.parse(kv?.getItem(DELETED_KEY) ?? '[]') as unknown;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Remember that the user deleted `id`, so the next sync removes its line
 * from the repository. Without this a missing record is ambiguous: history
 * also drops records when it is cleared or trimmed, and those must stay.
 */
export function noteDeleted(id: string, kv: KeyValue | null = storage()): void {
  if (!kv?.getItem(CONFIG_KEY)) return;
  try {
    kv.setItem(DELETED_KEY, JSON.stringify([...new Set([...loadDeleted(kv), id])]));
  } catch {
    /* ignore */
  }
}

export function forgetDeleted(ids: string[], kv: KeyValue | null = storage()): void {
  if (!ids.length) return;
  const gone = new Set(ids);
  try {
    kv?.setItem(DELETED_KEY, JSON.stringify(loadDeleted(kv).filter((id) => !gone.has(id))));
  } catch {
    /* ignore */
  }
}
