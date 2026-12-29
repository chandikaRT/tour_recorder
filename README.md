# Interactive User Guide & Tour Recorder (Odoo 17)

Record no-code interactive guides directly in the Odoo interface, assign them to
users, play them back through Odoo's **native** tour engine (animated pointer +
tooltips) and track each user's completion progress.

This is a **clean-room reimplementation for Odoo 17 Enterprise** of the
`custom_tour_recorder` app (originally sold for Odoo 19), rebuilt from its public
screenshots and description.

## Features

- **Systray "Record"** (managers only): start recording, **right-click** any UI
  element to capture a step (title, tooltip, position, "check only"), **left-click**
  to keep navigating normally. A live counter shows captured steps.
- **Save & manage**: name/describe the guide, then manage all guides from the
  systray **"Guides"** button — play ▶, edit steps ✎, or delete 🗑. A **search
  box** filters the list by name or description as you type.
- **Edit Steps**: reorder steps and fine-tune CSS selectors, positions, run
  commands and tooltips.
- **Drag-to-column steps**: for kanban boards (e.g. moving a record between
  stages), set a step's **Run = `drag`** with the **CSS selector pointing at the
  destination column** (the drop zone). The guide shows a **full-screen
  instruction overlay** (the step's tooltip, e.g. *"Drag the ticket from New to
  Validated"*) rather than highlighting one column, and the step completes once a
  card is dropped into the destination. The board stays fully visible and
  draggable. (Useful where a stage can only be changed by dragging — e.g. a record
  whose status bar is hidden.) Kanban columns have no stable stage-id attribute, so
  target by **position**, e.g. `.o_kanban_group:nth-child(3)` for the 3rd stage
  column.
- **Assignment & progress**: assign guides to users; the backend **Tour Recorder**
  app shows a **Steps** tab and a live **User Progress** tab
  (Not Started / In Progress / Completed with step counts).
- **Progress dashboard & report** (managers): the **Tour Recorder** app opens on a
  **Dashboard** of one card per guide — a completion bar plus Completed /
  In Progress / Not Started counts, assigned-user and step totals, and (for
  guides that require it) how many users are verified. A separate **Progress
  Analysis** menu gives a **pivot and graph report** over every user's progress:
  group and filter by tour, user, status or company, and measure completions and
  average completion rate. Both read the same `tour.recorder.progress` records
  that playback keeps up to date, so they are always live.
- **Native playback**: guides run in Odoo's manual tour mode, ending with the
  usual rainbow-man "Tour completed!" effect.
- **No pointer conflicts**: Odoo's built-in onboarding tours share the same
  animated pointer as this module, so a pending native tour used to make the
  recorder's pointer jump/misalign (differently per user and screen size). On
  load the module now auto-consumes the native onboarding tours for the current
  user — the automatic, org-wide equivalent of the developer menu's *Disable
  Tours* — so only recorded guides drive the pointer. (Recorded guides are
  untouched; they start manually and never auto-run.)
- **Data-type validation**: a step can require the user's input to be a valid
  type before the tour will advance — *required, whole number, decimal, email,
  phone, URL, date, letters, letters+numbers,* or a **custom regex**. Wrong input
  shows an inline error and the tour is blocked until it's corrected. Configure it
  in the recording **Step Details** dialog or in **Edit Steps**.
- **Import / Export** (managers): back up or move guides between databases as a
  JSON file.
  Each tour exports as its **own** `.json` (all languages included).
  - *Export selected*: in **Tour Recorder → Manage Tours**, select tours →
    **Action → Export Tours**. One tour downloads as a single `.json`; several
    download as a `.zip` containing one `.json` per tour.
  - *Export all* (bulk): **Tour Recorder → Export All Tours** → a `.zip` of every
    tour's individual `.json`, no selection needed.
  - *Import*: **Tour Recorder → Import Tours** → upload a single `.json`, **or a
    `.zip` of several `.json` files** to bulk-import a whole library in one go.
- **Multi-language** (English / Sinhala / Tamil): tour text (name, description,
  step titles, tooltips, validation messages) is translated per-record using
  Odoo's native field translation.
  - *Playback language*: each user sees the guide in **their own Odoo language**
    automatically; the **Guides** dialog has a *"Play in"* picker to override.
  - *Translating*: open **Edit Steps**, choose a language in the **Language**
    switcher, translate each step's text and **Save** (structure/selectors are
    shared across languages — edit those in your main language).
  - Sinhala (`si_LK`) and Tamil (`ta_IN`) are activated automatically on install;
    the recorder/player UI itself is translated via `i18n/` PO files.
- **Contextual / workflow guides** (managers): a guide can be **bound to a
  document model, a stage condition and a role** so the right guide reaches the
  right person on the right record. On the guide form (**Workflow Context**) set
  **Applies To** (e.g. *Repair Order*), an optional **For Role**, and a **Trigger
  Condition** domain (e.g. the record's current stage). The model method
  `get_guides_for(model, res_id)` returns the guides matching a given record for
  the current user — the foundation for surfacing a *"guide available for this
  step"* prompt on the record. A multi-user workflow (a record passing between
  several roles) is modelled as **one contextual guide per stage**; each fires for
  its role when the record reaches that stage. Guides with no model set behave
  exactly as before.
- **Challenge mode (verify understanding)**: a user can *"Test me"* on any guide —
  it replays the **same tour from memory with every hint hidden** (no tooltip text,
  no spotlight, no location pointer). Wrong clicks are counted; a **first-try
  accuracy score** is recorded and the user becomes **Verified** only if they score
  at or above the pass threshold (**80%** by default; override with the
  `tour_recorder.challenge_pass_threshold` system parameter). Pass/fail is decided
  server-side. Enable **Verification Required** on a guide so it only counts as done
  once the challenge is passed (the systray incomplete-count respects this). Managers
  see each user's **Best Score**, **Attempts** and **Verified** flag on the
  *User Progress* tab.

## Generating tests & manuals from guides

The [`tools/tour2playwright/`](tools/tour2playwright/) toolchain turns an exported
guide (**Manage Tours → Action → Export Tours**) into **Playwright end-to-end tests**
and **illustrated Markdown user manuals** (one per language). Running the generated
tests both verifies the guide still works after an upgrade and captures a screenshot of
every step, which the manuals embed. It's a dev/CI tool, separate from the Odoo module —
see its [README](tools/tour2playwright/README.md) for setup and usage.

## Install

1. Clone this repo as a `tour_recorder/` folder under your odoo.sh repository's
   addons path and push.
2. In Odoo: **Apps → Update Apps List**, then install
   *Interactive User Guide & Tour Recorder*.
3. Grant users the security roles (Settings → Users):
   - **Tour Recorder / Manager** — record, edit, assign, delete, see all progress.
   - **Tour Recorder / User** — implied for every internal user; can play assigned
     guides. (The **Record** button only appears for Managers.)

## Models

| Model | Purpose |
|-------|---------|
| `tour.recorder` | A guide: name, description, assigned users, steps, progress |
| `tour.recorder.step` | One step: title, CSS selector, position, run, tooltip, check-only |
| `tour.recorder.progress` | Per-user status (not started / in progress / completed) |

## Odoo 17 porting notes

This module was written against Odoo **17.0** and deliberately differs from a
19.0 build:

- Views use `<tree>` and direct `invisible="…"` expressions (no `attrs`/`states`).
- Tours are registered dynamically in `registry.category("web_tour.tours")` and
  started with `tour_service.startTour(key, { mode: "manual" })`.
- Odoo 17 has **no `isCheck`** step property — "check only" steps are emulated with
  an empty `run: () => {}` (assert-visible, no interaction).
- There is no completion callback, so progress is derived by polling `tourState`
  (`currentIndex` / `getActiveTourNames`) from
  `@web_tour/tour_service/tour_state`.

> ⚠️ **Validate the tour internals on your exact 17.x point release.** The
> `tour_service` / `tourState` APIs are internal to `web_tour` and can shift
> between minor releases. If playback or progress ever stops working after an
> odoo.sh upgrade, check `addons/web_tour/static/src/tour_service/` first.

## Known limitations

- Auto-generated CSS selectors are best-effort; refine brittle ones in **Edit
  Steps**.
- A guide must be played from a screen where its first step's element exists
  (same as any Odoo tour).

## Deploy (CI/CD)

`.github/workflows/sync-to-jinstage.yml`: every push to `main` (or a manual run) copies this
repo into `rohanabalagalla/JinStage`, branch `V17-Modules-ISO`, folder `tour_recorder`; that push
starts the Odoo.sh build of V17 Modules ISO. It refuses to overwrite a higher version already on
JinStage, so bump `version` in `__manifest__.py` with every change that must be upgraded.

Needs the repository secret `JINSTAGE_TOKEN`: a GitHub token with write access to
`rohanabalagalla/JinStage` (Settings > Secrets and variables > Actions).
