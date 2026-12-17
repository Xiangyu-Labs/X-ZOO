# Coupon entitlement rollout (0040)

Apply the additive migration before the new application code. Pause conflicting
writers while upgrading the API and the fulfilment worker together. An older
worker cannot honor deferred revocations or paid snapshots.

- Check both template date intervals against their timestamps. The two new
  ordering checks apply to writes immediately but are NOT VALID for pre-existing
  rows. Correct inverted or empty historical windows from the original campaign
  records before validating those constraints.
- Before resuming automatic grants, inventory outstanding virtual-coupon lines
  without a complete purchasedTerms snapshot. A template ID proves the binding,
  not the price, terms or scope. Reconcile against original purchase records or
  arrange support; never infer a missing contract from the current template.
  Existing receipt rows remain authoritative and are not issued again.
- Verify supply for campaigns with prior reductions below issued counts.
  supplyDebt starts at zero and cannot reconstruct earlier clipped totals or
  unlimited-to-limited transitions. Also review still-used coupons whose source
  was refunded before the migration: no retroactive revocation is guessed.
- Hold affected grants for manual review if any of these checks is unresolved.
  Before reverting the code, drain or pause affected operations; the columns
  and purchase snapshots must be retained for reconciliation.
