# dolibarr.create_draft_invoice — discovered steps

Planner: anthropic:claude-opus-5
Entry: /compta/facture/card.php?action=create

### 0. select
- intent: Select the third party to invoice in the required Customer field.
- element: dom_id, dom_name, label_proximity, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/compta/facture/card.php

### 1. click
- intent: Submit the create-invoice form to save the draft invoice.
- element: dom_name, ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 2. extract
- intent: Read the invoice date header field from the saved draft invoice card.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `invoiceDate`: value read
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 3. extract
- intent: Read the invoice Type header field from the draft invoice card while looking for the reference element.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `invoiceType`: value read
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

### 4. navigate
- intent: The invoice reference isn't exposed on the card observation, so open the invoice list sorted newest-first to read the new draft's reference.
- result: ok
- url after: http://localhost:8080/compta/facture/list.php?sortfield=[redacted-record-id]&sortorder=[redacted-record-id]

### 5. extract
- intent: The first row of the newest-first invoice list is the just-created draft, so its Ref link gives the invoice reference.
- element: ax_role_name, structural_path, coordinates
- result: ok
- extracted into `invoiceRef`: value read
- url after: http://localhost:8080/compta/facture/list.php?sortfield=[redacted-record-id]&sortorder=[redacted-record-id]

### 6. navigate
- intent: Return to the draft invoice card to read the remaining header field (third party/customer) for the created invoice.
- result: ok
- url after: http://localhost:8080/compta/facture/card.php?facid=[redacted-record-id]

**Stop:** goal_met at 7 — Capture the remaining header field (payment due date) from the draft invoice card, completing the read-back of reference and header fields.