import { lastFiredBetween, parseCron } from './cron';
import type { ExpiredItem, ExpiryReason, Item, Planned, Schedule, State, Theme } from './types';

export const DEFAULT_TTL_HOURS = 24; // how long an item lasts unless changed in settings
export const MIN_TTL_HOURS = 1;
export const MAX_TTL_HOURS = 999;
const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_TTL_MS = DEFAULT_TTL_HOURS * HOUR_MS;
export const NIGHTLY_HOUR = 1; // checked items are cleared at 01:00 local time
export const MAX_EXPIRED = 2000; // history cap so localStorage never balloons
export const STORAGE_KEY = 'quicktodo.v1';
export const THEME_KEY = 'quicktodo.theme';

export const ID_LENGTH = 6;
const ID_SPACE = 36 ** ID_LENGTH;

/** Ids held outside state (records GitHub sync knows about) that a new id must also avoid. */
let idGuard: (id: string) => boolean = () => false;
export function setIdGuard(taken: (id: string) => boolean): void {
  idGuard = taken;
}

function randomId(): string {
  let n: number;
  if (typeof crypto !== 'undefined' && 'getRandomValues' in crypto) {
    const [a, b] = crypto.getRandomValues(new Uint32Array(2));
    n = (a! * 0x100000 + (b! >>> 12)) % ID_SPACE;
  } else {
    n = Math.floor(Math.random() * ID_SPACE);
  }
  return n.toString(36).padStart(ID_LENGTH, '0');
}

/**
 * A new id: six characters of 0-9a-z, short enough to read in the markdown
 * lines GitHub sync writes. Six random characters alone would start to
 * repeat over a lifetime of tasks (about 2.2 billion values), so an id is
 * redrawn if `state` or sync already holds it.
 */
export function uid(state?: State): string {
  for (;;) {
    const id = randomId();
    if (idGuard(id)) continue;
    if (state && [state.items, state.expired, state.planned, state.schedules].some((list) => list.some((x) => x.id === id))) continue;
    return id;
  }
}

export function emptyState(): State {
  return { items: [], expired: [], schedules: [], planned: [], theme: 'system', ttlHours: DEFAULT_TTL_HOURS };
}

/** Parse persisted JSON defensively; a corrupt blob must never block startup. */
export function deserialize(raw: string | null): State {
  const state = emptyState();
  if (!raw) return state;
  try {
    const parsed = JSON.parse(raw) as Partial<State>;
    if (Array.isArray(parsed.items)) {
      state.items = parsed.items.filter(isItem);
    }
    if (Array.isArray(parsed.expired)) state.expired = parsed.expired.filter(isExpired);
    if (Array.isArray(parsed.schedules)) state.schedules = parsed.schedules.filter(isSchedule);
    if (Array.isArray(parsed.planned)) state.planned = parsed.planned.filter(isPlanned);
    if (parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system') state.theme = parsed.theme;
    // Absent on data saved before the lifetime was configurable: those get the default.
    if (isTtlHours(parsed.ttlHours)) state.ttlHours = parsed.ttlHours;
  } catch {
    /* ignore */
  }
  return state;
}

function isTtlHours(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= MIN_TTL_HOURS && x <= MAX_TTL_HOURS;
}
function isItem(x: unknown): x is Item {
  const o = x as Item;
  return !!o && typeof o.id === 'string' && typeof o.text === 'string' && typeof o.expiresAt === 'number';
}
function isExpired(x: unknown): x is ExpiredItem {
  const o = x as ExpiredItem;
  return !!o && typeof o.id === 'string' && typeof o.text === 'string' && typeof o.expiredAt === 'number';
}
function isPlanned(x: unknown): x is Planned {
  const o = x as Planned;
  return !!o && typeof o.id === 'string' && typeof o.text === 'string' && typeof o.at === 'number';
}
function isSchedule(x: unknown): x is Schedule {
  const o = x as Schedule;
  return !!o && typeof o.id === 'string' && typeof o.text === 'string' && typeof o.cron === 'string';
}

export function serialize(state: State): string {
  return JSON.stringify(state);
}

export function load(): State {
  try {
    return deserialize(localStorage.getItem(STORAGE_KEY));
  } catch {
    return emptyState();
  }
}

export function save(state: State): void {
  try {
    localStorage.setItem(STORAGE_KEY, serialize(state));
    // Theme is also mirrored to its own key so the pre-paint inline script
    // in index.html can read it without parsing the whole state.
    localStorage.setItem(THEME_KEY, state.theme);
  } catch {
    /* quota or private mode: keep running in memory */
  }
}

// ---------------------------------------------------------------------------
// Item operations (pure: mutate the passed state, caller persists)
// ---------------------------------------------------------------------------

export function addItem(state: State, text: string, now: number): Item | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const item: Item = {
    id: uid(state),
    text: trimmed,
    createdAt: now,
    expiresAt: now + ttlMs(state),
    done: false,
    doneAt: null,
  };
  // New items go at the top of the active list.
  state.items.unshift(item);
  return item;
}

export function editItem(state: State, id: string, text: string): boolean {
  const item = state.items.find((i) => i.id === id);
  const trimmed = text.trim();
  if (!item || !trimmed || item.text === trimmed) return false;
  item.text = trimmed;
  return true;
}

export function deleteItem(state: State, id: string): boolean {
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx < 0) return false;
  state.items.splice(idx, 1);
  return true;
}

export function toggleItem(state: State, id: string, now: number): boolean {
  const item = state.items.find((i) => i.id === id);
  if (!item) return false;
  item.done = !item.done;
  item.doneAt = item.done ? now : null;
  return true;
}

/** Restart the timer from now with the configured lifetime. */
export function renewItem(state: State, id: string, now: number): boolean {
  const item = state.items.find((i) => i.id === id);
  if (!item) return false;
  item.expiresAt = now + ttlMs(state);
  return true;
}

/** Set the timer to run out `hours` from now (fractions allowed). False if the item is gone or hours is not positive. */
export function setItemHoursLeft(state: State, id: string, hours: number, now: number): boolean {
  const item = state.items.find((i) => i.id === id);
  if (!item || !Number.isFinite(hours) || hours <= 0) return false;
  item.expiresAt = now + Math.round(hours * HOUR_MS);
  return true;
}

/**
 * Move `id` so that it sits immediately before `beforeId` (or at the end of
 * its section when beforeId is null). Items only move within their own
 * section (active or done) so a checked item can never float above an
 * unchecked one.
 */
export function moveItem(state: State, id: string, beforeId: string | null): boolean {
  const from = state.items.findIndex((i) => i.id === id);
  if (from < 0) return false;
  const moving = state.items[from]!;
  const section = state.items.filter((i) => i.done === moving.done && i.id !== id);
  let insertAt = section.length;
  if (beforeId) {
    const target = section.findIndex((i) => i.id === beforeId);
    if (target < 0) return false;
    insertAt = target;
  }
  section.splice(insertAt, 0, moving);
  const other = state.items.filter((i) => i.done !== moving.done);
  // Keep active items ahead of done items in storage as well as display.
  state.items = moving.done ? [...other, ...section] : [...section, ...other];
  return true;
}

/** Display order: active items in stored order, then checked items. */
export function visibleItems(state: State): Item[] {
  const active = state.items.filter((i) => !i.done);
  const done = state.items.filter((i) => i.done);
  return [...active, ...done];
}

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

/** Most recent 01:00 local time at or before `now`. */
export function lastNightlyBoundary(now: number): number {
  const d = new Date(now);
  d.setHours(NIGHTLY_HOUR, 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

function expire(state: State, item: Item, at: number, reason: ExpiryReason): void {
  state.expired.push({
    id: item.id,
    text: item.text,
    createdAt: item.createdAt,
    expiredAt: at,
    expiresAt: item.expiresAt,
    done: item.done,
    doneAt: item.doneAt,
    reason,
  });
}

/**
 * Id of the item a schedule adds for the run at `fired`: a hash of the two,
 * so every device derives the same id for the same run.
 */
export function scheduledItemId(scheduleId: string, fired: number): string {
  let h = 0x811c9dc5;
  for (const c of `${scheduleId}@${Math.floor(fired / 60_000)}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return (h % ID_SPACE).toString(36).padStart(ID_LENGTH, '0');
}

/** First 01:00 local time strictly after `ts`. */
export function nextNightlyBoundary(ts: number): number {
  const d = new Date(ts);
  d.setHours(NIGHTLY_HOUR, 0, 0, 0);
  if (d.getTime() <= ts) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export interface SweepResult {
  expired: number;
  scheduled: number;
  planned: number;
}

/**
 * Apply everything time-based:
 *  1. items whose timer ran out are moved to history (checked or not);
 *  2. checked items are moved to history at the 01:00 boundary;
 *  3. enabled schedules that fired since their last check add a new item;
 *  4. one-off planned tasks whose day has arrived join the list.
 * Safe to call as often as you like. Returns counts so the caller knows
 * whether to persist and re-render.
 */
export function sweep(state: State, now: number): SweepResult {
  const result: SweepResult = { expired: 0, scheduled: 0, planned: 0 };
  const boundary = lastNightlyBoundary(now);
  const keep: Item[] = [];
  for (const item of state.items) {
    if (item.expiresAt <= now) {
      expire(state, item, item.expiresAt, 'timer');
      result.expired++;
    } else if (item.done && item.doneAt !== null && item.doneAt < boundary) {
      expire(state, item, boundary, 'nightly');
      result.expired++;
    } else {
      keep.push(item);
    }
  }
  if (result.expired) {
    state.items = keep;
    if (state.expired.length > MAX_EXPIRED) {
      state.expired.sort((a, b) => a.expiredAt - b.expiredAt);
      state.expired.splice(0, state.expired.length - MAX_EXPIRED);
    }
  }

  for (const schedule of state.schedules) {
    if (!schedule.enabled) {
      schedule.checkedAt = now;
      continue;
    }
    let spec;
    try {
      spec = parseCron(schedule.cron);
    } catch {
      continue;
    }
    // If the app was closed across several occurrences we add one item, not
    // one per missed run: a daily "water the plants" should not pile up.
    // The item gets a full timer from the moment it appears.
    const fired = lastFiredBetween(spec, schedule.checkedAt, now);
    if (fired !== null) {
      state.items.unshift({
        // Derived from the run, so two synced devices firing the same run add one item, not two.
        id: scheduledItemId(schedule.id, fired),
        text: schedule.text,
        createdAt: fired,
        expiresAt: now + ttlMs(state),
        done: false,
        doneAt: null,
      });
      result.scheduled++;
      schedule.lastFiredAt = fired;
    }
    schedule.checkedAt = now;
  }

  if (state.planned.some((p) => p.at <= now)) {
    const due = state.planned.filter((p) => p.at <= now).sort((a, b) => a.at - b.at);
    state.planned = state.planned.filter((p) => p.at > now);
    for (const p of due) {
      state.items.unshift({
        id: p.id,
        text: p.text,
        createdAt: p.at,
        expiresAt: now + ttlMs(state),
        done: false,
        doneAt: null,
      });
      result.planned++;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Planned one-off tasks
// ---------------------------------------------------------------------------

/** Plan `text` for the local calendar day containing `day`; it joins the list at that day's midnight. */
export function addPlanned(state: State, text: string, day: number, now: number): Planned | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const d = new Date(day);
  d.setHours(0, 0, 0, 0);
  const planned: Planned = { id: uid(state), text: trimmed, at: d.getTime(), createdAt: now };
  state.planned.push(planned);
  return planned;
}

export function deletePlanned(state: State, id: string): boolean {
  const idx = state.planned.findIndex((p) => p.id === id);
  if (idx < 0) return false;
  state.planned.splice(idx, 1);
  return true;
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export function addSchedule(state: State, text: string, cron: string, now: number): Schedule {
  parseCron(cron); // throws on invalid input
  const schedule: Schedule = {
    id: uid(state),
    text: text.trim(),
    cron: cron.trim(),
    enabled: true,
    createdAt: now,
    checkedAt: now,
    lastFiredAt: null,
  };
  state.schedules.push(schedule);
  return schedule;
}

export function updateSchedule(state: State, id: string, patch: Partial<Pick<Schedule, 'text' | 'cron' | 'enabled'>>): boolean {
  const s = state.schedules.find((x) => x.id === id);
  if (!s) return false;
  if (patch.cron !== undefined) {
    parseCron(patch.cron);
    s.cron = patch.cron.trim();
  }
  if (patch.text !== undefined) s.text = patch.text.trim();
  if (patch.enabled !== undefined) s.enabled = patch.enabled;
  return true;
}

/**
 * Rename and/or reschedule a recurring task. Items it already added are
 * independent copies, so only future runs change. A new cron starts its
 * clock from `now` so it never backfills runs from before the edit; sweep
 * first so anything already due under the old schedule is delivered.
 * Throws on an invalid cron or blank text.
 */
export function editSchedule(state: State, id: string, text: string, cron: string, now: number): boolean {
  const s = state.schedules.find((x) => x.id === id);
  if (!s) return false;
  const trimmedText = text.trim();
  const trimmedCron = cron.trim();
  if (!trimmedText) throw new Error('Enter the task text.');
  parseCron(trimmedCron); // throws on invalid input
  if (s.text === trimmedText && s.cron === trimmedCron) return false;
  if (s.cron !== trimmedCron) s.checkedAt = now;
  s.text = trimmedText;
  s.cron = trimmedCron;
  return true;
}

export function deleteSchedule(state: State, id: string): boolean {
  const idx = state.schedules.findIndex((x) => x.id === id);
  if (idx < 0) return false;
  state.schedules.splice(idx, 1);
  return true;
}

/** The configured item lifetime in ms. */
export function ttlMs(state: State): number {
  return state.ttlHours * HOUR_MS;
}

/**
 * Change how long new and renewed items last. Timers already running keep
 * their current expiry. False if `hours` is not a whole number in range.
 */
export function setTtlHours(state: State, hours: number): boolean {
  if (!isTtlHours(hours)) return false;
  state.ttlHours = hours;
  return true;
}

export function setTheme(state: State, theme: Theme): void {
  state.theme = theme;
}

// ---------------------------------------------------------------------------
// Expired history helpers
// ---------------------------------------------------------------------------

export interface ExpiredGroup {
  /** YYYY-MM-DD local date key */
  key: string;
  date: Date;
  items: ExpiredItem[];
}

export function localDateKey(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Group history by the local calendar day it expired, newest day first. */
export function groupExpired(expired: ExpiredItem[]): ExpiredGroup[] {
  const map = new Map<string, ExpiredGroup>();
  for (const e of expired) {
    const key = localDateKey(e.expiredAt);
    let g = map.get(key);
    if (!g) {
      const d = new Date(e.expiredAt);
      d.setHours(0, 0, 0, 0);
      g = { key, date: d, items: [] };
      map.set(key, g);
    }
    g.items.push(e);
  }
  const groups = [...map.values()];
  groups.sort((a, b) => b.date.getTime() - a.date.getTime());
  for (const g of groups) g.items.sort((a, b) => b.expiredAt - a.expiredAt);
  return groups;
}

export interface ImportData {
  items: Item[];
  expired: ExpiredItem[];
  planned: Planned[];
}

/**
 * Merge imported records into state, skipping any id already present so
 * importing the same file twice adds nothing. Returns how many were added.
 * Call sweep afterwards: imported timers may already have run out.
 */
export function mergeImport(state: State, data: ImportData): number {
  const seen = new Set([...state.items, ...state.expired, ...state.planned].map((x) => x.id));
  const fresh = <T extends { id: string }>(list: T[]) =>
    list.filter((x) => {
      if (seen.has(x.id)) return false;
      seen.add(x.id);
      return true;
    });
  const items = fresh(data.items);
  const expired = fresh(data.expired);
  const planned = fresh(data.planned);
  // Keep active items ahead of done ones, as moveItem expects.
  state.items = [
    ...state.items.filter((i) => !i.done),
    ...items.filter((i) => !i.done),
    ...state.items.filter((i) => i.done),
    ...items.filter((i) => i.done),
  ];
  state.expired.push(...expired);
  if (state.expired.length > MAX_EXPIRED) {
    state.expired.sort((a, b) => a.expiredAt - b.expiredAt);
    state.expired.splice(0, state.expired.length - MAX_EXPIRED);
  }
  state.planned.push(...planned);
  return items.length + expired.length + planned.length;
}

export function clearExpired(state: State): void {
  state.expired = [];
}
