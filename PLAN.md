# Beavance: build and launch plan

Status: draft for owner approval. Nothing below Day 5 is started.
"Kiosk" is still the placeholder name in code. See Decision D2.

## Milestones at a glance

| Milestone | Ends | You can say | Gate to pass |
|---|---|---|---|
| **M0 Start the clocks** | Day 6 | "Paperwork and decisions are in." | Decisions D1 to D6 written, Paystack and Meta applications submitted, domain bought |
| **M1 Code complete** | Day 12 | "The product does everything on paper." | Seller proof, payouts, disputes, inbox, photos, polished storefront; typecheck and tests green |
| **M2 Real services connected** | Day 15 | "It works against real Paystack, real WhatsApp and real Claude." | Unverified-shapes list empty, a real phone orders and pays end to end from WhatsApp, bot test set passes |
| **M3 Deployable and safe** | Day 19 | "It runs on the real domain and we would notice if it broke." | Security checklist done, CI deploy and rollback, alerts fire, restore drill works, legal pages live |
| **M4 Pilot and launch decision** | Day 32 | "Real sellers, real money, and we know if we launch." | Day 20 rehearsal clean, pilot thresholds met on Day 32 |

Each milestone is a gate. Do not start the next one while a gate item is open. M2 and M4 depend on Meta and Paystack approvals; if they are late, M1 and M3 work continues but the dates move.

Mapping to the earlier 7-day plan: its Days 1 to 5 are finished; its Days 6 and 7 live in M1 (inbox, disputes, money overview), M2 (real-service tests), M3 (alerts, bot health) and M4 (real sellers).

## Rules for every day

1. Start the day by stating the plan and the files to touch. No coding before that.
2. `pnpm -r typecheck` and `pnpm -r test` must pass before every commit.
3. One unit of work = one commit, repo style, with the Co-Authored-By line. Never commit `.env` or secrets.
4. Push to main when the unit is done, then list what the owner should test by hand.
5. Money, auth and verification changes get a written test for the failure case first (wrong amount, wrong owner, replay, expired).
6. If a day overruns by more than half a day, stop and re-plan. Do not silently cut tests.
7. Days are working days. External approvals (Meta, Paystack) run on their own clock and gate go-live, not code.

## What exists (Days 1 to 5, plus refunds), done and pushed

- Day 1 to 2: monorepo, Postgres schema and migrations, WhatsApp OTP login, sessions, CSRF, seller onboarding, admin approval.
- Day 3: store, products, variants, stock, delivery zones, pickup, server-side pricing.
- Day 4: public storefront, cart, order placement, WhatsApp bot (signed webhook, Claude tool loop, YES-to-confirm, quotas, handoff flag).
- Day 5: Paystack MoMo checkout, payment-gated seller notice, 30 min expiry and restock, fulfilment updates with customer notices, late-payment handling.
- Refunds: admin-only, full amount, webhook-confirmed.
- Known open items: uncommitted `env.ts` fix (blank `WHATSAPP_BOT_NUMBER`), Paystack refund and webhook field shapes unverified against live Paystack, no seller inbox, no payouts, no disputes, no photos, no deploy.

---

## M0: Start the clocks (Day 6, no feature code)

These start slow clocks. Do them first.

### Day 6: Decisions, paperwork, housekeeping

Owner does:
- Paystack: start live business activation (needs registration documents, bank or MoMo settlement account). Ask Paystack whether refunds to MoMo and Transfers (payouts) are enabled for Ghana on your account.
- Meta: create or confirm the Business Manager, start business verification, buy a SIM or number that is not on personal WhatsApp, register it on the WhatsApp Business Platform.
- Buy the domain.
- Create an Anthropic API key with a monthly spend cap.
- Answer the decisions below.

Claude does:
- Commit the `env.ts` blank-number fix (after typecheck and tests).
- Draft the three template texts for Meta: login code, new order to seller, order update to customer. Names must be final before submission, which is why D2 comes first.
- Write `docs/decisions.md` recording D1 to D6.

Done when: all six decisions are written down, Paystack and Meta applications are submitted, domain is bought.

Decisions (owner):
- D1 Payout model: platform fee percent, when sellers are paid (recommended: after delivery confirmed plus a hold of 24 to 48 h), payout method (manual MoMo transfer at first, Paystack Transfers later).
- D2 Name: rename Kiosk to Beavance now (recommended, before template submission) or later. Template names, env defaults and package names are affected.
- D3 Seller review: will you hand-review proof for the first sellers (recommended: yes).
- D4 Hosting budget per month.
- D5 Pilot size (recommended: 5 sellers, 50 orders).
- D6 Legal entity: who contracts with sellers and customers, and is it registered.

### M0 exit checklist
- [ ] D1 to D6 recorded in `docs/decisions.md`
- [ ] Paystack live application submitted
- [ ] Meta verification submitted, number registered, templates submitted
- [ ] Domain bought, Anthropic key with spend cap created
- [ ] `env.ts` fix committed

---

## M1: Code complete (Days 7 to 12)

### M1.a Trust and money rules (Days 7 to 10)

### Day 7: Seller verification

Goal: a seller proves they are who they say. Works for Instagram, TikTok and WhatsApp-status-only sellers.

Work:
- Replace the "Instagram or TikTok required" rule in `packages/shared/src/schemas.ts` with a proof method: `bio_code`, `whatsapp_status`, or `manual_call`.
- Migration: seller proof method, `verification_code` (random, single use, 7 day expiry), proof note, optional screenshot reference, reviewer, reviewed_at.
- Onboarding UI (`apps/web`): pick method, show the code and exact instructions, submit.
- Admin review screen (`apps/web/src/routes/admin/Review.tsx`): show link, the code to look for, method, screenshot; approve, reject with reason; reason sent to the seller by WhatsApp.
- Early-order cap for new sellers: configurable (default 10 orders or GH₵2,000 until cleared by admin), enforced in order placement.
- `audit_log` entries for every review decision.

Tests: code is unique and expires; expired code cannot be approved; seller cannot approve themselves; cap blocks order 11 with a clear message; rejected seller can resubmit.

Done when: a WhatsApp-only seller can sign up and you can approve them from the admin screen.

### Day 8: Payout ledger

Goal: know exactly what every seller is owed and when. Depends on D1.

Work:
- Tables: `ledger_entries` (order, seller, type `sale | fee | refund | payout | adjustment`, signed pesewas, created_by), `payouts` (seller, amount, status `pending | paid | failed`, method, reference, paid_at).
- Credit entries created inside the same transaction that marks an order paid (single place: `payments.settle`). Reversal entries on refund.
- Eligibility: order delivered (or pickup collected) plus hold period, no open dispute, no refund.
- Seller dashboard: balance, pending, available, history.
- Admin payouts screen: list available balances, mark a payout paid with the MoMo reference (manual v1), CSV export.
- Fee computed in one function, like `price()`. Integer pesewas only.

Tests: ledger always balances to order total; refund reverses exactly once; payout cannot exceed available; replayed settle does not double-credit; hold period respected.

Done when: for any order you can see who gets what and when, and the numbers reconcile to Paystack.

### Day 9: Disputes and complaints

Goal: a customer problem pauses the money.

Work:
- Customer "Report a problem" from the order page and from the bot ("problem with my order").
- `disputes` table: order, reason, status `open | seller_replied | resolved_refund | resolved_release`, notes, timestamps.
- Open dispute blocks payout eligibility (Day 8).
- Admin dispute screen: order history, both sides' messages, resolve as full refund (uses existing refund flow) or release to seller.
- Auto-nudge: seller notified; unanswered 48 h shows in admin queue.
- Never-delivered rule: if not delivered within N days of paid, order is flagged for admin.

Tests: open dispute freezes payout; resolve-refund triggers one refund; resolve-release unfreezes; customer cannot open on another customer's order.

Done when: the full bad-day path (paid, not delivered, complaint, refund) works end to end.

### Day 10: Seller inbox (old Day 6)

Goal: sellers handle customers the bot cannot.

Work:
- Inbox in the dashboard for conversations flagged `needs_attention`: thread view, reply box, mark resolved.
- Seller replies go out through WhatsApp (free text inside 24 h window, else template).
- Bot stops answering a thread while a human owns it; bot resumes on resolve.
- WhatsApp ping to the seller when a thread needs them, rate limited.

Tests: handoff flag appears and clears; reply outside 24 h falls back to template; bot silent while seller owns thread; seller sees only their own threads.

Done when: a customer question the bot cannot answer reaches the seller and the reply returns to the customer.

---

### M1.b Product completeness (Days 11 to 12)

### Day 11: Photos

Work: Cloudflare R2 bucket, signed direct upload, server-side checks (type, size, count per product), resized variants, product and store images in dashboard and storefront, delete and replace, orphan cleanup job. Alt text defaults.
Tests: oversize and wrong-type rejected; seller cannot touch another seller's files; deleted product removes images.
Owner does: create the R2 bucket and keys.

### Day 12: Storefront and dashboard polish

Work: mobile-first pass on storefront, cart, order tracking page; empty and error states; Ghana formatting (GH₵, phone formats); seller dashboard home with today's orders and balance; share-link and QR for the store; basic SEO and Open Graph previews so shared links look right in WhatsApp.
Tests: component and e2e smoke for browse, cart, pay, track.
Done when: you can show a stranger the product on a phone with no explanation.

### M1 exit checklist
- [ ] A WhatsApp-only seller can sign up and be approved with proof
- [ ] Every order has balanced ledger entries; payout hold respected
- [ ] Paid, undelivered, disputed, refunded path works end to end
- [ ] Handed-off chats reach the seller inbox and replies return
- [ ] Photos upload to R2 and show on storefront
- [ ] `pnpm -r typecheck` and `pnpm -r test` green on main

---

## M2: Real services connected (Days 13 to 15)

Needs Phase 0 approvals, or test credentials while they are pending.

### Day 13: Paystack in test mode, through a tunnel

Work: run the API behind a tunnel, set Paystack test keys and webhook URL; run real checkout, expiry, late payment, refund; confirm the unverified items (refund request and response shape, `refund.*` webhook fields, webhook amount unit); fix gateway and tests to match reality; record real sample payloads as fixtures; reconcile job comparing our records with Paystack's transaction list, flagging mismatches.
Done when: every payment path has been exercised against real Paystack and the unverified list is empty.

### Day 14: WhatsApp on a real number

Work: connect the real number, webhook verification, send and receive for real; confirm templates approved and named correctly; test OTP login, store-link routing, a full bot order, handoff, status updates inside and outside the 24 h window; fix quota and queue behaviour found under real latency.
Done when: a real phone can browse, order and pay entirely from WhatsApp.

### Day 15: Bot quality and cost

Work: turn on the real Claude model with the spend cap; write a conversation test set (Twi/Pidgin-style phrasing, misspellings, prices, stock out, ambiguous variants, attempts to talk it into discounts or other stores' data); prompt-injection tests; confirm the bot can never place an order without YES, never quote a price not from `price()`; per-customer and per-store cost limits; clear fallback message if the model is down.
Done when: the test set passes and cost per conversation is known.

### M2 exit checklist
- [ ] Paystack: checkout, webhook, expiry, late payment and refund exercised for real; fixtures saved
- [ ] Reconcile job compares our records to Paystack
- [ ] Real number connected; templates approved; OTP login and bot order work from a real phone
- [ ] Claude test set passes; cost per conversation known; spend cap on

---

## M3: Deployable and safe (Days 16 to 19)

### Day 16: Security and abuse pass

Work: review all auth, ownership checks and rate limits route by route; OTP abuse and SMS/WhatsApp cost limits; webhook replay and signature tests; dependency audit; secrets handling; admin allowlist; data minimisation and retention for chat logs; error messages that leak nothing; CORS and headers; backup of secrets in a password manager.
Done when: a written checklist, every item ticked or ticketed.

### Day 17: Hosting and deploy

Work: managed Postgres with daily backups, one app host (API and static web), domain and TLS, environment config, migration step in deploy, health check, zero-secret repo, CI (typecheck, test, build) on every push, one-command deploy and rollback.
Owner does: pay for hosting, point the domain.
Done when: staging runs on the real domain with real env, from CI.

### Day 18: Monitoring and operations

Work: error tracking, structured logs, uptime check, alerts (WhatsApp or email) for `needs_refund`, failed webhooks, stuck orders, failed refunds, payout mismatch, bot errors; admin "money health" page; restore drill from backup (actually restore it once); runbook for each alert.
Done when: you get an alert for a deliberately broken payment, and the restore drill works.

### Day 19: Legal and brand

Work: terms for customers and sellers, privacy policy (Ghana Data Protection Act; register with the Data Protection Commission if D6 requires it), refund and dispute policy, seller agreement with payout hold and fraud rules, prohibited items list; footer links and consent at sign-up; apply D2 naming across copy, emails and templates if not already done.
Owner does: lawyer review if budget allows.
Done when: legal pages are live and linked, and sign-up records acceptance.

### M3 exit checklist
- [ ] Security checklist complete
- [ ] CI deploys to the real domain; rollback tested
- [ ] Deliberately broken payment produces an alert
- [ ] Backup restored once successfully
- [ ] Terms, privacy, refund policy and seller agreement live; acceptance recorded at sign-up

---

## M4: Rehearsal, pilot and launch decision (Days 20 to 32)

### Day 20: Full rehearsal

Run the whole business once with yourself and two friends on production config: seller signs up, you verify, product uploaded, customer orders by link and by WhatsApp, pays real small MoMo amounts, fulfilment, payout, a refund, a dispute. Write every bug found. Fix blockers.
Go/no-go gate 1: no money bug, no data leak, all alerts fire.

### Day 21: Pilot prep

Seed 5 pilot sellers by hand with you present; support WhatsApp number and hours; scripts for common seller questions; one-page seller guide in simple English; daily checklist (review queue, needs_refund, disputes, payouts).

### Days 22 to 31: Pilot (two weeks)

- Cap: 5 sellers, 50 orders total at first, raise weekly.
- Daily (15 min): review queue, alerts, disputes, payouts, read a sample of bot conversations.
- Day 25 and Day 31: review meetings. Track: orders, paid rate, expiry rate, bot-handled vs handed-off, refund rate, dispute rate, time to ship, seller complaints, cost per order.
- Fix only what the pilot proves matters. New features wait.

### Day 32: Go/no-go for public launch

Launch only if: zero unreconciled payments, refund and dispute rate under agreed thresholds (set in D5 meeting), at least 3 of 5 sellers want to continue, support load is manageable.
If no: write the fix list, extend the pilot one week.

---

## After M4: launch and backlog

- Launch week: raise caps, onboard in batches of 10, same daily checklist, one fix day per week.
- Next backlog (not before launch): partial refunds, automatic payouts via Paystack Transfers, seller analytics, discount codes, multi-staff accounts, Twi UI, delivery rider integration, seller ratings.

## Risks that can move dates

| Risk | Effect | Mitigation |
|---|---|---|
| Meta business verification slow or rejected | Blocks real WhatsApp (Day 14) | Start Day 6; keep test number path working |
| Paystack live approval or refund-to-MoMo not available | Blocks live money | Start Day 6; ask about refund support early; fall back to manual refund through dashboard |
| Template rejection | Blocks OTP and out-of-window notices | Submit early, keep wording plain, have second wording ready |
| Real Paystack shapes differ from assumptions | Rework on Day 13 | Isolated behind the gateway interface; fixtures from real calls |
| Sellers do not ship | Customer trust | Payout hold, early-order cap, disputes (Days 7 to 9) |
