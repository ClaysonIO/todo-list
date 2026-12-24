import { beforeEach, describe, expect, it } from 'vitest';
import { addItem, addPlanned, addSchedule, clearExpired, deleteItem, deletePlanned, editItem, emptyState, renewItem, scheduledItemId, setTtlHours, sweep, toggleItem } from '../src/store';
import { Engine, workDay } from '../src/sync/engine';
import { GitHub } from '../src/sync/github';
import { CONFIG_KEY, noteDeleted, noteTouched, saveConfig, type KeyValue } from '../src/sync/local';
import { adoptIds, parseSchedule, parseTask, renderSchedule, renderTask, updateFile } from '../src/sync/markdown';
import { closeDayCron } from '../src/sync/workflow';
import { keepPlannedDates, zone } from '../src/sync/zone';
import type { Item, State } from '../src/types';
import { FakeGitHub } from './fake-github';

const H = 3_600_000;
const LONDON = 'Europe/London';
const NEW_YORK = 'America/New_York';
/** A moment in December 2026, London time (which is UTC then). */
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour, minute);
const Z = zone(LONDON);

beforeEach(() => {
  process.env.TZ = LONDON;
});

function memory(): KeyValue {
  const map = new Map<string, string>([[CONFIG_KEY, '{}']]);
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

interface Device {
  state: State;
  kv: KeyValue;
  now: number;
  pulls: number;
  engine: Engine;
  sync(): ReturnType<Engine['sync']>;
  touch(...ids: string[]): void;
  add(text: string, when?: number): Item;
  toggle(id: string, when?: number): void;
  edit(id: string, text: string): void;
  renew(id: string, when?: number): void;
  remove(id: string): void;
  tick(when: number): void;
  reconnect(): void;
  texts(): string[];
}

/** A device: its own state, bookkeeping and clock, talking to a shared fake GitHub. */
function device(server: FakeGitHub, folder = 'todo'): Device {
  const connect = () =>
    new Engine({
      state: dev.state,
      gh: new GitHub(server.repo, async () => 'token', (url, init) => server.fetch(url, init)),
      repo: server.repo,
      folder,
      base: 'main',
      kv: dev.kv,
      onPulled: () => void dev.pulls++,
      now: () => dev.now,
      wait: async () => {},
    });
  const dev: Device = {
    state: emptyState(),
    kv: memory(),
    now: at(23, 9),
    pulls: 0,
    engine: null as unknown as Engine,
    sync: () => dev.engine.sync(),
    /** What the app does on every user action: change state, then note which record was touched. */
    touch: (...ids: string[]) => noteTouched(ids, dev.kv),
    add(text: string, when = dev.now) {
      const item = addItem(dev.state, text, when)!;
      dev.touch(item.id);
      return item;
    },
    toggle(id: string, when = dev.now) {
      toggleItem(dev.state, id, when);
      dev.touch(id);
    },
    edit(id: string, text: string) {
      editItem(dev.state, id, text);
      dev.touch(id);
    },
    renew(id: string, when = dev.now) {
      renewItem(dev.state, id, when);
      dev.touch(id);
    },
    remove(id: string) {
      deleteItem(dev.state, id);
      deletePlanned(dev.state, id);
      noteDeleted(id, dev.kv);
    },
    /** Time passes: the app's periodic housekeeping runs. Nothing here is a user edit. */
    tick(when: number) {
      dev.now = when;
      sweep(dev.state, when);
    },
    /** Disconnect in Settings, then connect to the same repository again. */
    reconnect() {
      saveConfig(null, dev.kv);
      dev.kv.setItem(CONFIG_KEY, '{}');
      dev.engine = connect();
    },
    texts: () => dev.state.items.map((i) => i.text),
  };
  dev.engine = connect();
  return dev;
}

describe('task lines', () => {
  it('round-trips a task with the due date last', () => {
    const line = renderTask({ id: 'abc', status: 'open', text: 'Buy milk', created: at(23, 8, 2), due: at(24, 8, 2) }, Z);
    expect(line).toBe('- [ ] Buy milk 🆔 abc ➕ 2026-12-23 08:02 📅 2026-12-24 08:02');
    expect(parseTask(line, Z)).toEqual({ id: 'abc', status: 'open', text: 'Buy milk', created: at(23, 8, 2), due: at(24, 8, 2) });
  });
  it('writes when a task was checked or missed', () => {
    expect(renderTask({ id: 'a', status: 'done', text: 'x', created: at(23, 8), due: at(24, 8), done: at(23, 14, 30) }, Z)).toMatch(/^- \[x\] x .* ✅ 2026-12-23 14:30$/);
    expect(renderTask({ id: 'a', status: 'missed', text: 'x', created: at(22, 7), missed: at(23, 7) }, Z)).toBe('- [-] x 🆔 a ➕ 2026-12-22 07:00 ❌ 2026-12-23 07:00');
  });
  it('reads lines typed by hand and Obsidian date-only stamps', () => {
    expect(parseTask('- [ ] Call mum', Z)).toEqual({ status: 'open', text: 'Call mum' });
    expect(parseTask('- [x] Call mum 📅 2026-12-24 ✅ 2026-12-23', Z)).toMatchObject({ status: 'done', due: at(24, 23, 59), done: at(23, 12), doneDateOnly: true });
    expect(parseTask('  - [ ] indented subtask', Z)).toBeNull();
    expect(parseTask('- [>] forwarded', Z)).toBeNull();
    expect(parseTask('Just a note', Z)).toBeNull();
  });
  it('rewrites only its own lines in a file', () => {
    const { text, changed } = adoptIds('2026-12-23.md', '# Wednesday\n\nSome notes.\n\n- [ ] one 🆔 a\n- [ ] two 🆔 b\n\n## Later\n- [ ] by hand\n', Z, () => true);
    expect(changed).toBe(true);
    const id = /- \[ \] by hand 🆔 (\w{6})\n/.exec(text)![1]!;
    const out = updateFile('2026-12-23.md', text, new Map([['a', '- [x] one 🆔 a'], [id, `- [ ] by hand 🆔 ${id}`], ['c', '- [ ] three 🆔 c']]), Z);
    expect(out).toBe(`# Wednesday\n\nSome notes.\n\n- [x] one 🆔 a\n\n## Later\n- [ ] by hand 🆔 ${id}\n- [ ] three 🆔 c\n`);
    expect(updateFile('2026-12-23.md', '- [ ] one 🆔 a\n', new Map(), Z)).toBe('');
  });
  it('gives a hand-written line the same id every time, and copies an id of their own', () => {
    const file = '- [ ] Call mum\n- [ ] Call mum\n- [ ] one 🆔 a\n- [ ] one again 🆔 a\n';
    const first = adoptIds('2026-12-23.md', file, Z, () => true).text;
    expect(adoptIds('2026-12-23.md', file, Z, () => true).text).toBe(first);
    const ids = [...first.matchAll(/🆔 (\w+)/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(4);
    expect(ids[2]).toBe('a');
    // Not adopted: left exactly as written.
    expect(adoptIds('2026-12-23.md', '- [ ] Call mum\n', Z, () => false)).toEqual({ text: '- [ ] Call mum\n', changed: false });
  });
  it('keeps a task\'s identity when text is typed after its markers', () => {
    const t = parseTask('- [ ] Buy milk 🆔 k3f9x2 ➕ 2026-12-23 08:02 📅 2026-12-24 08:02 #errand ^ref', Z)!;
    expect(t).toMatchObject({ id: 'k3f9x2', text: 'Buy milk #errand ^ref', created: at(23, 8, 2), due: at(24, 8, 2) });
    expect(renderTask({ ...t, id: t.id! }, Z)).toBe('- [ ] Buy milk #errand ^ref 🆔 k3f9x2 ➕ 2026-12-23 08:02 📅 2026-12-24 08:02');
  });
  it('keeps markers that are part of the words', () => {
    for (const text of ['Pay rent 📅 2026-12-31', 'Tick ✅ 2026-12-01 10:00 boxes', 'id is 🆔 abc123', 'plan ⏳ 2026-12-30', '🔁 weekly 🔁 0 9 * * 1']) {
      const line = renderTask({ id: 'k3f9x2', status: 'open', text, created: at(23, 8), due: at(24, 8) }, Z);
      expect(parseTask(line, Z)).toEqual({ id: 'k3f9x2', status: 'open', text, created: at(23, 8), due: at(24, 8) });
      const sched = renderSchedule({ id: 'd4r8vj', text, cron: '0 9 * * 1', enabled: true, lastFired: at(21, 9) }, Z);
      expect(parseSchedule(sched, Z)).toEqual({ id: 'd4r8vj', text, cron: '0 9 * * 1', enabled: true, lastFired: at(21, 9) });
    }
    // Typed by hand in Obsidian, the same characters are a due date.
    expect(parseTask('- [ ] Pay rent 📅 2026-12-31', Z)).toMatchObject({ text: 'Pay rent', due: at(31, 23, 59) });
  });
  it('keeps a file\'s line endings and trailing blank lines', () => {
    const out = updateFile('2026-12-23.md', 'Notes\r\n- [ ] one 🆔 a\r\n\r\n\r\n', new Map([['a', '- [x] one 🆔 a']]), Z);
    expect(out).toBe('Notes\r\n- [x] one 🆔 a\r\n\r\n\r\n');
  });
  it('writes the same text for a moment whatever zone the device is in', () => {
    const line = renderTask({ id: 'a', status: 'open', text: 'x', created: at(23, 8, 2), due: Date.UTC(2027, 5, 30, 23, 30) }, Z);
    expect(line).toBe('- [ ] x 🆔 a ➕ 2026-12-23 08:02 📅 2027-07-01 00:30');
    process.env.TZ = NEW_YORK;
    expect(renderTask({ id: 'a', status: 'open', text: 'x', created: at(23, 8, 2), due: Date.UTC(2027, 5, 30, 23, 30) }, zone(LONDON))).toBe(line);
    expect(parseTask(line, zone(LONDON))).toMatchObject({ created: at(23, 8, 2), due: Date.UTC(2027, 5, 30, 23, 30) });
    // And across a clock change in the zone itself.
    const ny = zone(NEW_YORK);
    process.env.TZ = LONDON;
    for (const ts of [Date.UTC(2027, 2, 14, 6, 59), Date.UTC(2027, 2, 14, 7, 0), Date.UTC(2027, 10, 7, 5, 30), Date.UTC(2027, 10, 7, 7, 30)]) {
      const [d, t] = ny.stamp(ts).split(' ') as [string, string];
      const [y, m, day] = d.split('-').map(Number) as [number, number, number];
      const [h, mi] = t.split(':').map(Number) as [number, number];
      // 01:30 on the autumn night happens twice; either reading must name the same wall-clock time.
      expect(ny.stamp(ny.at(y, m, day, h, mi))).toBe(ny.stamp(ts));
    }
  });
});

describe('sync', () => {
  it('the day changes at 1 am', () => {
    expect(workDay(at(24, 0, 59), Z)).toBe('2026-12-23');
    expect(workDay(at(24, 1), Z)).toBe('2026-12-24');
    // In the repository's zone, wherever the device is.
    expect(workDay(at(24, 3), zone(NEW_YORK))).toBe('2026-12-23');
  });

  it('pushes the list to a day branch, leaving main alone', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    addItem(a.state, 'Buy milk', at(23, 8));
    addPlanned(a.state, 'Renew passport', at(30, 0), a.now);
    addSchedule(a.state, 'Bins', '0 9 * * 1', a.now);
    setTtlHours(a.state, 48);
    const r = await a.sync();
    expect(r.branch).toBe('todo/2026-12-23');
    expect(gh.read('main', 'todo/2026-12-23.md')).toBeNull();
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-23.md')).toMatch(/^- \[ \] Buy milk 🆔 \w+ ➕ 2026-12-23 08:00 📅 2026-12-24 08:00\n$/);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-30.md')).toMatch(/^- \[ \] Renew passport 🆔 \w+ ⏳ 2026-12-30\n$/);
    const config = gh.read('todo/2026-12-23', 'todo/config.md')!;
    expect(config).toMatch(/^---\nttlHours: 48\ntimezone: Europe\/London\n---\n/);
    expect(config).toMatch(/- \[x\] Bins 🔁 0 9 \* \* 1 🆔 \w+\n$/);
    expect(gh.log('todo/2026-12-23')).toEqual(['Todo: 5 changes', 'init']);
  });

  it('makes no commit and one request when nothing changed', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    addItem(a.state, 'Buy milk', at(23, 8));
    await a.sync();
    gh.calls = [];
    const r = await a.sync();
    expect(r).toMatchObject({ pulled: 0, pushed: 0 });
    expect(gh.calls).toEqual(['GET /git/matching-refs/heads/todo', 'GET /git/ref/heads/main']);
    expect(gh.log('todo/2026-12-23')).toHaveLength(2);
  });

  it('brings a second device up to date and merges changes from both', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const milk = addItem(a.state, 'Buy milk', at(23, 8))!;
    const bank = addItem(a.state, 'Call the bank', at(23, 8, 30))!;
    addSchedule(a.state, 'Bins', '0 9 * * 1', a.now);
    setTtlHours(a.state, 48);
    await a.sync();

    await b.sync();
    expect(b.state.items.map((i) => i.text).sort()).toEqual(['Buy milk', 'Call the bank']);
    expect(b.state.schedules.map((s) => [s.text, s.cron, s.enabled])).toEqual([['Bins', '0 9 * * 1', true]]);
    expect(b.state.ttlHours).toBe(48);
    expect(b.pulls).toBe(1);

    // Each device changes a different task, then both sync.
    toggleItem(a.state, milk.id, at(23, 10));
    b.state.items.find((i) => i.id === bank.id)!.text = 'Call the bank about the card';
    addItem(b.state, 'Post parcel', at(23, 10));
    await a.sync();
    await b.sync();
    await a.sync();
    for (const d of [a, b]) {
      expect(d.state.items.find((i) => i.id === milk.id)).toMatchObject({ done: true, doneAt: at(23, 10) });
      expect(d.state.items.find((i) => i.id === bank.id)!.text).toBe('Call the bank about the card');
      expect(d.state.items.map((i) => i.text)).toContain('Post parcel');
    }
    // Checked items stay behind open ones.
    expect(a.state.items[a.state.items.length - 1]!.id).toBe(milk.id);
  });

  it('a task closed on one device wins over an edit to it on another', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const milk = addItem(a.state, 'Buy milk', at(23, 8))!;
    await a.sync();
    await b.sync();
    toggleItem(a.state, milk.id, at(23, 10));
    b.state.items[0]!.text = 'Buy oat milk';
    await a.sync();
    await b.sync();
    expect(b.state.items[0]).toMatchObject({ text: 'Buy milk', done: true });
  });

  it('removes a deleted task everywhere, but clearing history stays on the device', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const milk = addItem(a.state, 'Buy milk', at(22, 8))!;
    const bank = addItem(a.state, 'Call the bank', at(23, 8))!;
    a.now = b.now = at(23, 9);
    sweep(a.state, a.now); // milk timed out: it is history now
    await a.sync();
    await b.sync();
    expect(b.state.expired.map((e) => e.id)).toEqual([milk.id]);

    a.remove(bank.id);
    clearExpired(a.state);
    await a.sync();
    await b.sync();
    expect(b.state.items).toHaveLength(0);
    expect(b.state.expired.map((e) => e.id)).toEqual([milk.id]);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-22.md')).toContain('- [-] Buy milk');
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-23.md')).toBeNull();
    // And it does not come back to the device that cleared it.
    await a.sync();
    expect(a.state.expired).toHaveLength(0);
  });

  it('adopts tasks typed into a file by hand and keeps other text', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const milk = addItem(a.state, 'Buy milk', at(23, 8))!;
    await a.sync();
    const file = gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!;
    gh.write('todo/2026-12-23', {
      'todo/2026-12-23.md': `# Notes\nRemember the receipt.\n\n${file.replace('- [ ]', '- [x]')}- [ ] Call mum\n`,
      'todo/2026-12-28.md': '- [ ] Book the dentist\n',
    });
    await a.sync();
    expect(a.state.items.find((i) => i.id === milk.id)).toMatchObject({ done: true, doneAt: a.now });
    const mum = a.state.items.find((i) => i.text === 'Call mum')!;
    expect(mum.expiresAt).toBe(a.now + 24 * H);
    expect(a.state.planned.map((p) => [p.text, p.at])).toEqual([['Book the dentist', at(28, 0)]]);
    const after = gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!;
    expect(after.startsWith('# Notes\nRemember the receipt.\n\n- [x] Buy milk')).toBe(true);
    expect(after).toContain(`- [ ] Call mum 🆔 ${mum.id} ➕ 2026-12-23 00:00 📅 2026-12-24 09:00\n`);
    expect(after).toContain('✅ 2026-12-23 09:00');
  });

  it('squashes a finished day into main through one pull request', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const milk = addItem(a.state, 'Buy milk', at(23, 8))!;
    await a.sync();
    toggleItem(a.state, milk.id, at(23, 10));
    await a.sync();
    addItem(a.state, 'Post parcel', at(23, 11));
    await a.sync();
    expect(gh.log('todo/2026-12-23')).toHaveLength(4);

    a.now = at(24, 7);
    sweep(a.state, a.now);
    addItem(a.state, 'Morning run', a.now);
    const r = await a.sync();
    expect(r.branch).toBe('todo/2026-12-24');
    expect(gh.log('main')).toEqual(['Todo 2026-12-23', 'init']);
    expect(gh.pulls).toEqual([{ number: 1, head: 'todo/2026-12-23', base: 'main', state: 'closed', title: 'Todo 2026-12-23', merged: true }]);
    expect([...gh.refs.keys()].sort()).toEqual(['main', 'todo/2026-12-24']);
    expect(gh.read('main', 'todo/2026-12-23.md')).toContain('- [x] Buy milk');
    expect(gh.read('main', 'todo/2026-12-24.md')).toBeNull();
    expect(gh.read('todo/2026-12-24', 'todo/2026-12-24.md')).toContain('Morning run');
    // Carried over: yesterday's open task is still on the list and still in yesterday's file.
    expect(a.state.items.map((i) => i.text)).toEqual(['Morning run', 'Post parcel']);
    expect(gh.read('todo/2026-12-24', 'todo/2026-12-23.md')).toContain('- [ ] Post parcel');
  });

  it('cooperates with the close-day workflow having merged first, and retries a slow merge', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    addItem(a.state, 'Buy milk', at(23, 8));
    await a.sync();
    a.now = b.now = at(24, 7);
    gh.squashNotReady = 2;
    await b.sync(); // b closes the day, as the workflow would
    expect(gh.log('main')).toEqual(['Todo 2026-12-23', 'init']);
    expect(b.state.items.map((i) => i.text)).toEqual(['Buy milk']);
    const r = await a.sync();
    expect(r).toMatchObject({ pulled: 0, pushed: 0 });
    expect(a.state.items.map((i) => i.text)).toEqual(['Buy milk']);
    expect(gh.pulls).toHaveLength(1);
  });

  it('picks up edits made on main during the day', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    addItem(a.state, 'Buy milk', at(23, 8));
    await a.sync();
    gh.write('main', { 'todo/2026-12-22.md': '- [ ] From Obsidian\n', 'journal/today.md': 'unrelated\n' });
    await a.sync();
    expect(a.state.items.map((i) => i.text)).toEqual(['From Obsidian', 'Buy milk']);
    // A commit elsewhere in the repository does not cause another merge.
    const commits = gh.log('todo/2026-12-23').length;
    gh.write('main', { 'journal/today.md': 'more\n' });
    await a.sync();
    expect(gh.log('todo/2026-12-23')).toHaveLength(commits);
  });

  it('resolves a conflict with main record by record', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const milk = addItem(a.state, 'Buy milk', at(23, 8))!;
    const bank = addItem(a.state, 'Call the bank', at(23, 8, 30))!;
    await a.sync();
    a.now = at(24, 7); // the day is squashed into main, a new one starts
    sweep(a.state, a.now);
    await a.sync();
    const onMain = gh.read('main', 'todo/2026-12-23.md')!;

    // The phone checks one task while the same file is edited on main: a note, a new task, another task ticked.
    toggleItem(a.state, milk.id, at(24, 7, 30));
    a.remove(bank.id);
    addItem(a.state, 'Post parcel', at(24, 7, 40));
    await a.sync();
    gh.write('main', { 'todo/2026-12-23.md': `Note from the desk\n${onMain}- [ ] Added at the desk\n` });
    a.now = at(24, 7, 50);
    await a.sync();

    expect(a.state.items.map((i) => i.text).sort()).toEqual(['Added at the desk', 'Buy milk', 'Post parcel']);
    const file = gh.read('todo/2026-12-24', 'todo/2026-12-23.md')!;
    expect(file).toContain('Note from the desk');
    expect(file).toContain('- [x] Buy milk');
    expect(file).toContain('- [ ] Added at the desk 🆔');
    expect(file).not.toContain('Call the bank');

    // The next morning it squashes cleanly.
    a.now = at(25, 7);
    await a.sync();
    expect(gh.log('main').slice(0, 2)).toEqual(['Todo 2026-12-24', 'edit']);
    expect(gh.read('main', 'todo/2026-12-23.md')).toBe(file);
    expect(gh.read('main', 'todo/2026-12-24.md')).toContain('Post parcel');
  });

  it('resolves a conflict found only when closing the day', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    addItem(a.state, 'Buy milk', at(23, 8));
    await a.sync();
    a.now = at(24, 7);
    sweep(a.state, a.now);
    await a.sync();
    addItem(a.state, 'Post parcel', at(24, 7, 40));
    await a.sync();
    gh.write('main', { 'todo/2026-12-24.md': '- [ ] Added at the desk\n' });
    a.now = at(25, 7);
    await a.sync();
    expect(gh.log('main')[0]).toBe('Todo 2026-12-24');
    const file = gh.read('main', 'todo/2026-12-24.md')!;
    expect(file).toContain('Added at the desk');
    expect(file).toContain('Post parcel');
    expect(a.state.items.map((i) => i.text)).toContain('Added at the desk');
  });

  it('two devices firing the same schedule add one task', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    addSchedule(a.state, 'Bins', '0 10 * * *', a.now);
    await a.sync();
    await b.sync();
    a.now = b.now = at(23, 10, 5);
    sweep(a.state, a.now);
    sweep(b.state, b.now);
    await a.sync();
    await b.sync();
    await a.sync();
    expect(a.state.items.map((i) => i.text)).toEqual(['Bins']);
    expect(b.state.items.map((i) => i.text)).toEqual(['Bins']);
  });

  it('retries when another device pushes in the middle of a sync', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    addItem(a.state, 'Buy milk', at(23, 8));
    await a.sync();
    await b.sync();
    addItem(a.state, 'From A', at(23, 9));
    addItem(b.state, 'From B', at(23, 9));
    // B's push lands between A reading the branch and A moving it.
    const real = gh.fetch;
    gh.fetch = async (url, init) => {
      if (init?.method === 'PATCH') {
        gh.fetch = real;
        await b.sync();
      }
      return real(url, init);
    };
    await a.sync();
    expect(gh.fetch).toBe(real);
    expect(a.state.items.map((i) => i.text).sort()).toEqual(['Buy milk', 'From A', 'From B']);
    await b.sync();
    expect(b.state.items.map((i) => i.text).sort()).toEqual(['Buy milk', 'From A', 'From B']);
  });

  // ---- A device that was away must not undo what was done elsewhere ----

  it('a timeout on a stale device does not override a check, a renewal or a delete made elsewhere', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const [checked, renewed, deleted] = [a.add('Checked on A', at(23, 8)), a.add('Renewed on A', at(23, 8)), a.add('Deleted on A', at(23, 8))];
    await a.sync();
    await b.sync();
    // A acts in the evening; B stays closed until the next afternoon, by when all three timers have run out.
    a.now = at(23, 20);
    a.toggle(checked.id);
    a.renew(renewed.id);
    a.remove(deleted.id);
    await a.sync();
    b.tick(at(24, 15));
    expect(b.state.expired.map((e) => e.done)).toEqual([false, false, false]); // all three look missed on B
    await b.sync();
    a.tick(at(24, 15));
    await a.sync();
    for (const d of [a, b]) {
      expect(d.state.expired.find((e) => e.id === checked.id)).toMatchObject({ done: true, doneAt: at(23, 20) });
      expect(d.state.items.find((i) => i.id === renewed.id)).toMatchObject({ done: false, expiresAt: at(24, 20) });
      expect([...d.state.items, ...d.state.expired].some((x) => x.id === deleted.id)).toBe(false);
    }
    const file = gh.read('main', 'todo/2026-12-23.md')!;
    expect(file).toContain('- [x] Checked on A');
    expect(file).toContain('- [ ] Renewed on A');
    expect(file).not.toContain('Deleted on A');
  });

  it('a planned task deleted elsewhere does not come back when its day arrives on a stale device', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const p = addPlanned(a.state, 'Dentist', at(24, 0), a.now)!;
    a.touch(p.id);
    await a.sync();
    await b.sync();
    a.remove(p.id);
    await a.sync();
    b.tick(at(24, 9)); // the day arrives: on B it joins the list
    expect(b.texts()).toEqual(['Dentist']);
    await b.sync();
    expect(b.texts()).toEqual([]);
    expect(gh.read('main', 'todo/2026-12-24.md')).toBeNull();
    expect([...gh.refs.keys()]).toEqual(['main']); // nothing left to push
  });

  it('a scheduled task deleted on one device is not added again by another firing the same run', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const s = addSchedule(a.state, 'Bins', '0 10 * * *', a.now);
    a.touch(s.id);
    await a.sync();
    await b.sync();
    a.tick(at(23, 10, 5));
    await a.sync();
    expect(gh.read('todo/2026-12-23', 'todo/config.md')).toContain(`- [x] Bins 🔁 0 10 * * * 🆔 ${s.id} ✅ 2026-12-23 10:00`);
    a.remove(scheduledItemId(s.id, at(23, 10)));
    await a.sync();
    // B never saw the task; it fires the same run when it is next opened.
    b.tick(at(23, 12));
    expect(b.texts()).toEqual(['Bins']);
    await b.sync();
    expect(b.texts()).toEqual([]);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-23.md')).toBeNull();
    // The next run is added as usual.
    b.tick(at(24, 10, 1));
    await b.sync();
    expect(b.texts()).toEqual(['Bins']);
  });

  // ---- Bookkeeping survives failures and reconnects ----

  it('disconnecting and connecting again keeps work that was not synced yet', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const [milk, bank] = [a.add('Buy milk', at(23, 8)), a.add('Call the bank', at(23, 8))];
    await a.sync();
    a.toggle(milk.id, at(23, 9));
    a.remove(bank.id);
    a.reconnect();
    await a.sync();
    expect(a.state.items.map((i) => [i.text, i.done])).toEqual([['Buy milk', true]]);
    const file = gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!;
    expect(file).toContain('- [x] Buy milk');
    expect(file).not.toContain('Call the bank');
  });

  it('a pull that was applied before a failed push is not mistaken for a local edit later', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    const milk = a.add('Buy milk', at(23, 8));
    await a.sync();
    await b.sync();
    a.edit(milk.id, 'Buy oat milk');
    await a.sync();
    // B takes that edit, but its own push (a new task) fails.
    b.add('From B', at(23, 9));
    const real = gh.fetch;
    gh.fetch = async (url, init) => (init?.method === 'POST' && url.endsWith('/git/trees') ? new Response('{"message":"Server Error"}', { status: 500 }) : real(url, init));
    await expect(b.sync()).rejects.toThrow('Server Error');
    gh.fetch = real;
    expect(b.texts()).toContain('Buy oat milk');
    // Meanwhile A edits it again. B must take the newer edit, not push its copy of the older one.
    a.edit(milk.id, 'Buy soy milk');
    await a.sync();
    await b.sync();
    await a.sync();
    for (const d of [a, b]) expect(d.texts().sort()).toEqual(['Buy soy milk', 'From B']);
  });

  it('a failed push after picking up a hand-written line does not duplicate it', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    a.add('Buy milk', at(23, 8));
    await a.sync();
    gh.write('todo/2026-12-23', { 'todo/2026-12-23.md': gh.read('todo/2026-12-23', 'todo/2026-12-23.md') + '- [ ] Call mum\n' });
    const real = gh.fetch;
    gh.fetch = async (url, init) => (init?.method === 'PATCH' ? new Response('{"message":"Server Error"}', { status: 500 }) : real(url, init));
    await expect(a.sync()).rejects.toThrow();
    gh.fetch = real;
    await a.sync();
    await a.sync();
    expect(a.texts().sort()).toEqual(['Buy milk', 'Call mum']);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!.match(/Call mum/g)).toHaveLength(1);
  });

  it('writes the id of a hand-written schedule back, so no device adds it twice', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    await a.sync();
    gh.write('todo/2026-12-23', { 'todo/config.md': gh.read('todo/2026-12-23', 'todo/config.md') + '- [x] Bins 🔁 0 9 * * 1\n' });
    await a.sync();
    expect(gh.read('todo/2026-12-23', 'todo/config.md')).toMatch(/- \[x\] Bins 🔁 0 9 \* \* 1 🆔 \w{6}\n/);
    setTtlHours(a.state, 12);
    a.touch('@ttlHours');
    await a.sync();
    await b.sync();
    expect(gh.read('todo/2026-12-23', 'todo/config.md')!.match(/Bins/g)).toHaveLength(1);
    expect(a.state.schedules.map((s) => s.text)).toEqual(['Bins']);
    expect(b.state.schedules.map((s) => s.text)).toEqual(['Bins']);
    expect(b.state.ttlHours).toBe(12);
  });

  // ---- The repository losing or refusing work ----

  it('restores a day whose branch was deleted before it was merged', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    a.add('Buy milk', at(23, 8));
    const s = addSchedule(a.state, 'Bins', '0 9 * * 1', a.now);
    a.touch(s.id);
    await a.sync();
    await b.sync();
    gh.refs.delete('todo/2026-12-23'); // someone closes the pull request and deletes the branch
    const r = await b.sync();
    expect(r.warning).toContain('was deleted before it was merged');
    expect(b.texts()).toEqual(['Buy milk']);
    expect(b.state.schedules).toHaveLength(1);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-23.md')).toContain('Buy milk');
    await a.sync();
    expect(a.texts()).toEqual(['Buy milk']);
    expect(a.state.schedules).toHaveLength(1);
  });

  it('never squashes without a commit that was pushed a moment before', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    a.add('Buy milk', at(23, 8));
    await a.sync();
    await b.sync();
    a.now = b.now = at(24, 7);
    b.add('Late addition', at(24, 0, 30));
    // B pushes to yesterday's branch just as A is about to squash it.
    const real = gh.fetch;
    gh.fetch = async (url, init) => {
      if (init?.method === 'PUT' && url.includes('/merge')) {
        gh.fetch = real;
        gh.write('todo/2026-12-23', { 'todo/2026-12-24.md': '- [ ] Late addition 🆔 zzzzzz ➕ 2026-12-24 00:30 📅 2026-12-25 00:30\n' });
      }
      return real(url, init);
    };
    await a.sync();
    expect(gh.read('main', 'todo/2026-12-24.md')).toContain('Late addition');
    expect(a.texts()).toContain('Late addition');
  });

  it('keeps syncing when GitHub refuses to merge a finished day', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const b = device(gh);
    a.add('Buy milk', at(23, 8));
    await a.sync();
    gh.squashForbidden = true;
    a.now = b.now = at(24, 7);
    a.add('Next day', at(24, 7));
    const r = await a.sync();
    expect(r.branch).toBe('todo/2026-12-23');
    expect(r.warning).toContain('GitHub would not merge todo/2026-12-23');
    await b.sync();
    expect(b.texts().sort()).toEqual(['Buy milk', 'Next day']);
    // Once the repository allows it, the backlog is squashed and a new day starts.
    gh.squashForbidden = false;
    a.add('And another', at(24, 8));
    const again = await a.sync();
    expect(again.warning).toBeUndefined();
    expect(again.branch).toBe('todo/2026-12-24');
    expect(gh.log('main')[0]).toBe('Todo 2026-12-23');
    expect(gh.read('main', 'todo/2026-12-24.md')).toContain('Next day');
  });

  it('does not follow a branch dated in the future', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    gh.write('main', { 'README.md': 'hi\n' });
    gh.refs.set('todo/2030-01-01', gh.refs.get('main')!);
    a.add('Buy milk', at(23, 8));
    const r = await a.sync();
    expect(r.branch).toBe('todo/2026-12-23');
    expect(r.warning).toContain('dated in the future');
  });

  // ---- Files that are not only ours ----

  it('does not replace an old day file it never read when something is added to it', async () => {
    const gh = new FakeGitHub();
    gh.write('main', { 'todo/2026-06-01.md': '# 1 June\nA long note.\n\n- [ ] an old checkbox\n' });
    const a = device(gh);
    a.add('Buy milk', at(23, 8));
    await a.sync();
    // A CSV import brings in history from June.
    a.state.expired.push({ id: 'june01', text: 'Imported', createdAt: Date.UTC(2026, 5, 1, 9), expiredAt: Date.UTC(2026, 5, 2, 9), done: false, doneAt: null, reason: 'timer' });
    a.touch('june01');
    await a.sync();
    expect(gh.read('todo/2026-12-23', 'todo/2026-06-01.md')).toBe('# 1 June\nA long note.\n\n- [ ] an old checkbox\n- [-] Imported 🆔 june01 ➕ 2026-06-01 10:00 ❌ 2026-06-02 10:00\n');
  });

  it('leaves the checkboxes of existing notes alone, picking up hand-written tasks from yesterday on', async () => {
    const gh = new FakeGitHub();
    gh.write('main', {
      'todo/2026-12-01.md': '- [ ] three weeks old\n',
      'todo/2026-12-21.md': '- [ ] two days old\n',
      'todo/2026-12-22.md': '- [ ] yesterday\n',
      'todo/2026-12-23.md': '- [ ] today\n',
    });
    const a = device(gh);
    await a.sync();
    expect(a.texts().sort()).toEqual(['today', 'yesterday']);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-01.md')).toBe('- [ ] three weeks old\n');
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-21.md')).toBe('- [ ] two days old\n');
    // Still alone once those tasks have timed out and their files are rewritten.
    a.tick(at(24, 12));
    await a.sync();
    expect(gh.read('todo/2026-12-24', 'todo/2026-12-21.md')).toBe('- [ ] two days old\n');
    expect(gh.read('todo/2026-12-24', 'todo/2026-12-22.md')).toMatch(/^- \[-\] yesterday 🆔 \w{6} ➕ /);
  });

  it('keeps both copies when a line is copied, id and all, into another day', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const milk = a.add('Buy milk', at(23, 8));
    await a.sync();
    const line = gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!;
    gh.write('todo/2026-12-23', { 'todo/2026-12-24.md': line });
    await a.sync();
    expect(a.texts()).toEqual(['Buy milk', 'Buy milk']);
    expect(new Set(a.state.items.map((i) => i.id)).size).toBe(2);
    a.remove(milk.id);
    await a.sync();
    expect(a.texts()).toEqual(['Buy milk']);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-23.md')).toBeNull();
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-24.md')).toContain('Buy milk');
  });

  it('a tag typed after a task in Obsidian becomes part of it, not a new task', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const milk = a.add('Buy milk', at(23, 8));
    await a.sync();
    gh.write('todo/2026-12-23', { 'todo/2026-12-23.md': gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!.replace('\n', ' #errand\n') });
    await a.sync();
    expect(a.state.items).toEqual([{ ...milk, text: 'Buy milk #errand', createdAt: at(23, 8), expiresAt: at(24, 8) }]);
  });

  it('a due date typed without a time lasts to the end of that day', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    gh.write('main', { 'todo/2026-12-23.md': '- [ ] Call mum 📅 2026-12-23\n' });
    await a.sync();
    expect(a.state.items.map((i) => [i.text, i.expiresAt])).toEqual([['Call mum', at(23, 23, 59)]]);
  });

  // ---- Time zones ----

  it('a device in another time zone writes the same text and changes nothing else', async () => {
    const gh = new FakeGitHub();
    const a = device(gh);
    const milk = a.add('Buy milk', at(23, 8));
    const p = addPlanned(a.state, 'Dentist', new Date(2026, 11, 30).getTime(), a.now)!;
    a.touch(p.id);
    await a.sync();
    const before = gh.log('todo/2026-12-23').length;

    process.env.TZ = NEW_YORK;
    const b = device(gh);
    await b.sync();
    expect(b.state.items[0]).toMatchObject({ createdAt: at(23, 8), expiresAt: at(24, 8) });
    // The planned task is on the 30th there too, at that zone's own midnight.
    expect(b.state.planned.map((x) => x.at)).toEqual([new Date(2026, 11, 30).getTime()]);
    expect(gh.log('todo/2026-12-23')).toHaveLength(before); // nothing rewritten
    b.edit(milk.id, 'Buy oat milk');
    b.add('From New York', at(23, 9, 30));
    await b.sync();
    const file = gh.read('todo/2026-12-23', 'todo/2026-12-23.md')!;
    expect(file).toContain('- [ ] Buy oat milk 🆔 ' + milk.id + ' ➕ 2026-12-23 08:00 📅 2026-12-24 08:00');
    expect(file).toMatch(/- \[ \] From New York 🆔 \w+ ➕ 2026-12-23 09:30 📅 2026-12-24 09:30/);
    expect(gh.read('todo/2026-12-23', 'todo/2026-12-30.md')).toContain('⏳ 2026-12-30');

    // The same phone travelling: its planned task stays on its date.
    process.env.TZ = LONDON;
    const moved = [{ at: new Date(2026, 11, 30).getTime() }];
    Object.defineProperty(globalThis, 'localStorage', { value: memory(), configurable: true });
    expect(keepPlannedDates(moved)).toBe(false); // first run only records the zone
    process.env.TZ = NEW_YORK;
    expect(keepPlannedDates(moved)).toBe(true);
    expect(moved[0]!.at).toBe(new Date(2026, 11, 30).getTime());
    Reflect.deleteProperty(globalThis, 'localStorage');
  });

  it('schedules the close-day workflow for the small hours of the repository zone', () => {
    expect(closeDayCron(LONDON, at(23, 12))).toBe('20 1,2,3,4 * * *');
    expect(closeDayCron(NEW_YORK, at(23, 12))).toBe('20 6,7,8,9 * * *');
    expect(closeDayCron('Asia/Kolkata', at(23, 12))).toBe('50 19,20,21,22 * * *');
  });
});
