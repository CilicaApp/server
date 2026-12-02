# Cilica Server admin: design system

**Status: approved.** The dashboard (`src/admin/client/`) is built on it, and every dashboard change follows it; [admin-and-management.md](../admin-and-management.md) explains how the code uses it. Open `preview.html` in a browser to see the tokens, every component and three full screens in light and dark. `tokens.json` holds the values.

The admin dashboard is Cilica's design system adapted for operational screens. It is built into the server (§13 of `docs/proposals/server-plan.md` in the Cilica repo). Cilica's own team uses it to run Cilica Cloud, and one person uses it to run a server for themselves. Same pages for both; Cloud just has more rows.

Contents: [Principles](#principles) · [How it relates to Cilica](#how-it-relates-to-cilicas-design-system) · [Layout](#layout) · [Type](#type) · [Colour](#colour) · [Materials and elevation](#materials-and-elevation) · [Motion](#motion) · [Icons](#icons) · [Voice and copy](#voice-and-copy) · [Accessibility](#accessibility) · [Components](#components) · [Decisions to approve](#decisions-to-approve)

---

## Principles

1. **Trust is the product.** Operators come here to change things that affect other people's accounts. Every page should make it obvious what is true now, what an action will do, and who did what. Calm beats clever.
2. **Show what the server knows, and say plainly what it can't.** Content is end-to-end encrypted. The dashboard never leaves a blank where content would be: it says why it isn't there (the _sealed_ pattern).
3. **Dense where the data is dense, quiet everywhere else.** Tables, filters and cards are tight; page chrome, forms and dialogs keep Cilica's comfortable spacing.
4. **One sheet, one accent.** The app's opaque sheet and its single graphite accent carry over unchanged. Colour belongs to status and charts, and status never relies on colour alone.
5. **Destructive actions are slow on purpose; everything else is fast.** Routine work is one click with Undo. Revoking, suspending, signing out and removing take a second click on the same button (Two-click confirm). Permanent deletes name their consequences, ask for the target to be typed, and ask for the passkey again.
6. **Nothing is dashboard-only.** Every action shown has an API equivalent and an audit entry. The UI says so where it matters ("Also available as `POST /v1/accounts/{id}/suspend`" in the action's tooltip).

## How it relates to Cilica's design system

Source of truth: `docs/design-system/` in the Cilica repo. The dashboard imports its tokens rather than copying them by hand; a change to an inherited token is made in Cilica first.

|                                 | What                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Why                                                                                                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Inherited unchanged**         | Grounds (`bg-*`), ink scale, `fill-*`, `line*`, glass fills and edge, scrim, graphite `accent` family, status colours and their `-soft` grounds, spacing grid, radii and squircle rule, shadows (with the dark 0.5px rim), blur, the four springs and the tweens, focus ring, Inter with optical sizing and `cv05`/`cv08`, Geist Mono, Lucide at 1.75px, interaction states (hover wash, 0.97 press, 45% disabled), voice rules, the "no inner light" rule. | It must read as the same family at a glance, and operators who use the app should already know every control.                                                                     |
| **Inherited, used differently** | `bg-sunken` grounds the sidebar and the table header row. Panels sit on `bg-raised` with `shadow-sm` inside `bg-canvas`. `title` (20px) is the page title; `display` (28px) appears on sign-in, setup and Home's greeting. Bouncy is limited to toasts, switches, cards and the selection tray.                                                                                                                                                             | The app has no cards in its shell; a dashboard has to group unrelated data, so panels come back, but only one level deep. Large titles waste vertical space on operational pages. |
| **Changed**                     | Placeholders use `ink-3`, not `ink-4`. Section labels in the sidebar are sentence case (`nav-group`), not uppercase captions.                                                                                                                                                                                                                                                                                                                               | Admins type into search and filter fields where the placeholder explains what can be searched, so it must be readable. Sentence case matches the app's current sidebar headings.  |
| **New**                         | `danger-hover`, `on-danger`, `neutral`, `neutral-soft`, `row-hover`, `row-selected`, `locked-fill`, `skeleton`, the chart palette (`chart-1`…`chart-4`, `chart-other`, `chart-area`, `chart-grid`, `chart-baseline`, `chart-cursor`), type styles `figure`, `figure-sm`, `table`, `table-head`, `nav-group`, `mono`, `code`, table density tokens, shell sizes, breakpoints, `z-drawer`.                                                                    | Tables, status vocabulary, environment-locked settings and charts do not exist in the notes app.                                                                                  |
| **Not carried over**            | Speaker colours, `rec`, home and scene tokens, looks, Newsreader, note typography, sound and haptics, window chrome.                                                                                                                                                                                                                                                                                                                                        | No recordings, notes or desktop window here. A browser tab plays no sounds.                                                                                                       |

## Layout

### Shell

```
┌──────────────┬──╭────────────────────────────────────────────────╮
│ Server name ↕│  │ Breadcrumbs                                    │  52px top bar
│ ✓ healthy    │  ├────────────────────────────────────────────────┤
│ [Search ⌘K]  │  │ Page header: title, one-line context, actions │
│ Home         │  │                                                │
│ Manage       │  │ Content, tables edge to edge          ╭──────╮ │
│  People …    │  │                                        │ Card │ │
│ Monitor      │  │                                        │ 460px│ │
│  Insights …  │  │                                        ╰──────╯ │
│ Services …   │  │              [ selection tray ]                │
│ you · role ⋯ │  ╰────────────────────────────────────────────────╯
└──────────────┴───────────────────────────────────────────────────
```

- **Sidebar** (`size-sidebar-admin` 240px) on the window ground (`bg-sunken`), no edge of its own, with `space-2` padding so its first row lines up with the top bar. It holds the server, the jump field (⌘K), the pages, and the admin at the foot, and scrolls on its own if it runs out of room.
- **The sheet.** Everything else is one rounded sheet beside the sidebar: `bg-canvas`, `radius-lg` (squircle), inset by `space-2` from the window's top, right and bottom, with a 0.5px `line-strong` edge and `shadow-sm`. It's exactly as tall as the window and never scrolls itself, so all four corners always show; the window never scrolls either. Below 768px it fills the window with no radius.
- **Top bar** (`size-titlebar` 52px) at the top of the sheet with a `line` hairline below: the breadcrumbs. It stays put because only the content below it scrolls.
- **Content** on `bg-canvas`, `space-6` padding, full width of the sheet, and the only thing that scrolls (its scrollbar sits inside the sheet, under the top bar). A new page starts at the top. Pages fade in and rise 6px on the gentle spring. Sticky things in pages (the settings index, the save bar) stick to the content's edges, not the window's.
- **Grid**: 12 columns, `space-4` gutters. Below 1280px every panel spans 12.

### Navigation

Grouped by what the person came to do. Group headings are `nav-group` (12px, `ink-3`, sentence case). Counts appear only when something needs a person (`count-attn` uses warning colours).

| Group                                 | Pages                                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| _(none, at the top)_                  | Home                                                                                                                                             |
| Manage                                | People, Organisations, Moderation, Plans                                                                                                         |
| Monitor                               | Insights, Activity _(audit log and jobs; count: failed jobs)_, System                                                                            |
| Configure _(at the foot, no heading)_ | Services _(AI, transcription, web editor, sharing, remote tasks)_, Developers _(count: failing webhooks)_, Settings _(including Team and roles)_ |

Pages the signed-in role can't open are left out of the sidebar entirely (support never sees Developers). Actions a role can't take inside a page they _can_ open are shown locked with the role that can (see Menus), so support staff know who to ask. Old addresses (`/admin/accounts`, `/admin/sharing`, …) redirect to the page that replaced them.

Day-to-day pages sit at the top; Configure is set up once, so it sits at the foot beside the admin, under no heading, with a `line` hairline before the admin.

**Sidebar top**: the Ridgeline mark, the server name and its health: the worst state among the services that are set up, with its icon (`All services healthy` with a success tick, `Storage is degraded` in warning, `API is down` in danger, `2 services are down` when more than one). Health shows here on every page, so the top bar has no health pill. The whole row opens the **server menu**: the name, the public address (mono), the version and the number of people, then Copy server address and Open System. **Sidebar foot**: one row with the admin's avatar, name, role and "ends in 24 min" (admin sessions are short; the countdown turns warning at 5 minutes and a warning above the row offers "Stay signed in", which needs the passkey). The row opens the **account menu**: the name and email, the theme as an icon-only segmented control (system, light, dark), Keyboard shortcuts and Sign out. Both menus grow from their row (the account menu opens upward).

### Top bar

Breadcrumbs (the open object in `ink`, ancestors in `ink-3`). Health lives in the sidebar's top and the jump field just below it.

### Breakpoints and density

The dashboard is desktop first and must be fully usable on a tablet. Layout changes structurally; type never scales with the viewport.

| Width                   | Changes                                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ≥ 1024                  | Cards float over the right of the page with no scrim; the table beside them stays live.                                                                                                                                               |
| 1280–1439               | Home's inbox and figures sit side by side.                                                                                                                                                                                            |
| 1024–1279 (`bp-laptop`) | Panels stack to full width.                                                                                                                                                                                                           |
| 768–1023 (`bp-tablet`)  | Settings' section index becomes a scrolling row above the section. Sidebar becomes a 60px icon rail with tooltips. Tables hide priority-3 then priority-2 columns. Drawer covers the table at full height. Touch targets stay ≥ 32px. |
| < 768                   | Not a target, but nothing breaks: the sidebar becomes an off-canvas sheet from the top bar's panel button, stat tiles go two across, tables scroll inside their panel (never the page).                                               |

Columns carry a priority (1 always shown, 2 and 3 drop first). The account column and status are priority 1 on every table.

**Density** applies to tables only. Regular (`table-row` 40px) is the default; Compact (32px) is remembered per browser and is the default for the audit log, job lists and webhook deliveries; Relaxed (52px) is only for rows with two lines. Everything outside tables stays at Cilica's 32px control height.

## Type

Inter (optical sizing, `cv05`, `cv08`) for everything people wrote or read as words; Geist Mono for machine values: IDs, IPs, versions, environment variable names, keys, log lines, timestamps, and counts and sizes in tables, key–value lists and the System canvas (`span.num`, numeric cells). Names, labels and sentences stay in Inter, so mono always means "this is data". Never mono as decoration.

| Style                | Size / line / weight            | Use                                                            |
| -------------------- | ------------------------------- | -------------------------------------------------------------- |
| `display`            | 28/34 640                       | Sign-in and setup headings only (22px in the card).            |
| `title`              | 20/26 620                       | Page titles, dialog titles.                                    |
| `figure` _(new)_     | 26/32 620, proportional figures | Stat tile values.                                              |
| `figure-sm` _(new)_  | 18/24 600                       | Drawer summary values.                                         |
| `headline`           | 15/20 600                       | Panel titles, settings group titles, toast titles.             |
| `body`               | 14/20 430                       | Default UI text, buttons, labels.                              |
| `callout`            | 13/18 450                       | Help text, descriptions.                                       |
| `table` _(new)_      | 13/18 450, tabular              | Table cells. Numbers right-aligned.                            |
| `table-head` _(new)_ | 12/16 550, `ink-3`              | Column headers. Sentence case, never uppercase.                |
| `label`              | 12/16 550                       | Badges, tabs, segmented control.                               |
| `nav-group` _(new)_  | 12/16 500, `ink-3`              | Sidebar group headings.                                        |
| `mono` _(new)_       | 12.5/18 450                     | IDs, IPs, versions.                                            |
| `code` _(new)_       | 13/20 450, +0.01em              | Keys and setup codes, tracked so `0`/`O` and `l`/`1` separate. |

Rules: tabular figures in every column and every live counter; proportional figures for stand-alone large values. Compact numbers above 99,999 (`128.4K`), full numbers below. Dates are `25 Nov` this year and `25 Nov 2025` otherwise; relative times ("4 min ago") in tables with the absolute UTC time in a tooltip; the audit log shows absolute times.

## Colour

All roles, both themes, are in `tokens.json`. The swatches in `preview.html` are live.

### Neutrals and accent

Neutrals carry the whole layout: `bg-canvas` for content, `bg-raised` for panels, cards and dialogs, `bg-sunken` for the sidebar, table headers, field add-ons and panel footers. Graphite `accent` marks the one primary action on a surface, the current sidebar page's icon, switches and checkboxes that are on, and the active tab bar. It is never a chart series and never a status.

**Selection**: checked rows and the row whose card is open take `row-selected` (`accent-soft`); the open row also gets a 2px graphite bar at its leading edge. On `row-selected`, secondary text uses `ink-2` (in dark, `ink-3` is 4.27:1 there).

### Status vocabulary

Status is always colour **plus** an icon **plus** a word. The same five meanings are used everywhere.

| Meaning               | Token     | Icon                                     | Used for                                                       |
| --------------------- | --------- | ---------------------------------------- | -------------------------------------------------------------- |
| Good                  | `success` | circle-check                             | Healthy, active, verified, delivered                           |
| Needs watching        | `warning` | triangle-alert (or clock for time-based) | Degraded, grace period, quota over 80%, key expiring, unsaved  |
| Broken or destructive | `danger`  | circle-alert, circle-x, pause, trash     | Down, failed, suspended, deleting, errors, destructive buttons |
| For information       | `info`    | info, mail                               | Unverified email, notices                                      |
| Neither               | `neutral` | x, pause                                 | Revoked, paused, draft, not set up                             |

**Health** (System, the health row, the top-bar pill): Healthy / Degraded / Down / Not set up. **Accounts**: Active / Unverified / Grace period / Suspended / Deleting in N days. **Jobs and webhooks**: Delivered / Retrying (warning, with the next attempt time) / Failed / Cancelled (neutral).

### Badge families

Three shapes so they are never confused in a dense row:

- **Status**: tinted pill (`-soft` ground, status-colour text and icon).
- **Role**: neutral tag with squarer corners (`radius-xs`), `ink` text and a role icon: Owner (crown), Admin (shield), Support (life buoy), Billing (receipt). Roles get no colour because they aren't good or bad.
- **Plan**: outlined pill, plan name in `ink`, add-ons after it in `ink-3` (`Cilica plan + AI`, `Team · 12 seats`).

### Destructive actions

Destructive buttons rest as `danger-soft` with `danger` text, and fill solid `danger` with `on-danger` text on hover. Inside a confirm dialog the button is solid from the start (`btn-danger-solid`, `danger-hover` on hover) because by then the decision is being made.

### Charts

`chart-1`…`chart-4` (blue, clay, plum, ochre) were stepped from Cilica's speaker hues and run through the dataviz validator: every adjacent pair clears colour-vision-deficiency ΔE 8 and normal-vision ΔE 15, all four sit in the lightness band and clear 3:1 against `bg-canvas` and `bg-raised`, light and dark. Dark steps are selected for the dark ground, not flipped.

- A single series is always `chart-1` with a 10% `chart-area` wash.
- Previous period and "Other" are `chart-other`, 1.5px.
- Series colour follows the entity (Transcription is always the same hue), never its rank. A fifth series folds into Other.
- Chart hues are never used for status, and status colours are never used as series.

## Materials and elevation

The two materials from `materials.md`, applied to a browser page:

1. **The sheet.** Top bar and content are one opaque sheet split by a hairline, inset beside the sidebar on the window ground (see Shell).
2. **Panels** (new, one level only). `bg-raised`, `radius-lg`, a 0.5px `line-strong` edge and `shadow-sm` (dark theme relies on its 0.5px rim). Panels never nest; inside a panel, groups are split by `line` hairlines. A row of stat tiles is **one** panel divided by hairlines, never a row of cards.
3. **Overlays.** Drawer (when overlaying), dialogs and the command palette are opaque `bg-raised` with `shadow-overlay`. A decision deserves a solid surface.
4. **Glass** only for things that float briefly: menus and popovers (`glass-fill-strong`), toasts, chart tooltips, and the sticky save bar. Never for regions, never stacked.

**No inner light**: no `inset 0 1px 0` highlight or inner glow on any surface. Edges come from the 0.5px hairline and the shadow.

Reduce transparency: every glass layer becomes `bg-raised` with the same edge and shadow.

## Motion

Same springs and tweens as the app (`bundle.css`), used more sparingly: operators repeat actions hundreds of times.

| Preset | Dashboard use                                                                                                                      |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| snappy | Press release, menus and popovers opening from their trigger, chevrons, sort arrows flipping, checkboxes.                          |
| smooth | Stacked cards stepping back and coming forward, sidebar rail collapse, the active sidebar pill, tab bar, segmented thumb, dialogs. |
| bouncy | Toasts arriving, switch knobs, cards springing in from the right, and the selection tray rising. Nothing else.                     |
| gentle | Page changes (crossfade and 6px rise), setup steps.                                                                                |

Rules specific to the dashboard:

- **Data never bounces.** Table rows, chart marks and numbers change with a `dur-base` crossfade. No count-up on load, no bars growing from zero, no staggered rows.
- **Live values update in place.** A stat tile or health cell that changes crossfades its value; it doesn't flash a colour.
- **Selection travels.** The sidebar pill, tab bar and segmented thumb are one element that moves.
- **Never block input.** A card can be dismissed mid-animation; the table beside it stays live.
- **What comes in goes out.** Overlays leave the way they came, faster, on `dur-base` with `ease-in`: cards slide back to the edge, dialogs and the palette shrink and fade with their backdrop, scrims fade, the selection tray sinks; menus, peeks and toasts fade on `dur-fast`. Nothing just vanishes. A leaving overlay takes no input, so the page under it answers at once.
- **Reduce motion**: travel becomes a 120ms crossfade, the skeleton sheen stops (static `skeleton` blocks), presses don't scale. Feedback remains.

## Icons

Lucide (ISC), 1.75px stroke, 18px default, 16px in buttons, rows and fields, 14px in badges. `currentColor`, no tiles behind them. The app's one-shot hover motions (`nt-i-*`) apply to buttons and menu items; icons in tables and badges never animate.

| Page          | Icon       | Page       | Icon         |
| ------------- | ---------- | ---------- | ------------ |
| Home          | house      | Developers | code         |
| People        | users      | Settings   | settings     |
| Organisations | building-2 | Insights   | chart-column |
| Moderation    | flag       | Activity   | activity     |
| Plans         | layers     | System     | server       |
| Services      | plug       |            |              |

Other fixed meanings: `lock` = sealed content or set by the environment; `fingerprint` = passkey and step-up; `key-round` = API keys and secrets; `globe` = IP address or environment.

## Voice and copy

Cilica's voice rules apply unchanged: second person, sentence case, plain verbs, digits for numbers, no emoji, no "Success!", no "OK", "Submit" or "Yes". Errors say what went wrong and what to do next, with no error code in the title (the code goes in a mono detail line for support). The assistant is "Cilica" and barely appears here.

Admin-specific rules:

- **Name the object and the number.** "Suspend 2 accounts", "Replay 14 deliveries", "Delete ana.r@example.com?". Never "Are you sure?".
- **Say what the server can and can't see.** Concrete, never apologetic.
- **Past tense for what happened, and Undo when possible.** "Suspended kai@example.org. Signed out of 1 device." [Undo]
- **Name the variable when the environment wins.** Operators manage config as code; tell them exactly where.
- **No blame, no drama.** "billing.example.com returned 503", not "Webhook endpoint is broken!".

### Examples

| Situation                      | Copy                                                                                                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Confirm delete (title)         | Delete ana.r@example.com?                                                                                                                                                                                                   |
| Confirm delete (body)          | The account is closed now and its data is erased in 7 days. Until then you can restore it. · 3 devices are signed out and their keys removed · 3.3 GB of encrypted data is erased · 2 shared links stop working             |
| Confirm delete (field, button) | Type the email to confirm · **Confirm and delete**                                                                                                                                                                          |
| Step-up                        | Your passkey is needed. You'll confirm with Touch ID, a security key or your phone.                                                                                                                                         |
| Step-up failed                 | That passkey wasn't accepted. Try again, or use your authenticator code.                                                                                                                                                    |
| Rotate secret                  | Rotate the signing secret for billing.example.com? The old secret keeps working for 24 hours so nothing breaks while you update the receiver. · **Confirm and rotate**                                                      |
| Sealed content (account)       | Robin's notes are end-to-end encrypted. This server can't read them, so they never appear here. If Robin loses every device and the recovery key, the notes can't be recovered by anyone; the account can still be deleted. |
| Sealed content (shared link)   | This link opens an encrypted note. The server stores it but can't read it and never holds its key, so there's nothing to preview or open.                                                                                   |
| What the server sees (System)  | This server can see accounts, emails, device names, sizes, timestamps and who shares with whom. It can't see note titles, notes, transcripts, attachments, people, voiceprints or settings.                                 |
| Locked by environment          | Set by `CILICA_SIGNUP_POLICY` in the environment. Change it there and restart the server.                                                                                                                                   |
| Secret field                   | Encrypted at rest. Never shown again after saving. · Added 4 Nov by owner@example.com                                                                                                                                       |
| Key shown once                 | This is the only time the full key is shown. Store it in your secret manager now; if it's lost, rotate it.                                                                                                                  |
| Empty: no results              | No accounts match "kai@exmple.org". Check the spelling, or search by account ID instead. [Clear filters]                                                                                                                    |
| Empty: first use               | No webhooks yet. Webhooks tell your other services when accounts, plans or usage change, so they don't have to poll. [Add a webhook]                                                                                        |
| Empty: nothing wrong           | Nothing needs attention. Failed jobs, webhook failures and setup gaps show up here.                                                                                                                                         |
| Error: load                    | Couldn't load accounts. The database took longer than 5 s to answer. Try again; if it keeps happening, check System.                                                                                                        |
| Error: save                    | Couldn't save settings. The server didn't answer. Check your connection and save again.                                                                                                                                     |
| Error: validation              | "example" isn't a domain. Use the full domain, such as example.com.                                                                                                                                                         |
| Role lock                      | Change plan · Billing (in a menu, with a lock icon). Tooltip: Only Billing and Admin roles can change plans.                                                                                                                |
| Session ending                 | Your admin session ends in 5 minutes. [Stay signed in]                                                                                                                                                                      |
| Licence (self-hosted)          | 11 people use this server. The free licence covers up to 10 in one organisation. Get a licence at cilica.si/server.                                                                                                         |
| Toast                          | Replayed 14 deliveries. 12 delivered, 2 still failing.                                                                                                                                                                      |

Words to use: **account** (not user), **organisation** (British spelling, as in the app), **sign in / sign out**, **passkey**, **two-factor**, **API key**, **service account**, **webhook**, **plan**, **add-on**, **suspend / restore**, **delete** (and say when data is erased). Never **impersonate**, **log in**, **purge** or **nuke**.

## Accessibility

- **Contrast**: `ink`, `ink-2`, `ink-3` meet 4.5:1 on `bg-canvas`, `bg-raised` and `bg-sunken` in both themes; status text meets 4.5:1 on its `-soft` ground (light ≥ 4.8:1, dark ≥ 5.2:1); `on-danger` on `danger` is 5.6:1 light and 6.6:1 dark. Placeholders use `ink-3`. Chart marks meet 3:1 against their ground.
- **Never colour alone**: every status has an icon and a word; every chart with two or more series has a legend; charts have a table view ("Show as table").
- **Focus**: Cilica's `--focus` ring (2px `bg-canvas` gap, 2px `accent-text`) on `:focus-visible`. Table rows show a 2px inset outline. Focus is never removed, only restyled.
- **Keyboard**:
  - `⌘K` / `Ctrl K` opens the jump palette; `/` focuses the page's search field.
  - Tables use a roving tab stop: one Tab enters the table, `↑`/`↓` (or `j`/`k`) move between rows, `Home`/`End` jump, `Space` checks a row, `Shift`+`↑`/`↓` extends the check, `Enter` opens the card, `Esc` closes it and returns focus to the row. Sortable headers are buttons with `aria-sort`.
  - In the open card, `↑`/`↓` buttons (and `[`/`]`) move to the previous or next account without closing.
  - Tabs follow the WAI-ARIA tabs pattern (arrow keys move and select).
  - Dialogs trap focus, start on the first field (or the safe button when there is none), and `Esc` cancels. Destructive dialogs never put initial focus on the destructive button.
- **Screen readers**: tables are real `<table>`s with captions or `aria-label` and `aria-rowcount` for the full result count; the bulk bar is a labelled region announced when it appears; icon-only buttons have `aria-label` and a tooltip ("Actions for robin.k@example.com", not "More"); meters use `role="meter"` with values; charts have `role="img"` with a one-sentence summary and the table view; toasts use `role="status"` (errors `role="alert"`); locked fields are `aria-readonly` with the environment note in `aria-describedby`.
- **Targets**: at least 28px (32px under the tablet breakpoint).
- **Reduce motion** and **Reduce transparency**: see Motion and Materials. Both are honoured from the OS setting.
- **Zoom**: usable at 200% browser zoom (that's the tablet layout at desktop widths).

---

## Components

Each component lists its anatomy, states and rules. Class names in `preview.html` are illustrative; the React components live in the server repo's `admin/ui/` (to be decided at build time) and follow the same split as the app: UI components hold styling, feature folders hold data.

### App shell and sidebar

- Rows are `size-row` 32px, `radius-sm`, `ink-2` at rest, `fill-hover` on hover. The current page gets `fill-press` and an `accent-text` icon; the pill is one element that slides between rows on smooth.
- Counts sit at the trailing edge (`count`, or `count-attn` when something has failed).
- Rail mode (768–1023px): 60px wide, icons centred, group headings become 12px gaps, counts become 8px dots, every row has a tooltip with its name. The rail never expands on hover (it would cover content); the top bar's panel button opens the full sidebar as a sheet.
- The sidebar foot shows the Configure pages, then one row for the admin (role and session countdown) that opens the account menu. In rail mode the server row and the admin row shrink to the mark and the avatar and still open their menus.

### Page header

Title (`title`), one line of context in `ink-3` (counts, server and version, last updated), and page actions at the trailing edge: at most one primary, then secondaries. Period selectors (segmented control) live here too. No eyebrow labels above the title and no hero illustrations.

### Stat tile

Anatomy: label (`callout`, `ink-2`, no colon), value (`figure`), unit in `ink-3` beside it, change against a **named** period ("+3.1% vs last 30 days"), and a 12-point sparkline (line `chart-other`, last point `chart-1`). Where there is a limit, a meter replaces the sparkline.

- The change is coloured by whether it is good, not by direction: error rate going down is `success`; queue depth going up is `danger`; live connections changing is neutral `ink-3`. Arrows always show direction.
- Tiles live in one strip panel split by hairlines: six across on wide screens, three, then two. Never separate cards and never a lone "hero number".
- Loading: the value is a skeleton block of the value's width; the label stays.

### Home

Home leads with what needs a person; numbers support it rather than lead.

- **Masthead**: the three ridges drawn quietly along its foot, a greeting in `display`, one sentence saying how many things need the person, and a **health chip** per service (status icon, name, one measure in mono) that opens System. Services that aren't set up show Not set up (neutral) instead of disappearing.
- **Inbox**: grouped, worst first: _Something isn't working_ (unhealthy services, failed jobs, failed webhook deliveries), then _Finish setting up_ (email, transcription, AI). Each item: icon, a sentence title, one line of detail, and one button that goes where it's fixed. Only items the role can act on show. When empty: "Nothing needs you" and what will show up here.
- **Beside it**: At a glance (key–value figures in mono) and Recent admin activity. Sign-ups by week close the page.

### System canvas

System draws the deployment as lanes on a dotted `bg-sunken` canvas: Public (the public address, and the dashboard's when it has its own), Nodes, Shared state (Postgres, storage, Valkey or in-Postgres state), Services (realtime, workers, AI, transcription, email, webhooks). A trunk joins the lanes and carries live traffic (dashes flowing down); each lane's parts sit on a dashed bus. A part is a small raised card: icon, name, health icon, one measure in mono. Degraded parts get a `warning` ring, down parts a `danger` ring with a `danger-soft` halo, parts not set up rest flat on `bg-canvas`. Choosing a part opens its card (what the server reports, metadata only, and a link to where it's set up). Nodes the server doesn't report yet are named in a dashed note rather than drawn. A Details tab keeps versions, the database, the licence and what the server can see.

### Data table

The workhorse. Anatomy, top to bottom: toolbar, optional bulk bar, header row, rows, footer.

- **Full width**: a page's main table runs edge to edge across the sheet (no panel around it), with its header row on `bg-sunken` and its first and last cells padded to the page's `space-6` gutter. Tables inside cards and settings panels keep their panel.
- **Toolbar**: a search field first (placeholder names what it searches: "Search by email, name or ID"), then **filter chips**. An applied filter is a filled chip with an × ("Plan is Cilica plan"); an available filter is an outlined chip with a chevron ("Status Any"); "+ Filter" adds more. Filters live in the URL so a view can be shared. Density and column choice sit at the trailing edge.
- **Header**: `bg-sunken`, `table-head` type, sticky. Sortable headers are buttons; the arrow shows on hover and stays (in `ink`) on the sorted column, flipping on snappy. Numeric columns are right-aligned, headers included. One sort at a time.
- **Rows**: 40px regular. Hover `row-hover`; checked `row-selected`; open-in-card `row-selected` plus a 2px accent bar. Row actions (`⋯`) appear on hover and focus and are always present for keyboard and screen readers. Clicking a row opens its card; clicking the checkbox or a button doesn't.
- **Selection tray**: checking a row raises a tray that floats at the foot of the sheet (graphite, `radius-lg`, `shadow-overlay`, bouncy in): a face for each of the first four checked rows (initials; rounded squares for things that aren't people) and "+n", a plain count ("3 accounts"), the bulk actions that apply to every checked row, then Clear (`Esc`). It stays put while the page scrolls, so the person always sees who they're acting on. Header checkbox has three states and selects the page only. Destructive bulk actions use Two-click confirm; permanent bulk deletes use Confirm with identity.
- **Peek**: resting the pointer on a row for 450ms shows a small preview beside it (who or what, its badges, two or three facts, "Click the row to open its card"). It's a preview only: `aria-hidden`, no pointer events, gone on scroll, never on touch, never for the row whose card is open.
- **Instant actions**: a row an action is running on shimmers (a soft sheen, `data-pending`) until the server confirms, then settles; if it fails, the row is left as it was and a toast says why.
- **Pagination**: by cursor, matching the API. Footer shows "1–10 of 31" when the server can count cheaply and "25 per page" when it can't (Cloud's largest tables). Previous and Next only, never page numbers. The cursor is in the URL.
- **States**:
  - _Loading_: skeleton rows at the final row height, the header stays. After 300ms only (no flash on fast loads).
  - _Empty, no data yet_: explain what will appear and offer the action that creates it.
  - _Empty, filtered_: say what was searched, suggest the likely fix, offer Clear filters.
  - _Error_: what failed and why, Try again, and a link to System when the cause is the server.
  - _Stale_: if a refresh fails, keep showing the last rows with a warning alert above: "Showing data from 14:02. Couldn't refresh: the database didn't answer."
- **Live tables** (jobs, webhook deliveries) insert new rows at the top with a crossfade and never move the row under the pointer or keyboard focus.

### Card

The single way to inspect one object (account, organisation, webhook, delivery, a part of the System canvas).

- 460px, `bg-raised`, `radius-xl`, `shadow-overlay`, floating over the right of the page `space-4` from the sheet's edges. It springs in from the right on bouncy. From 1024px there's no scrim and the table beside it stays live; below that it covers the table with a scrim that closes it. The URL changes so it can be linked and the back button closes it.
- **Head**: object type, previous / next / close buttons; avatar, primary identifier (`headline` at 18px), secondary line with the ID in mono and a copy button; badges (status, plan, security); the two most common actions as buttons (with their keys), everything else in the `⋯` menu, destructive items last after a separator.
- **Tabs** for the object's sections (Account: Overview, Plan and usage, Devices, Sessions, Organisations, Audit).
- **Body** sections are titled groups split by hairlines (key–value lists, usage meters, device lists). Never panels inside a card.
- Every account card ends with the **sealed notice**.

### Card stack

For drilling into nested things without leaving the page: an organisation's member, a webhook's delivery. Opening the linked record puts its card on top; the cards under it step back 32px and 4% smaller per level, stay readable, and come forward when clicked. The front card's top row shows Back and the trail (`Ferro Labs › mei@ferro.example`) in place of the object type. Three deep at most. Closing the front card slides it out while the one under it comes forward on smooth, keeping its place and scroll. ⌘-click on the link still goes to the record's own page.

### Tabs

Text tabs with a 2px graphite bar that travels on smooth; counts as `count` badges. Arrow keys move between tabs. Use for sections of one object. Use the segmented control instead for switching a filter or period in place.

### Forms

Settings is centred in the content area: a section index (icon and label rows, like the sidebar, with a dot for unsaved changes or errors) beside one section at a time. Each section is a `headline` title and one-line description, then one or more panels. A panel may open with its own heading ("Sign-in methods"), holds rows, and ends in a `bg-sunken` footer: on the left, when a change takes effect ("Applies to new sign-ups from the moment you save."); on the right, the setting's API name in mono (`signup.*`, with `PUT /api/admin/settings/<key>` in its tooltip), because nothing is dashboard-only. A row is the label (14px 550) and description (`callout`, `ink-3`) on the left and the control on the right (up to 320px); when the panel is too narrow the control drops under the label. A setting that only applies for some value of another (the SMTP server under SMTP) is shown only then, not disabled; when the other setting is chosen from cards, the dependent setting opens inside a `bg-sunken` well under the cards (allowed domains under "Allowed email domains"). Where two settings meet (sign-in links on while email only goes to the log) the row carries a short notice in the `warning-soft` or `info-soft` ground with a link to the other section. Max width `size-form-measure`.

- **Text and select**: `bg-raised` with a 1px `line-strong` edge and `shadow-xs`, `radius-sm`; hover darkens the edge to `ink-4`; focus turns the edge graphite with a 3px `accent-soft` ring. 32px everywhere (`size-control`), 36px on the Settings page (`--size-field`). Selects use the native element styled as a field (accessibility and mobile for free).
- **Choosing one of a few**: up to four short options use the segmented control (how email is sent). Options that each need a sentence use **choice cards**, two across (one across in narrow panels): an icon drawn bare, the option in 550 with a one-line description, and a radio dot; the chosen card takes a 1.5px graphite edge and a filled dot. Arrow keys move the choice. Long lists, or places without room for cards, use a select.
- **Units and prefixes** sit inside the field in a `bg-sunken` add-on inset 1px from the edge: `https://` before a web address (typed without it; another scheme shows in full) and the unit after a number (`days`). Whole numbers get − and + steppers that stop at the limits.
- **Lists** (allowed email domains) are tags in the field, added with Enter, a comma or a space, removed with their × or Backspace. A tag that isn't valid turns `danger-soft` and the message under the field names it.
- **Validation**: on blur and on save, not on every keystroke. Error state is a `danger` edge and halo plus a message under the field with an icon. The save bar counts errors and focuses the first.
- **Toggle**: the app's switch, labelled by the row's text. A toggle that can't be used yet stays visible, disabled, with the reason in its description ("Add a client ID and secret first.").
- **Secret field** (provider keys, SMTP passwords, OAuth secrets):
  - A stored secret is **write-only**. It shows as a `bg-sunken` card with the key icon and `••••3f9a` with "Added 4 Nov by owner@example.com · Encrypted at rest" and a **Replace** button. There is no Reveal for a stored value, because the server should never send a secret back to a browser.
  - **Reveal** (the eye button) only shows what you are typing now, before it's saved. The field is `autocomplete="off"` and `spellcheck="false"`.
  - Replacing shows "Unsaved · Replaces the key ending in 3f9a". Saving a secret asks for step-up identity.
  - Secrets the server generates itself (webhook signing secrets, API keys) are **rotated**, not replaced: see Key shown once.
- **Locked by environment**: the field keeps its full shape and shows the effective value in `ink-2` on `locked-fill` (not 45% disabled opacity: the operator needs to read it), with a lock icon, a "Set by environment" badge beside the label, and help naming the variable: "Set by `CILICA_SIGNUP_POLICY`. Change it there and restart the server." It is focusable and announced as read-only. A secret locked by the environment shows only "Set by `CILICA_SONIOX_KEY`" with no last four.
- **Save bar**: appears (glass, sticky to the bottom of the content) as soon as a setting changes: "2 unsaved changes" · Discard · **Save changes**. Leaving the page with unsaved changes asks first. Settings that take effect for everyone say so in the page header.

### Badges

See [Badge families](#badge-families). Height 22px (20px inline in text). One status badge per row; when an account has two states (suspended and unverified), the more serious one wins in the table and both show in the card.

### Buttons

| Kind                    | Look                                                | Use                                                                   |
| ----------------------- | --------------------------------------------------- | --------------------------------------------------------------------- |
| Primary                 | Graphite fill, `on-accent` text                     | The one main action on a surface: Create account, Save changes, Done. |
| Secondary               | `bg-raised`, 0.5px edge, lifts 1px on hover         | Other actions: Export, Sign out everywhere, Retry.                    |
| Quiet                   | No chrome until hover                               | Cancel, Discard, Clear filters, inline links to another page.         |
| Destructive             | `danger-soft` → solid `danger` on hover             | Suspend, Delete, Revoke, Remove. Label names the loss.                |
| Destructive, confirming | Solid `danger`                                      | Inside a confirm dialog, and a Two-click confirm button while armed.  |
| Icon                    | Glyph only, wash on hover, `aria-label` and tooltip | Row actions, close, copy.                                             |

A button with a key shows it as a keycap after its label (`Sign out everywhere O`), in mono at 60% of the label's colour, and pressing the key anywhere on the page presses the button (not while typing, not with a modifier, not under another dialog).

### Two-click confirm

For destructive actions that can be undone or redone: revoke a link, sign out everywhere, remove a member, bulk suspend. The first click turns the button into its confirming state **in place**: solid `danger`, the label replaced by what will happen ("Yes, revoke the link"). Both labels share one grid cell, so the button never changes size and its text never moves; the swap is a 6px slide on snappy. A second click runs it; four seconds, `Esc` or moving focus away settle it back. A screen reader hears "Press again to confirm". Menu items confirm the same way (the menu stays open while the item is armed). Permanent deletes (account, organisation, admin role, API key) use Confirm with identity instead.

Sizes: 28px (`btn-sm`) in tables, toolbars and cards; 32px default; 40px on sign-in and setup. Loading keeps the width and swaps the icon for a 14px spinner with a present-participle label ("Saving"). Disabled buttons explain themselves in a tooltip or are hidden.

### Menus

Glass (`glass-fill-strong`), `radius-lg`, open from the trigger on snappy. Items 30px with a 16px icon. Destructive items are last, after a separator, in `danger`, and end with "…" when they open a confirmation. Items a role can't use are shown with `aria-disabled`, a lock and the role that can ("Change plan · Billing"). Keyboard: arrows, type-ahead, `Esc`.

### Confirm with identity (step-up)

Used for permanent or security-sensitive changes only: deleting an account or organisation, removing an admin or changing an admin's role, rotating or deleting secrets and API keys, changing sign-in methods, and bulk destructive actions over 10 items. Everything else destructive uses Two-click confirm (the server still asks for the passkey whenever it needs a fresh sign-in).

1. **Title** names the action and the object: "Delete ana.r@example.com?", "Suspend 12 accounts?".
2. **Body** says when it happens and whether it can be undone, then lists concrete consequences with numbers.
3. **Typed confirmation** for deletes and for bulk actions: type the email, the organisation name, or the count.
4. **Step-up panel**: "Your passkey is needed" with how it will be asked. The confirm button carries the fingerprint icon and reads "Confirm and delete".
5. Confirm stays disabled until the typed value matches. Pressing it triggers WebAuthn; on success the dialog closes and a toast reports the result (with Restore for deletes during the grace period). On failure the dialog stays open with an inline error and offers the authenticator code.

A successful step-up is remembered for 5 minutes for **non-destructive** sensitive actions only (saving a secret). Destructive actions always ask.

### Toasts and inline alerts

- **Toasts** (bottom right, glass, bouncy in, 120ms fade out, stack of three): what happened in past tense, an optional detail line, and Undo when it can be undone. Errors stay until dismissed; others leave after 5 s (paused on hover and focus).
- **Inline alerts** (inside the page, above what they're about): full `-soft` tint with the status icon, a title that says what is happening, a body that says what to do, and at most one action. No coloured side stripes.
- **Sealed notice** (`a-sealed`): `bg-sunken` with a hairline and a lock icon. Used wherever content would otherwise be expected: account drawer, shared link detail, export dialog.

### Charts

Built to the dataviz method (form first, colour last, validated palette).

- **Forms**: change over time is a line; comparing discrete periods or categories is columns; a single headline number is a stat tile, not a chart; part of a whole with a limit is a meter. Never pie, donut, 3D or dual axes.
- **Line**: 2px, round joins; 10% area wash for a single series; previous period 1.5px `chart-other`. End label on the current series only.
- **Columns**: ≤ 24px wide, 4px rounded data end, square at the baseline, a 2px gap between neighbours, one baseline (`chart-baseline`). One unit per chart: two measures in different units are two charts.
- **Sparkline**: 12 points, 1.5px `chart-other`, last point `chart-1` with a 2px ground ring; no axes, no tooltip (the tile holds the number).
- **Axes and grid**: horizontal 1px solid `chart-grid` lines only; tick labels in `ink-3`, 11px, tabular; full numbers below 10,000, compact above; dates as `3 Nov`.
- **Interaction**: hover and keyboard focus show a vertical `chart-cursor` line, a ringed dot, and a glass tooltip with the date and every series' value (text in ink, colour only in the key dot). `←`/`→` step through points when the chart has focus.
- **Legends** above the chart for two or more series, in plot order; none for one series (the title names it).
- **Table view**: every chart has "Show as table" beneath it.
- **Loading**: a skeleton plot area at the final height. **Empty**: "No usage yet this period." centred in the plot area, axes hidden.

### Audit log entry

One entry per action, append-only (the page header says "Entries can't be edited or deleted").

- Avatar (round for people, rounded square for service accounts), then a past-tense sentence: **actor** verb object ("**owner@example.com** changed the plan of noor.h@example.com"). Objects are links to their drawer.
- Absolute time at the trailing edge in mono (`13:41`; full UTC timestamp in a tooltip and in exports).
- Meta line in mono: IP, surface (`dashboard` or `api v1`), the API key's last four for service accounts, the event ID.
- Before and after, when values changed, in a sunken diff block: field name, old value struck through in `danger`, new value on `accent-soft`. Secrets show as "replaced" with no values.
- Filters: actor, action, object, surface, date range. Export as CSV or JSON Lines.

### Code and key display

- **Key shown once** (after creating or rotating an API key or signing secret): a wide dialog, title "Copy the new key for Billing service", the warning sentence, the key in `code` type in a sunken box with a Copy button (which turns into a check and "Copied" for 1.6 s), the key's scopes as neutral badges, and, after a rotation, the overlap ("Old key works until 26 Nov, 14:00 UTC") as a warning badge. **Done** stays disabled until "I've stored this key somewhere safe" is checked. Closing any other way asks "Close without copying? The key can't be shown again."
- **Stored keys** in tables show their prefix and last four (`cks_…Lw7e`), never more.
- **Inline code** (environment variables, endpoints) uses `mono` on `fill-press` with `radius-xs`.

### Sign-in page

On `bg-window` with the Ridgeline drawn quietly at the foot (three ridges in `fill-hover`, `fill-press`, `line-strong`; no illustration beyond that). A 400px card:

1. Brand line: the Ridgeline mark, server name, "admin".
2. "Sign in to manage this server".
3. **Sign in with a passkey** (primary, 40px), first and largest. Conditional UI (passkey autofill) is on, so the browser may offer the passkey from the email field directly.
4. "or", then Email and **Continue with email** (secondary). Email sign-in always continues to a second factor (TOTP), and an admin account without a passkey or two-factor can't sign in here at all.
5. Fine print: "Admin sessions end after 30 minutes without activity."

The card reads centred: the brand line, heading and lead, form errors, text links and the fine print. Field labels, alerts and other blocks keep left-aligned text, as on the public pages.

Errors are inline under the field ("That passkey isn't registered for an admin on this server. Use another passkey, or sign in with email."). Rate-limited attempts say how long to wait. Nothing reveals whether an email has an account.

### First-run setup page

Shown only on a fresh self-hosted server until an owner exists. Same backdrop and card as sign-in, with a four-segment progress bar ("Step 1 of 4") on the gentle spring.

1. **Enter the setup code**: explains where it comes from, shows an example of the log line, eight cells for the code (`code` type, auto-advance, paste fills all). "Lost the log? Restart the server to print a new code. The old one stops working."
2. **Create the owner account**: email, then a password or straight to a passkey.
3. **Add a passkey**: required for the owner. Explains why ("Admins sign in with a passkey or two-factor. A passkey is quicker and can't be phished.") with a fallback to an authenticator app.
4. **Name this server**: server name, public URL (often locked by environment already, shown in the locked style), then "Open the dashboard". Home opens with "Your server is ready" and its inbox lists what to set up next (email, transcription, AI), each with a link.

### Keyboard

`⌘K` jumps anywhere, `/` searches the page, `?` opens the shortcut sheet (also Keyboard shortcuts in the account menu), `G` then a letter goes to a page (`H` Home, `P` People, `O` Organisations, `M` Moderation, `S` Services, `A` Activity, `Y` System). In tables: `J`/`K` move, `Space` selects, `Shift`+arrows extend, `Enter` opens the card, `Esc` closes it or clears the selection. Every other key belongs to a button and is shown on it. The sheet is a dialog listing these by where they work.

### Command palette (jump)

The app's command palette on the opaque overlay sheet (`bg-raised`, `shadow-overlay`, `radius-xl`), placed near the top of the window rather than centred: a 52px input with an `Esc` keycap, a row of scope chips (Everything, Pages, Accounts, Organisations, Keys and webhooks; only the ones the role can use), grouped 36px rows (48px with a second line), and a footer of key hints with the result count.

- **Rows**: icon, label with the matched characters in bold, an optional quieter second line (name, slug, description), a status badge (`Suspended`, `Unverified`, `Disabled`, `Paused`), and the ID in mono on the right. UUIDs show their last eight characters (`…a1b2c3d4`) unless the query is part of the ID; the full ID is in the tooltip.
- **Groups**, in order: Recent, Pages ("Go to" with nothing typed), Accounts, Organisations, API keys, Webhooks, Actions. With nothing typed it shows the last five places opened from the palette (kept for the tab only), every page, and the actions (theme, Stay signed in, Sign out).
- **Matching**: pages by title, or by the start of a word in their group and keywords ("web" finds Integrations); accounts on the server by email, name or ID from two characters; organisations, API keys (by name, description or key prefix) and webhooks (by URL, description, event or ID) from lists loaded once per opening.
- **States**: a spinner in the input while a search runs (earlier rows stay until the new ones arrive), "Nothing matches “…”" with what to try, and a danger-icon note per group that couldn't be searched; the other groups still show.
- **Keys**: `↑`/`↓` move (wrapping), `Home`/`End` jump, `Enter` opens, `⌘`/`Ctrl` `Enter` (or click) opens in a new tab, `Tab`/`Shift Tab` change scope, `Backspace` in an empty field returns to Everything, `Esc` or a click outside closes.

---

## Decisions to approve

1. **Panels come back, one level only.** The app has no cards; the dashboard groups data in `bg-raised` panels and never nests them. Stat tiles are one strip, not cards.
2. **Graphite stays the only accent**; charts get their own validated four-hue palette derived from the speaker colours, and status colours are reserved for status.
3. **Stored secrets are write-only.** No Reveal for saved values, ever; Reveal only for what is being typed. Server-generated secrets are rotated with an overlap window and shown once.
4. **Two-click confirm for routine destructive actions; step-up and typed confirmation for permanent ones** and large bulk actions, with a 5-minute grace only for non-destructive sensitive saves.
5. **Locked-by-environment settings look set, not disabled**, and name the variable.
6. **The sealed notice** is a first-class component that appears wherever content would be.
7. **Cards float** over the right of the page and stack for drill-downs; tablets get a 60px icon rail.
8. **Placeholders at `ink-3`** (a deliberate change from the app's `ink-4`) and **sentence-case sidebar groups**.
9. **Role-hidden pages, role-locked actions**: pages a role can't open disappear; actions it can't take inside a visible page show the role that can.
10. **Bouncy only on toasts, switches, cards and the tray; data never animates in.**
