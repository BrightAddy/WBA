# Beavance

Storefronts and a shared WhatsApp assistant for online sellers in Ghana. Brand name, domain and cookie names live in `packages/shared/src/brand.ts`. The local Postgres user and database are still called `kiosk` (internal only, left alone so existing local data keeps working).

## Layout

```
apps/api        Fastify + Drizzle + Postgres. Auth, sellers; orders/bot/payments to come.
apps/web        React 19 + Vite + Tailwind v4. Seller sign-in, onboarding, dashboard.
packages/shared Types, zod schemas, phone/slug/money helpers, design tokens.
```

## Run it

One command (needs Node 22+ and Docker Desktop running):

```bash
./scripts/dev.sh
```

Or step by step:

```bash
pnpm install
docker compose up -d                 # or use a local Postgres 16
cp .env.example apps/api/.env        # set OTP_SECRET: openssl rand -base64 48
pnpm db:migrate
pnpm dev                             # api :3000, web :5173
```

Without WhatsApp credentials, login codes are printed in the API log.

## Tests

```bash
pnpm test        # needs the kiosk_test database (see TEST_DATABASE_URL)
pnpm typecheck
```

API tests run against real Postgres, built from the committed migrations.

## Decisions worth knowing

- **Money is integer pesewas** everywhere. DB check constraints enforce `total = subtotal + delivery_fee` and `line_total = unit_price * qty`.
- **Orders snapshot** product titles, prices and the delivery zone name, so later edits never rewrite history. Status changes append to `order_events`.
- **Auth is WhatsApp OTP**, with no passwords:
  - Codes are HMAC'd with a server secret and bound to their challenge id.
  - Attempts are capped atomically in SQL.
  - A code can be used once, even under concurrent submits.
  - Sends are limited per phone (30s cooldown, 3 per 10 min, 10 per day) and per IP.
- **Sessions** are opaque tokens in an httpOnly SameSite=Lax cookie. Only their SHA-256 is stored, and they slide to 30 days when used.
- **CSRF:** state-changing requests must carry the web app's Origin. Webhook paths are exempt and will verify signatures instead.
- **Store links** live at the domain root, so app routes are reserved slugs. Uniqueness is case-insensitive and enforced by a unique index, not just the availability check.
- **Sellers start `pending`** and need an Instagram or TikTok link for review. Phones in `ADMIN_PHONES` sign in as admin.
- **Generating migrations:** after editing `apps/api/src/db/schema.ts`, run `pnpm db:generate` and commit the SQL.

### Storefront (Day 3)

- Stores live at `/<slug>`. A store is public only when `approved`; its owner can preview it while `pending`, with ordering off. `AUTO_APPROVE_SELLERS=true` (set by `scripts/dev.sh`) skips review locally; never set it in production.
- The server prices every cart (`/api/stores/:slug/quote` and `/orders` share one `price()` function). Client prices are display-only.
- Placing an order takes stock atomically (`UPDATE ... WHERE stock >= qty`), so concurrent buyers can't oversell. A per-checkout `clientToken` makes retries and double taps idempotent.
- Unpaid orders hold their stock for `ORDER_PAYMENT_WINDOW_MIN` (30), then expire and restock (Day 5). A seller can also cancel an unpaid order.
- Customers have no accounts and there is no public order lookup; the confirmation page reads what the server returned at checkout.
- The seller's "new order" WhatsApp notice is sent when the order is **paid**, not when it is placed, so unpaid or fake orders never ping sellers.
- Link previews: set `WEB_DIST` and the API serves the built app with Open Graph tags for store and product URLs.
- Store review: new stores are `pending`. Admins (numbers in `ADMIN_PHONES`) approve, reject or suspend them at `/admin`, with a reason recorded in `audit_log`. Admins can preview a pending store; the public cannot see it.

## WhatsApp bot (Day 4)

- One shared number, one webhook: `GET/POST /api/webhooks/whatsapp`. GET answers Meta's verify handshake; POST must carry a valid `X-Hub-Signature-256` over the raw body, otherwise 401. We answer 200 immediately and reply in the background; Meta's retries are harmless because `messages.wa_message_id` is unique.
- Routing: a customer arrives with `Hi! I'm shopping at @store-link` (the storefront's "Ask on WhatsApp" button sends it). The mention sets `customers.active_seller_id`; later messages stay with that store until they mention another.
- The assistant can only read the public catalogue, ask the server to price a basket, and hand off to the seller. It cannot place orders: `prepare_order` saves a priced draft, the service appends the summary itself (the model never writes totals), and only the customer's own "yes" calls `placeOrder`, idempotently per WhatsApp message. Drafts expire after 30 minutes.
- Cost guards: per-customer burst limit, per-seller monthly reply quota (`sellers.bot_message_quota`), tool loop capped at 5 rounds, 25s model timeout.
- No `ANTHROPIC_API_KEY`: a rule-based assistant lists products and delivery and points orders to the store link.
- Seller handoff sets `conversations.needs_attention`. The inbox that shows it, and lets a seller reply, is Day 6.
- Per-customer ordering of messages is an in-process queue. Fine for one API instance; use a real queue before running several.


## Payments and fulfilment (Day 5)

- **Checkout:** placing an order returns straight into Paystack hosted checkout, restricted to mobile money (`channels: ["mobile_money"]`, GHS). The amount sent is `orders.total_pesewas`, never anything from the client. The reference (`bv…`, random) is claimed on the order *before* calling Paystack, so a double tap can't open two charges; asking again returns the same link. WhatsApp orders get the pay link in the receipt message.
- **Webhook** `POST /api/webhooks/paystack`: `x-paystack-signature` must be the HMAC-SHA512 of the raw body under `PAYSTACK_SECRET_KEY`, else 401. We then call Paystack's verify endpoint and trust *that*, not the body. An order is marked paid only if verified status is `success`, reference matches, currency is `GHS`, and the amount equals the order total exactly (the webhook's own claimed amount must agree too). Anything else is recorded in `payment_events` and `audit_log` as `rejected_mismatch` and the order stays unpaid.
- **Idempotency:** `payment_events` has a unique `(provider, dedupe_key)` written in the same transaction as the order change, under the order's row lock. Replays, concurrent deliveries and the return-page poll all collapse to one transition and one set of notifications. If Paystack can't be reached during verify we answer 5xx so it retries.
- **Missed webhooks:** the return page polls `GET /api/stores/:slug/orders/:code/payment?reference=…` (the reference is the proof), and the expiry sweep verifies with Paystack before it cancels anything that has a payment started.
- **Expiry:** orders carry `expires_at`. An in-process sweep (every `ORDER_SWEEP_INTERVAL_SEC`, default 60; one instance is fine, two are also safe because of the row lock) cancels unpaid orders past it, restores stock and writes `order_events` with actor `system`. Orders from before Day 5 have no expiry and are untouched.
- **Paid after the order was given up on:** if the system expired it and stock is still there, it is re-opened as paid (`late_paid`). Otherwise (stock gone, or the seller cancelled on purpose) it stays cancelled and is flagged `payment.needs_refund` in `audit_log` and `payment_events`. These show up under **/admin/refunds → Needs a refund**.
- **Fulfilment:** `POST /api/seller/orders/:id/status` with `preparing`, `out_for_delivery` or `delivered`, strictly in order (pickup orders skip `out_for_delivery`). Each step is row-locked, logged to `order_events`, and the customer is messaged. Sellers can't cancel a paid order; an admin does that through a refund (below).
- **Customer messages** use free text when the customer wrote to the shared number in the last 24h, otherwise the utility template `WHATSAPP_STATUS_TEMPLATE` (body: order code, store name, status line). The template must be created and approved in Meta; until then those sends fail and are logged, and the order change still stands.
- **Local dev without Paystack:** with no `PAYSTACK_SECRET_KEY` a stand-in gateway is used. Checkout redirects to `/api/dev/pay/:ref`, whose button posts a correctly *signed* webhook through the real endpoint. Production refuses to boot without a key, and the stub routes only exist when the stand-in is active. State lives in memory, so restarting the API orphans in-flight dev payments.
- **Payer email:** Paystack requires one, so we send `<phone digits>@pay.<site host>`. We don't collect real emails.

## Refunds (Day 5.1)

- **Only an admin starts a refund**, at `/admin/refunds` (or `POST /api/admin/refunds {orderCode, reason}`), always for the order's **full total** to the same MoMo wallet via Paystack. No partial refunds, and sellers can't trigger one.
- **Eligible:** a confirmed payment (`payment_events` outcome `paid`, `late_paid` or `needs_refund`) on an order that is `cancelled` (the needs-refund case), or `paid` / `preparing` (the order is cancelled and its stock restored in the same transaction). Refused once the order is out for delivery or delivered, when unpaid, when the payment was rejected for a wrong amount or currency (handle those by hand), or when a refund already exists.
- **One live refund per order**, enforced by a partial unique index; a failed refund stays as history and can be tried again.
- **Order of operations:** the refund row (`requested`) and any cancel/restock commit first, then we call Paystack under the row lock, so two clicks can't send twice. If Paystack can't be reached the refund stays `requested` and the admin sees *Resend*. Paystack itself refuses to refund a charge past its amount, which is the backstop against a double payout after a timeout.
- **States:** `requested` → `pending` (Paystack accepted) → `processed` | `failed`. The order moves to `refunded` only on `processed` (Paystack's `refund.processed` webhook, same signature check as charges, matched on the charge reference). The customer gets a WhatsApp message when the refund starts and when it lands.
- **Not verified against live Paystack:** the refund request/response shapes, the `refund.*` webhook fields (`transaction_reference`), and the unit of the webhook `amount` (we only log a mismatch). Confirm all three with a test-mode refund before relying on this. If a `pending` refund never gets its webhook, check it in the Paystack dashboard; there's no poll yet.
- Local dev: the stand-in gateway reports refunds as processed immediately.
