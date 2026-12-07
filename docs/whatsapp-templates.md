# WhatsApp templates to submit to Meta

Submit these under the Beavance WhatsApp Business account. Names, language and variable order must match the code (`apps/api/src/lib/whatsapp.ts`, env defaults in `apps/api/src/env.ts`). Language default is `WHATSAPP_OTP_TEMPLATE_LANG` (en). Meta reviews wording, so keep it plain, no promotions, and make variable samples realistic.

Meta's rules to keep in mind: a variable cannot be the first or last thing in the body, variables cannot be adjacent, and each needs a sample value at submission. Approval can take minutes to a couple of days. Keep the backup wording ready in case of rejection.

## 1. `beavance_login_code` (category: Authentication)

Authentication templates have Meta-fixed wording, so we only choose options.

- Body (Meta-generated): `{{1}} is your verification code.`
- Options (decided): add security recommendation on; code expiry 5 minutes (matches `OTP_TTL_MS` in the auth service); button type **Copy code**.
- Sender needs no change. For authentication templates the send payload is a body parameter plus a button with `sub_type: "url"`, `index: "0"` and the code as its text parameter, which is what `apps/api/src/lib/whatsapp.ts` lines 36 to 39 already do. This is from Meta's documented format and has not been run against Meta yet; confirm on the Day 14 real-number test.
- Sample: `482913`

## 2. `beavance_new_order` (category: Utility), sent to the seller

Body variables in code order: 1 order code, 2 customer name, 3 item count, 4 total, 5 area.

```
New paid order {{1}} on Beavance. Customer: {{2}}. Items: {{3}}. Total: {{4}}. Area: {{5}}. Open your dashboard to prepare it.
```

Samples: `K7M2QX`, `Ama Mensah`, `3`, `GH₵ 245.00`, `East Legon`.

Backup wording:
```
Order {{1}} has been paid. {{2}} ordered {{3}} item(s) for {{4}}, to {{5}}. Please check your Beavance dashboard.
```

## 3. `beavance_order_update` (category: Utility), sent to the customer outside the 24 h window

Body variables in code order: 1 order code, 2 store name, 3 status line.

```
Update on your order {{1}} from {{2}}: {{3}} Reply here if you have a question.
```

Samples: `K7M2QX`, `Kofi Thrift`, `Your order is out for delivery.`

Backup wording:
```
Your order {{1}} with {{2}} has a new status. {{3}} You can reply to this message for help.
```

Note: variable 3 is a free sentence the code builds (paid, preparing, out for delivery, delivered, expired, cancelled, refund started, refunded). Meta may be stricter about a fully free variable; if rejected, split into one template per status.

## Checklist
- [x] Login button type chosen: Copy code (no sender change expected)
- [ ] Submit all three under the real number's business account
- [ ] Record approval status and the exact approved names here
- [ ] Confirm `WHATSAPP_*_TEMPLATE` env values on the server match the approved names
