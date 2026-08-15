# dolibarr.create_draft_invoice — discovered steps

Planner: anthropic:claude-opus-5
Entry: /compta/facture/card.php?action=create

### 0. select
- intent: Select the third party customer for the new invoice.
- element: dom_id, dom_name, label_proximity, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/compta/facture/card.php

### 1. click
- intent: Submit the create-invoice form to generate the draft invoice.
- element: dom_name, ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 2. extract
- intent: Read the invoice Type header field from the newly created draft invoice card.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `invoiceType`: value read
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 3. extract
- intent: Read the Invoice date header field of the new draft invoice.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `invoiceDate`: value read
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 4. extract
- intent: Read the 'Payment due on' header field of the draft invoice while looking for the reference field.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `paymentDueDate`: value read
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 5. navigate
- intent: The card page has too many elements to expose the banner reference; the info page is a compact view of the same invoice where the ref should be readable.
- result: ok
- url after: http://localhost:8080/compta/facture/info.php?facid=[redacted-record-id]

### 6. navigate
- intent: The info page exposes no readable elements; return to the invoice card to locate and extract the reference field.
- result: ok
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 7. navigate
- intent: The notes page is a much smaller view of the same invoice whose banner should expose the invoice reference for extraction.
- result: ok
- url after: http://localhost:8080/compta/facture/note.php?facid=[redacted-record-id]

### 8. extract
- intent: The banner area contains the invoice reference and status; extracting it should yield the draft invoice's reference.
- element: dom_id, structural_path, coordinates
- result: ok
- extracted into `invoiceRef`: value read
- url after: http://localhost:8080/compta/facture/note.php?facid=[redacted-record-id]

**Stop:** goal_met at 9 — The right content area contains the invoice banner with the draft invoice's reference, which is the last required output.