# 06 — Customer Identity Mapping & Saved Payment Methods

Module: `StripeIntegration_Payments` (Magento 2 Stripe Payments)
Domain: link between a Magento customer and a Stripe Customer; CRUD on stored payment methods.
Scope of this doc: customer resolution, ownership checks / IDOR posture, guest→registered transition, fingerprint dedup, PII flows, customer.* webhook trust.

> All paths are absolute under `/Users/himal/Desktop/work/personal/white-box/StripeIntegration/Payments`.
> AUTHORIZED white-box reference. Documents how things work + flags trust assumptions and missing checks. No code modified.

---

## Summary table

| # | Area | Mechanism (entry → resolution) | Trust anchor | Robustness / Notable gaps |
|---|------|-------------------------------|--------------|---------------------------|
| 1 | Customer resolution (logged-in) | `Helper/Generic.php:617 getCustomerModel()` → `customerCollection->getByCustomerId($magentoCustomerId, $pk)` (`Collection.php:22`) | Magento **session** `customer_id` (server-side) | Stripe id is derived server-side from the authenticated Magento customer id. **Not** taken from the client. Strong. |
| 1g | Customer resolution (guest) | `getCustomerModel()` else-branch → `sessionManager->getStripeCustomerId()` then `getBySessionId($sessionId, $pk)` (`Collection.php:45`) | PHP **session** id / session-stored stripe id | Anchored to the server session, not a client-supplied value. The DB column `session_id` is the only forgeable-looking key, but it is read from `sessionManager`, never from request input. |
| 2 | Ownership — saved cards | `Api/Service.php` `delete_payment_method` / `list_payment_methods` / `add_payment_method` operate on `$this->stripeCustomer` = the **session-resolved** model (`Service.php:169`). Delete additionally enforces `paymentMethod->customer == getStripeId()` deep in `verifyCanDeletePaymentMethod` (`StripeCustomer.php:404`). | Session-resolved Stripe customer id | No per-request ownership check on `list_payment_methods` is *needed* because it lists by `getStripeId()` only. Delete has a final binding check. **Attach** binds to `getStripeId()`. See IDOR analysis below — posture is sound, with one soft spot (delete error-handling ordering). |
| 2s | Ownership — subscriptions | `ownsSubscriptionId()` (`StripeCustomer.php:708`) → fetch subscription from Stripe, compare `subscription->customer == getStripeId()` | Session-resolved Stripe customer id | Correct ownership gate; used by all `Controller/Subscriptions/*` and `Service.php:1333`. |
| 3 | Guest → registered | `Observer/CustomerRegistration.php` reassigns the guest's `stripe_customers` row to the new Magento customer id, keyed off the **last order's** `payment.additional_information[customer_stripe_id]` | Order ownership (`sales_order.customer_id == new customer id`) | Reassignment is gated by an order that already belongs to the registering customer. Low abuse surface; see detail. |
| 4 | Fingerprint dedup | `Helper/Generic.php:909 deduplicatePaymentMethod()` + `StripeCustomer.php:434 deletePaymentMethod()` foreach loop | Single `customer` id (the same customer) | Scoped to **one** Stripe customer (`paymentMethods->all(['customer'=>$customerId])`). Never crosses customers. Card type only. Blast radius = caller's own cards. |
| 5 | PII to Stripe / local | name, email, billing+shipping address, `preferred_locales`, `magento_customer_id` metadata → Stripe Customer; locally only `customer_email` + card brand/last4/wallet JSON (`stripe_payment_methods`) | n/a | No PAN/CVC stored or logged. Some error logging includes Stripe customer ids & a cross-owner PM mismatch line (`StripeCustomer.php:644`). |
| 6 | customer.* webhooks | **No** `customer.updated` / `customer.deleted` / `customer.source.*` handler exists. Only `payment_method.attached` (`Model/Stripe/Event/PaymentMethodAttached.php`) and `customer.subscription.*`. | Webhook signature (handled upstream in webhooks domain) | Inbound `payment_method.attached` triggers fingerprint dedup using the event's own `customer`/`fingerprint` fields — trusts inbound data but scope is the event's own customer. See detail. |

---

## 1. Customer resolution — how the Stripe customer id is derived

Central resolver: **`Helper/Generic.php:617 getCustomerModel()`**. Everything in this domain (`Api/Service.php:169` assigns `$this->stripeCustomer = $paymentsHelper->getCustomerModel()`) flows through it.

Logic:
1. If a `currentCustomer` is already cached on the helper, return it.
2. Create a blank `StripeCustomer` model; if it already has a stripe id (rare), return.
3. Require a configured publishable key (`getPublishableKey()`, `Generic.php:674` — read from store config, not client).
4. **`$customerId = $this->getCustomerId()`** — this is the Magento customer id. Resolution of `getCustomerId()` ultimately comes from `customerSession` / a server-side `magentoCustomerId` (`Generic.php:245-251`), **never from request params**.
5. Branch:
   - **Logged-in (`$customerId > 0`)**: `Collection.php:22 getByCustomerId($customerId, $pk)`:
     ```php
     ->addFieldToFilter('customer_id', ['eq' => $customerId])
     ->addFieldToFilter(['pk','pk'], [$pk, ["null"=>true]])
     ->setOrder('pk','DESC');
     ```
     The Stripe customer id is whatever `stripe_id` is stored in the `stripe_customers` row matching the **authenticated** Magento `customer_id` (+ matching/`NULL` publishable key). Gated by `existsInStripe()` (re-validates against Stripe API, 10-min cache, `StripeCustomer.php:127`).
   - **Guest (no Magento customer id)**: first try `sessionManager->getStripeCustomerId()` (a value placed into the **server session** during `createNewStripeCustomer` `StripeCustomer.php:250` / `fromStripeId` `:666`), then `Collection.php:84 getByStripeCustomerIdAndPk(...)`. If session has no stripe id, fall back to `Collection.php:45 getBySessionId($sessionId, $pk)` where `$sessionId = sessionManager->getSessionId()` (the server-side PHP session id).
6. If nothing matched, a fresh empty model is returned (no stripe id → all saved-card APIs short-circuit to empty/`isLoggedIn`-fail).

**Creation path** — `StripeCustomer.php:145 createStripeCustomer()` → `getParams()` (`:155`) → `createNewStripeCustomer()` (`:218`):
- `getParams()` derives name/email/`magento_customer_id` from (in priority) the logged-in Magento customer, else the order billing address, else the quote billing address. All server-side.
- `createNewStripeCustomer()` either updates an existing stripe id (`customers->update`) or creates a new one (`customers->create`), then persists `stripe_id`, `customer_id`, `customer_email`, `pk`, `session_id` and stores the new id into the session (`sessionManager->setStripeCustomerId`, `:250`).

### Trust-model conclusion (resolution)
The Stripe customer id is **always** derived server-side from either (a) the authenticated Magento customer id, or (b) the server PHP session (session-stored stripe id, else `session_id` column). **No path takes the Stripe customer id from a request parameter, cookie body, or other client-forgeable field.** The only "guessable" key is the `session_id` column, but it is matched against the live server session id, which an attacker cannot set to a victim's value without already hijacking the session. This is the strongest property in the domain.

Trust assumptions to flag for the attack-scenario agent:
- **`getByCustomerId` ignores `store_id`/account scoping** beyond `pk`. The `pk` (publishable key) is the only multi-account discriminator and the filter accepts a `NULL` `pk` row as a match (`['null'=>true]`). A legacy row with `NULL pk` is adopted into the first store that queries it and stamped with that store's pk (`Collection.php:39-40`). Cross-store/account confusion is theoretically possible if two stores share Magento customer ids but different Stripe accounts and legacy `NULL`-pk rows exist.
- `fromStripeId()` (`StripeCustomer.php:657`) and `fromStripeCustomerId()` (`:78`) load a model by an externally-influenceable `stripe_id` and will **sync/create** if absent — but these are called from webhook/order processing, not from session-bound customer-account flows.

---

## 2. Ownership checks & IDOR posture on saved cards

### Entry points (all in `Api/Service.php`, web API exposed to the frontend)
- `add_payment_method($paymentMethodId, $subscriptionId=null)` — `:1198`
- `delete_payment_method($paymentMethodId, $fingerprint=null)` — `:1253`
- `list_payment_methods()` — `:1287`
- `change_subscription_payment_method($subscriptionId, $paymentMethodId)` — `:1317`

Every one begins with `if (!$this->stripeCustomer->isLoggedIn()) throw`. `isLoggedIn()` = `customerSession->isLoggedIn()` (`StripeCustomer.php:652`). So all four are **guest-blocked**. (Note: `Api/Service.php`'s exposure is via `etc/webapi.xml` in another domain; the controllers `Controller/Customer/PaymentMethods.php` and `Subscriptions.php` only render pages + also gate on `isLoggedIn`.)

### list_payment_methods — `Service.php:1287`
Returns `getSavedPaymentMethods(null, true, false)` (`StripeCustomer.php:475`). It lists **only** `customers->allPaymentMethods($this->getStripeId())` — i.e. the session-resolved customer's own cards. There is no caller-supplied id, so **no IDOR**: you can only enumerate your own stored cards. (The `false` third arg bypasses the "Save cards enabled" config gate, so cards are listed even if saving is admin-disabled — a functional note, not an IDOR.)

### add_payment_method — `Service.php:1198`
- Creates a SetupIntent via `Helper/SetupIntent.php:118 getSavePaymentMethodParams()`, which **forces** `"customer" => $this->customer->getStripeId()` (`SetupIntent.php:127`) — the session-resolved Stripe customer. The client supplies only `paymentMethodId`/`ctoken_`.
- **What ties the card to the right customer at attach time:** the SetupIntent is created server-side with the session customer's id and `confirm=true`; Stripe attaches the resulting payment method to *that* customer. A client cannot redirect the attach to another customer because the customer id is never read from the request.
- **Soft spot:** the client-supplied `$paymentMethodId` is passed straight into `setupIntents->create([... 'payment_method'=>$token])`. If an attacker submits a **`pm_` id that already belongs to another Stripe customer**, Stripe will reject re-attaching an already-attached PM (a PM bound to customer A cannot be attached to customer B). So this is defended by Stripe, not by the module. Worth the downstream agent probing: unattached `pm_`/`ctoken_` ids harvested from another session (e.g. via leaked client secrets) being confirmed onto the attacker's own customer — that would let an attacker *claim* a victim's freshly-tokenized card into their own account. The module performs **no check that the submitted token was generated for this session/customer**.

### delete_payment_method — `Service.php:1253` → `StripeCustomer.php:434 deletePaymentMethod()`
- Gated by `isLoggedIn()` + `getStripeId()`.
- For `pm_` tokens: calls `detachPaymentMethod()` (`:427`) → **`verifyCanDeletePaymentMethod()`** (`:335`).
- `verifyCanDeletePaymentMethod()` checks for in-flight orders/subscriptions and, **at the very end** (`:404`):
  ```php
  if (!$this->getStripeId() || !$paymentMethod->customer || $paymentMethod->customer != $this->getStripeId())
      throw new InvalidPaymentMethod(...);
  ```
  This is the real ownership gate for delete. **Ordering flag:** this binding check runs *last*, after the function has already queried PaymentIntents/subscriptions (those Stripe queries are scoped to `$customerId = $this->getStripeId()`) AND a local order lookup. **Correction (order-id oracle):** the local `getCustomerOrdersWithoutTransaction()` lookup (`:413`) filters only on created_at / status / payment `additional_information` and has **no `customer_id` filter**. So a caller-supplied foreign `pm_` id that happens to appear in another order's payment `additional_information` can trigger a `PaymentMethodInUse` exception whose message contains **that other order's increment id** (`:375`), thrown *before* the final ownership rejection. That makes the rejection path a potential **order-id disclosure / existence oracle**, not the clean "no disclosure" originally stated. Also note the function calls `paymentMethods->retrieve($paymentMethodId)` (via `fromPaymentMethodId`, `:338`) on the foreign id before confirming ownership.
- **`deleteSource` branch (`:469`)**: for legacy `src_`/`card_` ids, it calls `customers->deleteSource($this->getStripeId(), $paymentMethodId)` with **no ownership pre-check** — but it scopes to the caller's own `getStripeId()`, so Stripe will 404 a source that isn't on that customer. Safe by scoping.
- **Cascade delete flag:** after deleting the requested PM, the function loops over the caller's other saved methods of the same type and detaches any whose fingerprint matches `$fingerprint` **or that have no fingerprint** (`:459`). The `$fingerprint` is **client-supplied** (`delete_payment_method($paymentMethodId, $fingerprint)`). Because the loop only iterates `getSavedPaymentMethods()` (the caller's own cards), the blast radius is limited to the caller's account, but a malicious/incorrect `$fingerprint` could cause a user to delete **more of their own cards than intended** (or, via the empty-fingerprint clause, all same-type methods lacking a fingerprint). Self-inflicted only; flag as a data-integrity quirk, not cross-tenant.

### attach — `StripeCustomer.php:616 attachPaymentMethod()`
- If `paymentMethod->customer` is empty → `attach($pmId, ['customer'=>$this->getStripeId()])`.
- If `paymentMethod->customer != $this->getStripeId()` → logs `"Payment method X belongs to {other} but was used with customer Y"` (`:644`) and throws a generic error. **Correct cross-owner guard.** (Caller of this is the subscriptions helper, not the saved-cards API directly.)

### IDOR posture conclusion
No classic horizontal IDOR on listing/deleting: every API resolves the target customer from the server session and operates against `getStripeId()`. The residual risks for the attack agent to chase are: (a) **add_payment_method token claiming** — the module never verifies the submitted `pm_`/`ctoken_` belongs to this session, relying entirely on Stripe's attach semantics; (b) the **`NULL`-pk row adoption** in `getByCustomerId`/`getBySessionId`; (c) the client-controlled `$fingerprint` cascade in delete (self-scope only); (d) **the delete-preflight order-id oracle** — `getCustomerOrdersWithoutTransaction()` is not customer-scoped, so a foreign `pm_` id can surface another order's increment id via the `PaymentMethodInUse` exception before the ownership check (see §2 delete detail; tracked as W25 in the overview).

---

## 3. Guest → registered transition — `Observer/CustomerRegistration.php`

Fires on customer registration. Flow:
1. Get the new `$magentoCustomer`; require numeric id.
2. Load the **most recent order** with `sales_order.customer_id == $magentoCustomerId` (`:34-38`). (When a guest registers post-purchase, Magento links that guest order to the new account, so `customer_id` is already set.)
3. Require its payment method to start with `stripe_payments` and read `$stripeCustomerId = $payment->getAdditionalInformation("customer_stripe_id")` (`:52`).
4. Load the `stripe_customers` row by that `stripe_id` (`:56`); if it exists, set `customer_id = $magentoCustomer->getId()` and save (`:60`).

**Abuse analysis:** the Stripe customer id used is read from the **order's stored payment additional_information**, and the order is selected by `customer_id == registering customer`. So an attacker can only reassign a Stripe customer that is already attached to an order that Magento has linked to *their* new account. They cannot pass an arbitrary `stripe_id` (it is not request-derived here). The trust anchor is "Magento correctly links the guest order to the registering customer by email" — a standard Magento behavior. **Flag:** if the email-based guest-order linking can be influenced (e.g. registering with a victim's email that has guest orders), the observer would reassign the victim's guest Stripe customer (and its saved cards) to the attacker. That hinges on Magento's order-claim-on-registration logic, which is outside this module but is the dependency to note.

The reverse mapping update for profile edits is `Observer/CustomerDetailsChanged.php`: on email/name change it pushes the new email+name to Stripe (`customers->update`), looked up by `customer_id` (`:43`). No id is client-derived; benign.

---

## 4. Fingerprint dedup — scope & blast radius

Two implementations, both **single-customer-scoped**:

1. **`Helper/Generic.php:909 deduplicatePaymentMethod($customerId, $paymentMethodId, $type, $fingerprint, $stripeClient)`** — card type only. Lists `paymentMethods->all(['customer'=>$customerId, 'type'=>'card'])` (`:926`) and `subscriptions->all(['customer'=>$customerId])`. Loops the customer's own cards and detaches those whose fingerprint matches the new one, **except** the just-added PM (`:946`) and the invoice-settings default PM (`:951`). `detachPaymentMethod` further refuses if the PM is tied to an in-flight order/subscription. **All operations are bound to the single `$customerId` passed in** — never touches other customers' cards.

2. **`StripeCustomer.php:434 deletePaymentMethod()` cascade** (covered in §2) — loops only `getSavedPaymentMethods()` (caller's own).

**Source of `$customerId` for the webhook-driven dedup:** `Helper/Webhooks.php:846 deduplicatePaymentMethod($object)` passes `$object['customer']` straight from the **inbound `payment_method.attached` event** (`:856`). So the customer whose cards get deduplicated is whatever customer the event names. Blast radius is still confined to that one Stripe customer, but it is **inbound-data-controlled** (see §6).

Conclusion: dedup never crosses customers. The only lever is *which* customer's cards get pruned, set by the event's `customer` field on the webhook path.

---

## 5. PII — what is sent to Stripe and stored locally

**Sent to Stripe (Customer object):**
- `name` ("First Last" or "Guest"), `email` — `getParams()` `StripeCustomer.php:200-211`.
- `magento_customer_id` as metadata (`:201`).
- Billing address + (for non-virtual) shipping address via `addressHelper->getStripeAddressFromMagentoAddress` — `updateFromOrder()` `:583-590` (shipping `email` stripped, `:589`).
- `preferred_locales` — `:584`.
- On profile change: updated `email`/`name` — `CustomerDetailsChanged.php:51`.

**Stored locally:**
- `stripe_customers` table (`etc/db_schema.xml:4`): `customer_id`, `stripe_id`, `customer_email`, `session_id`, `pk`, `last_retrieved`. Indexed on `stripe_id`, `customer_id`, `customer_email`, `session_id`, `pk`. **No card data.**
- `stripe_payment_methods` table (`db_schema.xml:357`): `order_id`, `payment_method_type`, and `payment_method_card_data` = JSON of **brand / last4 / wallet only** (`Model/Stripe/PaymentMethod.php:64 getCardData()`, serialized in `Helper/PaymentMethod.php:733`). No PAN, no CVC, no expiry stored here (expiry is only formatted for live API display in `formatPaymentMethods`, not persisted).

**Logging of PII / card data:**
- `StripeCustomer.php:644` logs a cross-owner mismatch line containing two Stripe customer ids and a `pm_` id (no card numbers).
- `getSavedPaymentMethods` error log includes the Stripe customer id (`:513`).
- No raw card numbers/CVC are logged anywhere in this domain. Card metadata persisted is limited to brand/last4/wallet.

Trust/PII flags: `customer_email` stored in plaintext (expected); `session_id` stored in plaintext and indexed — it is the guest resolution key, so DB read access to `stripe_customers` would let an attacker correlate sessions↔Stripe customers↔emails.

---

## 6. customer.* webhooks & inbound-data trust

**There is no `customer.updated`, `customer.deleted`, or `customer.source.*` handler.** The `etc/db_schema.xml` mapping table is therefore **not** mutated by inbound customer lifecycle events. Enumerated handlers (`Observer/WebhooksObserver.php:98-224`) relevant here:

- **`payment_method.attached`** (`:178`) → `Model/Stripe/Event/PaymentMethodAttached.php`:
  1. `webhooksHelper->deduplicatePaymentMethod($object)` — uses the event's own `customer`/`type`/`fingerprint` (`Helper/Webhooks.php:850-861`) to prune duplicate cards on **that** customer (see §4).
  2. Loads the PM and, if redisplayable and not already `allow_redisplay=always`, calls `update(['allow_redisplay'=>'always'])` (`:35-38`).
  - **Trust note:** the handler acts on `$object['customer']` and `$object['id']` from the event payload. It does **not** re-verify that this Stripe customer maps to any local Magento customer before pruning that customer's cards or flipping `allow_redisplay`. Authenticity rests entirely on Stripe webhook **signature verification** (performed in the webhooks domain, `Helper/Webhooks.php` upstream of these handlers). If signature verification could be bypassed/replayed, a forged `payment_method.attached` could (a) detach a chosen customer's duplicate cards and (b) flip a PM to always-redisplay — both confined to the single named customer. No new local mapping rows are created by this event.
- `customer.subscription.created/updated/deleted` (`:126-138`) — subscription domain; they touch `stripe_subscriptions`, not the `stripe_customers` mapping.

Conclusion: the local Magento↔Stripe customer mapping is **never updated from inbound webhook data**; it is only written by server-side checkout/registration/profile flows. The only inbound-data-driven mutations in this domain are card dedup + `allow_redisplay`, both scoped to the event's own customer and protected only by webhook signature validation.

---

## Cross-references for the attack-scenario agent
- Webhook signature validation robustness → webhooks domain (`Helper/Webhooks.php`, `Observer/WebhooksObserver.php`).
- `Api/Service.php` exposure surface (which methods are REST/GraphQL reachable, ACL) → API/webapi domain (`etc/webapi.xml`).
- Magento guest-order-claim-on-registration behavior (dependency for §3 abuse) → Magento core, not this module.
- Subscription ownership controllers (`Controller/Subscriptions/*`) all follow the `isLoggedIn` + `getStripeId` + `ownsSubscriptionId` triad (e.g. `Controller/Subscriptions/Change.php:48-70`).
