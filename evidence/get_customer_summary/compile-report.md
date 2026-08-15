# Compile report — dolibarr.get_customer_summary v1

Source transcript: get_customer_summary (planner `anthropic:claude-opus-5`, stop `goal_met`)
Compiled 7 steps, minted 12 signals.
Integrity errors: 2

## Inputs identified
- `customerRef` — step 1 (fill) bound this field to the goal parameter "customerRef" rather than a literal, so it is a typed input. The value itself is never stored.

## Outputs identified
- `customerCode` — an extract step read a non-empty value into "customerCode".

## Watchers injected from the app profile
- `session_expired` (app-profile)
- `login_page_reached` (app-profile)
- `permission_denied` (app-profile)
- `transient_server_error` (app-profile)
- `no_matching_record` (app-profile)

## Per-step reasoning

### Step 0 — navigate
*Intent:* Open the third-party (customer) list page where I can search by name.

**Idempotence: `true`** (rule `read-capability-cannot-commit`)
> the capability declares risk:read, so no step within it creates or modifies server state; this "navigate" can only navigate or filter, and re-running it is safe.

Observed families: (none)

No target minted (action needs no element).

### Step 1 — fill
*Intent:* Enter the third-party name into the list's name search filter.

**Idempotence: `true`** (rule `read-capability-cannot-commit`)
> the capability declares risk:read, so no step within it creates or modifies server state; this "fill" can only navigate or filter, and re-running it is safe.

Observed families: dom_name, ax_role_name, structural_path, coordinates — dropped: coordinates

- **`dom_name_1`** (dom_name) conf 0.9, stability `stable`
  - Server-rendered form field name, same provenance and stability as the id. Slightly lower prior only because a name is shared across a radio group by design, so it identifies a group more often than an element. Stability=stable: server-rendered identifier or static label text. Confidence 0.9 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`ax_role_name_1`** (ax_role_name) conf 0.5, stability `stable`
  - Accessibility role and name. Downweighted on this product: spike-ax found only ~32% of real nodes carry a usable name, 90% of those are ambiguous on list pages, and select2 names comboboxes by their CURRENT VALUE rather than their label. Stability=stable: accessible name differs from the element's rendered value, so it reads as a label. Confidence 0.5 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 2 — click
*Intent:* Submit the name filter to search for the third party.

**Idempotence: `true`** (rule `read-capability-cannot-commit`)
> the capability declares risk:read, so no step within it creates or modifies server state; this "click" can only navigate or filter, and re-running it is safe.

Observed families: dom_name, ax_role_name, structural_path, coordinates — dropped: ax_role_name(private-use-glyph), coordinates

- **`dom_name_1`** (dom_name) conf 0.9, stability `stable`
  - Server-rendered form field name, same provenance and stability as the id. Slightly lower prior only because a name is shared across a radio group by design, so it identifies a group more often than an element. Stability=stable: server-rendered identifier or static label text. Confidence 0.9 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 3 — click
*Intent:* Open the matching third-party's card to read its identifying fields.

**Idempotence: `true`** (rule `read-capability-cannot-commit`)
> the capability declares risk:read, so no step within it creates or modifies server state; this "click" can only navigate or filter, and re-running it is safe.

Observed families: ax_role_name, structural_path, coordinates — dropped: ax_role_name(value_derived), coordinates

- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 4 — extract
*Intent:* Read the Customer Code identifying field from the third-party card.

**Idempotence: `true`** (rule `read-only-action`)
> "extract" only reads; running it twice changes nothing on the server.

Observed families: ax_role_name, label_proximity, structural_path, coordinates — dropped: ax_role_name(value_derived), coordinates

- **`label_proximity_1`** (label_proximity) conf 0.65, stability `stable`
  - Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs. Stability=stable: sibling-cell label text differs from the element's value, so it reads as a field label. Confidence 0.65 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 5 — extract
*Intent:* Read the VAT ID identifying field from the third-party card.

**Idempotence: `true`** (rule `read-only-action`)
> "extract" only reads; running it twice changes nothing on the server.

Observed families: label_proximity, structural_path, coordinates — dropped: coordinates

- **`label_proximity_1`** (label_proximity) conf 0.65, stability `stable`
  - Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs. Stability=stable: sibling-cell label text differs from the element's value, so it reads as a field label. Confidence 0.65 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 6 — extract
*Intent:* Read the Prof Id 1 (SIREN) identifying field from the third-party card to complete the identifying fields.

**Idempotence: `true`** (rule `read-only-action`)
> "extract" only reads; running it twice changes nothing on the server.

Observed families: label_proximity, structural_path, coordinates — dropped: coordinates

- **`label_proximity_1`** (label_proximity) conf 0.65, stability `stable`
  - Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs. Stability=stable: sibling-cell label text differs from the element's value, so it reads as a field label. Confidence 0.65 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

## Compiler notes
- Output "name" was requested by the goal but no extract step ran for it. It is omitted from the contract rather than declared and never produced.
- Output "currency" was requested by the goal but no extract step ran for it. It is omitted from the contract rather than declared and never produced.
- Output "town" was requested by the goal but no extract step ran for it. It is omitted from the contract rather than declared and never produced.