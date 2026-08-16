# SPIKE 1 — Accessibility-tree viability on Dolibarr

**Question:** Is the Chromium accessibility tree usable as the PRIMARY element-targeting signal on Dolibarr (server-rendered legacy PHP ERP), or is it too sparse?

**Verdict: NO — not as the primary signal.** Details in §7.

Date: 2026-08-14 · Dolibarr 23.0.3 · Chromium (Playwright) · macOS 15.5 arm64
Timebox: 1 hour. Throwaway spike; nothing committed anywhere.

---

## 1. Environment

Verified before starting (machine was recently wiped):

| Tool | Status | Version |
|---|---|---|
| Homebrew | present | 6.0.16 |
| Node | present | v26.7.0 |
| npm | present | 11.19.0 |
| git | present | 2.39.5 (Apple Git-154) |
| **Docker** | **ABSENT — installed** | CLI 29.7.2 |
| Docker Desktop / colima | **both absent — installed colima** | colima 0.10.3 |
| docker compose | installed | 5.4.0 |

Docker was missing entirely. Installed `colima docker docker-compose` via Homebrew and
started colima with `--arch aarch64 --vm-type vz`. Homebrew's `docker-compose` is a plugin,
so it also required registering `cliPluginsExtraDirs: ["/opt/homebrew/lib/docker/cli-plugins"]`
in `~/.docker/config.json` — without that, `docker compose` is not found.

I chose colima over Docker Desktop deliberately: the Desktop cask requires a GUI launch and a
license click, which cannot be done unattended.

**Architecture — all native, no emulation.** Daemon reports `linux/aarch64`.

```
dolibarr/dolibarr:23.0.3  manifest: linux/amd64, linux/arm64      -> pulled linux/arm64
mariadb:11.4              manifest: linux/amd64, linux/arm64v8, ppc64le, s390x -> pulled linux/arm64
```

Neither image required `--platform linux/amd64`. `docker image inspect` confirms both
resolved images are `linux/arm64`.

---

## 2. STEP 1 — Boot: did it reach a logged-in state with ZERO manual browser steps?

**Yes. Zero manual browser steps.** This is a clean result and worth recording.

`docker compose up -d` → the Dolibarr entrypoint ran the schema install and migration itself
(`Migration successful ... Enjoy !`), wrote `/var/www/documents/install.lock`, and served a
real login page at `http://localhost:8080/` — `<title>Login @ 23.0.3</title>` with
`username` / `password` / `token` fields. **No first-boot install wizard appeared.**
`/install/index.php` still returns HTTP 200 but is lock-guarded (`install.lock` present, mode `-r--------`).

`DOLI_INIT_DEMO=1` seeded real demo data — verified directly in MariaDB:

| Table | Rows |
|---|---|
| `llx_societe` (third parties) | 30 |
| `llx_facture` (invoices) | 66 |
| `llx_product` | 22 |
| `llx_user` | 24 |

Playwright logged in with `DOLI_ADMIN_LOGIN`/`DOLI_ADMIN_PASSWORD` by filling the form and
landed on `index.php?mainmenu=home`. No CAPTCHA, no password-change interstitial, no
tour/onboarding modal. **Automation-friendly boot; the blocker is not the environment.**

One caveat found later, not a boot issue: Dolibarr 23 enforces a CSRF `token` on state-changing
GET actions. Navigating directly to `card.php?facid=458&action=delete` returns a near-empty
page (6 AX nodes). Actions must be driven by clicking the real UI links, which carry the token
in their `href`.

---

## 3. STEP 2 — Captures

Logged in as admin, captured both required pages plus two bonus states. For each:
CDP `Accessibility.getFullAXTree` (via `context.newCDPSession`), Playwright `ariaSnapshot()`
on `body`, and a full-page screenshot. All in `~/spike-ax/raw/`.

| Page | AX tree | ariaSnapshot | Screenshot |
|---|---|---|---|
| **A** Third-party list `societe/list.php` | `A-thirdparty-list.axtree.json` (989 KB) | `.ariasnapshot.yaml` (19 KB, 491 lines) | `.png` |
| **B** New invoice `compta/facture/card.php?action=create` | `B-new-invoice.axtree.json` (713 KB) | `.ariasnapshot.yaml` (10 KB, 307 lines) | `.png` |
| C *(bonus)* Draft invoice after submit | `C-invoice-after-submit.axtree.json` | ✓ | ✓ |
| D *(bonus)* **Confirmation step** (jQuery UI confirm dialog) | `D-confirm-step.axtree.json` | ✓ | ✓ |

**On the confirmation step:** the New-invoice form's own submit (`Create draft`) has *no*
confirm dialog — it posts straight through to `card.php?facid=458`. Dolibarr's confirmation
widget appears on subsequent actions. I could not reach *Validate* because an invoice with no
lines is not validatable (no Validate control is rendered at all), so I captured the same
`form_confirm` widget via the **Delete invoice** action, which uses the identical jQuery UI
dialog. I captured the dialog and did **not** confirm it — no data was deleted.

---

## 4. STEP 3 — Measurements

### 4.1 Headline numbers

Two node counts are reported because the raw total is misleading. `InlineTextBox` nodes are a
text-layout artifact that always duplicates its parent `StaticText`, and `ignored` nodes are
not targetable. "Real nodes" = non-ignored, non-`InlineTextBox`.

| Metric | A: Third-party list | B: New invoice | D: Confirm dialog |
|---|---|---|---|
| **Total AX nodes (raw `getFullAXTree`)** | **1571** | **1088** | 1688 |
| `ignored: true` | 457 (29.1%) | 387 (35.6%) | 554 |
| Real (targetable-candidate) nodes | 772 | 493 | 817 |
| **% raw nodes with non-empty name** | **48.1%** | **39.6%** | 43.8% |
| % real nodes with non-empty name | 54.4% | 51.1% | 55.7% |
| — of those, name is a **Font Awesome PUA glyph** | 194 | 109 | 148 |
| **% real nodes with a *usable* name** (contains a letter or digit) | **32.9%** | **31.2%** | **38.7%** |
| **Nodes with role `generic` / `none` / `unknown`** | **654** (41.6% of raw) | **528** (48.5% of raw) | 733 |

Roughly **half of every AX tree is `none`/`generic`/`InlineTextBox` scaffolding**, and of what
remains, only about a third carries a name a targeting layer could actually use.

### 4.2 Name uniqueness — the critical metric

Measured over real nodes with a *usable* name (PUA-glyph names excluded, since they are
already unusable and would inflate the ambiguity figure unfairly).

| | A: Third-party list | B: New invoice |
|---|---|---|
| Usefully-named nodes | 254 | 154 |
| Distinct names among them | 91 | 102 |
| **Names occurring more than once** | **66** | **49** |
| **Nodes carrying a non-unique name** | **229** | **101** |
| **% of usefully-named nodes that are ambiguous** | **90.2%** | **65.6%** |

**On the table-heavy list page, 90% of usefully-named nodes share their name with at least one
other node.** Worst offenders on page A:

| Name | Count |
|---|---|
| `Open` | 23 |
| `C` | 23 |
| `P` | 14 |
| `For searching inside text fields, you can use the characters ^ or $ …` (a 380-char tooltip) | 12 |
| `Alice Admins…` | 12 |
| `PC` | 6 |

Narrowing to **interactive roles only** (button/link/textbox/combobox/checkbox/radio/…) the
picture improves but does not clear: page A has 121 named interactive nodes, 40 of which
(**33.1%**) share a name; page B has 97, of which 8 (**8.2%**) collide. Page B looks better
only because the form is mostly *unnamed* rather than *uniquely named* — see §4.3.

A related defect: **names are visually truncated.** 15 names on page A end in `…` because
Dolibarr truncates displayed strings in list cells. The accessible name inherits the
truncation, so the AX name is not even the full underlying value — `Alice Admins…` is a
truncated user name repeated across 12 rows.

### 4.3 Form inputs on the New Invoice page — accessible name vs visible label

23 visible inputs. **Only 7 have any accessible name at all; 16 have none.**

| Match category | Count |
|---|---|
| `exact` (AX name == visible label) | **5** |
| `no-visible-label` (submit buttons, named from `value`) | 2 |
| **`ax-name-missing` (visible label present, AX name empty)** | **16** |

Per-field detail — the visible label is the bold text in the left column of the screenshot:

| Visible label | Element | AX role | AX name | Verdict |
|---|---|---|---|---|
| Standard invoice | `input#radio_standard` | radio | `Standard invoice` | ✅ exact (`label[for]`) |
| Down payment invoice | `input#radio_deposit` | radio | `Down payment invoice` | ✅ exact |
| Replacement invoice | `input#radio_replacement` | radio | `Replacement invoice` | ✅ exact |
| Credit note | `input#radio_creditnote` | radio | `Credit note` | ✅ exact |
| Template invoice | `input#radio_template` | radio | `Template invoice` | ✅ exact |
| Invoice following the situation | `input#radio_situation` | radio | *(empty)* | ❌ missing |
| Customer | `select#socid` | combobox | `Select a third party` | ⚠️ placeholder, not label |
| **Invoice date** | `input#re` | textbox | *(empty)* | ❌ missing |
| **Payment Terms** | `select#cond_reglement_id` | combobox | *(empty)* | ❌ missing |
| **Payment method** | `select#selectmode_reglement_id` | combobox | *(empty)* | ❌ missing |
| **Default Bank Account** | `select#selectfk_account` | combobox | `Account for cash` | ❌ **name = current value** |
| **Source** | `select#select_input_reason_id` | combobox | *(empty)* | ❌ missing |
| **Project** | `select#projectid` | combobox | *(empty)* | ❌ missing |
| **Incoterms** | `select#incoterm_id` | combobox | *(empty)* | ❌ missing |
| **Tags/categories** | `select#categories` + searchbox | searchbox | *(empty)* | ❌ missing |
| **Doc template** | `select#model` | combobox | `crabe` | ❌ **name = current value** |
| **Currency** | `select#multicurrency_code` | combobox | `Euros (€)` | ❌ **name = current value** |
| **Note (private)** | `textarea#note_private` | textbox | *(empty)* | ❌ missing |
| *(none)* | `input[name=save]` | button | `Create draft` | ✅ from `value` |
| *(none)* | `input[name=cancel]` | button | `Cancel` | ✅ from `value` |

Two distinct failure modes, both structural:

1. **No label association.** Dolibarr's legacy layout is `<tr><td>Label</td><td><input></td></tr>`.
   The label is a sibling table cell with no `for` attribute and no `aria-label`/`aria-labelledby`,
   so the AX name resolution has nothing to bind. Only the radio group uses real `label[for]` —
   and those are exactly the 5 fields that work.
2. **Name = value, not identity.** Dolibarr wraps `<select>` in select2. The native select is
   removed from the AX tree entirely (it becomes the hidden select2 shim); the visible widget is
   a div-based `combobox` whose `aria-labelledby` points at select2's *rendered selection span*.
   So the accessible name is the **currently selected option** — `crabe`, `Euros (€)`,
   `Account for cash`. This is worse than a missing name: it is a name that **changes as the
   form is filled**, so any AX-name-based selector becomes stale the moment the agent acts on it.

### 4.4 Iframes / framesets

| | A: list | B: new invoice |
|---|---|---|
| `<iframe>` elements | 0 | 1 |
| `<frameset>`/`<frame>` | 0 | 0 |
| Playwright frames | 1 | 2 |
| `Iframe` role nodes in AX tree | 0 | 1 |
| Distinct `frameId`s in the main `getFullAXTree` | 1 | **1** |

**No framesets** — the app is not the worst-case legacy layout. There is **one iframe** on the
invoice page: the CKEditor rich-text surface for *Note (public)*.

**Its content is NOT reachable from the main-session AX tree.** The `Iframe` node
(`name: "Editor, note_public"`) has `childCount: 0`, and no rich-text editable node appears in
the main tree. `Accessibility.getFullAXTree` on the page's CDP session returns only the main
frame's nodes. Reaching inside requires a per-frame CDP session or a Playwright frame handle.
In this capture the CKEditor body happened to be empty (10 DOM nodes, `<br>`), so the practical
loss is small — but the mechanism is confirmed: **a single `getFullAXTree` call does not give
you the whole page**, and any AX-based approach needs explicit per-frame traversal.

### 4.5 Are interactive element ids/names stable or generated?

This is the one clearly positive result.

| | A: list (241 interactive els) | B: new invoice (154) |
|---|---|---|
| `id` **stable-looking** | 108 (44.8%) | 79 (51.3%) |
| `id` absent | 133 | 75 |
| `id` generated (numeric/uuid/framework-suffix) | **0** | **0** |
| `name` **stable-looking** | 59 (24.5%) | 42 (27.3%) |
| `name` absent | 182 | 112 |
| `name` generated | **0** | **0** |

**Zero generated or positional identifiers.** Every id/name present is a hand-written,
semantic, server-rendered string: `socid`, `cond_reglement_id`, `selectmode_reglement_id`,
`selectfk_account`, `projectid`, `incoterm_id`, `multicurrency_code`, `note_private`,
`radio_creditnote`, `name="save"`, `name="cancel"`. These come from PHP source, so they are
stable across sessions, across rows, and across restarts — and they are stable across *value
changes*, which the AX names are not.

The only generated ids observed are from third-party JS (`ui-id-2` from jQuery UI, select2's
internal `select2-socid-container`), and those are not the elements you would target anyway.

This is the decisive asymmetry: **the semantic information the AX tree is missing is present
and stable in the DOM attributes.** In the field table above, every single ❌ row has a usable
`id`.

### 4.6 What the AX tree *does* get right

Recording this honestly, because the negative verdict is not "AX is worthless here":

- **Real tables are promoted correctly.** The list page exposes `role=table` with 12 `row`
  and 12 `columnheader` and 132 `cell` nodes — genuine table semantics, not `LayoutTable`.
  Column headers are named. (Caveat: rows themselves have **empty** accessible names — all 12
  row names are `""` — so you cannot target "the row for Company X" by name; you must target a
  link inside the row, which lands you back in the duplicate-name problem.)
- **The confirmation dialog is excellent.** Because it is jQuery UI, which ships correct ARIA:
  `role=dialog`, name `Delete invoice`, with `button "Yes"` and `button "No"`, and the prompt
  text `Are you sure you want to delete this invoice?` present as StaticText. If the whole app
  looked like this, the answer would be yes.
- **CKEditor's toolbar is fully named** — 25 correctly-named buttons (`Bold`, `Italic`,
  `Insert/Remove Numbered List`, …). Again, third-party ARIA.
- **State is exposed correctly** where it exists: `disabled=true`, `checked`, `required`,
  `readonly`, `expanded`, `hasPopup` are all present and accurate on the nodes that have them.

The pattern is consistent and diagnostic: **every part of the page that is accessible was
written by someone other than Dolibarr.** Dolibarr's own server-rendered markup is the sparse part.

---

## 5. Representative AX node excerpts

**BAD — main nav link named by a Font Awesome private-use glyph.** The useful label exists in
the DOM as a `title` attribute, but the ARIA name algorithm ranks `contents` above `title`, so
Chromium picks the icon glyph and discards `"Home"`:

```json
{ "role": "link", "name": "",
  "nameFrom": [ { "type": "contents",  "value": "" },
                { "type": "attribute", "value": "Home" } ],
  "props": ["focusable=true", "url=\"http://localhost:8080/index.php?mainmenu=home\""] }
```

This single pattern accounts for 194 nodes on page A and 109 on page B — the entire top nav and
every row-action icon. **The information is in the DOM and the AX tree actively throws it away.**

**BAD — list link whose name is truncated *and* repeated 12 times:**

```json
{ "role": "link", "name": "Alice Admins…",
  "nameFrom": [ { "type": "contents", "value": "Alice Admins…" },
                { "type": "attribute", "value": "tocomplete" } ],
  "props": ["focusable=true", "url=\".../user/card.php?id=12&...\""] }
```

**BAD — combobox named by its current value, not its field label.** The visible label is
`Doc template`; `crabe` is the selected option. Change the selection and this name changes:

```json
{ "role": "combobox", "name": "crabe",
  "nameFrom": [ { "type": "relatedElement", "value": "crabe" } ],
  "props": ["focusable=true", "hasPopup=\"menu\"", "expanded=false"] }
```

**BAD — the `Invoice date` textbox, entirely unnamed.** `nameFrom` is empty: there is no
source at all, because the label lives in a sibling `<td>`:

```json
{ "role": "textbox", "name": "",
  "nameFrom": [],
  "props": ["multiline=false", "readonly=true", "required=false"] }
```

**GOOD — a radio with a real `label[for]`, exact match, correct state:**

```json
{ "role": "radio", "name": "Credit note",
  "nameFrom": [ { "type": "relatedElement", "value": "Credit note" } ],
  "props": ["disabled=true", "checked=\"false\"", "invalid=\"false\""] }
```

**GOOD — submit button named from its `value` attribute:**

```json
{ "role": "button", "name": "Create draft",
  "nameFrom": [ { "type": "attribute", "value": "Create draft" },
                { "type": "contents",  "value": "CREATE DRAFT" } ],
  "props": ["invalid=\"false\"", "focusable=true"] }
```

---

## 6. The compose file used

`~/spike-ax/docker-compose.yml`, brought up with `docker compose up -d`:

```yaml
services:
  mariadb:
    image: mariadb:11.4
    container_name: spike-ax-mariadb
    environment:
      MARIADB_ROOT_PASSWORD: rootpass
      MARIADB_DATABASE: dolibarr
      MARIADB_USER: dolibarr
      MARIADB_PASSWORD: dolibarrpass
    volumes:
      - db_data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 5s
      timeout: 5s
      retries: 30

  dolibarr:
    image: dolibarr/dolibarr:23.0.3
    container_name: spike-ax-dolibarr
    depends_on:
      mariadb:
        condition: service_healthy
    environment:
      DOLI_DB_TYPE: mysqli
      DOLI_DB_HOST: mariadb
      DOLI_DB_PORT: 3306
      DOLI_DB_NAME: dolibarr
      DOLI_DB_USER: dolibarr
      DOLI_DB_PASSWORD: dolibarrpass
      DOLI_ADMIN_LOGIN: admin
      DOLI_ADMIN_PASSWORD: adminpass123
      DOLI_URL_ROOT: http://localhost:8080
      DOLI_INIT_DEMO: 1
      DOLI_CRON: 0
      PHP_INI_DATE_TIMEZONE: UTC
      WWW_USER_ID: 1000
      WWW_GROUP_ID: 1000
    ports:
      - "8080:80"
    volumes:
      - doli_docs:/var/www/documents
      - doli_html:/var/www/html

volumes:
  db_data:
  doli_docs:
  doli_html:
```

The `service_healthy` dependency matters: without it Dolibarr's entrypoint races MariaDB's
first-boot initialization and the schema install fails.

---

## 7. VERDICT

**No — the Chromium accessibility tree is not usable as the primary element-targeting signal on
Dolibarr. It is too sparse, and more damagingly, the names it does produce are ambiguous and
unstable.** The numbers are consistent across both pages: only ~32% of targetable nodes carry a
name containing so much as a letter or digit, ~42–49% of the tree is `none`/`generic`/`unknown`
scaffolding, and on the table-heavy list page **90% of usefully-named nodes share their name with
another node** — `Open` appears 23 times, `C` 23 times, and a 380-character search-syntax tooltip
is the accessible name of 12 separate nodes. On the New Invoice form, **16 of 23 visible inputs
have no accessible name at all**, because Dolibarr's legacy `<td>Label</td><td><input></td>`
markup never associates the two; the 5 fields that do work are precisely the 5 with a real
`label[for]`. Worse than the missing names are the wrong ones: select2 gives comboboxes an
accessible name equal to their *currently selected value* (`crabe`, `Euros (€)`,
`Account for cash`), so an AX-name selector for the `Doc template` field stops matching the
instant the agent changes it — a targeting key that mutates under you is worse than no key.
The list page compounds this by truncating names with an ellipsis, so the AX name is not even the
full underlying string. The decisive point is the contrast with the DOM: **zero of the ~400
interactive elements sampled had a generated or positional `id`/`name`** — every identifier
present is a hand-written, server-rendered, semantically meaningful string (`socid`,
`cond_reglement_id`, `note_private`, `name="save"`) that is stable across rows, sessions, and
value changes, and every single field that the AX tree fails to name has one. The information
the AX tree lacks is sitting in the DOM, and in the icon-link case (194 nodes on one page) the
AX tree demonstrably *discards* a usable `title="Home"` in favor of a Font Awesome
private-use glyph. The AX tree is still worth capturing as a **secondary** signal — it is
genuinely good on the parts of the page Dolibarr didn't write (the jQuery UI confirm dialog is
a clean `role=dialog` + `Yes`/`No`, CKEditor's 25 toolbar buttons are perfectly named, and real
tables are correctly promoted with named column headers) and it carries state (`disabled`,
`checked`, `required`) reliably — but the primary targeting signal on this application has to be
DOM structure and server-rendered attributes, with AX used to disambiguate and to confirm state.
One further constraint for any AX-based approach: a single `Accessibility.getFullAXTree` call
returns only the main frame, so iframe content (the CKEditor surface) requires explicit
per-frame traversal.

**Secondary finding, equally worth recording:** the environment side is a non-issue. Dolibarr
23.0.3 boots to a usable logged-in state with **zero manual browser steps** — no install wizard,
no onboarding modal — seeds 30 third parties / 66 invoices / 22 products, and both images run
**arm64-native with no emulation**. Whatever targeting strategy gets chosen, the test harness
around it is cheap.

---

## 8. Raw artifacts

All in `~/spike-ax/raw/`. Nothing committed anywhere.

```
A-thirdparty-list.axtree.json        989 KB   CDP Accessibility.getFullAXTree
A-thirdparty-list.ariasnapshot.yaml   19 KB   Playwright ariaSnapshot(), 491 lines
A-thirdparty-list.png                140 KB   full-page screenshot
B-new-invoice.axtree.json            713 KB
B-new-invoice.ariasnapshot.yaml       10 KB   307 lines
B-new-invoice.png                    105 KB
C-invoice-after-submit.axtree.json  1055 KB   bonus: draft invoice card
C-invoice-after-submit.ariasnapshot.yaml / .png
D-confirm-step.axtree.json          1070 KB   bonus: jQuery UI confirmation dialog
D-confirm-step.ariasnapshot.yaml / .png
metrics.json                          86 KB   per-field + per-page measurements
final-metrics.json                             headline table (§4.1, §4.2)
probe2.json / probe4.json                      table exposure, iframe reachability, confirm step
excerpts.txt                                   the AX node excerpts in §5
```

Scripts: `capture.js` (steps 2–3), `probe2.js` / `probe3.js` / `probe4.js` (follow-up probes).
Throwaway — no project structure, no abstractions, no agent loop, no schema.

**Teardown:** `cd ~/spike-ax && docker compose down -v` then `colima stop`.
Left running so the dumps can be re-checked.
