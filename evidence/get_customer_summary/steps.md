# dolibarr.get_customer_summary — discovered steps

Planner: anthropic:claude-opus-5
Entry: /societe/list.php

### 0. navigate
- intent: Navigate to the Third parties module to search for the customer.
- result: ok
- url after: http://localhost:8080/index.php?mainmenu=[redacted-record-id]

### 1. navigate
- intent: Go to the third-party list page which has a name search filter field.
- result: ok
- url after: http://localhost:8080/societe/list.php

### 2. fill
- intent: Enter the third-party name into the name search filter to find the customer.
- element: dom_name, ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/societe/list.php

### 3. click
- intent: Submit the name filter to run the search for the customer.
- element: dom_name, ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/societe/list.php

### 4. click
- intent: Open the matching third-party record's card to read its identifying fields.
- element: ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/societe/card.php?socid=[redacted-record-id]&save_lastsearch_values=[redacted-record-id]

### 5. extract
- intent: The Customer Code cell is a key identifying field on the third-party card.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `customerCode`: value read
- url after: http://localhost:8080/societe/card.php?socid=[redacted-record-id]&save_lastsearch_values=[redacted-record-id]

### 6. extract
- intent: The VAT ID field is another identifying field on the third-party card.
- element: label_proximity, structural_path, coordinates
- result: ok
- extracted into `vatId`: **no value**
- url after: http://localhost:8080/societe/card.php?socid=[redacted-record-id]&save_lastsearch_values=[redacted-record-id]

### 7. extract
- intent: The Third-party type is another identifying field on the customer card to read back.
- element: label_proximity, structural_path, coordinates
- result: ok
- extracted into `thirdPartyType`: **no value**
- url after: http://localhost:8080/societe/card.php?socid=[redacted-record-id]&save_lastsearch_values=[redacted-record-id]

**Stop:** goal_met at 8 — Prof Id 1 (SIREN) is a final identifying field on the customer card to read back, completing the read-only lookup.