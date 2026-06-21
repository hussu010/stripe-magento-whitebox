# Stripe Integration — White-Box Security Analysis (Master Overview)

> **Purpose of this document set.** This is an authorized white-box review of the
> Magento 2 *StripeIntegration* extension (Patchstack engagement). These documents
> describe **how the code works in factual detail** and **flag every security-relevant
> trust assumption and missing check**. They are written to be consumed by a downstream
> AI agent that proposes concrete attack scenarios. This overview is the entry point:
> read it first, then dive into the domain documents it references.
>
> Severity/priority labels below are **candidate** assessments to guide scenario design.
> They are starting hypotheses, not confirmed exploits — each must be validated against a
> live instance and the exact file:line evidence cited in the domain docs.

---

## 1. System under test

| Item | Value |
|---|---|
| Platform | Magento 2 (Adobe Commerce / Open Source) PHP extension |
| Modules | `StripeIntegration_Payments` v**4.6.1**, `StripeIntegration_Tax` v**1.2.3** |
| Language | PHP (Magento module conventions: DI, plugins, observers, GraphQL, REST WebAPI) |
| External dependency | Stripe API (pinned version `2026-05-27.dahlia`, `stripe-php` ≥ 20.1.0) |
| Size | ~58k LOC PHP (excl. tests), ~970 PHP files |
| Source root | `StripeIntegration/Payments/`, `StripeIntegration/Tax/` |
| Stripe partner id (public) | `pp_partner_Fs67gT2M6v3mH7` (not a secret) |

The extension implements the full Stripe payment lifecycle: PaymentIntents/SetupIntents,
the Payment Element & Express Checkout Element (ECE/wallets), Stripe Checkout (hosted),
saved payment methods, subscriptions/recurring billing, bank transfers, multishipping,
Stripe Radar manual review, webhooks, and (separate module) Stripe Tax.

---

## 2. How to use this document set

| Doc | Domain | Lead concern |
|---|---|---|
| **00** (this) | Overview, attack surface, trust model, weakness register | Navigation + prioritization |
| [01](01-rest-api-service-layer.md) | REST WebAPI service layer (`Api/Service.php`) | Anonymous endpoints, amount/discount manipulation, info leak |
| [02](02-graphql-resolvers.md) | GraphQL resolvers | Auth/ownership on PM & subscription mutations, unvalidated JSON |
| [03](03-webhooks.md) | **Webhook ingestion** | **Signature verification fails open; forged events** |
| [04](04-payment-processing-gateway.md) | PaymentIntent/SetupIntent, gateway capture/refund | Amount/currency integrity, PI binding, token trust |
| [05](05-subscriptions.md) | Subscriptions & recurring | CSRF on ChangePaymentMethod, reactivation re-pricing |
| [06](06-customers-saved-payment-methods.md) | Customer↔Stripe mapping, saved cards | Customer resolution trust, card-claiming, IDOR posture |
| [07](07-secrets-config-crypto-logging.md) | Secrets, config, Stripe client, logging | **Webhook secret stored plaintext**, key exposure paths |
| [08](08-admin-cart-coupon-multishipping.md) | Admin controllers, multishipping, coupons, zero-total | Admin GET state-change, zero-total bypass, multishipping validation gap |
| [09](09-tax-module.md) | Stripe Tax module | Tax-location underpayment, admin CSRF, ledger TOCTOU |
| [10](10-ATTACK-SCENARIO-HYPOTHESES.md) | **Multi-step attack chains** | **Composes W1–W23 into 15 end-to-end chains (C1–C15) with preconditions + validation playbooks** |

Each domain doc contains a summary table and per-component detail with exact `file:line`
references. Where a thread crosses domains, the docs cross-reference each other.

---

## 3. Attack-surface inventory (entry points)

### 3.1 REST WebAPI — ALL declared `<resource ref="anonymous"/>` (`etc/webapi.xml`)

No token, no ACL. "Identity" is only the PHP **session cookie**. REST routes receive **no
CSRF token validation**. See doc 01 for per-endpoint analysis.

| Route | Method | Notes |
|---|---|---|
| `/V1/stripe/payments/place_order` | POST | Submits the session quote → order |
| `/V1/stripe/payments/place_multishipping_order` | POST | **Skips module OrderValidator** (doc 04/08) |
| `/V1/stripe/payments/finalize_multishipping_order` | POST | Client `error` string → order comments + customer email |
| `/V1/stripe/payments/addtocart` | POST | Seeds session quote (JSON `params`) |
| `/V1/stripe/payments/update_cart` | POST | JSON `data` |
| `/V1/stripe/payments/restore_quote` | POST | State side-effect |
| `/V1/stripe/payments/add_payment_method` | POST | `isLoggedIn()` gate; client `pm_`/`ctoken_` |
| `/V1/stripe/payments/delete_payment_method` | POST | Ownership check; fingerprint bulk-delete (self-scope) |
| `/V1/stripe/payments/list_payment_methods` | GET | `isLoggedIn()` gate |
| `/V1/stripe/payments/change_subscription_payment_method` | POST | Sub ownership checked; **PM ownership NOT checked** |
| `/V1/stripe/payments/get_checkout_payment_methods` | POST | Applies client `couponCode` |
| `/V1/stripe/payments/get_future_subscriptions` | POST | JSON billing/shipping/method |
| `/V1/stripe/payments/ece_shipping_address_changed` | POST | ECE |
| `/V1/stripe/payments/ece_shipping_rate_changed` | POST | ECE |
| `/V1/stripe/payments/ece_params` | POST | ECE |
| `/V1/stripe/payments/get_stripe_configuration` | GET/POST | Publishable key only (verified, doc 07) |
| `/V1/stripe/payments/get_stripe_ece_configuration` | GET | Verify guest branch (doc 01) |
| `/V1/stripe/payments/get_checkout_session_id` | GET | |
| `/V1/stripe/payments/get_checkout_session_url` | GET | Returns redirect URL |
| `/V1/stripe/payments/get_requires_action` | GET | Returns PI `client_secret` + state side-effect |
| `/V1/stripe/payments/get_upcoming_invoice` | GET | |
| `/V1/stripe/payments/get_installment_plans` | POST | |

### 3.2 GraphQL (`etc/schema.graphqls`) — see doc 02

Mutations/queries mirror the REST surface. Resolvers are thin pass-throughs to
`Api/Service.php`; **none reads `$context`** — all auth/ownership is enforced downstream.
Sensitive mutations gated by `StripeCustomer::isLoggedIn()`:
`addStripePaymentMethod`, `listStripePaymentMethods`, `deleteStripePaymentMethod`,
`changeSubscriptionPaymentMethod`. The rest run anonymously (quote/session-scoped).

### 3.3 Frontend HTTP controllers (`frontName: stripe` / `cryozonic-stripe`)

| Controller | CSRF | Ownership | Notes (doc 05) |
|---|---|---|---|
| `Controller/Webhooks/Index` | **Exempt** (`validateForCsrf` → true) | n/a | Anonymous webhook sink — doc 03 |
| `Controller/Payment/Index`, `Cancel` | — | session quote | Checkout return/cancel |
| `Controller/Subscriptions/Change` | CsrfAware ✓ | `ownsSubscriptionId` ✓ | |
| `Controller/Subscriptions/Cancel` | CsrfAware ✓ | ✓ | |
| `Controller/Subscriptions/Reactivate` | CsrfAware ✓ | ✓ | Stale-price reuse |
| `Controller/Subscriptions/ChangeShipping` | CsrfAware ✓ | ✓ | |
| `Controller/Subscriptions/ChangePaymentMethod` | **NONE** (bare ActionInterface) | ✓ | **CSRF candidate** |
| `Controller/Customer/Subscriptions` (viewOrder) | — | **no local check** | Order-id enumeration → relies on core gate |
| `Controller/Customer/PaymentMethods` | — | session | |

### 3.4 Admin controllers (`frontName: stripe`, admin router) — doc 08

| Controller | ACL | CSRF | Notes |
|---|---|---|---|
| `Adminhtml/Order/AcceptReview` | `StripeIntegration_Payments::accept_reject_manual_review` ✓ | form_key ✓ | **state-change on GET** |
| `Adminhtml/Order/RejectReview` | same ✓ | form_key ✓ | **state-change on GET** |

### 3.5 Tax module — doc 09

| Entry | ACL | CSRF | Notes |
|---|---|---|---|
| `Controller/Adminhtml/Tax/Classes` | (verify) | **NONE** (bare ActionInterface) | Destructive POST (delete tax classes) — **CSRF candidate** |
| CLI `stripe:tax:revert-item` | CLI/local | n/a | No arg sign-validation, no idempotency lock |

### 3.6 CLI commands (`Commands/`)

Webhook event reprocessing (`process-event*`), subscription/order migration, cron jobs.
The `process-event*` commands re-dispatch webhook events **bypassing signature
verification** but re-fetch the event from Stripe by id (doc 03). Local/CLI privilege.

### 3.7 Cron jobs

`CaptureAuthorizations`, `RetryFailedWebhookEvents`, `WebhooksConfigure`, `WebhooksPing`,
`CleanupDBTables`. The retry cron re-dispatches stored events with `$stdEvent` set,
bypassing the signature branch (doc 03).

---

## 4. Trust-boundary & data-flow model

```
                  ┌─────────────────────────── UNTRUSTED ───────────────────────────┐
  Browser / API   │  REST (anonymous) · GraphQL · frontend controllers · webhook POST │
  client / attacker└───────────────┬───────────────────────────┬─────────────────────┘
                                    │ session cookie             │ Stripe-Signature hdr
                                    ▼                            ▼
                       ┌────────────────────────┐    ┌──────────────────────────┐
                       │ Api/Service.php +       │    │ Controller/Webhooks/Index │
                       │ GraphQL resolvers       │    │  → Helper/Webhooks        │
                       │  identity = session     │    │  SIG CHECK = conditional  │ ◀── KEY RISK (doc 03)
                       └───────────┬─────────────┘    └────────────┬─────────────┘
                                   │                               │ event[metadata][Order #]
              server-recomputed    ▼                               ▼  (trusted join key)
              totals (collectTotals)  ┌──────────────────────────────────────────┐
                                   │  │  Magento order / invoice / subscription   │
                                   ▼  │  state machine, saved-card mapping table  │
                       ┌────────────────────────┐  └───────────────────────────────┘
                       │ Stripe API (StripeClient)│
                       │  amount/currency = server│  ◀── secret key (encrypted at rest)
                       └──────────────────────────┘      webhook secret (PLAINTEXT in DB, doc 07)
```

**Core trust facts (validated in domain docs):**

- **Identity** for all anonymous REST/GraphQL endpoints = the PHP session. No endpoint
  accepts a client-supplied customer/quote/order id to act on, so classic horizontal IDOR
  is largely designed out (docs 01, 06). The Stripe customer id is always derived
  server-side (logged-in: Magento customer id; guest: server session id column).
- **Money amounts** charged to Stripe are server-recomputed from the order/quote grand
  total; the client never supplies amount/currency to the PaymentIntent (doc 04). The
  manipulation surface is therefore the **inputs to** total calculation (cart contents,
  coupon, address-driven shipping/tax), not the final amount field.
- **The webhook is the soft underbelly.** Order state transitions (mark paid, refund,
  recurring orders) are driven by Stripe events whose authenticity depends on a signature
  check that **fails open** under several conditions, and whose order-targeting join key is
  attacker-influenceable metadata. This is where amount/identity trust can be subverted
  end-to-end (doc 03).
- **Tax location** is the client-entered address with no cross-check against IP/card
  country, and tax fails open to zero on exceptions (doc 09).

---

## 5. Consolidated candidate-weakness register

Cross-referenced to the domain doc holding the evidence. Priorities are hypotheses for the
scenario agent, ordered roughly by impact × reachability.

### P1 — High impact, network-reachable

| # | Candidate weakness | Where | Doc |
|---|---|---|---|
| W1 | **Webhook signature verification fails open** when signing secrets are empty (origin-check off, pre-auto-config, dev mode, post-CLI-disable). Anonymous + CSRF-exempt `/stripe/webhooks` then processes **forged event JSON** → mark orders paid, create orders, refunds. | `Helper/Webhooks.php:322-353,340`; `Controller/Webhooks/Index.php:39-42`; `Model/Config.php:490-494` | 03 |
| W2 | **Forged-event order targeting**: order located from `object[metadata][Order #]` trusted verbatim; `ChargeSucceeded::invoiceOrder()` marks paid when JSON `amount_captured >= orderTotal`; `MissingOrderHandler` can auto-create an order from a `charge.succeeded` event. (Chains with W1.) | `Helper/Webhooks.php:369-370`; `ChargeSucceeded.php:199-218`; `MissingOrderHandler.php:111,203` | 03 |
| W3 | **Webhook signing secret stored in plaintext** in `stripe_webhooks.secret`. DB-read access (SQLi elsewhere, backup leak, replica) → forge valid-signature webhooks even when sig-check is on. | `db_schema.xml:42`; `Model/Stripe/WebhookEndpoint.php:88` | 07, 03 |
| W4 | **Webhook idempotency defeatable**: dedup keyed on attacker-controlled `event[id]`; public `?dev` query param bypasses dedup → replay duplicate state changes (double-refund / double-paid). | `Helper/Webhooks.php:131-134`; `db_schema.xml:65-67` | 03 |

### P2 — Medium-high, needs conditions or limited blast radius

| # | Candidate weakness | Where | Doc |
|---|---|---|---|
| W5 | **CSRF on `Subscriptions/ChangePaymentMethod`** (bare ActionInterface, no form_key) while it mutates `default_payment_method`. | `Controller/Subscriptions/ChangePaymentMethod.php` | 05 |
| W6 | **CSRF on Tax `Adminhtml/Tax/Classes`** (bare ActionInterface) performing destructive writes (delete product tax classes) against an authenticated admin. | `Controller/Adminhtml/Tax/Classes.php` | 09 |
| W7 | **Tax underpayment via destination choice / fail-open**: tax location = client shipping address, no IP/card cross-check; any Stripe/IP exception fails open to **zero tax**. IP fallback also misses IPv6/CGNAT/169.254 in the "local IP" regex. | `Helper/CustomerDetails.php:39-42`; `Model/StripeTax/Request.php:268-271` | 09 |
| W8 | **`change_subscription_payment_method` / `changeSubscriptionPaymentMethod` do not verify the supplied `payment_method` belongs to the caller** before `subscriptions.update(default_payment_method)`. Relies entirely on Stripe to reject a foreign PM. | `Api/Service.php:1333-1337` | 01, 02 |
| W9 | **Card-claiming via unattached tokens**: `add_payment_method` passes client `pm_`/`ctoken_` into a SetupIntent without verifying the token was minted for this session; bound only on `customer=getStripeId()`. Probe whether a leaked/foreign unattached token can be attached. | `Model/SetupIntent.php:127`; `Api/Service.php` add path | 02, 06 |
| W10 | **Admin Radar review accept/reject + refund/cancel happen on GET** (no HttpPostActionInterface) — exploitable via admin-context XSS or leaked secret-key URL. | `Adminhtml/Order/AcceptReview.php:52`, `RejectReview.php:54` | 08 |
| W11 | **Multishipping anonymous order placement skips the module OrderValidator** (weaker double-spend/PI-binding defenses than normal checkout); `finalize_multishipping_order($error)` injects an attacker string into comments/emails. | `Model/Multishipping/*`; `Api/Service.php:1113` | 04, 08 |
| W12 | **Zero-total order bypass** (`Plugin/Validations/ZeroTotalCheck`) lets $0-today orders through for trial/100%-discount/fully-credit-covered subscriptions — broad surface for coupon/credit abuse to obtain fulfillment without payment today. | `Plugin/Validations/ZeroTotalCheck.php:34` | 08 |
| W13 | **Subscription reactivation re-uses the old stored Stripe Price** — cancel→reactivate to lock in pre-increase pricing. | `Model/SubscriptionReactivation.php` | 05 |
| W14 | **Tax `revert-item` CLI**: no sign/numeric validation on `--quantity`/`--shipping-amount` (negative qty corrupts ledger), no idempotency lock → concurrent runs can double-refund tax (TOCTOU). | `Commands/RevertItem.php` | 09 |

### P3 — Lower / info-leak / defense-in-depth

| # | Candidate weakness | Where | Doc |
|---|---|---|---|
| W15 | **Unauthenticated order-existence oracle**: webhook error responses + REST/GraphQL catch-blocks echo internal messages (order ids, PM state, Stripe errors). | `Helper/Webhooks.php:270-297`; resolver catch-blocks | 03, 02 |
| W16 | **`client_secret` returned by anonymous GETs** (`get_requires_action`, `ecePlaceOrder`, multishipping, `getCheckoutSessionUrl`) — scope/abuse to assess. | `Api/Service.php:1039`, etc. | 01, 02 |
| W17 | **Unvalidated client JSON** (`json_decode(...,true)`, no shape/error handling) in `ecePlaceOrder.result`, `addToCart.params`, `updateCart.data`, address/method blobs. No `unserialize()` present (no PHP object injection). | resolvers / `Api/Service.php` | 01, 02 |
| W18 | **No redaction in `Helper/Logger`**: any array/object passed to `log()` is serialized verbatim to `var/log`; a key-bearing array would leak. Tax log writes PII via full stack traces. | `Helper/Logger.php`; `Tax/.../TaxLogger` | 07, 09 |
| W19 | **`decrypt()` content-sniff** silently accepts plaintext secret keys written outside the admin form (encryption-at-rest not enforced); `getAllAPIKeys()` pk/sk copy-paste bug. | `Model/Config.php:460,778`; `Tax/Helper/Config.php:90-105` | 07, 09 |
| W20 | **`getByCustomerId`/`getBySessionId` adopt a NULL-pk legacy row** into the querying store → cross-store/account customer confusion. | `Model/Customer/Collection.php:22,45` | 06 |
| W21 | **No rate limiting** on Stripe-object-creating anonymous endpoints (PI/SetupIntent/customer creation) — resource/cost abuse, card testing surface. | `Api/Service.php` (multiple) | 01 |
| W22 | **`delete_payment_method` over-deletion within own account**: fingerprint-less PMs of the same type detached regardless of supplied fingerprint; legacy `src_`/`card_` branch skips `verifyCanDeletePaymentMethod`. | `Model/StripeCustomer.php:448-470` | 02, 06 |
| W23 | **`re-init from customer/store id` key-selection paths** take externally-influenced identifiers — trace callers for key-confusion / cross-store key use. | `Model/Config.php:295-371` | 07 |

---

## 6. What is NOT a weakness (negative results — to save the scenario agent time)

- **Final charge amount/currency cannot be set by the client.** PaymentIntent amount =
  `$order->getGrandTotal()`, currency = `$order->getOrderCurrencyCode()`; conversion is a
  fixed per-currency multiplier (doc 04). Stale cheap succeeded PIs are rejected by
  `PaymentIntent::isInvalid()` against the current order total.
- **No horizontal IDOR on saved cards / subscriptions via id parameters.** Subscription
  controllers and the change/cancel flows enforce `ownsSubscriptionId()`; delete enforces
  `paymentMethod.customer == getStripeId()`; listing takes no caller id (docs 02, 05, 06).
- **Capture cannot exceed authorized amount; refund cannot exceed live refundable balance**
  (bounded by live Stripe state) — except the Billing-invoice refund path relies on Stripe
  to reject over-refund (doc 04).
- **Secret key never reaches the frontend** — `ModuleConfiguration`/`InitParams` emit only
  the publishable key (doc 07).
- **No PAN/CVC stored or logged**; no `unserialize()` of client data (no PHP object
  injection) in the reviewed layers (docs 06, 01).
- **Initial/setup fees clamp negatives to 0** and are sourced from product/admin
  attributes, not the request (doc 08).

---

## 7. Suggested attack-scenario themes for the downstream agent

1. **Forge / replay webhooks** to obtain free fulfillment or trigger refunds (W1–W4, W15) —
   the highest-value chain; map the exact preconditions for the fail-open window.
2. **Manipulate the inputs to total calculation** (coupons, store credit/gift cards,
   future-dated subscriptions, zero-total bypass) to get goods at/near $0 today (W12, W13).
3. **Cross-user payment-method / subscription manipulation** relying on missing PM-ownership
   checks and token-claiming (W8, W9, W22).
4. **CSRF** against admin (tax classes, Radar review on GET) and customer
   (subscription payment-method change) (W5, W6, W10).
5. **Tax evasion** via destination selection / fail-open / IP fallback gaps (W7, W14).
6. **Multishipping weaker path** for double-spend / validation bypass and email/comment
   injection (W11).
7. **Information disclosure** oracles and `client_secret` exposure (W15, W16, W18).

---

> **Scenario chains:** the weaknesses above are composed into concrete multi-step attack chains
> (C1–C15) in [doc 10](10-ATTACK-SCENARIO-HYPOTHESES.md), each with attacker profile, preconditions,
> a numbered kill chain, existing guards that may block it, and a validation playbook. The themes in
> §7 map to those chains (e.g. theme 1 → C1–C4, theme 2 → C5/C8, theme 5 → C11).

*Generated from a full read of both modules. Each claim is backed by file:line evidence in
the referenced domain document. Validate against a live instance before reporting.*
