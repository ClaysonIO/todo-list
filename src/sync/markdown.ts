/**
 * The markdown the repository holds. Pure text in, text out.
 *
 * Day file (`2026-12-23.md`), one line per task, Obsidian Tasks style with
 * a time added to each date:
 *
 *   - [ ] Buy milk 🆔 k3f9x2 ➕ 2026-12-23 08:02 📅 2026-12-24 08:02
 *   - [x] Call the bank 🆔 q7m2ad ➕ 2026-12-23 09:10 📅 2026-12-24 09:10 ✅ 2026-12-23 14:30
 *   - [-] Water plants 🆔 b81tzc ➕ 2026-12-22 07:00 ❌ 2026-12-23 07:00
 *   - [ ] Renew passport 🆔 w0e5hn ⏳ 2026-12-30
 *
 * 🆔 id · ➕ created · 📅 due (when the timer runs out) · ✅ checked ·
 * ❌ timed out unchecked · ⏳ planned for that day, not on the list yet.
 * Times are to the minute, in the time zone named in config.md. Every other
 * line in a file is left exactly as it is, so the files can hold notes of
 * their own.
 */

import { cronError } from '../cron';
import { TTL_ID, ZONE_ID } from './ids';
import type { Zone } from './zone';

export const CONFIG_FILE = 'config.md';
export { TTL_ID, ZONE_ID };
const DAY_FILE = /^(\d{4}-\d\d-\d\d)\.md$/;

/** The YYYY-MM-DD a day file is for, or null for any other file. */
export function fileDay(name: string): string | null {
  return DAY_FILE.exec(name)?.[1] ?? null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A planned task's date: a calendar day, always read and written in the device's own zone. */
export function plannedDay(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function plannedAt(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
}

/** Midnight in `z` at the start of a YYYY-MM-DD day. */
export function dayStart(day: string, z: Zone): number {
  const [y, m, d] = day.split('-').map(Number);
  return z.at(y!, m!, d!);
}

/** Parse `YYYY-MM-DD` or `YYYY-MM-DD HH:mm` in `z`. A bare date means the given time of day. */
export function parseStamp(text: string, z: Zone, hour = 0, minute = 0): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d))?$/.exec(text);
  if (!m) return null;
  const ts = z.at(Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : hour, m[5] ? Number(m[5]) : minute);
  return Number.isNaN(ts) ? null : ts;
}

export type TaskStatus = 'open' | 'done' | 'missed';

export interface TaskLine {
  id?: string;
  status: TaskStatus;
  text: string;
  created?: number;
  due?: number;
  done?: number;
  missed?: number;
  /** Local midnight of the day a planned task joins the list. */
  planned?: number;
  /** A bare ✅ date (no time), as Obsidian writes when a box is ticked there. */
  doneDateOnly?: boolean;
}

const CHECKBOX = /^[-*] \[(.)\] (.*)$/;
const FIELD = /(?:^|\s+)(?:(🆔)\uFE0F?\s*([A-Za-z0-9_-]+)|(➕|📅|✅|❌|⏳)\uFE0F?\s*(\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d)?))(?=\s|$)/gu;
/**
 * A marker typed as part of a task's own words ("Pay rent 📅 2026-12-31" in
 * the app) must not be read back as a field. Writing puts an invisible word
 * joiner after it; reading takes it out again.
 */
const MARKERS = /(🆔|➕|📅|✅|❌|⏳|🔁)(?!\u2060)/gu;
const GUARDED = /(🆔|➕|📅|✅|❌|⏳|🔁)\u2060/gu;
const guard = (text: string) => text.replace(MARKERS, '$1\u2060');
const unguard = (text: string) => text.replace(GUARDED, '$1');

function statusOf(mark: string): TaskStatus | null {
  if (mark === ' ' || mark === '/') return 'open';
  if (mark === 'x' || mark === 'X') return 'done';
  if (mark === '-') return 'missed';
  return null;
}

/**
 * A top-level checkbox line as a task; null for anything else (indented,
 * other statuses, no text). Fields are found wherever they are in the line,
 * and whatever else is there (a #tag added after them, say) is the text.
 */
export function parseTask(line: string, z: Zone): TaskLine | null {
  const box = CHECKBOX.exec(line.replace(/\r$/, ''));
  if (!box) return null;
  const status = statusOf(box[1]!);
  if (!status) return null;
  const task: TaskLine = { status, text: '' };
  const rest = box[2]!.replace(FIELD, (whole: string, idMark: string | undefined, id: string, mark: string, value: string) => {
    if (idMark) {
      if (task.id !== undefined) return whole;
      task.id = id;
      return ' ';
    }
    if (mark === '⏳') {
      if (task.planned !== undefined) return whole;
      task.planned = plannedAt(value.slice(0, 10));
      return ' ';
    }
    // A bare date: a task is due at the end of that day, and was checked around the middle of it.
    const ts = mark === '📅' ? parseStamp(value, z, 23, 59) : parseStamp(value, z, mark === '✅' ? 12 : 0);
    if (ts === null) return whole;
    const key = mark === '➕' ? 'created' : mark === '📅' ? 'due' : mark === '❌' ? 'missed' : 'done';
    if (task[key] !== undefined) return whole;
    task[key] = ts;
    if (key === 'done') task.doneDateOnly = value.length === 10;
    return ' ';
  });
  task.text = unguard(rest).replace(/\s+/g, ' ').trim();
  return task.text ? task : null;
}

function oneLine(text: string): string {
  return guard(text.replace(/\s*[\r\n]+\s*/g, ' ').trim());
}

export function renderTask(t: TaskLine & { id: string }, z: Zone): string {
  const mark = t.status === 'done' ? 'x' : t.status === 'missed' ? '-' : ' ';
  let line = `- [${mark}] ${oneLine(t.text)} 🆔 ${t.id}`;
  if (t.planned !== undefined) line += ` ⏳ ${plannedDay(t.planned)}`;
  if (t.created !== undefined) line += ` ➕ ${z.stamp(t.created)}`;
  if (t.due !== undefined) line += ` 📅 ${z.stamp(t.due)}`;
  if (t.status === 'done' && t.done !== undefined) line += ` ✅ ${z.stamp(t.done)}`;
  if (t.status === 'missed' && t.missed !== undefined) line += ` ❌ ${z.stamp(t.missed)}`;
  return line;
}

// ---------------------------------------------------------------------------
// config.md: settings in the front matter, one checkbox line per schedule
//   - [x] Take out the bins 🔁 0 9 * * 1 🆔 d4r8vj ✅ 2026-12-21 09:00
// The ✅ stamp is the last run that added a task, so a device that was away
// does not add that run's task again after it was dealt with elsewhere.
// ---------------------------------------------------------------------------

export interface ScheduleLine {
  id?: string;
  text: string;
  cron: string;
  enabled: boolean;
  lastFired?: number;
}

const SCHEDULE = /^[-*] \[(.)\] (.+?)\s+🔁(?!\u2060)\uFE0F?\s*(.+?)(?:\s+🆔\uFE0F?\s*([A-Za-z0-9_-]+))?(?:\s+✅\uFE0F?\s*(\d{4}-\d\d-\d\d[ T]\d\d:\d\d))?\s*$/u;

/** A schedule line with a valid cron; null for anything else. */
export function parseSchedule(line: string, z: Zone): ScheduleLine | null {
  const m = SCHEDULE.exec(line.replace(/\r$/, ''));
  if (!m || cronError(m[3]!)) return null;
  const s: ScheduleLine = { text: unguard(m[2]!).trim(), cron: m[3]!.trim(), enabled: m[1] !== ' ' };
  if (m[4]) s.id = m[4];
  const fired = m[5] ? parseStamp(m[5], z) : null;
  if (fired !== null) s.lastFired = fired;
  return s.text ? s : null;
}

export function renderSchedule(s: ScheduleLine & { id: string }, z: Zone): string {
  return `- [${s.enabled ? 'x' : ' '}] ${oneLine(s.text)} 🔁 ${s.cron} 🆔 ${s.id}${s.lastFired !== undefined ? ` ✅ ${z.stamp(s.lastFired)}` : ''}`;
}

export function renderTtl(hours: number): string {
  return `ttlHours: ${hours}`;
}
export function renderZone(name: string): string {
  return `timezone: ${name}`;
}

/** The `timezone:` in config.md's front matter, if it has one. */
export function configZone(text: string): string | null {
  const lines = splitLines(text).lines;
  const end = frontMatterEnd(lines);
  for (let i = 1; i < end; i++) {
    const m = /^timezone:\s*(\S+)\s*$/.exec(lines[i]!);
    if (m) return m[1]!;
  }
  return null;
}

const CONFIG_TEMPLATE = `# Quick Todo configuration

In the block above, \`ttlHours\` is how long a new item stays on the list and
\`timezone\` is the zone every date in these files is written in. Each line
under "Scheduled tasks" is a recurring task: a ticked box means it is switched
on, and the text after 🔁 is a 5-field cron expression in local time.

## Scheduled tasks
`;

interface Split {
  lines: string[];
  /** Line ending the file uses. */
  eol: string;
  /** Whatever follows the last line with text (blank lines, final newline), kept as is. */
  tail: string;
}

function splitLines(text: string): Split {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n');
  let keep = lines.length;
  while (keep > 0 && lines[keep - 1]!.trim() === '') keep--;
  const tail = lines.slice(keep).join(eol);
  return { lines: lines.slice(0, keep), eol, tail: tail === '' && keep > 0 ? '' : tail };
}

function joinLines(lines: string[], split: Split): string {
  if (!lines.length) return '';
  // Keep the file's own ending; a file we create ends with one newline.
  return lines.join(split.eol) + (split.tail === '' ? split.eol : split.eol + split.tail);
}

/** Index of the closing `---` of the front matter, or -1 when there is none. */
function frontMatterEnd(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return -1;
  for (let i = 1; i < lines.length; i++) if (lines[i]!.trim() === '---') return i;
  return -1;
}

const FRONT: Array<[string, RegExp]> = [
  [TTL_ID, /^ttlHours:\s*(\d+)\s*$/],
  [ZONE_ID, /^timezone:\s*(\S+)\s*$/],
];

// ---------------------------------------------------------------------------
// Reading and rewriting whole files
// ---------------------------------------------------------------------------

function recordId(name: string, line: string, z: Zone): string | null {
  return (name === CONFIG_FILE ? parseSchedule(line, z) : parseTask(line, z))?.id ?? null;
}

/** Every record in a file, id -> its line as written. Records without an id are skipped: see adoptIds. */
export function parseFile(name: string, text: string, z: Zone): Map<string, string> {
  const out = new Map<string, string>();
  const { lines } = splitLines(text);
  if (name === CONFIG_FILE) {
    const end = frontMatterEnd(lines);
    for (let i = 1; i < end; i++) {
      for (const [id, re] of FRONT) {
        const m = re.exec(lines[i]!);
        if (m && !out.has(id)) out.set(id, id === TTL_ID ? renderTtl(Number(m[1])) : renderZone(m[1]!));
      }
    }
  }
  for (const line of lines) {
    const id = recordId(name, line, z);
    if (id && !out.has(id)) out.set(id, line);
  }
  return out;
}

/** A short id derived from text, so adopting the same line twice gives the same id. */
export function hashId(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return ((h1 * 0x200000 + (h2 >>> 11)) % 36 ** 6).toString(36).padStart(6, '0');
}

export interface Adoption {
  text: string;
  changed: boolean;
}

/**
 * Give every record in a file an id of its own:
 *  - a task or schedule typed by hand has none; it gets one if `adopt`
 *    agrees to the id it would get (otherwise it stays an ordinary line);
 *  - a line copied with its 🆔, in the same file or (`taken`) one that
 *    belongs to another file, gets a new one, so both copies survive.
 * The new id is derived from the file, the line and which such line it is,
 * so reading the same file again always gives the same ids.
 */
export function adoptIds(name: string, text: string, z: Zone, adopt: (id: string) => boolean, taken: (id: string) => boolean = () => false): Adoption {
  const split = splitLines(text);
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  let changed = false;
  const fresh = (line: string) => {
    const bare = line.replace(/\s*🆔\uFE0F?\s*[A-Za-z0-9_-]+/u, '').trimEnd();
    const n = counts.get(bare) ?? 0;
    counts.set(bare, n + 1);
    return hashId(`${name}\n${bare}\n${n}`);
  };
  /** A line's own id, once this file has claimed it. */
  const claim = (id: string) => {
    seen.add(id);
  };
  const lines = split.lines.map((line) => {
    const rec = name === CONFIG_FILE ? parseSchedule(line, z) : parseTask(line, z);
    if (!rec) return line;
    if (rec.id && !seen.has(rec.id) && !taken(rec.id)) {
      seen.add(rec.id);
      return line;
    }
    const id = fresh(line);
    if (!rec.id && !adopt(id)) return line;
    claim(id);
    changed = true;
    if (rec.id) return line.replace(/🆔\uFE0F?\s*[A-Za-z0-9_-]+/u, `🆔 ${id}`);
    // A schedule's id goes before its last-run stamp; a task's can go anywhere.
    const stamp = name === CONFIG_FILE ? /\s+✅\uFE0F?\s*\d{4}-\d\d-\d\d[ T]\d\d:\d\d\s*$/u.exec(line) : null;
    return stamp ? `${line.slice(0, stamp.index)} 🆔 ${id}${stamp[0].trimEnd()}` : `${line.trimEnd()} 🆔 ${id}`;
  });
  return changed ? { text: joinLines(lines, split), changed } : { text, changed };
}

/**
 * Rewrite a file so its records are exactly `want` (id -> line). Lines that
 * are not records stay untouched and in place; a record keeps its position,
 * a record missing from `want` is removed, and new ones go after the last
 * record (or at the end). Returns '' when nothing is left.
 */
export function updateFile(name: string, text: string, want: Map<string, string>, z: Zone): string {
  const records = new Map(want);
  let split = splitLines(text);
  let lines = split.lines;
  if (name === CONFIG_FILE) {
    if (!lines.length) {
      split = splitLines(CONFIG_TEMPLATE);
      lines = split.lines;
    }
    for (const [id, re] of FRONT) {
      const line = records.get(id);
      records.delete(id);
      if (line === undefined) continue;
      const end = frontMatterEnd(lines);
      if (end < 0) lines.unshift('---', line, '---');
      else {
        const at = lines.findIndex((l, i) => i > 0 && i < end && re.test(l));
        if (at >= 0) lines[at] = line;
        else lines.splice(end, 0, line);
      }
    }
  }
  const out: string[] = [];
  const used = new Set<string>();
  let last = -1;
  for (const line of lines) {
    const id = recordId(name, line, z);
    if (id === null) {
      out.push(line);
      continue;
    }
    const wanted = records.get(id);
    if (wanted === undefined || used.has(id)) continue;
    used.add(id);
    out.push(wanted);
    last = out.length - 1;
  }
  const fresh = [...records].filter(([id]) => !used.has(id)).map(([, line]) => line);
  if (fresh.length) {
    if (last >= 0) out.splice(last + 1, 0, ...fresh);
    else {
      // Join an existing list; after anything else, start a new one below a blank line.
      const lastLine = out[out.length - 1];
      if (lastLine !== undefined && lastLine.trim() !== '' && !/^\s*[-*] /.test(lastLine)) out.push('');
      out.push(...fresh);
    }
  }
  while (out.length && out[out.length - 1]!.trim() === '') out.pop();
  return joinLines(out, split);
}
