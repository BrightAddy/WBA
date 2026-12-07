# Decisions

Recorded at M0 (Day 6). Owner answered "recommended for all". Where the plan gave no specific figure, the default below is a starting value to confirm before it is used. Change a line here and note why.

| # | Decision | Value | Status |
|---|---|---|---|
| D1 | Payout model | Platform fee percent: **5% pilot default** (confirm; Paystack's own charge comes out of this, check it against the live rate card). Seller paid after delivery (or pickup collected) plus **48 h hold**, only with no open dispute or refund. Payout method: **manual MoMo transfer** at first, Paystack Transfers later. | Fee % to confirm before Day 8 |
| D2 | Name | **Rename Kiosk to Beavance now**, as one separate commit before WhatsApp templates are submitted. Templates become `beavance_login_code`, `beavance_new_order`, `beavance_order_update`. | **Done** (rename commit). Local Postgres user and db stay `kiosk` (internal). Domain in `brand.ts` is the placeholder `beavance.com` until the real domain is bought. |
| D3 | Seller review | **Owner reviews proof by hand** for the first sellers. | Approved |
| D4 | Hosting | Budget to confirm. Expect a small app host plus managed Postgres with daily backups and Cloudflare R2; plan for a low monthly cost, owner sets the ceiling. | Ceiling to confirm before Day 17 |
| D5 | Pilot size | **5 sellers, 50 orders** total, raised weekly. | Approved |
| D6 | Legal entity | **Beacon Advancement Enterprise** contracts with sellers and customers. Needs a GHS bank account and Paystack business activation. | Owner confirms registration documents are in hand |

## Still needed from the owner
- D1: confirm or change the 5% fee.
- D4: monthly hosting ceiling.
- D6: confirm the registered entity and bank account for Paystack.
