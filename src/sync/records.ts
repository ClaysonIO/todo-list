/**
 * State <-> markdown records, and the three-way merge between this device,
 * the repository and what both last agreed on. Pure functions.
 */

import { MAX_EXPIRED, nextNightlyBoundary, scheduledItemId, setTtlHours, ttlMs } from '../store';
import type { ExpiredItem, Item, State } from '../types';
import { CONFIG_FILE, TTL_ID, ZONE_ID, dayStart, fileDay, parseSchedule, parseTask, plannedDay, renderSchedule, renderTask, renderTtl, renderZone } from './markdown';
import type { Zone } from './zone';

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
export function homeFile(createdAt: number, z: Zone): string {
  return `${z.day(createdAt)}.md`;
}

/** Everything this device holds, as records. */
export function stateRecords(state: State, z: Zone): Recs {
  const out: Recs = new Map();
  for (const i of state.items) {
    out.set(i.id, {
      file: homeFile(i.createdAt, z),
      line: renderTask({ id: i.id, status: i.done ? 'done' : 'open', text: i.text, created: i.createdAt, due: i.expiresAt, ...(i.done ? { done: i.doneAt ?? i.createdAt } : {}) }, z),
    });
  }
  for (const e of state.expired) {
    if (out.has(e.id)) continue;
    const line = e.done
      ? renderTask({ id: e.id, status: 'done', text: e.text, created: e.createdAt, ...(e.expiresAt !== undefined ? { due: e.expiresAt } : {}), done: e.doneAt ?? e.expiredAt }, z)
      : renderTask({ id: e.id, status: 'missed', text: e.text, created: e.createdAt, missed: e.expiredAt }, z);
    out.set(e.id, { file: homeFile(e.createdAt, z), line });
  }
  for (const p of state.planned) {
    if (!out.has(p.id)) out.set(p.id, { file: `${plannedDay(p.at)}.md`, line: renderTask({ id: p.id, status: 'open', text: p.text, planned: p.at }, z) });
  }
  for (const s of state.schedules) {
    out.set(s.id, {
      file: CONFIG_FILE,
      line: renderSchedule({ id: s.id, text: s.text, cron: s.cron, enabled: s.enabled, ...(s.lastFiredAt !== null ? { lastFired: s.lastFiredAt } : {}) }, z),
    });
  }
  out.set(TTL_ID, { file: CONFIG_FILE, line: renderTtl(state.ttlHours) });
  out.set(ZONE_ID, { file: CONFIG_FILE, line: renderZone(z.name) });
  return out;
}

export function removeRecord(state: State, id: string): void {
  state.items = state.items.filter((x) => x.id !== id);
  state.expired = state.expired.filter((x) => x.id !== id);
  state.planned = state.planned.filter((x) => x.id !== id);
  state.schedules = state.schedules.filter((x) => x.id !== id);
}

/** Put a record read from the repository into state, replacing this device's copy. */
export function applyRecord(state: State, id: string, rec: Rec, now: number, z: Zone): void {
  if (rec.file === CONFIG_FILE) {
    if (id === ZONE_ID) return; // the engine reads the zone before anything else
    if (id === TTL_ID) {
      setTtlHours(state, Number(/\d+/.exec(rec.line)?.[0]));
      return;
    }
    const s = parseSchedule(rec.line, z);
    if (!s) return;
    const mine = state.schedules.find((x) => x.id === id);
    if (!mine) {
      state.schedules.push({ id, text: s.text, cron: s.cron, enabled: s.enabled, createdAt: now, checkedAt: now, lastFiredAt: s.lastFired ?? null });
      return;
    }
    // As when edited here: a new cron or a re-enable counts from now and never backfills.
    if (mine.cron !== s.cron || (s.enabled && !mine.enabled)) mine.checkedAt = now;
    mine.text = s.text;
    mine.cron = s.cron;
    mine.enabled = s.enabled;
    return;
  }

  const t = parseTask(rec.line, z);
  if (!t) return;
  const day = fileDay(rec.file);
  const fileStart = day ? dayStart(day, z) : now;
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

/**
 * Scheduled tasks carry the time of their last run in config.md. Take the
 * latest of ours and the repository's, and remove a task this device added
 * for a run the repository has already seen but no longer lists: it was
 * deleted on another device, and adding it back would undo that.
 * Returns how many tasks were removed.
 */
export function settleRuns(state: State, remote: Recs, base: Recs, skip: (id: string) => boolean, z: Zone): number {
  let removed = 0;
  for (const s of state.schedules) {
    const r = remote.get(s.id);
    const theirs = r ? parseSchedule(r.line, z)?.lastFired : undefined;
    if (theirs === undefined) continue;
    if (s.lastFiredAt !== null && s.lastFiredAt <= theirs) {
      const id = scheduledItemId(s.id, s.lastFiredAt);
      const here = state.items.some((i) => i.id === id) || state.expired.some((e) => e.id === id);
      if (here && !remote.has(id) && !base.has(id) && !skip(id)) {
        removeRecord(state, id);
        removed++;
      }
    }
    if (s.lastFiredAt === null || theirs > s.lastFiredAt) s.lastFiredAt = theirs;
    if (theirs > s.checkedAt) s.checkedAt = theirs;
  }
  return removed;
}

/** Restore the invariants the rest of the app relies on after records were applied. */
export function tidy(state: State): void {
  state.items = [...state.items.filter((i) => !i.done), ...state.items.filter((i) => i.done)];
  if (state.expired.length > MAX_EXPIRED) {
    state.expired.sort((a, b) => a.expiredAt - b.expiredAt);
    state.expired.splice(0, state.expired.length - MAX_EXPIRED);
  }
}

const isOpen = (line: string) => /^[-*] \[[ /]\]/.test(line);
const isChecked = (line: string) => /^[-*] \[[xX]\]/.test(line);

export interface PullPlan {
  /** Records to take from the repository. */
  take: Array<[string, Rec]>;
  /** Records the repository deleted, to remove here. */
  drop: string[];
}

export interface PullOptions {
  /** Ids the user deleted here since the last push. */
  deleted: Set<string>;
  /** Whether the user changed this record here since the last push. */
  edited(id: string, ours: string | undefined, base: string | undefined): boolean;
  /**
   * The repository lost work this device had already synced (its day branch
   * was deleted unmerged). Trust this device: take only records it does not
   * have, and treat nothing as deleted.
   */
  keepLocal?: boolean;
}

/**
 * Decide what to take from the repository. `base` is what both sides held
 * after the last sync.
 *  - changed there, not edited here: take it. A timer that ran out here, or
 *    any other change the app derived by itself, does not count as an edit.
 *  - edited here, unchanged there: keep ours (it is pushed afterwards)
 *  - edited here and changed there: ours wins, unless theirs checks a task we still have open
 *  - deleted there: remove it here, unless it was edited here
 *  - gone here without a delete (history cleared or trimmed): leave the repository alone
 */
export function planPull(local: Recs, remote: Recs, base: Recs, o: PullOptions): PullPlan {
  const plan: PullPlan = { take: [], drop: [] };
  for (const id of new Set([...remote.keys(), ...base.keys()])) {
    if (o.deleted.has(id)) continue;
    const l = local.get(id)?.line;
    const r = remote.get(id);
    const b = base.get(id)?.line;
    if (o.keepLocal) {
      if (r && l === undefined && b === undefined) plan.take.push([id, r]);
      continue;
    }
    const edited = l !== undefined && o.edited(id, l, b);
    if (!r) {
      if (l !== undefined && b !== undefined && !edited) plan.drop.push(id);
      continue;
    }
    if (l === r.line) continue;
    let take: boolean;
    if (l === undefined) take = b !== r.line;
    else if (!edited) take = b === undefined || r.line !== b;
    else if (r.line === b) take = false;
    else take = isChecked(r.line) && isOpen(l);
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
