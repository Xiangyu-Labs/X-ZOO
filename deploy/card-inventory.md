# Card inventory cutover (0041)

Pause imports, voids, checkout, fulfilment and refund writers while replacing
the API and worker. Run the pool check in the migration transaction: duplicate
serials within a SKU block the upgrade without printing their values.
Reconcile affected stock with its issuer and existing receipts. Never
deduplicate, assign, invalidate or export historical codes automatically.

Reconcile each SKU before reopening checkout: its sellable count is the
unclaimed pool less undelivered, unrefunded units on pending and paid orders.
Count a refund hold until settlement. A fulfilled and refunded unit must not
be deducted twice. Keep discrepant SKUs unavailable until the operator
verifies the outstanding commitments. When there is a deficit, imports can
still replenish the pool but no units are made sellable until it clears.

A SKU with card records must be retained (hide it instead of deleting it).
Deploy all writers before reopening; an old admin worker can overstate stock.
