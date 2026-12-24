import { moveItem, visibleItems } from '../store';
import type { Item, State } from '../types';
import { clear, confirmDelete, h, ICON_X, svg } from './dom';

export interface ListActions {
  toggle(id: string): void;
  edit(id: string, text: string): void;
  remove(id: string): void;
  renew(id: string): void;
  /** Set the timer to run out `hours` from now. */
  setHoursLeft(id: string, hours: number): void;
  reordered(): void;
}

const ICON_HANDLE = '<circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/>';
const ICON_CLOCK = '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';

export function timeLeftLabel(expiresAt: number, now: number): { text: string; cls: string } {
  const ms = Math.max(0, expiresAt - now);
  const hours = ms / 3_600_000;
  const text = hours >= 1 ? `${Math.round(hours)}h` : `${Math.max(1, Math.ceil(ms / 60_000))}m`;
  const cls = hours < 1 ? 'crit' : hours < 6 ? 'low' : '';
  return { text, cls };
}

let listEl: HTMLUListElement;
let emptyEl: HTMLElement;
let editingId: string | null = null;

/** True while a row is being edited or dragged: rebuilding the list now would throw that away. */
export function listBusy(): boolean {
  return editingId !== null || document.querySelector('.list .dragging') !== null;
}

export function mountList(list: HTMLUListElement, empty: HTMLElement): void {
  listEl = list;
  emptyEl = empty;
}

export function renderList(state: State, actions: ListActions, now = Date.now()): void {
  const items = visibleItems(state);
  clear(listEl);
  emptyEl.hidden = items.length > 0;
  const frag = document.createDocumentFragment();
  for (const item of items) frag.append(renderRow(item, state, actions, now));
  listEl.append(frag);
}

/** Update only the countdown labels; no DOM rebuild. */
export function refreshTimers(state: State, now = Date.now()): void {
  const byId = new Map(state.items.map((i) => [i.id, i]));
  for (const btn of listEl.querySelectorAll<HTMLButtonElement>('.timer')) {
    const item = byId.get(btn.dataset.id ?? '');
    if (item) applyTimer(btn, item, now, state.ttlHours);
  }
}

function applyTimer(btn: HTMLButtonElement, item: Item, now: number, ttlHours: number): void {
  const { text, cls } = timeLeftLabel(item.expiresAt, now);
  const label = btn.querySelector('.left');
  if (label && label.textContent !== text) label.textContent = text;
  btn.classList.toggle('low', cls === 'low');
  btn.classList.toggle('crit', cls === 'crit');
  btn.title = `Expires ${new Date(item.expiresAt).toLocaleString()} · tap to renew for ${ttlHours}h · hold to set`;
}

function renderRow(item: Item, state: State, actions: ListActions, now: number): HTMLLIElement {
  const timer = h(
    'button',
    {
      class: 'timer',
      type: 'button',
      'data-id': item.id,
      'aria-label': 'Renew timer. Press and hold to set the hours remaining',
      onclick: (e) => {
        // The click that ends a press-and-hold must not also renew.
        if (wasHeld()) return;
        const btn = e.currentTarget as HTMLButtonElement;
        actions.renew(item.id);
        btn.classList.remove('pulse');
        void btn.offsetWidth; // restart animation
        btn.classList.add('pulse');
        setTimeout(() => btn.classList.remove('pulse'), 450);
      },
    },
    svg(ICON_CLOCK),
    h('span', { class: 'left' }, ''),
  ) as HTMLButtonElement;
  applyTimer(timer, item, now, state.ttlHours);
  const wasHeld = attachHold(timer, () => openHoursDialog(item, actions));

  const text = h(
    'span',
    { class: 'text', role: 'button', tabindex: 0, 'aria-label': `Edit: ${item.text}` },
    item.text,
  );
  const startEdit = () => beginEdit(row, text, item, actions);
  text.addEventListener('click', startEdit);
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      startEdit();
    }
  });

  const handle = h('button', { class: 'handle', type: 'button', 'aria-label': 'Drag to reorder' }, svg(ICON_HANDLE));

  const row = h(
    'li',
    { class: `row${item.done ? ' done' : ''}`, 'data-id': item.id, 'data-done': item.done ? '1' : '0' },
    handle,
    h('input', {
      class: 'check',
      type: 'checkbox',
      'aria-label': item.done ? 'Mark not done' : 'Mark done',
      checked: item.done,
      onchange: () => actions.toggle(item.id),
    }),
    text,
    timer,
    h('button', { class: 'del', type: 'button', 'aria-label': 'Delete', title: 'Delete', onclick: (e) => confirmDelete(e.currentTarget as HTMLButtonElement, () => actions.remove(item.id)) }, svg(ICON_X)),
  );
  attachDrag(handle, row, state, actions);
  if (editingId === item.id) queueMicrotask(startEdit);
  return row;
}

// ---------------------------------------------------------------------------
// Press and hold the timer to set the hours remaining by hand
// ---------------------------------------------------------------------------

const HOLD_MS = 500;
const HOLD_SLOP_PX = 10;
const MAX_HOURS_LEFT = 9999;

/**
 * Call `onHold` when `btn` is pressed for HOLD_MS without moving (or
 * right-clicked). Returns a function that reports, once, whether the press
 * that just ended was a hold, so the click handler can ignore it.
 */
function attachHold(btn: HTMLButtonElement, onHold: () => void): () => boolean {
  let timer: number | undefined;
  let held = false;
  let start = { x: 0, y: 0 };
  const cancel = () => {
    window.clearTimeout(timer);
    timer = undefined;
  };
  const fire = () => {
    cancel();
    held = true;
    onHold();
  };
  btn.addEventListener('pointerdown', (e) => {
    cancel();
    held = false;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY };
    timer = window.setTimeout(fire, HOLD_MS);
  });
  btn.addEventListener('pointermove', (e) => {
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > HOLD_SLOP_PX) cancel();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(type, cancel);
  // Android raises this for a long press; on desktop it is a right-click.
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!held) fire();
  });
  return () => {
    const was = held;
    held = false;
    return was;
  };
}

function openHoursDialog(item: Item, actions: ListActions): void {
  if (document.querySelector('dialog.hours-dialog')) return;
  const left = Math.max(0, item.expiresAt - Date.now()) / 3_600_000;
  const input = h('input', {
    id: 'hours-left',
    type: 'number',
    inputmode: 'decimal',
    min: '0',
    max: MAX_HOURS_LEFT,
    step: 'any',
    required: true,
    value: String(Math.max(0.1, Math.round(left * 10) / 10)),
  }) as HTMLInputElement;
  const error = h('div', { class: 'hint err', role: 'alert' });
  const form = h(
    'form',
    { method: 'dialog', autocomplete: 'off', novalidate: true },
    h('h2', { id: 'hours-title' }, 'Hours remaining'),
    h('p', { class: 'task' }, item.text),
    h('div', { class: 'field' }, h('label', { for: 'hours-left' }, 'Hours until this item expires'), input, error),
    h(
      'div',
      { class: 'btn-row' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      h('button', { class: 'btn', type: 'submit' }, 'Set'),
    ),
  );
  const dialog = h('dialog', { class: 'hours-dialog', 'aria-labelledby': 'hours-title' }, form) as HTMLDialogElement;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const hours = Number(input.value);
    if (!input.value.trim() || !Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS_LEFT) {
      error.textContent = `Enter a number of hours above 0, up to ${MAX_HOURS_LEFT}.`;
      input.focus();
      return;
    }
    dialog.close();
    actions.setHoursLeft(item.id, hours);
  });
  // A tap on the backdrop lands on the dialog element itself.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  input.select();
}

function beginEdit(row: HTMLLIElement, textEl: HTMLElement, item: Item, actions: ListActions): void {
  if (row.querySelector('.edit')) return;
  editingId = item.id;
  const input = h('input', { class: 'edit', type: 'text', value: item.text, maxlength: 500, 'aria-label': 'Edit todo' }) as HTMLInputElement;
  let finished = false;
  const finish = (commit: boolean) => {
    if (finished) return;
    finished = true;
    editingId = null;
    const value = input.value.trim();
    input.replaceWith(textEl);
    if (commit && value && value !== item.text) actions.edit(item.id, value);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  textEl.replaceWith(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// ---------------------------------------------------------------------------
// Pointer-based drag to reorder (HTML5 DnD is unreliable in Android WebViews)
// ---------------------------------------------------------------------------

interface DragCtx {
  pointerId: number;
  row: HTMLLIElement;
  others: { el: HTMLLIElement; center: number }[];
  startIndex: number;
  currentIndex: number;
  startY: number;
  centerY: number;
  step: number;
}

function attachDrag(handle: HTMLButtonElement, row: HTMLLIElement, state: State, actions: ListActions): void {
  let ctx: DragCtx | null = null;

  const onMove = (e: PointerEvent) => {
    if (!ctx || e.pointerId !== ctx.pointerId) return;
    const dy = e.clientY - ctx.startY;
    ctx.row.style.transform = `translateY(${dy}px)`;
    const center = ctx.centerY + dy;
    let idx = 0;
    for (const o of ctx.others) if (o.center < center) idx++;
    if (idx !== ctx.currentIndex) {
      ctx.currentIndex = idx;
      ctx.others.forEach((o, j) => {
        let shift = 0;
        if (j >= ctx!.startIndex && j < idx) shift = -ctx!.step;
        else if (j < ctx!.startIndex && j >= idx) shift = ctx!.step;
        o.el.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    }
  };

  const onEnd = (e: PointerEvent) => {
    if (!ctx || e.pointerId !== ctx.pointerId) return;
    const { row: r, others, startIndex, currentIndex } = ctx;
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', onEnd);
    handle.removeEventListener('pointercancel', onEnd);
    r.classList.remove('dragging');
    r.style.transform = '';
    for (const o of others) o.el.style.transform = '';
    ctx = null;
    if (e.type === 'pointerup' && currentIndex !== startIndex) {
      const before = others[currentIndex]?.el.dataset.id ?? null;
      if (moveItem(state, r.dataset.id!, before)) actions.reordered();
    }
  };

  handle.addEventListener('pointerdown', (e) => {
    if (ctx || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    const siblings = [...listEl.querySelectorAll<HTMLLIElement>('.row')].filter((el) => el.dataset.done === row.dataset.done);
    const rect = row.getBoundingClientRect();
    const others = siblings
      .filter((el) => el !== row)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { el, center: r.top + r.height / 2 };
      });
    const gap = siblings.length > 1 ? Math.max(0, siblings[1]!.getBoundingClientRect().top - siblings[0]!.getBoundingClientRect().bottom) : 0;
    ctx = {
      pointerId: e.pointerId,
      row,
      others,
      startIndex: siblings.indexOf(row),
      currentIndex: siblings.indexOf(row),
      startY: e.clientY,
      centerY: rect.top + rect.height / 2,
      step: rect.height + gap,
    };
    row.classList.add('dragging');
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      /* not supported */
    }
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });
}
