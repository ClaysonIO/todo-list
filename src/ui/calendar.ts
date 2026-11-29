import { addDays, calendarEntries, KIND_ORDER, monthGrid, monthStart, startOfDay, taskOptions, type CalendarEntry, type EntryKind, type TaskFilter, type TaskOption } from '../calendar';
import { describeCron } from '../cron';
import { localDateKey } from '../store';
import type { State } from '../types';
import { clear, confirmDelete, formatTime, h, ICON_X, svg } from './dom';
import { timeLeftLabel } from './list';

export interface CalendarActions {
  /** Add `text` to the day containing `day`: today goes straight onto the list, later days are planned. */
  add(text: string, day: number): void;
  deletePlanned(id: string): void;
}

const KIND_LABEL: Record<EntryKind, string> = {
  open: 'Open',
  planned: 'Planned',
  recurring: 'Recurring',
  done: 'Done',
  missed: 'Missed',
};

const ICON_UP = '<path d="M6 15l6-6 6 6"/>';
const ICON_DOWN = '<path d="M6 9l6 6 6-6"/>';
const SWIPE_PX = 40;

// View state survives re-renders and route changes within a session.
let viewMonth = monthStart(Date.now());
let selected: number | null = startOfDay(Date.now());
/** Show only this task's entries, and fill its days instead of dotting them. */
let filter: TaskFilter = { query: '', exact: false };

let root: HTMLElement;
let state: State;
let actions: CalendarActions;

export function renderCalendar(el: HTMLElement, s: State, a: CalendarActions, slide: 'next' | 'prev' | null = null): void {
  root = el;
  state = s;
  actions = a;
  const draft = root.querySelector<HTMLInputElement>('.cal-add input')?.value ?? '';
  clear(root);

  const isCurrentMonth = viewMonth === monthStart(Date.now());
  root.append(
    h(
      'div',
      { class: 'page-head cal-head' },
      h('h1', {}, new Date(viewMonth).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })),
      h(
        'div',
        { class: 'cal-nav' },
        isCurrentMonth ? null : h('button', { class: 'btn ghost', type: 'button', onclick: () => goToday() }, 'Today'),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Previous month', onclick: () => shift(-1) }, svg(ICON_UP)),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Next month', onclick: () => shift(1) }, svg(ICON_DOWN)),
      ),
    ),
    renderFilter(),
    h('div', { class: 'cal-body' }),
  );
  renderBody(slide, draft);
}

/** The month grid, legend and day detail. Rebuilt on its own while the filter box is being typed in. */
function renderBody(slide: 'next' | 'prev' | null = null, draft = root.querySelector<HTMLInputElement>('.cal-add input')?.value ?? ''): void {
  const body = root.querySelector<HTMLElement>('.cal-body');
  if (!body) return;
  clear(body);

  const now = Date.now();
  const today = startOfDay(now);
  const days = monthGrid(viewMonth);
  const filtering = filter.query.trim() !== '';
  const entries = calendarEntries(state, days[0]!, addDays(days[days.length - 1]!, 1), now, filtering ? filter : undefined);
  const month = new Date(viewMonth).getMonth();

  const weekdays = h('div', { class: 'cal-week', 'aria-hidden': 'true' });
  for (let i = 0; i < 7; i++) {
    weekdays.append(h('span', {}, new Date(2026, 0, 4 + i).toLocaleDateString(undefined, { weekday: 'narrow' })));
  }

  const grid = h('div', { class: `cal-grid${slide ? ` slide-${slide}` : ''}`, role: 'grid', style: `--rows:${days.length / 7}` });
  for (const day of days) {
    const list = entries.get(localDateKey(day)) ?? [];
    const kinds = KIND_ORDER.filter((k) => list.some((e) => e.kind === k));
    const date = new Date(day);
    const cls = ['cal-day'];
    if (date.getMonth() !== month) cls.push('other');
    if (day === today) cls.push('today');
    if (day === selected) cls.push('sel');
    // Filtered: the whole square takes the colour of the day's leading kind.
    if (filtering && kinds.length) cls.push('fill', kinds[0]!);
    const label = `${date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}${list.length ? `, ${list.length} task${list.length === 1 ? '' : 's'}` : ''}`;
    grid.append(
      h(
        'button',
        { class: cls.join(' '), type: 'button', role: 'gridcell', 'aria-label': label, 'aria-selected': day === selected ? 'true' : 'false', onclick: () => select(day) },
        h('span', { class: 'num' }, String(date.getDate())),
        filtering ? null : h('span', { class: 'dots' }, ...kinds.map((k) => h('i', { class: `dot ${k}` }))),
      ),
    );
  }
  attachSwipe(grid);

  const legend = h('div', { class: 'cal-legend' });
  for (const k of KIND_ORDER) legend.append(h('span', {}, h('i', { class: `dot ${k}` }), KIND_LABEL[k]));

  body.append(h('div', { class: 'cal' }, weekdays, grid), legend);

  if (selected !== null && monthStart(selected) === viewMonth) {
    body.append(renderDay(selected, entries.get(localDateKey(selected)) ?? [], today, now, draft, filtering));
  } else {
    body.append(h('p', { class: 'empty' }, 'Tap a day to see its tasks.'));
  }
}

/**
 * Filter box with a picklist of every task name, scheduled tasks first.
 * Typing narrows the picklist and filters the calendar by partial match;
 * picking a task filters to exactly that task.
 */
function renderFilter(): HTMLElement {
  const options = taskOptions(state);
  const input = h('input', {
    type: 'text',
    role: 'combobox',
    placeholder: 'Filter by task',
    'aria-label': 'Filter by task',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': 'cal-suggest',
    enterkeyhint: 'search',
    autocapitalize: 'off',
    autocomplete: 'off',
    spellcheck: 'false',
    value: filter.query,
  }) as HTMLInputElement;
  const clearBtn = h('button', { class: 'del', type: 'button', 'aria-label': 'Clear filter', title: 'Clear filter', hidden: !filter.query }, svg(ICON_X));
  const list = h('ul', { class: 'cal-suggest', id: 'cal-suggest', role: 'listbox', 'aria-label': 'Tasks', hidden: true });
  let shown: TaskOption[] = [];
  let active = -1;

  const close = () => {
    list.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };
  const highlight = (index: number) => {
    active = index;
    [...list.children].forEach((li, i) => {
      li.classList.toggle('active', i === index);
      li.setAttribute('aria-selected', i === index ? 'true' : 'false');
      if (i === index) li.scrollIntoView({ block: 'nearest' });
    });
    if (index >= 0) input.setAttribute('aria-activedescendant', `cal-opt-${index}`);
    else input.removeAttribute('aria-activedescendant');
  };
  const pick = (o: TaskOption) => {
    filter = { query: o.text, exact: true };
    input.value = o.text;
    clearBtn.hidden = false;
    close();
    input.blur();
    renderBody();
  };
  const open = () => {
    const q = input.value.trim().toLowerCase();
    shown = options.filter((o) => o.text.toLowerCase().includes(q));
    clear(list);
    shown.forEach((o, i) => {
      list.append(
        h(
          'li',
          { id: `cal-opt-${i}`, role: 'option', 'aria-selected': 'false', onclick: () => pick(o) },
          h('span', { class: 't' }, o.text),
          o.scheduled ? h('span', { class: 'badge' }, 'Scheduled') : null,
        ),
      );
    });
    if (!shown.length) list.append(h('li', { class: 'none', role: 'presentation' }, options.length ? 'No matching tasks' : 'No tasks yet'));
    list.hidden = false;
    active = -1;
    input.setAttribute('aria-expanded', 'true');
    input.removeAttribute('aria-activedescendant');
  };

  // Keep focus in the box while the picklist is tapped or scrolled.
  list.addEventListener('pointerdown', (e) => e.preventDefault());
  input.addEventListener('focus', open);
  input.addEventListener('blur', close);
  input.addEventListener('input', () => {
    filter = { query: input.value, exact: false };
    clearBtn.hidden = !input.value;
    open();
    renderBody();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) open();
      if (shown.length) highlight((active + (e.key === 'ArrowDown' ? 1 : shown.length - (active < 0 ? 0 : 1))) % shown.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = shown[active];
      if (o) pick(o);
      else input.blur();
    } else if (e.key === 'Escape') {
      close();
    }
  });
  clearBtn.addEventListener('click', () => {
    filter = { query: '', exact: false };
    input.value = '';
    clearBtn.hidden = true;
    close();
    renderBody();
  });

  return h('div', { class: 'cal-filter' }, input, clearBtn, list);
}

function rerender(slide: 'next' | 'prev' | null = null): void {
  renderCalendar(root, state, actions, slide);
}

function select(day: number): void {
  selected = day;
  const month = monthStart(day);
  const slide = month === viewMonth ? null : month > viewMonth ? 'next' : 'prev';
  viewMonth = month;
  rerender(slide);
}

function shift(by: number): void {
  viewMonth = monthStart(viewMonth, by);
  const today = startOfDay(Date.now());
  selected = viewMonth === monthStart(today) ? today : null;
  rerender(by > 0 ? 'next' : 'prev');
}

function goToday(): void {
  select(startOfDay(Date.now()));
}

/** Swipe up for the next month, down for the previous one. A mouse wheel does the same. */
function attachSwipe(grid: HTMLElement): void {
  let start: { id: number; x: number; y: number } | null = null;
  grid.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    start = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  const end = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    start = null;
    if (Math.abs(dy) < SWIPE_PX || Math.abs(dy) < Math.abs(dx)) return;
    // Swallow the click the browser may deliver to the day under the finger.
    grid.addEventListener('click', (ev) => ev.stopPropagation(), { capture: true, once: true });
    setTimeout(() => shift(dy < 0 ? 1 : -1), 0);
  };
  grid.addEventListener('pointerup', end);
  grid.addEventListener('pointercancel', () => (start = null));

  let wheelAt = 0;
  grid.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (Math.abs(e.deltaY) < 10 || e.timeStamp - wheelAt < 400) return;
      wheelAt = e.timeStamp;
      shift(e.deltaY > 0 ? 1 : -1);
    },
    { passive: false },
  );
}

function renderDay(day: number, list: CalendarEntry[], today: number, now: number, draft: string, filtering: boolean): HTMLElement {
  const wrap = h('section', { class: 'cal-detail' });
  const heading = new Date(day).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  wrap.append(h('h2', {}, `${day === today ? `Today · ${heading}` : heading}${list.length ? ` · ${list.length}` : ''}`));

  const card = h('div', { class: 'card' });
  if (!list.length) {
    card.append(h('p', { class: 'hint', style: 'padding:12px;margin:0' }, filtering ? 'No matching tasks on this day.' : day < today ? 'Nothing on this day.' : 'Nothing planned yet.'));
  }
  for (const e of list) card.append(renderEntry(e, now));

  if (day >= today) {
    const input = h('input', {
      type: 'text',
      placeholder: day === today ? 'Add a todo for today' : `Add a task for ${new Date(day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`,
      'aria-label': 'New task for this day',
      autocapitalize: 'sentences',
      maxlength: 500,
      value: draft,
    }) as HTMLInputElement;
    const form = h('form', { class: 'cal-add', autocomplete: 'off' }, input, h('button', { class: 'btn', type: 'submit' }, 'Add'));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (!input.value.trim()) return;
      actions.add(input.value, day);
      input.value = '';
      rerender();
      root.querySelector<HTMLInputElement>('.cal-add input')?.focus();
    });
    card.append(form);
  }
  wrap.append(card);
  return wrap;
}

function renderEntry(e: CalendarEntry, now: number): HTMLElement {
  let meta: string;
  switch (e.kind) {
    case 'open':
      meta = `${timeLeftLabel(e.expiresAt ?? now, now).text} left`;
      break;
    case 'done':
      meta = formatTime(e.at);
      break;
    case 'missed':
      meta = `added ${formatTime(e.at)}`;
      break;
    case 'recurring':
      meta = `${formatTime(e.at)} · ${describeCron(e.cron ?? '')}`;
      break;
    case 'planned':
      meta = 'one-off';
      break;
  }
  return h(
    'div',
    { class: `cal-entry ${e.kind}` },
    h('i', { class: `dot ${e.kind}` }),
    h('div', { class: 'body' }, h('div', { class: 't' }, e.text), h('div', { class: 'meta' }, `${KIND_LABEL[e.kind]} · ${meta}`)),
    e.kind === 'planned'
      ? h(
          'button',
          {
            class: 'del',
            type: 'button',
            'aria-label': 'Delete',
            title: 'Delete',
            onclick: (ev) =>
              confirmDelete(ev.currentTarget as HTMLButtonElement, () => {
                actions.deletePlanned(e.id);
                rerender();
              }),
          },
          svg(ICON_X),
        )
      : null,
  );
}
