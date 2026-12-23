import { describe, expect, it } from 'vitest';
import { addItem, addPlanned, addSchedule, clearExpired, deleteItem, emptyState, setTtlHours, sweep, toggleItem } from '../src/store';
import { Engine, workDay } from '../src/sync/engine';
import { GitHub } from '../src/sync/github';
import { CONFIG_KEY, noteDeleted, type KeyValue } from '../src/sync/local';
import { adoptIds, parseTask, renderTask, updateFile } from '../src/sync/markdown';
import type { State } from '../src/types';
import { FakeGitHub } from './fake-github';

const H = 3_600_000;
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function memory(): KeyValue {
  const map = new Map<string, string>([[CONFIG_KEY, '{}']]);
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

/** A device: its own state, bookkeeping and clock, talking to a shared fake GitHub. */
function device(server: FakeGitHub, folder = 'todo') {
  const dev = {
    state: emptyState() as State,
    kv: memory(),
    now: at(23, 9),
    pulls: 0,
    engine: null as unknown as Engine,
    sync: () => dev.engine.sync(),
    remove(id: string) {
      deleteItem(dev.state, id);
      noteDeleted(id, dev.kv);
    },
  };
  dev.engine = new Engine({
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
  return dev;
}

describe('task lines', () => {
  it('round-trips a task with the due date last', () => {
    const line = renderTask({ id: 'abc', status: 'open', text: 'Buy milk', created: at(23, 8, 2), due: at(24, 8, 2) });
    expect(line).toBe('- [ ] Buy milk 🆔 abc ➕ 2026-12-23 08:02 📅 2026-12-24 08:02');
    expect(parseTask(line)).toEqual({ id: 'abc', status: 'open', text: 'Buy milk', created: at(23, 8, 2), due: at(24, 8, 2) });
  });
  it('writes when a task was checked or missed', () => {
    expect(renderTask({ id: 'a', status: 'done', text: 'x', created: at(23, 8), due: at(24, 8), done: at(23, 14, 30) })).toMatch(/^- \[x\] x .* ✅ 2026-12-23 14:30$/);
    expect(renderTask({ id: 'a', status: 'missed', text: 'x', created: at(22, 7), missed: at(23, 7) })).toBe('- [-] x 🆔 a ➕ 2026-12-22 07:00 ❌ 2026-12-23 07:00');
  });
  it('reads lines typed by hand and Obsidian date-only stamps', () => {
    expect(parseTask('- [ ] Call mum')).toEqual({ status: 'open', text: 'Call mum' });
    expect(parseTask('- [x] Call mum 📅 2026-12-24 ✅ 2026-12-23')).toMatchObject({ status: 'done', due: at(24, 0), done: at(23, 12), doneDateOnly: true });
    expect(parseTask('  - [ ] indented subtask')).toBeNull();
    expect(parseTask('- [>] forwarded')).toBeNull();
    expect(parseTask('Just a note')).toBeNull();
  });
  it('rewrites only its own lines in a file', () => {
    const text = adoptIds('2026-12-23.md', '# Wednesday\n\nSome notes.\n\n- [ ] one 🆔 a\n- [ ] two 🆔 b\n\n## Later\n- [ ] by hand\n', () => 'new');
    expect(text).toContain('- [ ] by hand 🆔 new');
    const out = updateFile('2026-12-23.md', text, new Map([['a', '- [x] one 🆔 a'], ['new', '- [ ] by hand 🆔 new'], ['c', '- [ ] three 🆔 c']]));
    expect(out).toBe('# Wednesday\n\nSome notes.\n\n- [x] one 🆔 a\n\n## Later\n- [ ] by hand 🆔 new\n- [ ] three 🆔 c\n');
    expect(updateFile('2026-12-23.md', '- [ ] one 🆔 a\n', new Map())).toBe('');
  });
});

describe('sync', () => {
  it('the day changes at 1 am', () => {
    expect(workDay(at(24, 0, 59))).toBe('2026-12-23');
    expect(workDay(at(24, 1))).toBe('2026-12-24');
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
    expect(config).toMatch(/^---\nttlHours: 48\n---\n/);
    expect(config).toMatch(/- \[x\] Bins 🔁 0 9 \* \* 1 🆔 \w+\n$/);
    expect(gh.log('todo/2026-12-23')).toEqual(['Todo: 4 changes', 'init']);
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
    expect(gh.pulls).toEqual([{ number: 1, head: 'todo/2026-12-23', base: 'main', state: 'closed', title: 'Todo 2026-12-23' }]);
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
});
