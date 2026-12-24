/**
 * Dates and times in one fixed time zone. The files in the repository are
 * written in the zone named in config.md, whatever zone a device is in, so
 * two devices (or one that travels) always write the same text for the same
 * moment.
 */

export interface Zone {
  name: string;
  /** `YYYY-MM-DD HH:mm` of a moment. */
  stamp(ts: number): string;
  /** `YYYY-MM-DD` of a moment. */
  day(ts: number): string;
  /** The moment of a wall-clock time in this zone. */
  at(year: number, month: number, day: number, hour?: number, minute?: number): number;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function deviceZoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isZoneName(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

const cache = new Map<string, Zone>();

export function zone(name: string): Zone {
  // Checked on every call, not cached: the device's own zone can change while the app is open.
  if (name === deviceZoneName()) return localZone(name);
  let z = cache.get(name);
  if (!z) cache.set(name, (z = intlZone(name)));
  return z;
}

/** The device's own zone: plain Date arithmetic, no Intl on the hot path. */
function localZone(name: string): Zone {
  const day = (ts: number) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  return {
    name,
    day,
    stamp: (ts) => {
      const d = new Date(ts);
      return `${day(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    },
    at: (y, m, d, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime(),
  };
}

function intlZone(name: string): Zone {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fields = (ts: number) => {
    const p: Record<string, string> = {};
    for (const part of fmt.formatToParts(ts)) p[part.type] = part.value;
    return p as { year: string; month: string; day: string; hour: string; minute: string };
  };
  /** How far the zone's wall clock is ahead of UTC at `ts`, in ms. */
  const offset = (ts: number) => {
    const p = fields(ts);
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - Math.floor(ts / 60_000) * 60_000;
  };
  return {
    name,
    day: (ts) => {
      const p = fields(ts);
      return `${p.year}-${p.month}-${p.day}`;
    },
    stamp: (ts) => {
      const p = fields(ts);
      return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
    },
    at: (y, m, d, h = 0, mi = 0) => {
      const wall = Date.UTC(y, m - 1, d, h, mi);
      const first = wall - offset(wall);
      const second = wall - offset(first);
      // Across a clock change the first guess can be an hour out; the second settles it.
      return first === second ? first : wall - offset(second);
    },
  };
}

// ---------------------------------------------------------------------------
// Planned tasks are tied to a calendar date, stored as that date's local
// midnight. When the device's own zone changes, move them to the new local
// midnight of the same date, or they would slip to the day before or after.
// ---------------------------------------------------------------------------

const ZONE_KEY = 'quicktodo.zone';

export function keepPlannedDates(planned: Array<{ at: number }>): boolean {
  let was: string | null;
  const now = deviceZoneName();
  try {
    was = localStorage.getItem(ZONE_KEY);
    if (was !== now) localStorage.setItem(ZONE_KEY, now);
  } catch {
    return false;
  }
  if (!was || was === now || !isZoneName(was)) return false;
  const old = intlZone(was);
  let moved = false;
  for (const p of planned) {
    const [y, m, d] = old.day(p.at).split('-').map(Number);
    const at = new Date(y!, m! - 1, d!).getTime();
    if (at !== p.at) {
      p.at = at;
      moved = true;
    }
  }
  return moved;
}
