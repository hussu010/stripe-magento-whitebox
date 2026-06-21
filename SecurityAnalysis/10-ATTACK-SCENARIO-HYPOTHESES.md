# Stripe Integration — Attack-Scenario Hypotheses (for POC verification)

> **Purpose.** This document composes the candidate weaknesses (W1–W23, doc 00) into
> concrete, multi-step **attack chains** that a downstream agent can attempt to prove out on a
> live instance. Every chain has: attacker profile, preconditions, a numbered kill chain with
> exact `file:line` evidence, the guards that may block it, a **confidence** rating, and a
> **validation playbook** (what to set up, what to send, what to observe).
>
> **This pass re-verified every claim against the actual source** (not the prior docs).
> Where re-verification *refined or refuted* a weakness-register entry, it is called out in
> **§1 Corrections** — read that first; it will save the POC agent from chasing dead ends and
> from over-claiming.
>
> Modules: `StripeIntegration_Payments` v4.6.1, `StripeIntegration_Tax` v1.2.3.
> All endpoints/paths are relative to `StripeIntegration/Payments/` or `StripeIntegration/Tax/`.

---

## Confidence legend

| Rating | Meaning |
|---|---|
| **HIGH** | Code path fully traced; exploit logic confirmed in source. Only environment/config preconditions remain to be reproduced. |
| **MEDIUM** | Mechanism confirmed in source but exploitability depends on a precondition that is plausible but unverified (e.g. a dangling quote, a leaked id), or partially backstopped by Stripe. |
| **LOW** | Real defect in source, but blast radius is self-scoped, owner-only, or requires another primitive (admin XSS, DB read). Worth a POC for completeness/hardening. |
| **NEGATIVE** | Investigated and **not** exploitable as framed. Documented so the POC agent does not re-chase it. |

---

## 1. Corrections to the weakness register (read first)

Re-verification changed the following from doc 00. **Trust this section over the originals.**

1. **W7 "Tax fails OPEN to zero" — REFUTED for order placement.** On any Stripe/calc
   exception the *displayed* quote tax is zeroed (`Tax/Model/StripeTax.php:61-64,91-97`
   `zeroTaxResponse()`), **but the order is then BLOCKED at submit**:
   `calculateStripeTax()` returns `false` → `TaxFlow::orderTaxCalculationSuccessful` stays
   false → `Observer/OrderProceed.php:32-33` (on `sales_model_service_quote_submit_before`,
   `etc/events.xml:12-13`) **throws `TaxCalculationException`**. So forcing a Stripe error
   does *not* yield a zero-tax order — it fails closed. The real tax-evasion vector is
   destination selection (C5), not fail-open. *Caveat to test:* any order-creation path that
   does **not** fire `sales_model_service_quote_submit_before` (admin/programmatic) would skip
   the gate — worth a regression probe, but no such bypass was found in-module.

2. **W2 "forged `charge.succeeded` marks order paid" — REFINED.** The invoice gate
   (`Model/Stripe/Event/ChargeSucceeded.php:199-211`) reads `captured` + `amount_captured`
   **verbatim from the forged JSON** (fully attacker-controlled). BUT `updatePaymentIntentMetadata()`
   runs *before* invoicing (`:152` → `paymentIntents->retrieve()` **uncaught**) — so the forged
   event must carry a **real `payment_intent` id that exists in the merchant's Stripe account**
   (e.g. the order's own authorize-only PI, or any real PI the attacker created). It does *not*
   need to be a captured PI, and the amount decision is still 100% forged. See C1.

3. **W1 "forged events can trigger refunds" — REFUTED for the refund direction.**
   `charge.refunded` is **forgery-resistant**: `ChargeRefunded.php:56,233-251` re-fetches the
   refund via `refunds->all(['charge'=>...])` and uses the *Stripe* amount, not the JSON. A
   fake/refund-less charge → `null` → handler aborts. No fake credit memo from forged JSON.
   (Forging *payment success* / order-paid still works — C1.)

4. **W8 (sub PM-ownership) / W9 (token claiming) / W22 (delete) — all BOUNDED by Stripe.**
   The module *does* omit explicit PM-ownership checks in `change_subscription_payment_method`
   and `add_payment_method`, but Stripe's own attach rules block the dangerous cross-customer
   cases (a PM attached to another customer can't be set default on your sub; an already-attached
   PM can't be re-claimed). These are **defense-in-depth gaps (LOW)**, not horizontal exploits.
   See C9/C11.

5. **No true IDOR exists.** Every endpoint derives the Stripe customer from session and gates
   subscription ops with `ownsSubscriptionId` (`Model/StripeCustomer.php:708-728`). Confirmed
   negative across REST + GraphQL.

6. **Payment amount/currency cannot be client-manipulated.** `Model/PaymentIntent.php:320-321`
   (server-derived), `:469-484` (`isInvalid()` rejects a stale cheaper succeeded PI on
   amount/currency mismatch), symmetric rounding `Helper/Convert.php:22-36`. TOCTOU on
   cart/coupon is handled by `update_cart` re-diff (`Api/Service.php:814-941`). Confirmed
   negative. **The money attack surface is the webhook (C1–C4), not the checkout API.**

---

## 2. Attack-surface map (where the chains live)

```
UNTRUSTED INPUT                          TRUST DECISION                         IMPACT
──────────────                           ──────────────                         ──────
POST /stripe/webhooks  ───────────────▶  verifyWebhookSignature() ──fail-open──▶ order state machine
 (anonymous, CSRF-exempt)                Webhooks.php:320-363       (empty       (mark paid / place /
  body = forged event JSON               getWebhooksSigningSecrets() secrets)     comment / replay)
  ?dev=1 = replay switch                  → Config.php:490-506
  metadata['Order #'] = target            (gated on webhook_origin_check)

DB read (SQLi/backup/replica) ─────────▶ stripe_webhooks.secret PLAINTEXT ─────▶ forge SIGNED webhooks
                                          db_schema.xml:42                         (origin-check ON too)

client shipping/billing address ───────▶ Stripe Tax customer_details ───────────▶ underpaid tax (digital)
                                          Tax/Helper/CustomerDetails.php:80-102    (no IP/card cross-check)

logged-in customer (own sub) ──────────▶ reactivate() reuses old Price ──────────▶ price-lock revenue leak
                                          Model/Subscription.php:190-198

admin session (+ XSS / leaked key) ────▶ GET/POST state-change controllers ──────▶ refund/approve/wipe tax
                                          AcceptReview/RejectReview, Tax/Classes    classes
```

---

## 3. PRIMARY CHAINS

### C1 — Forge a webhook to mark an unpaid/authorize-only order as fully paid  **[HIGH]**

**Goal.** Get goods fulfilled without funds settling: drive a real Stripe-placed order from
`pending`/`payment_review`/authorize-only to `processing`/invoiced in Magento.

**Attacker profile.** Unauthenticated network attacker who can also place a normal (small,
real) order on the same store — to obtain one genuine `pi_…` id (see step 4).

**Preconditions (the fail-open window — the crux to reproduce).**
`verifyWebhookSignature()` returns early with NO verification when
`getWebhooksSigningSecrets()` is empty (`Helper/Webhooks.php:322-324`). That set is empty when
**either**:
- `payment/stripe_payments/webhook_origin_check` = `0` (`Model/Config.php:492-494`). Default is
  `1` (`etc/config.xml:36`), but it is set to `0` by `Config::disableOriginCheck()` (`:752-754`,
  invoked by the CLI `Commands/Webhooks/OriginCheckCommand.php:54`); **OR**
- origin-check is `1` but **no configured webhook row has a non-empty `secret`** yet
  (`Config.php:497-503` skips empty secrets) — i.e. fresh install before auto-config completes,
  or webhooks created but secret not yet stored.

  **Persistence note:** the re-enabling cron only fires in **non-developer mode** —
  `Cron/WebhooksConfigure.php:40-46` guards `if (getMode() != DEVELOPER)`. So in **developer
  mode** a disabled origin-check (or empty-secret state) is **never auto-healed**.

**Kill chain.**
1. Endpoint is anonymous + CSRF-exempt: `Controller/Webhooks/Index.php:39-42`
   (`validateForCsrf → true`), routed to `Helper/Webhooks::dispatchEvent()`.
2. Body parsed as JSON, signature skipped (precondition) — `Webhooks.php:101-115,322-324`.
3. Order targeted **verbatim** from `data.object.metadata['Order #']`
   (`Webhooks.php:369-370`) → loaded by increment id. Increment ids are sequential/guessable
   (`000000123`). Only guard: target must be a `stripe*`-method order (`:646`).
4. `charge.succeeded` → `Model/Stripe/Event/ChargeSucceeded.php`. Invoice gate `:199-211`:
   `amountCaptured = captured ? amount_captured : 0` (both from forged JSON);
   `if (amountCaptured >= orderTotal)` → `helper->invoiceOrder(..., CAPTURE_OFFLINE, true)`
   (`:210`). **No Stripe re-fetch of the amount.** Attacker sets `captured:true`,
   `amount_captured` ≥ grand total (in minor units).
5. **The one real guard:** `updatePaymentIntentMetadata()` at `:152` runs `paymentIntents->retrieve($payment_intent)` **uncaught**, *before* `invoiceOrder()` at `:153`. A fake `pi_` throws → abort. **Evasion:** supply a `payment_intent` id that genuinely exists in the merchant account — the target order's own (uncaptured) PI, or any real PI the attacker minted via a separate legit checkout. `amount_captured` need not match that PI.
6. Result: order invoiced offline → marked paid/processing without capture; `onTransaction()`
   (`:267-271`) drives state using forged amounts.

**Forged event skeleton.**
```json
{ "id": "evt_a1", "type": "charge.succeeded", "livemode": true,
  "data": { "object": {
    "id": "ch_fake", "object": "charge",
    "captured": true, "amount": 9999999, "amount_captured": 9999999,
    "currency": "usd",
    "payment_intent": "pi_REAL_in_merchant_account",
    "metadata": { "Order #": "000000123" } } } }
```

**Guards that may block.** Origin-check ON *with* a stored secret (signature fails) → use C4
instead. Target order not a `stripe*` order. Fake `pi_` (step 5) → must use a real one.

> **⚠ Precondition conflict to resolve in POC (Codex cross-check).** An independent review
> flagged that `ChargeSucceeded.php:89` also loads the **Charge** object (`fromChargeId($object['id'])`
> → `Model/Stripe/Charge.php`) and later dereferences it (`Charge.php:64-67`), implying the
> forged event needs a **real `ch_` charge id** (not just a real `pi_`). The first pass argued
> that path is null-safe (`Charge.php:54-58` use `?? null`). The two readings cite different
> lines — **the POC agent must read `Model/Stripe/Charge.php:23-67` directly and decide.** Safest
> assumption for a reliable POC: supply a **real charge+PI pair from the merchant account**
> (e.g. from a small genuine payment the attacker made), with forged `captured`/`amount_captured`
> and the target's `metadata['Order #']`.

**Validation playbook.**
- Set up: install module; reproduce a fail-open window (simplest: `bin/magento` toggle origin
  check off via the CLI command, or test in developer mode with no webhook secret). Place a
  real authorize-only order → note its increment id and `pi_`.
- Send: `curl -X POST {base}/stripe/webhooks` with the skeleton above, `Order #` = the order's
  increment id, `payment_intent` = its real `pi_`.
- Observe: order transitions to processing/invoiced in admin; `var/log/stripe_payments_webhooks.log`
  shows `200 OK`; no capture occurred on the Stripe side. **Confirms** if state changed without payment.

---

### C2 — Unlimited replay / idempotency bypass amplifies any forged-event effect  **[HIGH]**

**Goal.** Re-trigger a webhook side effect arbitrarily many times (compound C1, spam comments,
re-drive transitions), and defeat dedup.

**Kill chain.**
1. Dedup is keyed on **attacker-controlled** `event['id']` — `Model/WebhookEvent.php:53,77`
   (`load($this, $event['id'], 'event_id')`). Each new forged `id` is a brand-new event → unlimited distinct forged events process freely.
2. Replaying the **same** id normally throws `"Already processed…"` (`WebhookEvent.php:79-90`)
   — **unless** `processMoreThanOnce` is true.
3. `?dev=…` query param sets `processMoreThanOnce = true` with **no auth**:
   `Helper/Webhooks.php:131-134`, passed to `fromStripeObject($event, true)` (`:142`). The
   dedup throw is then skipped (`WebhookEvent.php:79` `if (!$processMoreThanOnce)` is false).

**Validation playbook.** `POST /stripe/webhooks?dev=1` with an identical event id N times;
observe N processings (N log entries / N side effects). Then POST with incrementing ids
(`evt_1`, `evt_2`, …) without `?dev` and confirm each processes once.

---

### C3 — Force placement of a dangling/pending order via MissingOrderHandler  **[MEDIUM]**

**Goal.** When a real shopper paid but order placement crashed (leaving a quote + `stripe_payment_intent`
row with no order), force that order to be *placed* out-of-band by replaying a forged
`charge.succeeded`.

**Kill chain & gates (`Model/Webhooks/MissingOrderHandler.php`).** Reached from
`Webhooks.php:169-176` on `OrderNotFoundException`; order placed by `quoteManagement->submit()`
at `:203`. `fromEvent()` (`:60-127`) requires ALL of:
- `type == charge.succeeded` (`:68`) — forgeable; `metadata['Order #']` present (`:71`) — forgeable;
- `created` > 10 min old (`:74`, `isLessThanMinutesOld(...,10)` false) — forgeable timestamp;
- target increment id does **not** already exist (`:77`);
- **a real `stripe_payment_intent` row links `Order #`/`pi_` → a `quote_id`** (`:82`, `loadQuoteByOrderIncrementId` `:172-189`) — *cannot be forged*;
- forged `amount` == the **real quote** grand total (minor units) (`:90`, `:366-370`);
- currency matches the real quote (`:97`).

**Why MEDIUM.** Amount/currency are validated against the *server-side quote*, and the quote
linkage is not attacker-creatable. So this is **not** a "create arbitrary paid order"
primitive — it only forces placement of a *specific already-paid-but-unplaced* order, whose
`Order #` / `pi_` and exact total the attacker must know. Realistic when an attacker observes a
failed-placement condition or a leaked pending `pi_`.

**Validation playbook.** Simulate a crashed placement (real payment, kill before order persists,
leaving the `stripe_payment_intent` row). Forge `charge.succeeded` with the matching `Order #`,
real quote total, currency, and `created` > 10 min ago. Observe a *new* order created
(log: `"a new order #… was created"`, `Webhooks.php:176`).

---

### C4 — Plaintext webhook signing secret → forge *validly-signed* webhooks (origin-check ON)  **[HIGH given any DB-read primitive]**

**Goal.** Achieve C1/C2/C3 even when signature verification is fully enabled, by stealing the
signing secret.

**Evidence.**
- `stripe_webhooks.secret` is stored **plaintext** — `etc/db_schema.xml:42` (no encryption),
  written verbatim at `Model/Stripe/WebhookEndpoint.php:88`, read without `decrypt()` at
  `Config.php:490-506`.
- Contrast: the API secret key IS encrypted at rest — `db_schema.xml:395` ("Encrypted…"),
  `Config.php:461` `encryptor->decrypt()`. The asymmetry is the finding.

**Kill chain.** Any DB-read (SQLi elsewhere, stolen backup, read replica, over-privileged
reporting user) → read `whsec_…` → compute `Stripe-Signature: t=<ts>,v1=HMAC_SHA256(secret,
"<ts>.<body>")` → POST forged event → passes `\Stripe\Webhook::constructEvent`
(`Webhooks.php:340`) → proceeds exactly as C1.

**Validation playbook.** Read the secret from `stripe_webhooks`; sign a C1-style body; POST with
the computed header while origin-check is ON. Observe acceptance + order state change.
**Remediation to recommend:** encrypt the column like `secret_key`.

---

### C17 — Forged dispute webhooks → offline credit memo (refund-by-forgery)  **[HIGH — Codex cross-check, was missed]**

**Goal.** Obtain a **refund/credit memo** via forged webhooks. Doc 10 correctly refuted the
`charge.refunded` forgery path (it re-fetches from Stripe), but the **dispute** handler does
**not** re-fetch — it acts on forged JSON. This is the open refund door.

**Attacker profile.** Same as C1 (fail-open window) or C4 (stolen plaintext secret).

**Kill chain.**
1. Forged webhook accepted — `Helper/Webhooks.php:320-324` (fail-open) or valid signature via C4.
   Event mapping `etc/events.xml:139-144`, observer dispatch `Observer/WebhooksObserver.php:193-200`.
2. POST `charge.dispute.created` with `metadata['Order #']` = target → handler drives the order to
   `stripe_disputed` (`Model/Stripe/Event/ChargeDisputeCreated.php:52-78`).
3. POST `charge.dispute.closed` with `status:"lost"` and matching `amount`/`currency` →
   `ChargeDisputeClosed.php:70-114` creates an **offline credit memo** via
   `Helper/Creditmemo.php:36-47` — **without re-fetching the dispute from Stripe**.

**Why it matters.** This is the credit-memo/refund primitive that C1 (mark-paid) and the refuted
`charge.refunded` path do not provide. Confidence HIGH (Codex). **POC agent: confirm the dispute
amount/currency are read from forged JSON, not re-fetched** — that is the crux vs `charge.refunded`.

**Validation playbook.** In a fail-open window, send the two forged dispute events targeting a
real Stripe order; observe a credit memo appear in admin with no corresponding Stripe dispute.

---

### C18 — Forged `payment_intent.canceled` → cancel pending unpaid orders  **[MEDIUM — Codex cross-check, was missed]**

**Goal.** Order sabotage: cancel/close a victim's pending order.

**Kill chain.** Forged webhook accepted (C1/C4 precondition). POST `payment_intent.canceled` with
`status:"canceled"`, `amount_received:0`, `metadata['Order #']` (or matching `id`) = target →
`Model/Stripe/Event/PaymentIntentCanceled.php:31-58,92-95` cancels/closes the order when total due
equals grand total. Mapping `etc/events.xml:111-112`, observer `WebhooksObserver.php:157-160`.
Confidence HIGH (mechanism); impact MEDIUM (DoS/sabotage, not theft).

**Validation playbook.** Forge the event against a pending unpaid order; observe it move to
canceled/closed without any real Stripe cancellation.

---

### C19 — Payment-return controller cancels a foreign order with no ownership check  **[MEDIUM — DISPUTED, verify first]**

**Goal.** Cancel another customer's unpaid order by knowing its `pi_`/`seti_`.

**Evidence (Codex).** `Controller/Payment/Index.php` reads `payment_intent`/`setup_intent` from the
**request**, loads the `stripe_payment_elements` row → the order, and on `redirect_status=failed`
**cancels the order with no session/customer ownership check** (`:70-84,104-117,148-172`). Paid
orders are partly protected by `isPaid()` (`:72-74,90-101`).

**⚠ DISPUTED.** The first pass reviewed this same controller and rated it a **negative result**
(argued the order is derived from the intent and the worst case is restoring the attacker's own
quote). Codex rates it an under-claimed **IDOR** (attacker who knows a target `pi_`/`seti_` cancels
a foreign unpaid order). **The POC agent must resolve this directly:** read `Payment/Index.php`
end-to-end, determine whether the loaded order is constrained to the caller's session/quote, and
whether the cancel branch is reachable for an order the caller doesn't own. Treat as MEDIUM until
resolved.

**Validation playbook.** As attacker A, obtain victim B's pending-order `pi_`/`seti_` (e.g. via
C16-style leakage or a known id); GET `/stripe/payment?payment_intent=pi_VICTIM&redirect_status=failed`;
observe whether B's order is canceled. If A can only affect A's own order, this collapses to the
negative result.

---

## 4. TAX CHAINS

### C5 — Tax-destination underpayment on digital/virtual goods  **[MEDIUM]**

**Goal.** Pay zero/low tax by asserting a low-tax destination, with no corroboration.

**Evidence.** `Tax/Helper/CustomerDetails.php:80-102` builds Stripe Tax `customer_details.address`
purely from the client-supplied quote address; `Request/CustomerDetails.php:27-41` uses the
shipping-assignment address first and only falls back to IP when no address resolves (`:38`
`else`). **No comparison of tax-country vs card-issuer country or request IP.** US-without-postcode
forces IP fallback (`:85-87`) but is trivially avoided by sending any address with a postcode.

**Why it matters / scope.** Magento tax is destination-based, so this is "by design" for
physical goods (you ship there). The abuse is **virtual/digital carts** (no shipment to
contradict the asserted destination) — classic VAT/place-of-supply underpayment. Anonymous
checkout, attacker-chosen 0%-tax country + valid postcode.

**Validation playbook.** Add a virtual product; via the address-save / `get_checkout_payment_methods`
flow set `country` to a 0%-tax jurisdiction with a valid postcode; confirm Stripe Tax computes
0 with no IP/card check. Then repeat with a mismatched card country/IP and confirm it is *not*
flagged.

### C6 — (tax CLI) negative-quantity ledger corruption + double-refund TOCTOU  **[LOW — local CLI]**

`Tax/Commands/RevertItem.php`: `--quantity`/`--shipping-amount` read raw (`:81-82`); checks
enforce only **upper** bounds (`checkOrderItem` `:252-274`, `checkLineItems` `:223-243`,
`checkShipping` `:192-213`) — a **negative** value passes and flows into reversal math
(`:145,150,165,170`). No transaction/`FOR UPDATE`/idempotency key → two concurrent runs both
pass checks against the same `getQtyRemaining` and **double-refund tax**. Requires local shell.
**Validation:** `stripe:tax:revert-item --order=X --sku=Y --qty=-5`; and two parallel identical
runs.

---

## 5. CSRF / ADMIN CHAINS

### C7 — Admin CSRF wipes ALL product tax classes  **[MEDIUM — needs admin XSS or leaked admin key]**

**Evidence.** `Tax/Controller/Adminhtml/Tax/Classes.php:9` is a **bare `ActionInterface`** (not
`HttpPostActionInterface`, not `CsrfAware`; does not extend `Backend\App\Action`). It enforces
ACL (`:11,57` `StripeIntegration_Tax::stripe_tax_classes`) and gates writes on `isPost()`
(`:62-64`) — but performs **no form_key validation**. The only cross-site defense is the admin
secret-key in the URL. `saveData` (`:87`) can `deleteAllTaxClasses()` (`:97→130-134`,
`walk('delete')`) when an empty `tax_classes` set is posted, or `deleteTaxClassesNotIn()`
(`:99→159-168`) — store-wide tax-calc corruption in one request. **Blast radius (Codex
cross-check): an empty serialized set calls `deleteAllTaxClasses()` with NO `class_type` filter
(`:94-97,130-132`), so it deletes the ENTIRE tax-class collection, not only product tax classes.**

**Kill chain.** Admin-context XSS (e.g. stored XSS in an order comment) or a leaked admin
form-action URL → script POSTs serialized `tax_classes = []` → all product tax classes deleted.

**Validation playbook.** As an admin with the ACL, POST an empty `tax_classes` from a page
*without* a valid form_key (or cross-site with a known key) and confirm classes are deleted;
contrast with a core admin grid action that rejects missing form_key.

### C8 — Stripe Radar review accept/reject runs on GET (refund/approve)  **[LOW-MEDIUM — key-leak / admin-XSS amplifier]**

`Adminhtml/Order/AcceptReview.php:14` / `RejectReview.php:16` `extends Action` but do **not**
implement `HttpPostActionInterface`, and read `getParam('order_id')` → **GET-reachable**. ACL
enforced (`:52`/`:54`). AcceptReview approves the Radar review + marks order approved (`:72-83`);
RejectReview cancels (`:84`) or issues an **online credit memo/refund** (`:93`). Admin secret-key
is the only CSRF defense; GET state-change amplifies leaked-URL replay (Referer/history/proxy
logs) and admin-XSS into one-request fraud-approval or forced refund.
**Validation:** as an admin, trigger via a plain GET (e.g. `<img src=…?order_id=X>` with the
session key) and confirm the review/refund executes.

### C9 — CSRF on `Subscriptions/ChangePaymentMethod`  **[LOW]**

`Controller/Subscriptions/ChangePaymentMethod.php:10` is a bare `ActionInterface` with **no
form_key** (its four siblings — Change/Cancel/Reactivate/ChangeShipping — all implement
`CsrfAwareActionInterface` with `return $formKey && $isValid`; this is the lone outlier). It
reads `getParam` (GET-reachable) and mutates `default_payment_method` (`:80-81`). **But**:
`ownsSubscriptionId` is checked (`:73`), so the attacker can only target the *victim's own* sub
and must also supply a valid `setup_intent` whose PM resolves — both are high-entropy ids the
attacker cannot learn cross-origin. **No financial gain path** (can't point the victim's sub at
the attacker's card; Stripe binds PM to customer). Fix for hygiene; low real exploitability.

> **Refinement (W26, verified).** The controller does fetch and dereference the client
> `setup_intent` (`:52,59-61`) **before** the ownership gate (`:73`) and never checks the
> SetupIntent/PM belongs to the caller. But this yields **no info leak** (a bad/foreign `seti_`
> → `getObject` catches → null → generic "Invalid setup intent ID."; the `pm_` read is never
> echoed) and **no foreign-PM set** (Stripe rejects a `default_payment_method` not attached to the
> sub's customer at `:81`). The realistic CSRF outcome is at most forcing the victim's sub onto
> *another PM already on the victim's own Stripe customer* — a self-scoped nuisance. LOW.

---

## 6. SUBSCRIPTION / MULTISHIPPING CHAINS

### C10 — Subscription reactivation locks in the old (pre-increase) price  **[LOW-MEDIUM — owner-only, revenue leak]**

`Model/Subscription.php::reactivate()` rebuilds items from the canceled sub's line items reusing
the **old immutable Stripe Price id** — `:190-198` (`$subItemData['price'] = $subItems->price->id`)
→ `subscriptions->create()` `:247`; trial/anchor preserved, `proration_behavior='none'`. The
`SubscriptionReactivation` audit row (`:228-232`) is write-only — never checked to re-price or
rate-limit. A customer who sees a price increase can cancel→reactivate to keep the old price
indefinitely. Owner-only (controller is properly CsrfAware + `ownsSubscriptionId`), so this is a
**pricing-policy / revenue-integrity** issue, not a security breach. **Validation:** subscribe,
raise the catalog price (new Stripe Price), cancel, reactivate, confirm renewals bill the old price.

### C11 — `finalize_multishipping_order($error)` stores a client string in order history  **[LOW — self-scoped]**

`Api/Service.php:1113` passes the raw POST `$error` → `Helper/Multishipping::finalizeOrder()`
→ `onPaymentFailed()` → `$msg = __("Payment failed: %1", $error)` → `addStatusToHistory()`
(`Helper/Generic.php:554`), and into the session-displayed multishipping results error. Self-scoped
(attacker's own quote/orders), so the realistic risk is stored content rendering unescaped in the
admin order-history view (stored-XSS-style) + log/comment pollution. **Not** a payment vector.
**Validation:** call `finalize_multishipping_order` with `error="<img src=x onerror=alert(1)>"`;
inspect the admin order comment + multishipping results page for unescaped rendering.

### C12 — `delete_payment_method` own-account over-deletion + legacy branch skips checks  **[LOW]**

`Model/StripeCustomer.php`: the fingerprint bulk-delete (`:453-463`) detaches every same-type PM
whose fingerprint matches **or whose type has no fingerprint** (`empty(...->fingerprint)`) — so
for fingerprint-less methods, deleting one deletes **all** of that type, driven by the
client-supplied `fingerprint`. The legacy `src_`/`card_` branch (`:467-470`) calls
`customers->deleteSource()` and **skips `verifyCanDeletePaymentMethod`** (`:427-431,335-408`),
bypassing the in-use-by-active-subscription guard. Both are **own-account only** (scoped to
`getStripeId()`; Stripe blocks foreign sources). Data-loss footgun, not horizontal.

---

### C20 — `delete_payment_method` leaks a foreign customer's order increment id  **[MEDIUM — cross-customer info-leak, verified]**

**Goal.** An authenticated attacker learns another customer's order increment id (and that the
order is in a pending/processing state) by probing a known foreign `pm_` id through the delete flow.

**Attacker profile.** Any logged-in customer. Needs a **foreign `pm_` id** (not guessable in
isolation — obtained from client-side logs, a shared/kiosk browser, a leaked confirmation token,
or another disclosure). This precondition is the main severity dampener.

**Evidence & ordering (`Model/StripeCustomer.php`).** `delete_payment_method` is login-gated
(`Api/Service.php:1255`). In `verifyCanDeletePaymentMethod`, the **PM-ownership check is the LAST
statement** (`:404`, `paymentMethod->customer != getStripeId()`), but the **"in use by order"
throw fires earlier** (`:375-376`). That order lookup, `getCustomerOrdersWithoutTransaction`
(`:411-424`), filters only on `created_at`, `status IN (...)`, and
`payment.additional_information LIKE '%<pmId>%'` — **NO `customer_id`/`customer_email` filter**.
So a foreign `pm_` that appears in any store order's payment blob (pending_payment / processing /
payment_review / pending / holded, within the time window) matches, and the thrown
`PaymentMethodInUse` message embeds the **victim's** `$order->getIncrementId()` (`:375`). It
propagates verbatim → `Service.php:1276` `CouldNotSaveException` → GraphQL
`DeleteStripePaymentMethod.php:39` `GraphQlInputException` → back to the attacker, **before** the
ownership check at `:404` ever runs.

**Why MEDIUM not HIGH.** Code path is HIGH-confidence, but exploitation needs (a) a foreign `pm_`
id, (b) a victim order in the right status within `created_at >= (pm.created − 1 day)`, and (c)
the store on the "Order" payment action (the Authorize-mode branch at `:346/:366` IS
customer-scoped and does not leak). The leak discloses an order increment id + state, not payment
data; deletion itself is still blocked by `:404`.

**Validation playbook.** Create two customers A (attacker) and B (victim). As B, place an order
that stays pending (e.g. an async/Order-action payment) — note its `pm_` and increment id. As A,
call `deleteStripePaymentMethod(input:{payment_method:"pm_B"})`. **Confirms** if A's error response
contains B's order increment id. Then verify the Authorize-mode store config does NOT leak (control).

---

### C21 — Future-subscription credit-rule fail-open in GraphQL multi-cart  **[LOW — business-rule only]**

**Goal.** Apply store credit / reward points / gift cards to a future-dated-subscription cart that
the module's guard is meant to block.

**Evidence.** `Plugin/Cart/FutureSubscriptions{StoreCredit,Rewards,Giftcards}.php` are `before`
plugins taking `$cartId` but they inspect the **session quote**, not `$cartId`:
`checkCustomerBalancesAvailability` → `Helper/Subscriptions.php:1843` `getQuote()` →
`Helper/Quote.php:110,117` session quote. In a GraphQL multi-cart context where the session quote
≠ the target `$cartId`, the guard inspects the wrong quote: if the session quote has no
trial/start-date sub but `$cartId` does, the guard **fails to fire** and core applies the balance
to a cart the rule meant to protect.

**Why LOW.** These plugins are guard-only — they don't move money; the actual credit is applied by
the wrapped core method against the correct `$cartId`, debiting the correct customer. So this
violates the module's *business rule* (no credit on future-sub carts), not any payment/auth control.
No theft, no cross-customer impact. Opposite case (session has trial, target doesn't) is a spurious
rejection (availability bug).

**Validation playbook.** Via GraphQL, establish a session quote with no trial subscription, then
apply store credit to a *different* `$cartId` that contains a future-dated subscription; observe
whether the guard fails to throw and the credit applies.

---

## 7. INFORMATION-DISCLOSURE / SECONDARY

| ID | Hypothesis | Evidence | Confidence |
|---|---|---|---|
| C13 | **Order-existence oracle** via `Customer/Subscriptions::viewOrder()` — different response for existing vs missing increment id before redirecting to core (which then enforces ownership). | `Controller/Customer/Subscriptions.php:69-79` | LOW |
| C14 | **Webhook error responses echo internal messages** (order ids, Stripe errors) to the anonymous caller — recon for C1 targeting. | `Helper/Webhooks.php:212,224-226,270-297` | LOW |
| C15 | **`getAllAPIKeys()` pk/sk bug**: line reads `stripe_{$mode}_sk` for *both* sk and pk (`Config.php:778`), so the "publishable" value is actually the secret key — audit callers for any context that surfaces the "pk" to the frontend. Likely benign (helper appears unused on frontend paths) but verify no leak path. | `Model/Config.php:767-789` (`:778`) | LOW |
| C16 | **`client_secret` returned by anonymous endpoints** (`get_requires_action` `:1039`, ECE place, checkout url) — all session-scoped to the caller's own last order; no IDOR selector. Confirmed bounded — listed so it is not re-chased. | `Api/Service.php:1007,1039,412-415` | NEGATIVE |

---

## 8. Consolidated negative results (do NOT re-chase)

- **Charge amount/currency** client-manipulation — server-derived + `isInvalid()` re-check (§1.6).
- **Coupon/store-credit/gift-card** — pure core Magento `collectTotals`; no custom module logic
  (`Api/Service.php:563-587`). An invalid/expired coupon is simply not applied.
- **Zero-total bypass** — `Plugin/Validations/ZeroTotalCheck.php:34-64` only adds a $0-*today*
  path for **subscription carts** (trial / fully-discounted / credit-covered) and still requires
  a real payment instrument via SetupIntent confirm (`PaymentElement.php:434,483-528`,
  `Helper/PaymentIntent.php:60-81`). No "free goods, no card" primitive. (Minor: no *local*
  assert that a PM was present before the Stripe confirm — defensive only.)
- **Tax fail-open** — fails *closed* at order submit (§1.1).
- **`charge.refunded` forgery** — re-fetches refund from Stripe (§1.3).
- **Horizontal IDOR / cross-user PM/subscription** — none; Stripe + `ownsSubscriptionId` backstop (§1.4-1.5).
- **Capture > authorized / refund > refundable** — locally clamped (`Helper/Multishipping.php:501-507,618-623`,
  `Helper/Refunds.php:194-220,306,361`) and admin/cron-only (not anonymous surface).
- **Multishipping pay-less / double-spend** — OrderValidator is skipped for multishipping
  (`PaymentElement.php:103-106`, `OrderValidator.php:32`) but amount is server-summed
  (`PaymentIntent.php:264-302`) and `isInvalid()` still rejects stale cheaper PIs. No exploit found.
- **ChangePaymentMethod foreign-PM set (W26)** — Stripe blocks setting a `default_payment_method`
  not attached to the sub's customer; no info leak from a bad `seti_`. Only the LOW self-swap
  remains (refinement under C9).
- **Multishipping zero-amount null-deref (W27)** — `createPaymentIntentFrom()` returns null on
  `amount<=0` (`PaymentIntent.php:175-176`) and `Helper/Multishipping.php:209-211` dereferences it,
  but the `\Error` is swallowed by the endpoint's `catch(\Throwable)` (`Api/Service.php:1089`) →
  graceful JSON error, no DoS/crash, no order corruption (zero-total carts need no charge). LOW
  robustness bug, not an exploit.
- **`stripe_account.secret_key` "Encrypted" comment (W29)** — the column actually stores a one-way
  `hash('sha256', $secretKey)` (`Config.php:860`), used only as a lookup index; the live key is
  read from `core_config_data` under Magento's reversible encryption. The comment is wrong but the
  posture is *safer* than claimed (hash is unrecoverable). Informational only.

---

## 9. Priority for the POC agent

1. **C1 + C2** (forge + replay → free fulfillment) — highest impact, HIGH confidence. Spend the
   most effort reproducing the fail-open window. **Resolve the C1 charge/PI precondition conflict
   first** (read `Model/Stripe/Charge.php:23-67`); plan a real charge+PI pair for the POC.
2. **C17** (forged dispute → credit memo) — HIGH; the refund-by-forgery path the refuted
   `charge.refunded` doesn't give. Confirm the dispute handler reads forged JSON, not Stripe.
3. **C4** (plaintext secret → signed forgery) — HIGH given a DB-read; survives origin-check ON.
4. **C18** (forged `payment_intent.canceled` → sabotage) and **C19** (payment-return cancel IDOR
   — DISPUTED) — MEDIUM; quick webhook/GET probes. Resolve C19's ownership question directly.
5. **C3** (forced placement) — MEDIUM; needs a dangling-quote setup.
6. **C5** (tax destination) — MEDIUM; quick to demonstrate on a virtual cart.
7. **C20** (delete → foreign order-id leak) — MEDIUM cross-customer info-leak; only worth staging
   if you can source a foreign `pm_` id and the store uses the "Order" payment action.
8. **C7 / C8** (admin CSRF / GET) — MEDIUM/LOW; need admin XSS or leaked key to be impactful.
9. **C9–C16, C21** — LOW / negative; verify for completeness and hardening, don't over-invest.

> Every chain above is grounded in re-verified `file:line` evidence. Where a chain depends on a
> precondition (fail-open window, dangling quote, admin XSS, DB read), that precondition is named
> explicitly so the POC agent can decide whether to stage it. Confirm on a live instance before
> reporting any chain as proven.
