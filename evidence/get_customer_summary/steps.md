# dolibarr.get_customer_summary — discovered steps

Planner: anthropic:claude-opus-5
Entry: /societe/list.php

### 0. navigate
- intent: Open the third-party (customer) list page where I can search by name.
- result: ok
- url after: http://localhost:8080/societe/list.php

### 1. fill
- intent: Enter the third-party name into the list's name search filter.
- element: dom_name, ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/societe/list.php

### 2. click
- intent: Submit the name filter to search for the third party.
- element: dom_name, ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/societe/list.php

### 3. click
- intent: Open the matching third-party's card to read its identifying fields.
- element: ax_role_name, structural_path, coordinates
- result: ok
- url after: http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1

### 4. extract
- intent: Read the Customer Code identifying field from the third-party card.
- element: ax_role_name, label_proximity, structural_path, coordinates
- result: ok
- extracted into `customerCode`: value read
- url after: http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1

### 5. extract
- intent: Read the VAT ID identifying field from the third-party card.
- element: label_proximity, structural_path, coordinates
- result: ok
- extracted into `vatId`: **no value**
- url after: http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1

### 6. extract
- intent: Read the Prof Id 1 (SIREN) identifying field from the third-party card to complete the identifying fields.
- element: label_proximity, structural_path, coordinates
- result: ok
- extracted into `profId1Siren`: **no value**
- url after: http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1

**Stop:** goal_met at 7 — Extract the third-party's nature/name identifying cell to complete the set of identifying fields read from the card.