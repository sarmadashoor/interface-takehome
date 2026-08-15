# Compile report — dolibarr.create_draft_invoice v1

Source transcript: create_draft_invoice (planner `anthropic:claude-opus-5`, stop `goal_met`)
Compiled 8 steps, minted 13 signals.
Integrity errors: 0

## Inputs identified
- `customerRef` — step 0 (select) bound this field to the goal parameter "customerRef" rather than a literal, so it is a typed input. The value itself is never stored.

## Outputs identified
- `invoiceRef` — an extract step read a non-empty value into "invoiceRef".
- `invoiceType` — an extract step read a non-empty value into "invoiceType".
- `invoiceDate` — an extract step read a non-empty value into "invoiceDate".

## Watchers injected from the app profile
- `session_expired` (app-profile)
- `login_page_reached` (app-profile)
- `permission_denied` (app-profile)
- `transient_server_error` (app-profile)
- `no_matching_record` (app-profile)

## Per-step reasoning

### Step 0 — select
*Intent:* Select the third party customer for the new invoice.

**Idempotence: `true`** (rule `field-write-is-last-write-wins`)
> setting a form field is last-write-wins and is not submitted until a later step; re-running it leaves the same value in the same field.

Observed families: dom_id, dom_name, label_proximity, structural_path, coordinates — dropped: coordinates

- **`dom_id_1`** (dom_id) conf 0.95, stability `stable`
  - Server-rendered id. spike-ax measured 0 of ~400 interactive elements carrying a generated or positional identifier on this product, so an id present here is hand-written in PHP and stable across rows, sessions, restarts and value changes. Stability=stable: server-rendered identifier or static label text. Confidence 0.95 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`dom_name_1`** (dom_name) conf 0.9, stability `stable`
  - Server-rendered form field name, same provenance and stability as the id. Slightly lower prior only because a name is shared across a radio group by design, so it identifies a group more often than an element. Stability=stable: server-rendered identifier or static label text. Confidence 0.9 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`label_proximity_1`** (label_proximity) conf 0.65, stability `stable`
  - Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs. Stability=stable: sibling-cell label text differs from the element's value, so it reads as a field label. Confidence 0.65 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 1 — click
*Intent:* Submit the create-invoice form to generate the draft invoice.

**Idempotence: `false`** (rule `commit-control-name`)
> the control's server-rendered name is "save", which names a commit action. Re-dispatching it would submit the form a second time and create a duplicate record.

Observed families: dom_name, ax_role_name, structural_path, coordinates — dropped: coordinates

- **`dom_name_1`** (dom_name) conf 0.9, stability `stable`
  - Server-rendered form field name, same provenance and stability as the id. Slightly lower prior only because a name is shared across a radio group by design, so it identifies a group more often than an element. Stability=stable: server-rendered identifier or static label text. Confidence 0.9 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`ax_role_name_1`** (ax_role_name) conf 0.5, stability `stable`
  - Accessibility role and name. Downweighted on this product: spike-ax found only ~32% of real nodes carry a usable name, 90% of those are ambiguous on list pages, and select2 names comboboxes by their CURRENT VALUE rather than their label. Stability=stable: accessible name differs from the element's rendered value, so it reads as a label. Confidence 0.5 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 2 — extract
*Intent:* Read the invoice Type header field from the newly created draft invoice card.

**Idempotence: `true`** (rule `read-only-action`)
> "extract" only reads; running it twice changes nothing on the server.

Observed families: ax_role_name, label_proximity, structural_path, coordinates — dropped: ax_role_name(value_derived), coordinates

- **`label_proximity_1`** (label_proximity) conf 0.65, stability `stable`
  - Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs. Stability=stable: sibling-cell label text differs from the element's value, so it reads as a field label. Confidence 0.65 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 3 — extract
*Intent:* Read the Invoice date header field of the new draft invoice.

**Idempotence: `true`** (rule `read-only-action`)
> "extract" only reads; running it twice changes nothing on the server.

Observed families: ax_role_name, label_proximity, structural_path, coordinates — dropped: ax_role_name(value_derived), coordinates

- **`label_proximity_1`** (label_proximity) conf 0.65, stability `stable`
  - Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs. Stability=stable: sibling-cell label text differs from the element's value, so it reads as a field label. Confidence 0.65 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

### Step 4 — navigate
*Intent:* The card page has too many elements to expose the banner reference; the info page is a compact view of the same invoice where the ref should be readable.

**Idempotence: `true`** (rule `get-navigation`)
> navigation to "/compta/facture/info.php?facid=475" is a GET with no side effect; re-running it re-renders the same page.

Observed families: (none)

No target minted (action needs no element).

### Step 5 — navigate
*Intent:* The info page exposes no readable elements; return to the invoice card to locate and extract the reference field.

**Idempotence: `true`** (rule `get-navigation`)
> navigation to "/compta/facture/card.php?facid=475" is a GET with no side effect; re-running it re-renders the same page.

Observed families: (none)

No target minted (action needs no element).

### Step 6 — navigate
*Intent:* The notes page is a much smaller view of the same invoice whose banner should expose the invoice reference for extraction.

**Idempotence: `true`** (rule `get-navigation`)
> navigation to "/compta/facture/note.php?facid=475" is a GET with no side effect; re-running it re-renders the same page.

Observed families: (none)

No target minted (action needs no element).

### Step 7 — extract
*Intent:* The banner area contains the invoice reference and status; extracting it should yield the draft invoice's reference.

**Idempotence: `true`** (rule `read-only-action`)
> "extract" only reads; running it twice changes nothing on the server.

Observed families: dom_id, structural_path, coordinates — dropped: coordinates

- **`dom_id_1`** (dom_id) conf 0.95, stability `stable`
  - Server-rendered id. spike-ax measured 0 of ~400 interactive elements carrying a generated or positional identifier on this product, so an id present here is hand-written in PHP and stable across rows, sessions, restarts and value changes. Stability=stable: server-rendered identifier or static label text. Confidence 0.95 is the family prior; the resolver applies the stability and adapter-family weights on top.
- **`structural_path_1`** (structural_path) conf 0.55, stability `positional`
  - Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change. Stability=positional: a structural path encodes sibling order, so any reordering invalidates it. Confidence 0.55 is the family prior; the resolver applies the stability and adapter-family weights on top.

## Compiler notes
- Step dropped: an extract read into "paymentDueDate", which the goal never requested as an output. The contract is the goal's declaration, not whatever the planner chose to read, so the step is removed rather than emitted with a dangling output reference. Dropping is safe here because extract is read-only — the flow's effect on the application is unchanged.
- Step 4 navigates to a URL containing "facid", which step 1 produced — the value is a RESULT of this run, not a constant. The path is parameterised as "{facid}" and step 1 now captures it from the URL. Hard-coding it would make every replay navigate to the record created by the run that was recorded.
- Step 5 navigates to a URL containing "facid", which step 1 produced — the value is a RESULT of this run, not a constant. The path is parameterised as "{facid}" and step 1 now captures it from the URL. Hard-coding it would make every replay navigate to the record created by the run that was recorded.
- Step 6 navigates to a URL containing "facid", which step 1 produced — the value is a RESULT of this run, not a constant. The path is parameterised as "{facid}" and step 1 now captures it from the URL. Hard-coding it would make every replay navigate to the record created by the run that was recorded.