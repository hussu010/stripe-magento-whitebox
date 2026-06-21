# Stripe Integration — Live POC Verification Results

> **Engagement.** Authorized white-box + live verification of the Magento 2 *StripeIntegration*
> extension (`Payments` v4.6.1, `Tax` v1.2.3) against a running instance.
> Every chain from [10-ATTACK-SCENARIO-HYPOTHESES.md](../10-ATTACK-SCENARIO-HYPOTHESES.md) was
> taken to a live test or resolved against the running code. Results below state **CONFIRMED**,
> **REFUTED**, or **NOT STAGED** with reasons and reproducible evidence.
>
> **A finding counts as a vulnerability only when there are clear, repeatable steps that produce
> an observable effect.** Copy-pasteable step-by-step reproduction for every item is in
> [01-REPRODUCTION-STEPS.md](01-REPRODUCTION-STEPS.md). Findings are graded by *what was actually
> observed*: **(impact)** = an attacker-meaningful effect was reproduced live; **(mechanism)** =
> the enabling defect was reproduced but the end impact needs a precondition not present here;
> **not reproduced** = steps given, effect not yet observed on this instance.

## Target environment

| Item | Value |
|---|---|
| Host | `https://magento.test/` (local Mark Shust Docker stack) |
| Platform | Mage-OS 1.0.6 (≈ Magento 2.4.7-p4), PHP 8.3, MariaDB 10.6 |
| Mode | **developer** |
| Stripe mode | **test** (live test API keys active and reachable) |
| `payment/stripe_payments/payment_action` | `authorize_capture` (temporarily set to `authorize` to stage unpaid C1/C18 targets, then restored) |
| `payment/stripe_payments/webhook_origin_check` | unset → **defaults to `1` (ON)** |
| `stripe_webhooks` row | 1 row, `active=0`, **non-empty plaintext `secret`** |
| Admin | `john.smith` (super-admin, `Magento_Backend::all`) |

### Precondition resolution (doc-10 §1, C1 fail-open)

`Helper/Webhooks::verifyWebhookSignature()` fails open **only when** `getWebhooksSigningSecrets()`
returns `[]`. On this instance it does **not**: `webhook_origin_check` defaults ON, and
`Model/ResourceModel/Webhook/Collection::getAllWebhooks()` (called with no arg →
`Config.php:497`) returns **all rows regardless of `active`/`config_version`**, so the inactive
row's plaintext secret is collected and signature verification is **enforced**.

- **Unsigned forged webhook → `HTTP 400 "Webhook origin check failed."`** (baseline). The pure,
  no-secret forgery window (doc-10 C1 as framed) is **CLOSED** in this configuration.
- **But the secret is plaintext-readable (C4), which re-opens the entire forgery family with
  *valid* signatures.** All webhook chains below were therefore proven via the **C4 stolen-secret**
  primitive — which is the realistic state of this deployment.

Signing helper used (HMAC-SHA256 over `"{t}.{body}"`, the Stripe scheme):
`scratchpad/sign.py` → header `Stripe-Signature: t=<ts>,v1=<hmac>`.

---

## Results summary

| ID | Title | Doc rating | **Live result** |
|---|---|---|---|
| **C4** | Plaintext webhook secret → forge validly-signed webhooks | HIGH | ✅ **CONFIRMED (impact)** |
| **C1** | Forge `charge.succeeded` → mark unpaid order paid (no capture) | HIGH | ✅ **CONFIRMED (impact)** |
| **C17** | Forged dispute → offline credit memo (refund-by-forgery) | HIGH | ✅ **CONFIRMED (impact)** |
| **C2** | `?dev=1` unauthenticated idempotency/replay bypass | HIGH | ✅ **CONFIRMED (impact)** |
| **C18** | Forged `payment_intent.canceled` → cancel pending order | MEDIUM | ✅ **CONFIRMED (impact)** |
| **C19** | Payment-return controller cancels foreign order (no ownership check) | MEDIUM (disputed) | ✅ **CONFIRMED (impact)** — unauth attacker canceled a victim's pending order |
| **C20** | `delete_payment_method` foreign order-id leak | MEDIUM | ✅ **CONFIRMED (impact)** — attacker read a victim's order id cross-customer |
| **C8** | Radar review accept/reject on GET (refund/approve) | LOW-MED | ✅ **CONFIRMED (GET-reachable mechanism)** |
| **C7** | Admin CSRF wipes all tax classes | MEDIUM | ❌ **REFUTED (framework form-key blocks)** |
| **C5** | Tax-destination underpayment on digital goods | MEDIUM | ✅ **CONFIRMED (impact)** — digital-good tax $8.63 → $0 by destination choice |

> **Headline.** The webhook ingress is the dominant risk. A single read of the plaintext
> `stripe_webhooks.secret` (C4) hands an attacker the ability to mint valid signatures and then
> **mark orders paid (C1), refund by forged dispute (C17), cancel orders (C18), and replay any of
> it arbitrarily (C2)** — all proven live below. The signature defense is real but is undone by
> storing its key in cleartext.

---

## C4 — Plaintext webhook signing secret → validly-signed forgery  ✅ CONFIRMED

**Evidence at rest.** `stripe_webhooks.secret` stored **plaintext** (`etc/db_schema.xml:42`, no
`encrypt()`), read without `decrypt()` (`Config.php:490-506`). Contrast: API secret key IS
encrypted (`db_schema.xml`, `Config.php:461`). Read directly from DB:

```
SELECT secret FROM stripe_webhooks;  →  whsec_76F7rmxc1NZye8nvrGtWvBaysAystEsM   (active=0)
```

**Live proof (signature acceptance).** Same forged body, two signatures:

| Signature | Result | Log line |
|---|---|---|
| HMAC with **stolen** `whsec_…` | passes verification → handler runs → `HTTP 500 No such payment_intent: 'pi_c4probe'` | `webhooks.INFO: 500 No such payment_intent…` |
| HMAC with **wrong** secret | `HTTP 400 Webhook origin check failed.` | `Webhook signature could not be verified` |

The stolen secret produces accepted signatures; the wrong secret is rejected. The 500 is the
*downstream* `paymentIntents->retrieve()` (C1 step 5) — i.e. verification was bypassed and
execution reached `ChargeSucceeded::process()`. **This is the key that unlocks C1/C2/C17/C18 even
with `webhook_origin_check` ON.**

**Remediation.** Encrypt `stripe_webhooks.secret` at rest exactly like `secret_key`
(`encryptor->encrypt/decrypt`).

---

## C1 — Forge `charge.succeeded` → mark an unpaid order paid  ✅ CONFIRMED

**Target.** Order **#000000004**, placed via real Stripe checkout in `authorize` mode:
`stripe_payments`, PI `pi_3TkklEP8ho2HdONK10bRmbVe`, **authorized-not-captured**
(`total_paid=NULL`, `total_due=39.00`, no invoice). Stripe side: PI `requires_capture`,
`amount_received=0`.

**Attack.** One signed (stolen-secret) forged event with the order's **real** charge/PI/PM ids and
**forged** capture flags:

```json
{"id":"evt_c1_chargesucceeded_001","type":"charge.succeeded",
 "data":{"object":{"id":"ch_3TkklEP8ho2HdONK1gjWLQzu","object":"charge",
   "captured":true,"amount":3900,"amount_captured":3900,"currency":"usd",
   "payment_intent":"pi_3TkklEP8ho2HdONK10bRmbVe",
   "payment_method":"pm_1TkklCP8ho2HdONKmgl3VlEf",
   "metadata":{"Order #":"000000004"}}}}
```

`invoiceOrder()` (`ChargeSucceeded.php:199-211`) computes `amountCaptured = captured ?
amount_captured : 0` **from the forged JSON** and, being `>= orderTotal`, invoices **offline**.

**Result (before → after).**

| | total_paid | total_due | total_invoiced | invoice |
|---|---|---|---|---|
| before | NULL | 39.00 | NULL | none |
| after | **39.00** | **0.00** | **39.00** | **created, state=PAID** |

**Stripe side after the forgery: PI still `requires_capture`, `amount_received=0`** — i.e. **no
funds were ever captured**, yet Magento treats the order as fully paid → free fulfillment.

**Note on doc-10's charge/PI precondition conflict.** Resolved: `ChargeSucceeded.php:89`
*does* dereference the Charge (`fromChargeId($object['id'])`) and `:94` reads `payment_method`,
so a **real charge + PI + PM triple** (trivially obtained from any genuine order the attacker
places) is the reliable payload — not a PI alone. Confirmed working above.

---

## C17 — Forged dispute → offline credit memo (refund-by-forgery)  ✅ CONFIRMED

**Target.** Order **#000000003** (real, paid, `processing`, $44.20, 1 invoice).

**Attack.** Two signed forged events; both read amount/currency **from forged JSON**, no Stripe
re-fetch (`ChargeDisputeClosed.php:87-115`):
1. `charge.dispute.created` (`status:"needs_response"`, `metadata["Order #"]:"000000003"`) → order → `stripe_disputed`.
2. `charge.dispute.closed` (`status:"lost"`, `amount:4420`, `currency:"usd"`) → **offline credit memo**.

**Result.** Order #3 `processing → stripe_disputed → closed`; `total_refunded` `0 → 44.20`; **new
credit memo (entity_id 2, $44.20) created**. Status history: *"A dispute dp_forged001 has been
opened…"* → *"The dispute was resolved with a refund of $44.20 via Stripe."* → *"We refunded
$44.20 offline."* **No real Stripe dispute exists.** This is the refund/credit-memo primitive the
(correctly-refuted) `charge.refunded` path does not provide.

---

## C2 — `?dev=1` unauthenticated replay / idempotency bypass  ✅ CONFIRMED

Same signed event id replayed:

| Request | Result |
|---|---|
| `POST /stripe/webhooks` (no `?dev`) | `HTTP 202 "Already processed in previous request."` |
| `POST /stripe/webhooks?dev=1` | `HTTP 200` — **re-processed** |

The `?dev` switch (`Helper/Webhooks.php:131-134`) sets `processMoreThanOnce=true` with **no auth**,
defeating the `event_id` dedup (`WebhookEvent.php:79`). Compounds C1/C17/C18 (e.g. replay a
forged credit memo / mark-paid N times).

---

## C18 — Forged `payment_intent.canceled` → cancel a pending order  ✅ CONFIRMED

**Target.** Order **#000000005** (authorize-mode, pending, `total_due == grand_total`).

**Attack.** Signed forged event, `data.object.id` = the order's PI (to pass the
`getTransactionId` gate), `status:"canceled"`, `amount_received:0`,
`metadata["Order #"]:"000000005"`. Handler `PaymentIntentCanceled.php:92-95` cancels when
`amount_received==0 && totalDue==grandTotal`.

**Result.** Order #5 `processing → canceled`. Order sabotage / targeted DoS (impact MEDIUM;
mechanism HIGH).

---

## C19 — Unauthenticated attacker cancels a victim's pending order  ✅ CONFIRMED (impact)

**Resolves the doc dispute in favour of the IDOR reading.** `Controller/Payment/Index.php`
(anonymous `ActionInterface`, no CSRF, no auth) reads `payment_intent` from the **request**
(`:106`), loads the payment-element row → **the order that owns that PI** (`:149-165`), and on
`redirect_status=failed` (`:170`) routes to `error()` → `cancelOrCloseOrder()` (`:83`). **The
order is derived solely from the attacker-supplied PI; there is no session/customer/quote
ownership check.**

**Live proof of the missing check.** A **cookieless** (no session) request with a *foreign*
order's PI:

```
GET /stripe/payment?payment_intent=pi_3TkklEP8ho2HdONK10bRmbVe&redirect_status=failed
→ HTTP 302  Location: /checkout/onepage/success/
```

The controller loaded and acted on order #4 with zero attacker context (the **missing ownership
check is reproduced**). Here `isPaid()` (`:90-102`) routed the *paid* order to `success`
(harmless); the identical code path calls `cancelOrCloseOrder()` only when `isPaid()` is false —
i.e. the PI is not "successfully authorized" (`requires_action` online / `requires_payment_method`
/ `requires_confirmation`).

**Cancel impact REPRODUCED.** The card flow persists the Magento order only after authentication,
so I used **Cash App Pay** (enabled in the Payment Element — a redirect/async method that persists
the order *before* payment resolves). Placing a Cash App order and abandoning the authorization
left victim order **#000000007** in `pending_payment` with PI `pi_3TklOq…` in **`requires_action`**
(online `cashapp_handle_redirect_or_display_qr_code`) → `isPaid()` false. Then, as an
**unauthenticated attacker with no cookies**, knowing only the victim's PI:

```
GET /stripe/payment?payment_intent=pi_3TklOq…&redirect_status=failed   → HTTP 302 → /checkout/cart/
```

Victim order #000000007 moved `pending_payment → canceled`. An attacker who learns a victim's
pending-order `pi_`/`seti_` cancels that order. Full steps:
[01-REPRODUCTION-STEPS.md](01-REPRODUCTION-STEPS.md#c19). **Remediation:** bind the loaded order to
the caller's session/quote before any state change.

**Remediation.** Bind the loaded order to the caller's session/quote before any state change.

---

## C8 — Radar review accept/reject reachable on GET  ✅ CONFIRMED (GET-reachable)

`Adminhtml/Order/AcceptReview.php` / `RejectReview.php` `extends Action` but do **not** implement
`HttpPostActionInterface` and read `getParam('order_id')` → **GET-reachable**.

**Live proof.** Authenticated GET, **no form_key**, bogus id:

```
GET /admin/stripe/order/acceptReview?order_id=999999  → HTTP 500
GET /admin/stripe/order/rejectReview?order_id=999999  → HTTP 500
```

The 500 originates inside the controller (`exception.log`: `OrderRepository->get('999999')` via
`Helper/Store.php:44`) — i.e. the GET **passed ACL and reached the state-change body**; with a
real review `order_id` it would approve/refund. Control: core `GET /admin/sales/order/view/order_id/4`
also returned `200` without a key, so **this instance does not enforce admin URL secret keys** →
AcceptReview/RejectReview are trivially CSRF-able via `<img src=…acceptReview?order_id=X>`. On a
hardened install the admin secret key is the only defense — exactly the doc's framing. Fix: require
`HttpPostActionInterface` + `CsrfAwareActionInterface`.

---

## C7 — Admin CSRF wipes tax classes  ❌ REFUTED (on this Magento version)

`Tax/Controller/Adminhtml/Tax/Classes.php` indeed lacks any per-controller form_key check
(implements `ActionInterface`, not `CsrfAwareActionInterface`). **However, Magento's
framework-level backend CSRF validator enforces the form key for *all* admin POSTs**, including
plain `ActionInterface` admin controllers.

**Live proof.** Authenticated `POST /admin/stripe_tax/tax/classes` with valid session but **no
form_key**:

```
→ HTTP 302 → /admin/.../dashboard
flash message on next page: "Invalid security or form key. Please refresh the page."
```

Behaviour is **identical to a core protected endpoint** (control: `POST
/admin/admin/system_config/save` with bogus form_key → same 302-to-dashboard rejection).
`saveData()`/`deleteAllTaxClasses()` are **never reached**. The doc-10 claim ("performs no
form_key validation… the only cross-site defense is the admin secret-key") is a **static-analysis
over-claim** — the framework backstops it. *Hardening still warranted* (don't rely on the
framework default; declare `CsrfAwareActionInterface` + `HttpPostActionInterface` explicitly), but
this is **not exploitable as a CSRF**.

---

## C20 — Cross-customer order-id leak via `deleteStripePaymentMethod`  ✅ CONFIRMED (impact)

Staged two customers: **B** (victim, `cus_UkFxsggF0rCLfr`) and **A** (attacker,
`cus_UkG8bNXpPbLKLq`, with its own Stripe id). B owns `pm_…` and has a `processing` order whose
payment blob carries that PM (the saved-card-reuse shape). Attacker A, authenticated over GraphQL,
calls `deleteStripePaymentMethod(input:{payment_method:"pm_B"})` and receives:

> *"Sorry, it is not possible to delete this payment method because order #000000008 which was
> placed using it is still being processed."*

A — a different customer — learns **B's order increment id + state**. Thrown at
`StripeCustomer.php:375` from `getCustomerOrdersWithoutTransaction` (`:411-424`: filters
`created_at` + `status` + `additional_information LIKE '%pm%'` with **no `customer_id` filter**),
*before* the ownership check at `:404`. Control: same call with no token → "The customer is not
logged in." Full steps + transparency note (victim order's blob `token` was set to the documented
saved-card shape; the delete-side query ran unmodified) in
[01-REPRODUCTION-STEPS.md](01-REPRODUCTION-STEPS.md). **Remediation:** add a `customer_id` filter to
`getCustomerOrdersWithoutTransaction` and run the ownership check (`:404`) first.

## C5 — Tax-destination underpayment on digital goods  ✅ CONFIRMED (impact)

Staged Stripe Tax (head office + US/CA registration on the test account), enabled the module, and
added a virtual SKU (`VIRTUAL-POC`, $100, Taxable Goods). On **one** GraphQL guest cart, changing
**only** the asserted billing destination:

| Asserted destination | applied_taxes | grand_total |
|---|---|---|
| San Francisco, **CA** (registered) | California + SF + BART + 3 more = **$8.63** | 108.63 |
| Portland, **OR** (0% sales tax) | **none ($0)** | 100.00 |
| Dubai, **AE** (foreign, unregistered) | **none ($0)** | 100.00 |

The tax is derived entirely from the **client-typed** address (`Tax/Helper/CustomerDetails.php:80-102`).
For a virtual good there is no shipment to contradict it, and the module performs **no card-country
/ IP cross-check** (`Request/CustomerDetails.php:27-41` only falls back to IP when no address
resolves). A buyer physically in CA declares Oregon and evades the $8.63 with no friction. Full
steps: [01-REPRODUCTION-STEPS.md](01-REPRODUCTION-STEPS.md). **Remediation:** for digital/virtual
goods, corroborate place-of-supply against card country / IP rather than trusting the typed
address.

---

## Remediation priority

1. **Encrypt `stripe_webhooks.secret` at rest (C4).** Single highest-leverage fix — it is the key
   to the entire forged-webhook family on a default (origin-check ON) install.
2. **Re-fetch authoritative amounts from Stripe in webhook handlers (C1, C17, C18).** Do not trust
   `captured`/`amount_captured`/dispute `amount`/`status` from the event body; confirm against
   `paymentIntents`/`disputes` retrieve, as `charge.refunded` already does.
3. **Remove the unauthenticated `?dev` replay switch in production (C2).**
4. **Add session/quote ownership binding to `Controller/Payment/Index` (C19).** Proven:
   unauthenticated cancel of a victim's pending order.
5. **Scope `getCustomerOrdersWithoutTransaction` to the caller's customer + run the ownership
   check first (C20).** Proven: cross-customer order-id disclosure.
6. **Make admin state-changers POST-only + CsrfAware (C8, and C7 as hardening).**
7. **Corroborate digital-goods place-of-supply against card country / IP (C5).** Proven:
   $8.63 → $0 tax by declaring a 0%-tax destination on a virtual cart.

## POC artifacts left on the instance (test data)

- Order **#3**: forced to `closed` with a forged $44.20 credit memo (C17).
- Order **#4**: marked fully paid with no real capture (C1).
- Order **#5**: force-canceled (C18).
- Order **#000000007**: force-canceled by an unauthenticated attacker (C19).
- Customers **B** (`victimb@example.com`) / **A** (`attackera@example.com`) + orders #8/#9 and a
  test PM attached to B; B's order #8 payment blob `token` set to the saved-card shape (C20).
- **Stripe Tax enabled** (module config `tax/stripe_tax/*`), virtual SKU `VIRTUAL-POC` created, and
  the **test Stripe account** given a head-office address + US/CA tax registration (C5). These are
  left in place; revert if the environment should return to its prior state.
- `payment_action` restored to `authorize_capture`. No tax classes were deleted (C7 rejected).
- Repro scripts + payloads in [`repro/`](repro/).
