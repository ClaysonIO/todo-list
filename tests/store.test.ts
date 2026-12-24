import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TTL_MS,
  addItem,
  addSchedule,
  scheduledItemId,
  setIdGuard,
  uid,
  deleteItem,
  deserialize,
  editItem,
  editSchedule,
  emptyState,
  groupExpired,
  lastNightlyBoundary,
  moveItem,
  renewItem,
  serialize,
  setItemHoursLeft,
  setTtlHours,
  sweep,
  toggleItem,
  visibleItems,
} from '../src/store';
import { toCsv } from '../src/csv';

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const H = 3_600_000;

describe('items', () => {
  it('adds new items to the top with the default 24h timer', () => {
    const s = emptyState();
    const now = local(2026, 9, 21, 10);
    addItem(s, 'first', now);
    addItem(s, 'second', now + 1);
    expect(s.items.map((i) => i.text)).toEqual(['second', 'first']);
    expect(s.items[1]!.expiresAt).toBe(now + DEFAULT_TTL_MS);
    expect(DEFAULT_TTL_MS).toBe(24 * H);
  });
  it('ignores blank text', () => {
    const s = emptyState();
    expect(addItem(s, '   ', 0)).toBeNull();
    expect(s.items).toHaveLength(0);
  });
  it('edits, deletes, toggles and renews', () => {
    const s = emptyState();
    const now = local(2026, 9, 21, 10);
    const item = addItem(s, 'a', now)!;
    expect(editItem(s, item.id, '  b ')).toBe(true);
    expect(item.text).toBe('b');
    expect(editItem(s, item.id, '')).toBe(false);
    expect(toggleItem(s, item.id, now + H)).toBe(true);
    expect(item.done).toBe(true);
    expect(item.doneAt).toBe(now + H);
    expect(toggleItem(s, item.id, now + 2 * H)).toBe(true);
    expect(item.doneAt).toBeNull();
    expect(renewItem(s, item.id, now + 5 * H)).toBe(true);
    expect(item.expiresAt).toBe(now + 5 * H + DEFAULT_TTL_MS);
    expect(deleteItem(s, item.id)).toBe(true);
    expect(deleteItem(s, item.id)).toBe(false);
  });
  it('shows checked items at the bottom', () => {
    const s = emptyState();
    const a = addItem(s, 'a', 3)!;
    addItem(s, 'b', 2)!;
    addItem(s, 'c', 1)!;
    toggleItem(s, a.id, 10);
    expect(visibleItems(s).map((i) => i.text)).toEqual(['c', 'b', 'a']);
  });
});

describe('moveItem', () => {
  function setup() {
    const s = emptyState();
    ['d', 'c', 'b', 'a'].forEach((t, i) => addItem(s, t, i)); // order: a b c d
    return s;
  }
  it('moves before a target', () => {
    const s = setup();
    const d = s.items.find((i) => i.text === 'd')!;
    const b = s.items.find((i) => i.text === 'b')!;
    expect(moveItem(s, d.id, b.id)).toBe(true);
    expect(s.items.map((i) => i.text)).toEqual(['a', 'd', 'b', 'c']);
  });
  it('moves to end with null target', () => {
    const s = setup();
    const a = s.items.find((i) => i.text === 'a')!;
    moveItem(s, a.id, null);
    expect(s.items.map((i) => i.text)).toEqual(['b', 'c', 'd', 'a']);
  });
  it('keeps done items below active ones', () => {
    const s = setup();
    const c = s.items.find((i) => i.text === 'c')!;
    const a = s.items.find((i) => i.text === 'a')!;
    toggleItem(s, c.id, 100);
    expect(moveItem(s, c.id, a.id)).toBe(false); // different section
    moveItem(s, a.id, null);
    expect(visibleItems(s).map((i) => i.text)).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('lastNightlyBoundary', () => {
  it('is 01:00 today when after 1am', () => {
    expect(lastNightlyBoundary(local(2026, 9, 21, 9))).toBe(local(2026, 9, 21, 1));
  });
  it('is 01:00 yesterday when before 1am', () => {
    expect(lastNightlyBoundary(local(2026, 9, 21, 0, 30))).toBe(local(2026, 9, 20, 1));
  });
  it('is exactly the boundary at 01:00', () => {
    expect(lastNightlyBoundary(local(2026, 9, 21, 1))).toBe(local(2026, 9, 21, 1));
  });
});

describe('sweep', () => {
  it('expires items whose timer ran out, checked or not', () => {
    const s = emptyState();
    const t0 = local(2026, 9, 21, 10);
    const a = addItem(s, 'a', t0)!;
    const b = addItem(s, 'b', t0)!;
    toggleItem(s, b.id, t0 + 1);
    // 1am boundary between t0 and t0+24h will also catch b; use a window
    // that avoids it: check just before expiry first.
    const beforeExpiry = t0 + DEFAULT_TTL_MS - 1;
    // b was checked before the 1am boundary so it expires nightly; a stays.
    let r = sweep(s, beforeExpiry);
    expect(r.expired).toBe(1);
    expect(s.expired[0]!.reason).toBe('nightly');
    expect(s.items.map((i) => i.id)).toEqual([a.id]);
    r = sweep(s, t0 + DEFAULT_TTL_MS);
    expect(r.expired).toBe(1);
    expect(s.items).toHaveLength(0);
    expect(s.expired[1]!.reason).toBe('timer');
    expect(s.expired[1]!.expiredAt).toBe(t0 + DEFAULT_TTL_MS);
  });
  it('expires checked items at 1am even if the timer is fresh', () => {
    const s = emptyState();
    const t0 = local(2026, 9, 21, 22);
    const a = addItem(s, 'a', t0)!;
    const b = addItem(s, 'b', t0)!;
    toggleItem(s, a.id, t0 + 10 * 60_000);
    expect(sweep(s, local(2026, 9, 22, 0, 59)).expired).toBe(0);
    const r = sweep(s, local(2026, 9, 22, 1, 0));
    expect(r.expired).toBe(1);
    expect(s.items.map((i) => i.id)).toEqual([b.id]);
    expect(s.expired[0]!.expiredAt).toBe(local(2026, 9, 22, 1));
    expect(s.expired[0]!.done).toBe(true);
  });
  it('does not expire an item checked after the boundary', () => {
    const s = emptyState();
    const a = addItem(s, 'a', local(2026, 9, 21, 2))!;
    toggleItem(s, a.id, local(2026, 9, 21, 3));
    expect(sweep(s, local(2026, 9, 21, 20)).expired).toBe(0);
  });
  it('fires schedules once even after several missed runs', () => {
    const s = emptyState();
    const created = local(2026, 9, 18, 12);
    const sched = addSchedule(s, 'Water plants', '0 9 * * *', created);
    expect(sweep(s, local(2026, 9, 18, 13)).scheduled).toBe(0);
    const r = sweep(s, local(2026, 9, 21, 10));
    expect(r.scheduled).toBe(1);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.text).toBe('Water plants');
    // latest missed run wins, and the timer starts from when it appeared
    expect(s.items[0]!.createdAt).toBe(local(2026, 9, 21, 9));
    expect(s.items[0]!.expiresAt).toBe(local(2026, 9, 21, 10) + DEFAULT_TTL_MS);
    expect(sched.lastFiredAt).toBe(local(2026, 9, 21, 9));
    // checked again right away: nothing new
    expect(sweep(s, local(2026, 9, 21, 10, 1)).scheduled).toBe(0);
    // next day it fires again
    expect(sweep(s, local(2026, 9, 22, 9, 30)).scheduled).toBe(1);
  });
  it('skips disabled schedules and does not backfill when re-enabled', () => {
    const s = emptyState();
    const sched = addSchedule(s, 'x', '0 9 * * *', local(2026, 9, 18, 12));
    sched.enabled = false;
    expect(sweep(s, local(2026, 9, 21, 10)).scheduled).toBe(0);
    sched.enabled = true;
    expect(sweep(s, local(2026, 9, 21, 10, 5)).scheduled).toBe(0);
  });
  it('edits name and schedule without touching items it already added', () => {
    const s = emptyState();
    const sched = addSchedule(s, 'Water plants', '0 9 * * *', local(2026, 9, 18, 12));
    sweep(s, local(2026, 9, 19, 10));
    expect(s.items[0]!.text).toBe('Water plants');
    expect(editSchedule(s, sched.id, ' Feed cat ', '0 18 * * *', local(2026, 9, 19, 11))).toBe(true);
    expect(sched.text).toBe('Feed cat');
    expect(sched.cron).toBe('0 18 * * *');
    // the old 09:00 run on the list keeps its name
    expect(s.items.map((i) => i.text)).toEqual(['Water plants']);
    // the new schedule fires from the edit onward, under the new name
    expect(sweep(s, local(2026, 9, 19, 17)).scheduled).toBe(0);
    expect(sweep(s, local(2026, 9, 19, 18, 5)).scheduled).toBe(1);
    expect(s.items.map((i) => i.text)).toEqual(['Feed cat', 'Water plants']);
  });
  it('does not backfill runs of a new schedule from before the edit', () => {
    const s = emptyState();
    const sched = addSchedule(s, 'x', '0 9 * * *', local(2026, 9, 18, 12));
    // left unchecked for days, then moved to an earlier time of day
    editSchedule(s, sched.id, 'x', '0 6 * * *', local(2026, 9, 21, 8));
    expect(sweep(s, local(2026, 9, 21, 8, 1)).scheduled).toBe(0);
    expect(sweep(s, local(2026, 9, 22, 6, 1)).scheduled).toBe(1);
  });
  it('rejects invalid edits and leaves the schedule as it was', () => {
    const s = emptyState();
    const sched = addSchedule(s, 'x', '0 9 * * *', 0);
    expect(() => editSchedule(s, sched.id, 'y', 'nope', 1)).toThrow();
    expect(() => editSchedule(s, sched.id, '  ', '0 10 * * *', 1)).toThrow();
    expect(sched).toMatchObject({ text: 'x', cron: '0 9 * * *', checkedAt: 0 });
    expect(editSchedule(s, sched.id, 'x', ' 0 9 * * * ', 1)).toBe(false);
    expect(editSchedule(s, 'missing', 'x', '0 9 * * *', 1)).toBe(false);
  });
  it('rejects invalid cron on add', () => {
    expect(() => addSchedule(emptyState(), 'x', 'nope', 0)).toThrow();
  });
});

describe('persistence', () => {
  it('round-trips and survives garbage', () => {
    const s = emptyState();
    addItem(s, 'a', 1);
    const copy = deserialize(serialize(s));
    expect(copy.items[0]!.text).toBe('a');
    expect(deserialize('{not json').items).toEqual([]);
    expect(deserialize(null).theme).toBe('system');
    expect(deserialize('{"items":[{"bad":true}],"theme":"dark"}')).toEqual({ ...emptyState(), theme: 'dark' });
  });
});

describe('groupExpired', () => {
  it('groups by local day, newest first', () => {
    const groups = groupExpired([
      { id: '1', text: 'a', createdAt: 0, expiredAt: local(2026, 9, 20, 9), done: false, reason: 'timer' },
      { id: '2', text: 'b', createdAt: 0, expiredAt: local(2026, 9, 21, 1), done: true, reason: 'nightly' },
      { id: '3', text: 'c', createdAt: 0, expiredAt: local(2026, 9, 20, 15), done: false, reason: 'timer' },
    ]);
    expect(groups.map((g) => g.key)).toEqual(['2026-09-21', '2026-09-20']);
    expect(groups[1]!.items.map((i) => i.id)).toEqual(['3', '1']);
  });
});

describe('csv', () => {
  it('quotes and escapes', () => {
    const s = emptyState();
    addItem(s, 'say "hi", friend', 0);
    s.expired.push({ id: 'e', text: 'old', createdAt: 0, expiredAt: 1000, done: true, reason: 'nightly' });
    const csv = toCsv(s);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('id,text,status,created_at,expires_at,done_at,expired_at,expiry_reason');
    expect(lines[1]).toContain('"say ""hi"", friend",active,1970-01-01T00:00:00.000Z');
    expect(lines[2]).toContain('old,expired,1970-01-01T00:00:00.000Z,,,1970-01-01T00:00:01.000Z,nightly (was checked)');
  });
});

describe('item lifetime', () => {
  it('uses the chosen lifetime for new, renewed, scheduled and planned items', () => {
    const s = emptyState();
    const now = local(2026, 9, 21, 10);
    expect(s.ttlHours).toBe(24);
    const old = addItem(s, 'old', now)!;
    expect(setTtlHours(s, 36)).toBe(true);
    // Timers already running are left alone.
    expect(old.expiresAt).toBe(now + 24 * H);
    expect(addItem(s, 'new', now)!.expiresAt).toBe(now + 36 * H);
    renewItem(s, old.id, now + H);
    expect(old.expiresAt).toBe(now + 37 * H);
    addSchedule(s, 'bins', '0 11 * * *', now);
    sweep(s, now + 2 * H);
    expect(s.items[0]).toMatchObject({ text: 'bins', expiresAt: now + 38 * H });
  });
  it('rejects lifetimes that are not whole hours in range', () => {
    const s = emptyState();
    for (const bad of [0, -5, 1.5, 1000, NaN, Infinity]) expect(setTtlHours(s, bad)).toBe(false);
    expect(s.ttlHours).toBe(24);
  });
  it('persists, and falls back to 24h for data saved without one', () => {
    const s = emptyState();
    setTtlHours(s, 48);
    expect(deserialize(serialize(s)).ttlHours).toBe(48);
    expect(deserialize('{"items":[]}').ttlHours).toBe(24);
    expect(deserialize('{"ttlHours":"12"}').ttlHours).toBe(24);
    expect(deserialize('{"ttlHours":0}').ttlHours).toBe(24);
  });
  it('sets the hours remaining on one item by hand', () => {
    const s = emptyState();
    const now = local(2026, 9, 21, 10);
    const a = addItem(s, 'a', now)!;
    expect(setItemHoursLeft(s, a.id, 2.5, now + H)).toBe(true);
    expect(a.expiresAt).toBe(now + 3.5 * H);
    expect(setItemHoursLeft(s, a.id, 0, now)).toBe(false);
    expect(setItemHoursLeft(s, a.id, NaN, now)).toBe(false);
    expect(setItemHoursLeft(s, 'nope', 5, now)).toBe(false);
    expect(a.expiresAt).toBe(now + 3.5 * H);
  });
});

describe('ids', () => {
  it('are six characters of 0-9a-z', () => {
    for (let i = 0; i < 200; i++) expect(uid()).toMatch(/^[0-9a-z]{6}$/);
    expect(scheduledItemId('d4r8vj', Date.UTC(2026, 11, 23, 9))).toMatch(/^[0-9a-z]{6}$/);
    expect(scheduledItemId('d4r8vj', Date.UTC(2026, 11, 23, 9))).toBe(scheduledItemId('d4r8vj', Date.UTC(2026, 11, 23, 9, 0, 30)));
    expect(scheduledItemId('d4r8vj', Date.UTC(2026, 11, 23, 9))).not.toBe(scheduledItemId('d4r8vj', Date.UTC(2026, 11, 24, 9)));
  });
  it('never repeat one already in use', () => {
    const taken = new Set<string>();
    setIdGuard((id) => taken.has(id));
    const first = vi.spyOn(crypto, 'getRandomValues');
    // Force the first two draws to the same value: the second id must be redrawn.
    first.mockImplementationOnce((a) => ((a as Uint32Array).fill(7), a)).mockImplementationOnce((a) => ((a as Uint32Array).fill(7), a));
    const a = uid();
    taken.add(a);
    expect(uid()).not.toBe(a);
    first.mockRestore();
    setIdGuard(() => false);
  });
});
