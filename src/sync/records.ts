/**
 * State <-> markdown records, and the three-way merge between this device,
 * the repository and what both last agreed on. Pure functions.
 */

import { cronError } from '../cron';
import { MAX_EXPIRED, nextNightlyBoundary, setTtlHours, ttlMs } from '../store';
import type { ExpiredItem, Item, State } from '../types';
import {
  CONFIG_FILE,
  TTL_ID,
  dayFile,
  dayStart,
  fileDay,
  parseSchedule,
  parseTask,
  renderSchedule,
  renderTask,
  renderTtl,
} from './markdown';

/** One record: the file it lives in (name inside the sync folder) and its line. */
export interface Rec {
  file: string;
  line: string;
}
export type Recs = Map<string, Rec>;

/**
 * Which day file a task is written to when it is new to the repository.
 * A task stays in the file of the day it was created (or, for a planned
 * task, the day it is planned for) for its whole life: checking it or
 * letting it time out edits that line where it is. This is the one place
 * to change to carry tasks forward into later files instead.
 */
export function homeFile(createdAt: number): string {
  return dayFile(createdAt);
}

/** Everything this device holds, as records. */
export function stateRecords(state: State): Recs {
  const out: Recs = new Map();
  for (const i of state.items) {
    out.set(i.id, {
      file: homeFile(i.createdAt),
      line: renderTask({
        id: i.id,
        status: i.done ? 'done' : 'open',
        text: i.text,
        created: i.createdAt,
        due: i.expiresAt,
        ...(i.done ? { done: i.doneAt ?? i.createdAt } : {}),
      }),
    });
  }
  for (const e of state.expired) {
    if (out.has(e.id)) continue;
    const line = e.done
      ? renderTask({
          id: e.id,
          status: 'done',
          text: e.text,
          created: e.createdAt,
          ...(e.expiresAt !== undefined ? { due: e.expiresAt } : {}),
          done: e.doneAt ?? e.expiredAt,
        })
      : renderTask({ id: e.id, status: 'missed', text: e.text, created: e.createdAt, missed: e.expiredAt });
    out.set(e.id, { file: homeFile(e.createdAt), line });
  }
  for (const p of state.planned) {
    if (!out.has(p.id)) out.set(p.id, { file: homeFile(p.at), line: renderTask({ id: p.id, status: 'open', text: p.text, planned: p.at }) });
  }
  for (const s of state.schedules) {
    out.set(s.id, { file: CONFIG_FILE, line: renderSchedule({ id: s.id, text: s.text, cron: s.cron, enabled: s.enabled }) });
  }
  out.set(TTL_ID, { file: CONFIG_FILE, line: renderTtl(state.ttlHours) });
  return out;
}

export function removeRecord(state: State, id: string): void {
  state.items = state.items.filter((x) => x.id !== id);
  state.expired = state.expired.filter((x) => x.id !== id);
  state.planned = state.planned.filter((x) => x.id !== id);
  state.schedules = state.schedules.filter((x) => x.id !== id);
}

/** Put a record read from the repository into state, replacing this device's copy. */
export function applyRecord(state: State, id: string, rec: Rec, now: number): void {
  if (rec.file === CONFIG_FILE) {
    if (id === TTL_ID) {
      setTtlHours(state, Number(/\d+/.exec(rec.line)?.[0]));
      return;
    }
    const s = parseSchedule(rec.line);
    if (!s || cronError(s.cron)) return;
    const mine = state.schedules.find((x) => x.id === id);
    if (!mine) {
      state.schedules.push({ id, text: s.text, cron: s.cron, enabled: s.enabled, createdAt: now, checkedAt: now, lastFiredAt: null });
      return;
    }
    // As when edited here: a new cron or a re-enable counts from now and never backfills.
    if (mine.cron !== s.cron || (s.enabled && !mine.enabled)) mine.checkedAt = now;
    mine.text = s.text;
    mine.cron = s.cron;
    mine.enabled = s.enabled;
    return;
  }

  const t = parseTask(rec.line);
  if (!t) return;
  const day = fileDay(rec.file);
  const fileStart = day ? dayStart(day) : now;
  const at = state.items.findIndex((x) => x.id === id);
  const previous = at >= 0 ? state.items[at] : undefined;
  state.items = state.items.filter((x) => x.id !== id);
  state.expired = state.expired.filter((x) => x.id !== id);
  state.planned = state.planned.filter((x) => x.id !== id);

  const created = t.created ?? Math.min(now, Math.max(fileStart, t.planned ?? fileStart));
  if (t.status === 'missed') {
    state.expired.push({ id, text: t.text, createdAt: created, expiredAt: t.missed ?? t.due ?? now, done: false, doneAt: null, reason: 'timer' });
    return;
  }
  if (t.status === 'open') {
    // No due date yet: a planned task, or one typed by hand into a file.
    const joins = t.planned ?? fileStart;
    if (t.due === undefined && (t.planned !== undefined || joins > now)) {
      state.planned.push({ id, text: t.text, at: joins, createdAt: now });
      return;
    }
    const item: Item = { id, text: t.text, createdAt: created, expiresAt: t.due ?? previous?.expiresAt ?? now + ttlMs(state), done: false, doneAt: null };
    if (at >= 0) state.items.splice(Math.min(at, state.items.length), 0, item);
    else state.items.unshift(item);
    return;
  }
  // Checked. A box ticked by hand carries no time (or none at all): take now if that fits the date given.
  let doneAt = t.done ?? now;
  if (t.doneDateOnly && Math.abs(now - doneAt) < 12 * 3_600_000) doneAt = now;
  const due = t.due ?? previous?.expiresAt;
  const cleared = nextNightlyBoundary(doneAt);
  const end = Math.min(due ?? Infinity, cleared);
  if (end <= now) {
    const gone: ExpiredItem = { id, text: t.text, createdAt: created, expiredAt: end, done: true, doneAt, reason: end === cleared ? 'nightly' : 'timer' };
    if (due !== undefined) gone.expiresAt = due;
    state.expired.push(gone);
  } else {
    state.items.push({ id, text: t.text, createdAt: created, expiresAt: due ?? cleared, done: true, doneAt });
  }
}

/** Restore the invariants the rest of the app relies on after records were applied. */
export function tidy(state: State): void {
  state.items = [...state.items.filter((i) => !i.done), ...state.items.filter((i) => i.done)];
  if (state.expired.length > MAX_EXPIRED) {
    state.expired.sort((a, b) => a.expiredAt - b.expiredAt);
    state.expired.splice(0, state.expired.length - MAX_EXPIRED);
  }
}

const isOpen = (line: string) => line.startsWith('- [ ]');
const isClosed = (line: string) => line.startsWith('- [x]') || line.startsWith('- [-]');

export interface PullPlan {
  /** Records to take from the repository. */
  take: Array<[string, Rec]>;
  /** Records the repository deleted, to remove here. */
  drop: string[];
}

/**
 * Decide what to take from the repository. `base` is what both sides held
 * after the last sync; `deleted` are ids the user deleted here since.
 *  - changed only there: take it
 *  - changed only here: keep ours (it is pushed afterwards)
 *  - changed on both sides: ours wins, unless theirs closes a task we still have open
 *  - never synced before but on both sides: theirs wins (joining an existing repository)
 *  - gone here without a delete (history cleared or trimmed): leave the repository alone
 */
export function planPull(local: Recs, remote: Recs, base: Recs, deleted: Set<string>): PullPlan {
  const plan: PullPlan = { take: [], drop: [] };
  for (const id of new Set([...remote.keys(), ...base.keys()])) {
    if (deleted.has(id)) continue;
    const l = local.get(id)?.line;
    const r = remote.get(id);
    const b = base.get(id)?.line;
    if (!r) {
      if (l !== undefined && l === b) plan.drop.push(id);
      continue;
    }
    if (l === r.line) continue;
    let take: boolean;
    if (l === undefined) take = b !== r.line;
    else if (b === undefined || l === b) take = true;
    else if (r.line === b) take = false;
    else take = isClosed(r.line) && isOpen(l);
    if (take) plan.take.push([id, r]);
  }
  return plan;
}

export interface PushPlan {
  /** What the repository should hold once pushed. */
  next: Recs;
  /** Files whose text must change. */
  dirty: Set<string>;
  changes: number;
}

/** After the pull was applied: everything where this device now differs from the repository. */
export function planPush(local: Recs, remote: Recs, deleted: Set<string>): PushPlan {
  const next: Recs = new Map(remote);
  const dirty = new Set<string>();
  let changes = 0;
  for (const id of deleted) {
    const r = next.get(id);
    if (!r) continue;
    next.delete(id);
    dirty.add(r.file);
    changes++;
  }
  for (const [id, l] of local) {
    if (deleted.has(id)) continue;
    const r = next.get(id);
    if (r?.line === l.line) continue;
    // A record already in the repository stays in the file it is in, wherever that is.
    const file = r?.file ?? l.file;
    next.set(id, { file, line: l.line });
    dirty.add(file);
    changes++;
  }
  return { next, dirty, changes };
}

export function recordsIn(recs: Recs, file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, r] of recs) if (r.file === file) out.set(id, r.line);
  return out;
}
