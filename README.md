# Quick Todo

A single-page Android todo app built with [Capacitor](https://capacitorjs.com) and
[Capgo](https://capgo.app) live updates. Everything is stored on the device, and
can optionally be synced to a GitHub repository as markdown files.
The design goal that drives every technology choice: **the todo list must be on
screen as fast as possible after tapping the icon.**

## Features

- Type at the top and press Enter to add an item (the input keeps focus so you can add several in a row).
- Tap an item's text to edit it inline. Tap ✕ twice to delete (the first tap arms it red for three seconds). Drag the ⋮⋮ handle to reorder.
- Every item has a **24-hour timer**, shown as a small clock on the right. Tap the clock to restart it, or press and hold the clock to type in the hours remaining. The lifetime is 24 hours by default and can be changed in Settings. When it runs out the item is removed, checked or not.
- Checked items move to the bottom of the list and are cleared at **1:00 am** even if their timer has not run out.
- The **Calendar** page shows a month at a time; swipe up for the next month and down for the previous one. Coloured dots mark days with tasks: open (today), planned one-offs, recurring runs of scheduled tasks, done, and missed. Tap a day to see its tasks, and add tasks to today or any future day (a future task joins the list at midnight on its day). Checked tasks sit on the day they were checked, tasks that expired unchecked on the day they were created, and open tasks on today.
- The **Expired** page lists everything that left the list, grouped and sorted by day.
- **GitHub sync** (optional) keeps the list in a repository of your own as markdown: one file per day and a `config.md`. See [GitHub sync](#github-sync).
- **Settings** lets you add scheduled tasks on a 5-field cron expression (local time) and tap one to change its name or schedule, switch between system / light / dark theme, export all data to CSV, and import an exported CSV (merged in, skipping items already present; scheduled tasks and settings are not part of the CSV).

## Why it starts fast

| Decision | Effect on cold start |
| --- | --- |
| No framework: vanilla TypeScript with a few DOM helpers | Nothing to boot before rendering. The whole app is about 125 KB of HTML in one file. |
| `vite-plugin-singlefile` inlines JS and CSS into `index.html` | The WebView makes one asset request instead of three. |
| State lives in `localStorage` and is read synchronously | No async storage round trip before first paint. |
| Expiry, scheduling and the first render run before anything else in `src/main.ts` | The list is painted first. The add form, router, timers and Capacitor plugins are wired in `requestIdleCallback` afterwards. |
| An inline `<script>` in `<head>` applies the saved theme before CSS loads | No flash of the wrong theme. |
| The Android launch theme is a solid colour, not a splash bitmap, and `MainActivity` paints the WebView in the page background colour per light/dark mode | Nothing to decode at launch and no white flash before the first web frame. |
| Capgo `autoUpdate` is off by default | The app never touches the network on launch. |
| GitHub sync starts after the first paint, and only if it is set up | The list is drawn from local storage first; the repository is consulted afterwards. |

## Project layout

```
index.html              Shell markup + pre-paint theme script
src/main.ts             Boot sequence, routing, wiring
src/store.ts            State, persistence, expiry sweep, schedules (pure functions)
src/cron.ts             5-field cron parser and next-occurrence search
src/csv.ts              CSV export
src/sync/markdown.ts    The markdown format: task lines, day files, config.md
src/sync/zone.ts        Dates in the repository's fixed time zone
src/sync/records.ts     State <-> markdown records and the three-way merge
src/sync/engine.ts      Sync run: day branches, pull, push, squash, conflicts
src/sync/github.ts      GitHub REST client
src/sync/auth.ts        Sign in with GitHub (device flow, Android only)
src/sync/index.ts       What the app sees: status, timers, connect/disconnect
src/sync/close-day.yml  Workflow template installed into the data repository
src/native.ts           Capacitor bridge (back button, resume, share, Capgo notifyAppReady)
src/ui/*.ts             List, expired page, settings page, DOM helpers
tests/                  Vitest unit tests for store, cron, CSV and sync (against an in-memory GitHub)
android/                Generated Capacitor Android project
assets/                 Master icon SVGs (generated)
scripts/make-icons.mjs  Generates icon SVGs, adaptive-icon vectors and legacy PNG mipmaps
site/                   Public website and privacy policy (GitHub Pages)
.github/workflows/      CI: tests, web build, APK/AAB artifacts; Pages deploy of site/
```

## Development

```bash
npm install
npm run dev        # web preview at http://localhost:5173 (native plugins fall back to web behaviour)
npm test           # unit tests
npm run build      # typecheck + single-file production bundle in dist/
```

### Android

Requires Android Studio (or the SDK + JDK 21).

```bash
npm run cap:sync   # build web bundle and copy it into android/
npm run cap:open   # open in Android Studio
# or build an APK from the command line:
npm run android:apk   # -> android/app/build/outputs/apk/debug/app-debug.apk
```

The GitHub Actions workflow builds a debug APK on every push and attaches it as
an artifact named `quick-todo-debug.apk`. When the signing secrets are set it
also attaches `quick-todo-release.aab`, a release bundle to upload to Google
Play, and `quick-todo-release.apk`, a signed release APK.

### Signing

CI signs every APK with one fixed keystore, so each new build installs over
the previous one and keeps your data. It also sets `versionCode` to the run
number. Create the keystore once and keep a backup, because a lost key means
uninstalling to switch to a new one:

```bash
keytool -genkeypair -v -keystore quick-todo.jks -alias quicktodo \
  -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 quick-todo.jks   # macOS: base64 -i quick-todo.jks
```

Then add these repository secrets (Settings → Secrets and variables → Actions):

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | the base64 output above |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | `quicktodo` (the `-alias` you chose) |
| `ANDROID_KEY_PASSWORD` | the key password (same as the keystore password unless you set one) |

Without the secrets the build still succeeds, but with a warning, and the APK
is signed with a throwaway debug key. To sign local builds with the same key,
export `ANDROID_KEYSTORE_PATH` and the three password and alias variables
before running Gradle.

### Publishing to Google Play

Every push to `main` (that is, every merged PR) uploads the signed release
bundle to the Google Play **internal** testing track. The version code is the
workflow run number, so each upload is newer than the last. This needs a Google
Cloud service account that Play Console allows to release:

1. In Google Cloud, enable the **Google Play Android Developer API** and create
   a service account. Create a JSON key for it.
2. In Play Console → **Users and permissions**, invite the service account's
   email and give it **Release apps to testing tracks** (and **Release to
   production** if you point it at production) for Quick Todo.
3. Add the JSON key's contents as the repository secret
   `PLAY_SERVICE_ACCOUNT_JSON`.

To publish somewhere else, set the repository variable `PLAY_TRACK` (for
example `alpha` for closed testing, or `production`) and, if needed,
`PLAY_RELEASE_STATUS` (`completed`, `draft`, `inProgress` or `halted`).

### GitHub releases

Every push to `main` also creates a GitHub release named `Build <run number>`
(tag `build-<run number>`) with the signed release APK attached as
`quick-todo-<run number>.apk`, so people outside the Play testing track can
install it directly. This needs only the signing secrets above; the job fails
without them rather than publishing an APK that cannot update itself.

If the app uses Play App Signing, copies installed from Google Play are signed
with Google's key rather than yours. Android won't install a GitHub APK over one
of those, or a Play copy over a GitHub APK, without uninstalling first, so stick
to one source per device.

### App icon

The launcher icon is generated from geometry in `scripts/make-icons.mjs`:
an adaptive icon (vector foreground, gradient background, monochrome layer
for Android 13 themed icons) plus legacy PNGs for API 24-25. After editing
the script run:

```bash
node scripts/make-icons.mjs            # needs playwright for the PNGs
node scripts/make-icons.mjs --no-png   # vectors and SVGs only
```

### Capgo live updates

The `@capgo/capacitor-updater` plugin is installed and `notifyAppReady()` is
called after the first paint. To turn on over-the-air updates:

```bash
npx @capgo/cli login <api-key>
npx @capgo/cli app add            # registers io.clayson.todo
npm run build && npx @capgo/cli bundle upload
```

Then set `plugins.CapacitorUpdater.autoUpdate` to `true` in
`capacitor.config.ts` and run `npm run cap:sync`.

## GitHub sync

Sync is off until you set it up in **Settings → GitHub sync**. It stores the
list in a folder of a repository you choose, which can be one you already use
for other things, such as an Obsidian vault.

### What is stored

```
todo/2026-12-23.md      one file per day
todo/config.md          item lifetime and scheduled tasks
```

Each task is one checkbox line in [Obsidian Tasks](https://publish.obsidian.md/tasks)
style, with a time added to each date and the due or closing date last:

```markdown
- [ ] Buy milk 🆔 k3f9x2 ➕ 2026-12-23 08:02 📅 2026-12-24 08:02
- [x] Call the bank 🆔 q7m2ad ➕ 2026-12-23 09:10 📅 2026-12-24 09:10 ✅ 2026-12-23 14:30
- [-] Water plants 🆔 b81tzc ➕ 2026-12-22 07:00 ❌ 2026-12-23 07:00
- [ ] Renew passport 🆔 w0e5hn ⏳ 2026-12-30
```

| Marker | Meaning |
| --- | --- |
| 🆔 | The task's id. Leave it alone; it is how edits are matched up. |
| ➕ | When it was created. |
| 📅 | When it is due: the moment its timer runs out. |
| ✅ | When it was checked. |
| ❌ | When it timed out unchecked (shown as `[-]`). |
| ⏳ | Planned for that day; it joins the list when the day starts. |

Times are to the minute, in the time zone named in `config.md`. The first
device to sync writes its own zone there, and every device then reads and
writes the files in that zone wherever it is, so the same moment is always the
same text. (⏳ is a calendar date and means that date on every device.)

`config.md` holds `ttlHours` and `timezone` in its front matter and one line
per scheduled task. A ticked box means it is on, and the ✅ stamp is its last
run, which stops a device that was away from adding that run's task again:

```markdown
- [x] Take out the bins 🔁 0 9 * * 1 🆔 d4r8vj ✅ 2026-12-21 09:00
```

The theme and the "open keyboard on launch" switch stay on the device.

### Editing the files by hand

- Type `- [ ] Call mum` into the day file for **yesterday, today or a later
  day** and the next sync gives it an id and a timer (a later day makes it a
  planned task). Add `📅 2026-12-24` to choose when it runs out; a date
  without a time means the end of that day.
- Tick a box and the app checks the task. Obsidian's `✅ 2026-12-23` is
  understood.
- Checkboxes without a 🆔 in **older** day files are left alone. So are all
  lines that are not top-level checkboxes: headings, notes, indented
  sub-items. A day file can double as a daily note, and pointing sync at a
  folder of existing notes does not turn old checkboxes into tasks.
- Anything typed on a task's line that is not one of the markers, such as a
  `#tag` after them, becomes part of the task's text and is written before
  the 🆔 from then on.
- A line copied together with its 🆔 becomes a second task with an id of its
  own. A line moved to another file stays where you put it.
- Line endings and blank lines at the end of a file are kept as they are.

### One branch and one commit per day

- Each day's changes are committed to a branch `todo/YYYY-MM-DD`, cut from the
  default branch. The day runs from 1:00 am to 1:00 am, the moment checked
  items are cleared from the list.
- A change is pushed 20 seconds after the last edit, or at once when you leave
  the app, so a burst of edits is one commit. The app looks for changes from
  elsewhere when it is opened and every five minutes while it is open.
- When the day is over its branch is squashed into the default branch through
  one pull request titled `Todo YYYY-MM-DD`, and deleted. The default branch
  therefore gains one commit per day.
- The squash is done by the **close-day workflow** in the data repository, or
  by the app the next time it syncs, whichever comes first. Install the
  workflow from Settings → GitHub sync → Close-day workflow: it runs at twenty
  past 1, 2, 3 and 4 am in the repository's time zone (four short runs a day).
  Or copy [`src/sync/close-day.yml`](src/sync/close-day.yml) to
  `.github/workflows/todo-close-day.yml` and fill in `TODO_TZ` (for example
  `Europe/London`), `BASE` and the cron line. The repository needs squash
  merging allowed (the app checks this when you connect) and **Settings →
  Actions → General → Allow GitHub Actions to create and approve pull
  requests** switched on.
- If GitHub refuses the squash (a required review or check, say), the app
  shows why under Settings → GitHub sync and keeps syncing on the unmerged
  branch, so nothing is held up; the days are squashed once the repository
  allows it. The workflow leaves a conflict to the app, and fails visibly if a
  branch is still unmerged after three days.
- A branch is only squashed at the commit that was checked, and only deleted
  if nothing was pushed to it since. If a day's branch is deleted without
  being merged, the next device to sync puts back what it held.
- Edits made directly on the default branch during the day (for example from
  Obsidian) are merged into the day's branch at the next sync. If they touch
  the same file the app has changed, it merges task by task and keeps your
  other lines.

### Tasks that cross midnight

A task stays in the file of the day it was created, for its whole life. Its
📅 date says when it runs out, which is usually the next day; checking it or
letting it time out edits that one line where it is. Nothing is moved or
copied between files, so a task has exactly one line and one history. The
consequence is that a day's pull request can touch an earlier day's file (to
tick or close a task created then). A planned task lives in the file of the
day it is planned for. The rule is one function, `homeFile` in
`src/sync/records.ts`.

### Signing in

**Personal access token** (works everywhere): create a
[fine-grained token](https://github.com/settings/personal-access-tokens/new)
for the one repository with **Contents** and **Pull requests** set to read and
write. Add **Workflows** read and write if you want the app to install the
close-day workflow for you.

**Sign in with GitHub** (Android app only): the button appears when the app is
built with the client id of a GitHub App that has device flow enabled.

1. Create a GitHub App (Settings → Developer settings → GitHub Apps). Tick
   **Enable Device Flow**, untick **Webhook → Active**, and give it repository
   permissions **Contents**, **Pull requests** and **Workflows**: read and write.
2. Install the app on the repository that holds your todo files.
3. Set the repository variable `GH_CLIENT_ID` on this repository to the app's
   client id (not a secret; it is compiled into the app). For a local build,
   export `VITE_GITHUB_CLIENT_ID`.

In the app you then get a one-time code to enter at github.com/login/device.
The browser preview cannot sign in this way, because GitHub's sign-in
endpoints refuse requests from web pages; use a token there.

The token is kept in the app's private storage on the device and sent only to
GitHub. To replace a token, disconnect and connect again: disconnecting
forgets the token only, and reconnecting to the same repository carries on
from the last sync without losing changes made in between. Connecting shows a
warning if the repository is public.

### How conflicts are settled

Sync compares three things per task: this device, the repository, and what
both held after the last sync.

- Only what you did counts as an edit on a device: checking, renaming,
  renewing, adding, deleting. What the app works out by itself (a timer
  running out, a scheduled task being added, a planned task joining the list)
  never overrides an edit made elsewhere. A phone that was off for a day
  cannot mark as missed a task you checked on another device.
- A task edited on one side is taken from that side. Edited on both, this
  device wins, unless the other side checked a task that is still open here.
- Deleting a task in the app removes its line; clearing or trimming history
  on the device does not.
- A sync that fails half way is safe to repeat: what was already taken from
  the repository is remembered, and hand-written lines get the same id every
  time they are read.
- Day files older than 90 days are only read when this device has something
  to write to them, and are never replaced unread.
- The order of the list is per device.

## Behaviour details

- **Timer expiry** and the **1 am clear** are evaluated when the app starts, when it returns to the foreground, and every 30 seconds while it is open. If the app was closed at 1 am, checked items are cleared on the next launch and recorded in history with a 1:00 am timestamp.
- **Scheduled tasks** are evaluated at the same moments. If the app was closed across several occurrences (e.g. a daily task and the phone was off for three days) one item is added, not three, and it gets a full timer from the moment it appears. Re-enabling a paused schedule never backfills. Editing a scheduled task only changes its future runs: items it already added keep their text and timers, and a new schedule starts counting from the edit.
- **Reordering** is only within the unchecked group or the checked group; a checked item can never sit above an unchecked one.
- **History** is capped at 2000 entries and can be cleared from the Expired page.
- **Scheduled tasks and sync**: each device fires its own schedules, but the item a run adds has an id derived from the schedule and the run time, so two synced devices end up with one item.
- **CSV export** contains active, checked and expired items with ISO-8601 timestamps. On Android it opens the system share sheet; in a browser it downloads.
