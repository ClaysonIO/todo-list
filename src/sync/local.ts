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
  /** The repository can be read by anyone. */
  isPublic?: boolean;
}

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const CONFIG_KEY = 'quicktodo.sync.config';
export const META_KEY = 'quicktodo.sync.meta';
export const DELETED_KEY = 'quicktodo.sync.deleted';
export const TOUCHED_KEY = 'quicktodo.sync.touched';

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
    // Disconnecting forgets the token only. What was last synced, and what changed
    // since, is kept so that reconnecting to the same repository carries on
    // where it left off instead of treating the repository as newer.
    else kv?.removeItem(CONFIG_KEY);
  } catch {
    /* ignore */
  }
}

/** True once sync has been set up on this device, connected right now or not. */
function tracking(kv: KeyValue | null): kv is KeyValue {
  return !!kv && (kv.getItem(CONFIG_KEY) !== null || kv.getItem(META_KEY) !== null);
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
  if (!tracking(kv)) return;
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

/**
 * Records the user changed here since they were last pushed: id -> a number
 * that grows with every change. A sync treats only these as edits made on
 * this device. Everything else that differs (a timer that ran out, a
 * scheduled task that was added) is derived, and gives way to a real edit
 * made elsewhere.
 */
export function loadTouched(kv: KeyValue | null = storage()): Map<string, number> {
  try {
    const o = JSON.parse(kv?.getItem(TOUCHED_KEY) ?? '{}') as Record<string, number>;
    return new Map(Object.entries(o).filter(([, n]) => typeof n === 'number'));
  } catch {
    return new Map();
  }
}

export function noteTouched(ids: string[], kv: KeyValue | null = storage()): void {
  if (!ids.length || !tracking(kv)) return;
  try {
    const touched = loadTouched(kv);
    let next = Math.max(0, ...touched.values()) + 1;
    for (const id of ids) touched.set(id, next++);
    kv.setItem(TOUCHED_KEY, JSON.stringify(Object.fromEntries(touched)));
  } catch {
    /* ignore */
  }
}

/** Forget the changes in `pushed`, unless a record was changed again since that snapshot was taken. */
export function forgetTouched(pushed: Map<string, number>, kv: KeyValue | null = storage()): void {
  if (!pushed.size) return;
  try {
    const touched = loadTouched(kv);
    for (const [id, n] of pushed) if (touched.get(id) === n) touched.delete(id);
    kv?.setItem(TOUCHED_KEY, JSON.stringify(Object.fromEntries(touched)));
  } catch {
    /* ignore */
  }
}

export function forgetAll(kv: KeyValue | null = storage()): void {
  try {
    kv?.removeItem(DELETED_KEY);
    kv?.removeItem(TOUCHED_KEY);
  } catch {
    /* ignore */
  }
}
