import './styles.css';
import { csvFilename, fromCsv, toCsv } from './csv';
import {
  addItem,
  addPlanned,
  addSchedule,
  clearExpired,
  deleteItem,
  deletePlanned,
  deleteSchedule,
  editItem,
  editSchedule,
  load,
  mergeImport,
  renewItem,
  save,
  setItemHoursLeft,
  setTheme,
  setTtlHours,
  sweep,
  toggleItem,
  ttlMs,
  updateSchedule,
} from './store';
import { Sync } from './sync';
import { TTL_ID } from './sync/ids';
import { keepPlannedDates } from './sync/zone';
import type { Theme } from './types';
import { renderCalendar, type CalendarActions } from './ui/calendar';
import { formatDateTime, toast } from './ui/dom';
import { renderExpired } from './ui/expired';
import { listBusy, mountList, refreshTimers, renderList, type ListActions } from './ui/list';
import { renderSettings, type SettingsActions } from './ui/settings';

const FOCUS_KEY = 'quicktodo.focusOnLaunch';

// ---------------------------------------------------------------------------
// 1. Critical path: read state, apply expiries, paint the list. Nothing async,
//    no bridge calls, no plugin imports evaluated before this completes.
// ---------------------------------------------------------------------------
const state = load();
// Planned tasks belong to a calendar date; keep them on it if the device changed time zone.
const rezoned = keepPlannedDates(state.planned);
const startup = sweep(state, Date.now());
if (rezoned || startup.expired || startup.scheduled || startup.planned) save(state);

const $ = <T extends Element>(sel: string) => document.querySelector(sel) as T;
const pages = {
  todo: $<HTMLElement>('#page-todo'),
  calendar: $<HTMLElement>('#page-calendar'),
  expired: $<HTMLElement>('#page-expired'),
  settings: $<HTMLElement>('#page-settings'),
};
type Route = keyof typeof pages;

mountList($<HTMLUListElement>('#list'), $<HTMLElement>('#empty'));

// GitHub sync (off unless set up in Settings). Constructing it only reads its
// settings; nothing touches the network until deferredInit starts it.
const sync = new Sync(state, function pulled() {
  save(state);
  // Rebuilding the list would cut off an edit or a drag in progress: wait for it to finish.
  if (listBusy()) {
    setTimeout(pulled, 400);
    return;
  }
  rerenderList();
  const route = currentRoute();
  // Leave a page alone while someone is typing into it.
  if (route !== 'todo' && !pages[route].contains(document.activeElement)) showRoute(false);
});

/** Save after something the user did. `ids` are the records they changed, so sync knows these are their edits. */
function persist(...ids: string[]): void {
  save(state);
  sync.changed(ids);
}

function rerenderList(): void {
  renderList(state, listActions);
}

const listActions: ListActions = {
  toggle(id) {
    if (toggleItem(state, id, Date.now())) {
      persist(id);
      rerenderList();
    }
  },
  edit(id, text) {
    if (editItem(state, id, text)) persist(id);
    rerenderList();
  },
  remove(id) {
    if (deleteItem(state, id)) {
      sync.deleted(id);
      persist();
      rerenderList();
    }
  },
  renew(id) {
    if (renewItem(state, id, Date.now())) {
      persist(id);
      refreshTimers(state);
    }
  },
  setHoursLeft(id, hours) {
    const now = Date.now();
    if (!setItemHoursLeft(state, id, hours, now)) return;
    persist(id);
    refreshTimers(state);
    toast(`Expires ${formatDateTime(now + hours * 3_600_000)}`);
  },
  reordered() {
    persist();
    rerenderList();
  },
};

rerenderList();

// ---------------------------------------------------------------------------
// 2. Everything below is wired after the first frame is painted.
// ---------------------------------------------------------------------------

function applyTheme(theme: Theme): void {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

function currentRoute(): Route {
  const hash = location.hash.replace(/^#\/?/, '');
  return hash === 'calendar' || hash === 'expired' || hash === 'settings' ? hash : 'todo';
}

function showRoute(navigated: boolean | Event = true): void {
  const route = currentRoute();
  for (const [name, el] of Object.entries(pages)) el.hidden = name !== route;
  for (const a of document.querySelectorAll<HTMLAnchorElement>('.nav a')) a.classList.toggle('active', a.dataset.route === route);
  if (route === 'calendar') {
    tick();
    renderCalendar(pages.calendar, state, calendarActions);
  } else if (route === 'expired') {
    renderExpired(pages.expired, state, () => {
      clearExpired(state);
      persist();
      renderExpired(pages.expired, state, () => {});
      toast('History cleared');
    });
  } else if (route === 'settings') {
    renderSettings(pages.settings, state, settingsActions);
  } else {
    tick();
  }
  if (navigated !== false) window.scrollTo(0, 0);
}

const calendarActions: CalendarActions = {
  add(text, day) {
    const now = Date.now();
    const added = day <= now ? addItem(state, text, now) : addPlanned(state, text, day, now);
    if (!added) return;
    persist(added.id);
    // The todo page is only hidden, so keep it current for when the user switches back.
    rerenderList();
    toast(day <= now ? 'Added to today' : 'Planned');
  },
  deletePlanned(id) {
    if (deletePlanned(state, id)) {
      sync.deleted(id);
      persist();
    }
  },
};

const settingsActions: SettingsActions = {
  setTheme(theme) {
    setTheme(state, theme);
    applyTheme(theme);
    persist();
  },
  setTtlHours(hours) {
    if (!setTtlHours(state, hours)) return false;
    persist(TTL_ID);
    // The clocks' tooltips name the lifetime.
    refreshTimers(state);
    return true;
  },
  addSchedule(text, cron) {
    if (!text.trim()) return 'Enter the task text.';
    try {
      persist(addSchedule(state, text, cron, Date.now()).id);
    } catch (e) {
      return e instanceof Error ? e.message : 'Invalid schedule';
    }
    toast('Scheduled task added');
    return null;
  },
  editSchedule(id, text, cron) {
    // Deliver anything already due under the old schedule before changing it.
    tick();
    try {
      if (!editSchedule(state, id, text, cron, Date.now())) return null;
    } catch (e) {
      return e instanceof Error ? e.message : 'Invalid schedule';
    }
    persist(id);
    toast('Scheduled task updated');
    return null;
  },
  toggleSchedule(id, enabled) {
    // Re-enabling starts the clock from now; it never backfills missed runs.
    const s = state.schedules.find((x) => x.id === id);
    if (s && enabled && !s.enabled) s.checkedAt = Date.now();
    updateSchedule(state, id, { enabled });
    persist(id);
  },
  deleteSchedule(id) {
    deleteSchedule(state, id);
    sync.deleted(id);
    persist();
  },
  exportCsv() {
    import('./native')
      .then((n) => n.shareCsv(csvFilename(), toCsv(state)))
      .then(() => toast('Exported'))
      .catch((e: unknown) => toast(`Export failed: ${e instanceof Error ? e.message : String(e)}`));
  },
  importCsv(file) {
    file
      .text()
      .then((text) => {
        const data = fromCsv(text, ttlMs(state));
        const had = new Set([...state.items, ...state.expired, ...state.planned].map((x) => x.id));
        const added = mergeImport(state, data);
        persist(...[...data.items, ...data.expired, ...data.planned].map((x) => x.id).filter((id) => !had.has(id)));
        tick(); // imported timers may already have run out
        rerenderList();
        renderSettings(pages.settings, state, settingsActions);
        const skipped = data.skipped ? ` · ${data.skipped} unreadable row${data.skipped === 1 ? '' : 's'} skipped` : '';
        toast(added ? `Imported ${added} item${added === 1 ? '' : 's'}${skipped}` : `Nothing new to import${skipped}`, 3500);
      })
      .catch((e: unknown) => toast(`Import failed: ${e instanceof Error ? e.message : String(e)}`));
  },
  sync,
  setFocusOnLaunch(on) {
    try {
      localStorage.setItem(FOCUS_KEY, on ? '1' : '0');
    } catch {
      /* ignore */
    }
  },
  focusOnLaunch() {
    try {
      return localStorage.getItem(FOCUS_KEY) === '1';
    } catch {
      return false;
    }
  },
};

/** Periodic housekeeping: expire, fire schedules, refresh countdowns. */
function tick(): void {
  const r = sweep(state, Date.now());
  if (r.expired || r.scheduled || r.planned) {
    persist();
    // Rebuild even when hidden: switching back to Todo only refreshes timers.
    rerenderList();
    // Leave the calendar alone while someone is typing into its add box.
    if (currentRoute() === 'calendar' && !pages.calendar.contains(document.activeElement)) renderCalendar(pages.calendar, state, calendarActions);
    const added = r.scheduled + r.planned;
    if (added) toast(added === 1 ? (r.planned ? 'Planned task added' : 'Scheduled task added') : `${added} tasks added`);
  } else if (currentRoute() === 'todo') {
    refreshTimers(state);
  }
}

function setupAddForm(): void {
  const form = $<HTMLFormElement>('#add-form');
  const input = $<HTMLInputElement>('#add-input');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const added = addItem(state, input.value, Date.now());
    if (added) {
      persist(added.id);
      rerenderList();
    }
    input.value = '';
    input.focus();
  });
}

function deferredInit(): void {
  setupAddForm();
  window.addEventListener('hashchange', showRoute);
  if (location.hash && location.hash !== '#/') showRoute();

  setInterval(tick, 30_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
  });

  sync.start();

  if (settingsActions.focusOnLaunch()) $<HTMLInputElement>('#add-input').focus();

  import('./native').then((n) =>
    n.initNative({
      onResume: tick,
      onBack: () => {
        const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
        if (dialog) {
          dialog.close();
          return true;
        }
        if (currentRoute() !== 'todo') {
          location.hash = '#/';
          return true;
        }
        return false;
      },
    }),
  );
}

// Let the browser paint the list first, then wire up the rest.
if ('requestIdleCallback' in window) {
  requestIdleCallback(deferredInit, { timeout: 200 });
} else {
  setTimeout(deferredInit, 0);
}
