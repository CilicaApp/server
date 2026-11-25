# Cilica Server admin: design system

**Status: draft for approval.** Nothing is built on this yet. Open `preview.html` in a browser to see the tokens, every component and three full screens in light and dark. `tokens.json` holds the values.

The admin dashboard is Cilica's design system adapted for operational screens. It is built into the server (§13 of `docs/proposals/server-plan.md` in the Cilica repo). Cilica's own team uses it to run Cilica Cloud, and one person uses it to run a server for themselves. Same pages for both; Cloud just has more rows.

Contents: [Principles](#principles) · [How it relates to Cilica](#how-it-relates-to-cilicas-design-system) · [Layout](#layout) · [Type](#type) · [Colour](#colour) · [Materials and elevation](#materials-and-elevation) · [Motion](#motion) · [Icons](#icons) · [Voice and copy](#voice-and-copy) · [Accessibility](#accessibility) · [Components](#components) · [Decisions to approve](#decisions-to-approve)

---

## Principles

1. **Trust is the product.** Operators come here to change things that affect other people's accounts. Every page should make it obvious what is true now, what an action will do, and who did what. Calm beats clever.
2. **Show what the server knows, and say plainly what it can't.** Content is end-to-end encrypted. The dashboard never leaves a blank where content would be: it says why it isn't there (the *sealed* pattern).
3. **Dense where the data is dense, quiet everywhere else.** Tables, filters and the drawer are tight; page chrome, forms and dialogs keep Cilica's comfortable spacing.
4. **One sheet, one accent.** The app's opaque sheet and its single graphite accent carry over unchanged. Colour belongs to status and charts, and status never relies on colour alone.
5. **Destructive actions are slow on purpose; everything else is fast.** Routine work is one click with Undo. Irreversible work names its consequences, asks for the target to be typed, and asks for the passkey again.
6. **Nothing is dashboard-only.** Every action shown has an API equivalent and an audit entry. The UI says so where it matters ("Also available as `POST /v1/accounts/{id}/suspend`" in the action's tooltip).

## How it relates to Cilica's design system

Source of truth: `docs/design-system/` in the Cilica repo. The dashboard imports its tokens rather than copying them by hand; a change to an inherited token is made in Cilica first.

| | What | Why |
| --- | --- | --- |
| **Inherited unchanged** | Grounds (`bg-*`), ink scale, `fill-*`, `line*`, glass fills and edge, scrim, graphite `accent` family, status colours and their `-soft` grounds, spacing grid, radii and squircle rule, shadows (with the dark 0.5px rim), blur, the four springs and the tweens, focus ring, Inter with optical sizing and `cv05`/`cv08`, Geist Mono, Lucide at 1.75px, interaction states (hover wash, 0.97 press, 45% disabled), voice rules, the "no inner light" rule. | It must read as the same family at a glance, and operators who use the app should already know every control. |
| **Inherited, used differently** | `bg-sunken` grounds the sidebar and the table header row. Panels sit on `bg-raised` with `shadow-sm` inside `bg-canvas`. `title` (20px) is the page title; `display` (28px) appears only on sign-in and setup. Bouncy is limited to toasts and switches. | The app has no cards in its shell; a dashboard has to group unrelated data, so panels come back, but only one level deep. Large titles waste vertical space on operational pages. |
| **Changed** | Placeholders use `ink-3`, not `ink-4`. Section labels in the sidebar are sentence case (`nav-group`), not uppercase captions. | Admins type into search and filter fields where the placeholder explains what can be searched, so it must be readable. Sentence case matches the app's current sidebar headings. |
| **New** | `danger-hover`, `on-danger`, `neutral`, `neutral-soft`, `row-hover`, `row-selected`, `locked-fill`, `skeleton`, the chart palette (`chart-1`…`chart-4`, `chart-other`, `chart-area`, `chart-grid`, `chart-baseline`, `chart-cursor`), type styles `figure`, `figure-sm`, `table`, `table-head`, `nav-group`, `mono`, `code`, table density tokens, shell sizes, breakpoints, `z-drawer`. | Tables, status vocabulary, environment-locked settings and charts do not exist in the notes app. |
| **Not carried over** | Speaker colours, `rec`, home and scene tokens, looks, Newsreader, note typography, sound and haptics, window chrome. | No recordings, notes or desktop window here. A browser tab plays no sounds. |

## Layout

### Shell

```
┌──────────────┬─────────────────────────────────────────────────────┐
│ Server name  │ Breadcrumbs        [Search ⌘K]  [Production] [Health]│  52px top bar
│ env · region ├─────────────────────────────────────────────────────┤
│              │ Page header: title, one-line context, page actions  │
│ Overview     │                                                     │
│ People       │ Content (max 1360px)                    │ Drawer    │
│  Accounts    │                                         │ 460px     │
│  Organisat…  │                                         │ (docks    │
│ Product      │                                         │  ≥1440)   │
│  Plans …     │                                         │           │
│ …            │                                         │           │
│ you · role   │                                         │           │
│ session time │                                         │           │
└──────────────┴─────────────────────────────────────────────────────┘
```

- **Sidebar** (`size-sidebar-admin` 240px) on `bg-sunken`, flush against the content with a 0.5px `line-strong` hairline, no radius and no shadow, exactly like the app.
- **Top bar** (`size-titlebar` 52px) on `bg-canvas` with a `line` hairline below.
- **Content** on `bg-canvas`, `space-6` padding, max width `size-content-max`. Pages fade in and rise 6px on the gentle spring.
- **Grid**: 12 columns, `space-4` gutters. Overview uses 8 + 4 and 6 + 6. Below 1280px every panel spans 12.

### Navigation (the §13 pages)

Grouped so the most used pages are nearest the top. Group headings are `nav-group` (12px, `ink-3`, sentence case). Counts appear only when something needs a person (`count-attn` uses warning colours).

| Group | Pages |
| --- | --- |
| (none) | Overview |
| People | Accounts, Organisations |
| Product | Plans, Usage, Sharing and reports *(count: open reports)* |
| Operations | Jobs *(count: failed jobs)*, Integrations *(count: failing webhooks)*, Audit log, System |
| Server | Settings, Admins and roles |

Pages the signed-in role can't open are left out of the sidebar entirely (support never sees Plans or Settings). Actions a role can't take inside a page they *can* open are shown locked with the role that can (see Menus), so support staff know who to ask.

**Sidebar top**: the Ridgeline mark, the server name, and one line of context: `Production · eu-central` on Cloud; `Self-hosted · 3 of 10 people` on a self-hosted server, which is also where the licence's 10-person line lives day to day.
**Sidebar foot**: the signed-in admin, their role, and "ends in 24 min" (admin sessions are short; the countdown turns warning at 5 minutes and offers "Stay signed in", which needs the passkey).

### Top bar

Breadcrumbs (the open object in `ink`, ancestors in `ink-3`), the jump field (`⌘K`: accounts by email or ID, organisations, API keys, webhooks, pages), the **environment pill** (Cloud only: `Production`, `Staging`; self-hosted servers hide it), and the **health pill** that summarises System (`All services healthy` in success, `1 service degraded` in warning, `API is down` in danger) and links to it.

### Breakpoints and density

The dashboard is desktop first and must be fully usable on a tablet. Layout changes structurally; type never scales with the viewport.

| Width | Changes |
| --- | --- |
| ≥ 1440 (`bp-wide`) | The drawer docks beside the table; both stay interactive. |
| 1280–1439 | Drawer overlays the table on a scrim. Overview two-up panels. |
| 1024–1279 (`bp-laptop`) | Panels stack to full width. Settings drops its section index. |
| 768–1023 (`bp-tablet`) | Sidebar becomes a 60px icon rail with tooltips. Tables hide priority-3 then priority-2 columns. Drawer covers the table at full height. Touch targets stay ≥ 32px. |
| < 768 | Not a target, but nothing breaks: the sidebar becomes an off-canvas sheet from the top bar's panel button, stat tiles go two across, tables scroll inside their panel (never the page). |

Columns carry a priority (1 always shown, 2 and 3 drop first). The account column and status are priority 1 on every table.

**Density** applies to tables only. Regular (`table-row` 40px) is the default; Compact (32px) is remembered per browser and is the default for the audit log, job lists and webhook deliveries; Relaxed (52px) is only for rows with two lines. Everything outside tables stays at Cilica's 32px control height.

## Type

Inter (optical sizing, `cv05`, `cv08`) for everything; Geist Mono only for things that are literally code or measurement: IDs, IPs, versions, environment variable names, keys, log lines, audit timestamps. Never mono as decoration.

| Style | Size / line / weight | Use |
| --- | --- | --- |
| `display` | 28/34 640 | Sign-in and setup headings only (22px in the card). |
| `title` | 20/26 620 | Page titles, dialog titles. |
| `figure` *(new)* | 26/32 620, proportional figures | Stat tile values. |
| `figure-sm` *(new)* | 18/24 600 | Drawer summary values. |
| `headline` | 15/20 600 | Panel titles, settings group titles, toast titles. |
| `body` | 14/20 430 | Default UI text, buttons, labels. |
| `callout` | 13/18 450 | Help text, descriptions. |
| `table` *(new)* | 13/18 450, tabular | Table cells. Numbers right-aligned. |
| `table-head` *(new)* | 12/16 550, `ink-3` | Column headers. Sentence case, never uppercase. |
| `label` | 12/16 550 | Badges, tabs, segmented control. |
| `nav-group` *(new)* | 12/16 500, `ink-3` | Sidebar group headings. |
| `mono` *(new)* | 12.5/18 450 | IDs, IPs, versions. |
| `code` *(new)* | 13/20 450, +0.01em | Keys and setup codes, tracked so `0`/`O` and `l`/`1` separate. |

Rules: tabular figures in every column and every live counter; proportional figures for stand-alone large values. Compact numbers above 99,999 (`128.4K`), full numbers below. Dates are `25 Nov` this year and `25 Nov 2025` otherwise; relative times ("4 min ago") in tables with the absolute UTC time in a tooltip; the audit log shows absolute times.

## Colour

All roles, both themes, are in `tokens.json`. The swatches in `preview.html` are live.

### Neutrals and accent

Neutrals carry the whole layout: `bg-canvas` for content, `bg-raised` for panels, the drawer and dialogs, `bg-sunken` for the sidebar, inputs and table headers. Graphite `accent` marks the one primary action on a surface, the current sidebar page's icon, switches and checkboxes that are on, and the active tab bar. It is never a chart series and never a status.

**Selection**: checked rows and the row whose drawer is open take `row-selected` (`accent-soft`); the open row also gets a 2px graphite bar at its leading edge. On `row-selected`, secondary text uses `ink-2` (in dark, `ink-3` is 4.27:1 there).

### Status vocabulary

Status is always colour **plus** an icon **plus** a word. The same five meanings are used everywhere.

| Meaning | Token | Icon | Used for |
| --- | --- | --- | --- |
| Good | `success` | circle-check | Healthy, active, verified, delivered |
| Needs watching | `warning` | triangle-alert (or clock for time-based) | Degraded, grace period, quota over 80%, key expiring, unsaved |
| Broken or destructive | `danger` | circle-alert, circle-x, pause, trash | Down, failed, suspended, deleting, errors, destructive buttons |
| For information | `info` | info, mail | Unverified email, notices |
| Neither | `neutral` | x, pause | Revoked, paused, draft, not set up |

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

1. **The sheet.** Sidebar, top bar and content are one opaque sheet split by hairlines. No radius, no shadow.
2. **Panels** (new, one level only). `bg-raised`, `radius-lg`, a 0.5px `line-strong` edge and `shadow-sm` (dark theme relies on its 0.5px rim). Panels never nest; inside a panel, groups are split by `line` hairlines. A row of stat tiles is **one** panel divided by hairlines, never a row of cards.
3. **Overlays.** Drawer (when overlaying), dialogs and the command palette are opaque `bg-raised` with `shadow-overlay`. A decision deserves a solid surface.
4. **Glass** only for things that float briefly: menus and popovers (`glass-fill-strong`), toasts, chart tooltips, and the sticky save bar. Never for regions, never stacked.

**No inner light**: no `inset 0 1px 0` highlight or inner glow on any surface. Edges come from the 0.5px hairline and the shadow.

Reduce transparency: every glass layer becomes `bg-raised` with the same edge and shadow.

## Motion

Same springs and tweens as the app (`bundle.css`), used more sparingly: operators repeat actions hundreds of times.

| Preset | Dashboard use |
| --- | --- |
| snappy | Press release, menus and popovers opening from their trigger, chevrons, sort arrows flipping, checkboxes. |
| smooth | Drawer in and out (slides 32px and fades), sidebar rail collapse, the active sidebar pill, tab bar, segmented thumb, dialogs. |
| bouncy | Toasts arriving and switch knobs. Nothing else. |
| gentle | Page changes (crossfade and 6px rise), setup steps. |

Rules specific to the dashboard:

- **Data never bounces.** Table rows, chart marks and numbers change with a `dur-base` crossfade. No count-up on load, no bars growing from zero, no staggered rows.
- **Live values update in place.** A stat tile or health cell that changes crossfades its value; it doesn't flash a colour.
- **Selection travels.** The sidebar pill, tab bar and segmented thumb are one element that moves.
- **Never block input.** A drawer can be dismissed mid-animation; the table under it stays scrollable when docked.
- **Reduce motion**: travel becomes a 120ms crossfade, the skeleton sheen stops (static `skeleton` blocks), presses don't scale. Feedback remains.

## Icons

Lucide (ISC), 1.75px stroke, 18px default, 16px in buttons, rows and fields, 14px in badges. `currentColor`, no tiles behind them. The app's one-shot hover motions (`nt-i-*`) apply to buttons and menu items; icons in tables and badges never animate.

| Page | Icon | Page | Icon |
| --- | --- | --- | --- |
| Overview | layout-dashboard | Jobs | list-checks |
| Accounts | users | Integrations | plug |
| Organisations | building-2 | Audit log | scroll-text |
| Plans | layers | System | server |
| Usage | chart-column | Settings | settings |
| Sharing and reports | link | Admins and roles | shield |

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

| Situation | Copy |
| --- | --- |
| Confirm delete (title) | Delete ana.r@example.com? |
| Confirm delete (body) | The account is closed now and its data is erased in 7 days. Until then you can restore it. · 3 devices are signed out and their keys removed · 3.3 GB of encrypted data is erased · 2 shared links stop working |
| Confirm delete (field, button) | Type the email to confirm · **Confirm and delete** |
| Step-up | Your passkey is needed. You'll confirm with Touch ID, a security key or your phone. |
| Step-up failed | That passkey wasn't accepted. Try again, or use your authenticator code. |
| Rotate secret | Rotate the signing secret for billing.example.com? The old secret keeps working for 24 hours so nothing breaks while you update the receiver. · **Confirm and rotate** |
| Sealed content (account) | Robin's notes are end-to-end encrypted. This server can't read them, so they never appear here. If Robin loses every device and the recovery key, the notes can't be recovered by anyone; the account can still be deleted. |
| Sealed content (shared link) | This link opens an encrypted note. The server stores it but can't read it, so there's nothing to preview. Review the report and the link's metadata instead. |
| What the server sees (System) | This server can see accounts, emails, device names, sizes, timestamps and who shares with whom. It can't see note titles, notes, transcripts, attachments, people, voiceprints or settings. |
| Locked by environment | Set by `CILICA_SIGNUP_POLICY` in the environment. Change it there and restart the server. |
| Secret field | Encrypted at rest. Never shown again after saving. · Added 4 Nov by owner@example.com |
| Key shown once | This is the only time the full key is shown. Store it in your secret manager now; if it's lost, rotate it. |
| Empty: no results | No accounts match "kai@exmple.org". Check the spelling, or search by account ID instead. [Clear filters] |
| Empty: first use | No webhooks yet. Webhooks tell your other services when accounts, plans or usage change, so they don't have to poll. [Add a webhook] |
| Empty: nothing wrong | Nothing needs attention. Failed jobs, webhook failures and reports show up here. |
| Error: load | Couldn't load accounts. The database took longer than 5 s to answer. Try again; if it keeps happening, check System. |
| Error: save | Couldn't save settings. The server didn't answer. Check your connection and save again. |
| Error: validation | "example" isn't a domain. Use the full domain, such as example.com. |
| Role lock | Change plan · Billing (in a menu, with a lock icon). Tooltip: Only Billing and Admin roles can change plans. |
| Session ending | Your admin session ends in 5 minutes. [Stay signed in] |
| Licence (self-hosted) | 11 people use this server. The free licence covers up to 10 in one organisation. Get a licence at cilica.si/server. |
| Toast | Replayed 14 deliveries. 12 delivered, 2 still failing. |

Words to use: **account** (not user), **organisation** (British spelling, as in the app), **sign in / sign out**, **passkey**, **two-factor**, **API key**, **service account**, **webhook**, **plan**, **add-on**, **suspend / restore**, **delete** (and say when data is erased). Never **impersonate**, **log in**, **purge** or **nuke**.

## Accessibility

- **Contrast**: `ink`, `ink-2`, `ink-3` meet 4.5:1 on `bg-canvas`, `bg-raised` and `bg-sunken` in both themes; status text meets 4.5:1 on its `-soft` ground (light ≥ 4.8:1, dark ≥ 5.2:1); `on-danger` on `danger` is 5.6:1 light and 6.6:1 dark. Placeholders use `ink-3`. Chart marks meet 3:1 against their ground.
- **Never colour alone**: every status has an icon and a word; every chart with two or more series has a legend; charts have a table view ("Show as table").
- **Focus**: Cilica's `--focus` ring (2px `bg-canvas` gap, 2px `accent-text`) on `:focus-visible`. Table rows show a 2px inset outline. Focus is never removed, only restyled.
- **Keyboard**:
  - `⌘K` / `Ctrl K` opens the jump palette; `/` focuses the page's search field.
  - Tables use a roving tab stop: one Tab enters the table, `↑`/`↓` (or `j`/`k`) move between rows, `Home`/`End` jump, `Space` checks a row, `Shift`+`↑`/`↓` extends the check, `Enter` opens the drawer, `Esc` closes it and returns focus to the row. Sortable headers are buttons with `aria-sort`.
  - In the open drawer, `↑`/`↓` buttons (and `[`/`]`) move to the previous or next account without closing.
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
- The sidebar foot shows the admin, role and session countdown, and Sign out.

### Page header

Title (`title`), one line of context in `ink-3` (counts, server and version, last updated), and page actions at the trailing edge: at most one primary, then secondaries. Period selectors (segmented control) live here too. No eyebrow labels above the title and no hero illustrations.

### Stat tile

Anatomy: label (`callout`, `ink-2`, no colon), value (`figure`), unit in `ink-3` beside it, change against a **named** period ("+3.1% vs last 30 days"), and a 12-point sparkline (line `chart-other`, last point `chart-1`). Where there is a limit, a meter replaces the sparkline.

- The change is coloured by whether it is good, not by direction: error rate going down is `success`; queue depth going up is `danger`; live connections changing is neutral `ink-3`. Arrows always show direction.
- Tiles live in one strip panel split by hairlines: six across on wide screens, three, then two. Never separate cards and never a lone "hero number".
- Loading: the value is a skeleton block of the value's width; the label stays.

### Health row and Needs attention

- **Health row**: one panel, one cell per service (API, Realtime, Workers, Database, Storage, Transcription, AI gateway, and Task runner when set up). Status icon, name, one key measure in mono. Clicking a cell opens it in System. Services that aren't set up show Not set up (neutral) on a self-hosted server instead of disappearing, so the operator can see what they could turn on.
- **Needs attention**: a list, worst first: icon, a sentence title, one line of detail, a chevron to the place to fix it. When empty: "Nothing needs attention. Failed jobs, webhook failures and reports show up here."

### Data table

The workhorse. Anatomy, top to bottom: toolbar, optional bulk bar, header row, rows, footer.

- **Toolbar**: a search field first (placeholder names what it searches: "Search by email, name or ID"), then **filter chips**. An applied filter is a filled chip with an × ("Plan is Cilica plan"); an available filter is an outlined chip with a chevron ("Status Any"); "+ Filter" adds more. Filters live in the URL so a view can be shared. Density and column choice sit at the trailing edge.
- **Header**: `bg-sunken`, `table-head` type, sticky. Sortable headers are buttons; the arrow shows on hover and stays (in `ink`) on the sorted column, flipping on snappy. Numeric columns are right-aligned, headers included. One sort at a time.
- **Rows**: 40px regular. Hover `row-hover`; checked `row-selected`; open-in-drawer `row-selected` plus a 2px accent bar. Row actions (`⋯`) appear on hover and focus and are always present for keyboard and screen readers. Clicking a row opens the drawer; clicking the checkbox or a button doesn't.
- **Selection and bulk actions**: checking a row replaces the toolbar's top with the **bulk bar** (`accent-soft`): count, the bulk actions that apply to every checked row, then Clear selection. Header checkbox has three states and selects the page only; "Select all 31 matching" appears in the bulk bar when the page is full. Destructive bulk actions use the same confirm-with-identity dialog with the count in the title.
- **Pagination**: by cursor, matching the API. Footer shows "1–10 of 31" when the server can count cheaply and "25 per page" when it can't (Cloud's largest tables). Previous and Next only, never page numbers. The cursor is in the URL.
- **States**:
  - *Loading*: skeleton rows at the final row height, the header stays. After 300ms only (no flash on fast loads).
  - *Empty, no data yet*: explain what will appear and offer the action that creates it.
  - *Empty, filtered*: say what was searched, suggest the likely fix, offer Clear filters.
  - *Error*: what failed and why, Try again, and a link to System when the cause is the server.
  - *Stale*: if a refresh fails, keep showing the last rows with a warning alert above: "Showing data from 14:02. Couldn't refresh: the database didn't answer."
- **Live tables** (jobs, webhook deliveries) insert new rows at the top with a crossfade and never move the row under the pointer or keyboard focus.

### Detail drawer

The single way to inspect one object (account, organisation, key, webhook, job, report).

- 460px, `bg-raised`. Docks beside the table at ≥ 1440px (hairline, no scrim, table stays live). Below that it overlays with `shadow-overlay` and a scrim; clicking the scrim closes it. Opens and closes on smooth; the URL changes so it can be linked and the back button closes it.
- **Head**: object type, previous / next / close buttons; avatar, primary identifier (`headline` at 18px), secondary line with the ID in mono and a copy button; badges (status, plan, security); the two most common actions as buttons, everything else in the `⋯` menu, destructive items last after a separator.
- **Tabs** for the object's sections (Account: Overview, Plan and usage, Devices, Sessions, Organisations, Audit).
- **Body** sections are titled groups split by hairlines (key–value lists, usage meters, device lists). Never panels inside the drawer.
- Every account drawer ends with the **sealed notice**.

### Tabs

Text tabs with a 2px graphite bar that travels on smooth; counts as `count` badges. Arrow keys move between tabs. Use for sections of one object. Use the segmented control instead for switching a filter or period in place.

### Forms

Settings forms are grouped (`headline` title, one-line description, then a panel). Inside a panel, rows are a 200px label column (label in 550, description in `ink-3`) and the control column; below 900px the label goes above. Max width `size-form-measure`.

- **Text and select**: 32px, `bg-sunken` well, 0.5px edge; focus moves to `bg-raised` with the accent ring. Selects use the native element styled as a field (accessibility and mobile for free).
- **Validation**: on blur and on save, not on every keystroke. Error state is a `danger` edge and halo plus a message under the field with an icon. The save bar counts errors and focuses the first.
- **Toggle**: the app's switch, labelled by the row's text. A toggle that can't be used yet stays visible, disabled, with the reason in its description ("Add a client ID and secret first.").
- **Secret field** (provider keys, SMTP passwords, OAuth secrets):
  - A stored secret is **write-only**. It shows as `••••3f9a` with "Added 4 Nov by owner@example.com · Encrypted at rest" and a **Replace** button. There is no Reveal for a stored value, because the server should never send a secret back to a browser.
  - **Reveal** (the eye button) only shows what you are typing now, before it's saved. The field is `autocomplete="off"` and `spellcheck="false"`.
  - Replacing shows "Unsaved · Replaces the key ending in 3f9a". Saving a secret asks for step-up identity.
  - Secrets the server generates itself (webhook signing secrets, API keys) are **rotated**, not replaced: see Key shown once.
- **Locked by environment**: the field keeps its full shape and shows the effective value in `ink-2` on `locked-fill` (not 45% disabled opacity: the operator needs to read it), with a lock icon, a "Set by environment" badge beside the label, and help naming the variable: "Set by `CILICA_SIGNUP_POLICY`. Change it there and restart the server." It is focusable and announced as read-only. A secret locked by the environment shows only "Set by `CILICA_SONIOX_KEY`" with no last four.
- **Save bar**: appears (glass, sticky to the bottom of the content) as soon as a setting changes: "2 unsaved changes" · Discard · **Save changes**. Leaving the page with unsaved changes asks first. Settings that take effect for everyone say so in the page header.

### Badges

See [Badge families](#badge-families). Height 22px (20px inline in text). One status badge per row; when an account has two states (suspended and unverified), the more serious one wins in the table and both show in the drawer.

### Buttons

| Kind | Look | Use |
| --- | --- | --- |
| Primary | Graphite fill, `on-accent` text | The one main action on a surface: Create account, Save changes, Done. |
| Secondary | `bg-raised`, 0.5px edge, lifts 1px on hover | Other actions: Export, Sign out everywhere, Retry. |
| Quiet | No chrome until hover | Cancel, Discard, Clear filters, inline links to another page. |
| Destructive | `danger-soft` → solid `danger` on hover | Suspend, Delete, Revoke, Remove. Label names the loss. |
| Destructive, confirming | Solid `danger` | Only inside a confirm dialog. |
| Icon | Glyph only, wash on hover, `aria-label` and tooltip | Row actions, close, copy. |

Sizes: 28px (`btn-sm`) in tables, toolbars and drawers; 32px default; 40px on sign-in and setup. Loading keeps the width and swaps the icon for a 14px spinner with a present-participle label ("Saving"). Disabled buttons explain themselves in a tooltip or are hidden.

### Menus

Glass (`glass-fill-strong`), `radius-lg`, open from the trigger on snappy. Items 30px with a 16px icon. Destructive items are last, after a separator, in `danger`, and end with "…" when they open a confirmation. Items a role can't use are shown with `aria-disabled`, a lock and the role that can ("Change plan · Billing"). Keyboard: arrows, type-ahead, `Esc`.

### Confirm with identity (step-up)

Used for: deleting an account or organisation, removing an admin or changing an admin's role, rotating or deleting secrets and API keys, changing sign-in methods, and bulk destructive actions over 10 items.

1. **Title** names the action and the object: "Delete ana.r@example.com?", "Suspend 12 accounts?".
2. **Body** says when it happens and whether it can be undone, then lists concrete consequences with numbers.
3. **Typed confirmation** for deletes and for bulk actions: type the email, the organisation name, or the count.
4. **Step-up panel**: "Your passkey is needed" with how it will be asked. The confirm button carries the fingerprint icon and reads "Confirm and delete".
5. Confirm stays disabled until the typed value matches. Pressing it triggers WebAuthn; on success the dialog closes and a toast reports the result (with Restore for deletes during the grace period). On failure the dialog stays open with an inline error and offers the authenticator code.

A successful step-up is remembered for 5 minutes for **non-destructive** sensitive actions only (saving a secret). Destructive actions always ask.

### Toasts and inline alerts

- **Toasts** (bottom right, glass, bouncy in, 120ms fade out, stack of three): what happened in past tense, an optional detail line, and Undo when it can be undone. Errors stay until dismissed; others leave after 5 s (paused on hover and focus).
- **Inline alerts** (inside the page, above what they're about): full `-soft` tint with the status icon, a title that says what is happening, a body that says what to do, and at most one action. No coloured side stripes.
- **Sealed notice** (`a-sealed`): `bg-sunken` with a hairline and a lock icon. Used wherever content would otherwise be expected: account drawer, shared link detail, report detail, export dialog.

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

Errors are inline under the field ("That passkey isn't registered for an admin on this server. Use another passkey, or sign in with email."). Rate-limited attempts say how long to wait. Nothing reveals whether an email has an account.

### First-run setup page

Shown only on a fresh self-hosted server until an owner exists. Same backdrop and card as sign-in, with a four-segment progress bar ("Step 1 of 4") on the gentle spring.

1. **Enter the setup code**: explains where it comes from, shows an example of the log line, eight cells for the code (`code` type, auto-advance, paste fills all). "Lost the log? Restart the server to print a new code. The old one stops working."
2. **Create the owner account**: email, then a password or straight to a passkey.
3. **Add a passkey**: required for the owner. Explains why ("Admins sign in with a passkey or two-factor. A passkey is quicker and can't be phished.") with a fallback to an authenticator app.
4. **Name this server**: server name, public URL (often locked by environment already, shown in the locked style), then "Open the dashboard". The overview opens with an info alert listing what to set up next (email, transcription, AI), each with a link.

### Command palette (jump)

The app's palette (glass-strong, `radius-xl`, 52px input) restyled for admin results: groups for Accounts, Organisations, Keys, Webhooks and Pages; each result shows its identifier, status badge and ID in mono. Searches by email, name, ID prefix (`acc_`, `org_`, `key_`) and page name. Enter opens the object's drawer on its page.

---

## Decisions to approve

1. **Panels come back, one level only.** The app has no cards; the dashboard groups data in `bg-raised` panels and never nests them. Stat tiles are one strip, not cards.
2. **Graphite stays the only accent**; charts get their own validated four-hue palette derived from the speaker colours, and status colours are reserved for status.
3. **Stored secrets are write-only.** No Reveal for saved values, ever; Reveal only for what is being typed. Server-generated secrets are rotated with an overlap window and shown once.
4. **Step-up on every destructive action**, typed confirmation for deletes and large bulk actions, with a 5-minute grace only for non-destructive sensitive saves.
5. **Locked-by-environment settings look set, not disabled**, and name the variable.
6. **The sealed notice** is a first-class component that appears wherever content would be.
7. **Drawer docks from 1440px** and overlays below; tablets get a 60px icon rail.
8. **Placeholders at `ink-3`** (a deliberate change from the app's `ink-4`) and **sentence-case sidebar groups**.
9. **Role-hidden pages, role-locked actions**: pages a role can't open disappear; actions it can't take inside a visible page show the role that can.
10. **Bouncy only on toasts and switches; data never animates in.**
