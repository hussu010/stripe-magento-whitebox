# White-box Security Analysis — 05: Subscriptions & Recurring Billing

Module: `StripeIntegration/Payments` (Magento 2 Stripe Payments).
Scope: frontend subscription controllers, subscription models/helpers, recurring-order creation, pricing integrity, reactivation, proration.
Base dir: `/Users/himal/Desktop/work/personal/white-box/StripeIntegration/Payments`
All line references verified against source at time of writing. **No code was modified.**

---

## Summary Table

| Flow / Entry point | File:line | HTTP method | Auth required | CSRF protection | Ownership check (sub.customer == session Stripe id) | Client-controllable price? |
|---|---|---|---|---|---|---|
| Subscriptions list / `viewOrder` / `updateSuccess` | `Controller/Customer/Subscriptions.php` | GET (ActionInterface) | Yes (`isLoggedIn`) | **None** (no CsrfAware) — but only reads/redirects | **`viewOrder` loads any order by increment id with NO ownership check** (l.69-80) → redirect to `sales/order/view` (that controller re-checks) | n/a |
| Change (upgrade/downgrade) | `Controller/Subscriptions/Change.php` | POST | Yes (l.48) | Yes — `CsrfAwareActionInterface` + form_key (l.112-117) | **Yes** — `ownsSubscriptionId` (l.67) | Indirect; price re-derived server-side at checkout (see §3) |
| Cancel | `Controller/Subscriptions/Cancel.php` | POST | Yes (l.42) | Yes — form_key (l.92-97) | **Yes** (l.61) | n/a |
| Reactivate | `Controller/Subscriptions/Reactivate.php` | POST | Yes (l.43) | Yes — form_key (l.100-105) | **Yes** (l.62) | See §5 — reuses stored Stripe price |
| ChangeShipping | `Controller/Subscriptions/ChangeShipping.php` | POST | Yes (l.60) | Yes — form_key (l.188-193) | **Yes** (l.79) | Rebuilds cart from original order items |
| ChangePaymentMethod (frontend) | `Controller/Subscriptions/ChangePaymentMethod.php` | GET/any (`ActionInterface`) | Yes (l.40) | **None** — implements bare `ActionInterface`, no CsrfAware, no form_key | **Yes** (l.73) | n/a — but trusts client `setup_intent` (see §2/§7) |
| ChangePaymentMethod (AJAX/API) | `Api/Service.php:1317` `change_subscription_payment_method` | (AJAX webapi) | Yes (l.1319) | (web API — Magento webapi CSRF model) | **Yes** (l.1333) | n/a — trusts arbitrary `payment_method` id |
| ChangePaymentMethod (GraphQL) | `Model/GraphQL/Resolver/ChangeSubscriptionPaymentMethod.php` | GraphQL mutation | delegates to `Service` (l.1319) | n/a (token auth) | via `Service` (l.1333) | n/a |
| Recurring order creation | `Model/Stripe/Event/InvoicePaymentSucceeded.php` → `Helper/RecurringOrder.php` | Stripe webhook (signed) | Webhook signature | n/a | n/a (Stripe-authoritative) | Price re-derived from original order item (see §6) |
| CLI create-from-order | `Commands/Subscriptions/CreateFromOrderCommand.php` | CLI | Shell/admin | n/a | n/a | Server/admin-trusted |
| CLI migrate-price | `Commands/Subscriptions/MigrateSubscriptionPriceCommand.php` → `Helper/SubscriptionSwitch.php` | CLI | Shell/admin | n/a | n/a | Server/admin-trusted |

**Headline:** The 5 frontend subscription controllers (Change/Cancel/Reactivate/ChangeShipping/ChangePaymentMethod) and the AJAX/GraphQL change-payment-method flow **all enforce a strict ownership check** before mutating a subscription: `stripeCustomer->ownsSubscriptionId($subscriptionId)` which loads the Stripe subscription and compares `subscription->customer == $this->getStripeId()` where the session's Stripe id is server-bound (loaded by Magento customer id). Passing an arbitrary `sub_...` id belonging to another customer is rejected. **Two weaknesses stand out: (a) `ChangePaymentMethod.php` is NOT CSRF-protected (bare `ActionInterface`, no form_key), and (b) `Controller/Customer/Subscriptions.php::viewOrder()` loads an arbitrary order by increment id with no ownership check before redirecting.**

---

## 1. Ownership / IDOR

### The ownership primitive
`Model/StripeCustomer.php`:
```
708  public function ownsSubscriptionId(?string $subscriptionId)
710      if (!$this->getStripeId()) return false;
713      if (empty($subscriptionId)) return false;
716      $subscriptionModel = $this->stripeSubscriptionFactory->create()->fromSubscriptionId($subscriptionId);
717      $subscription = $subscriptionModel->getStripeObject();
719      return $this->ownsSubscription($subscription);

722  public function ownsSubscription(?\Stripe\Subscription $subscription): bool
724      if (!$this->getStripeId()) return false;
727      return ($subscription && $subscription->customer && $subscription->customer == $this->getStripeId());
```

The session→Stripe binding is server-side and **not** client-spoofable. `Helper/Generic.php::getCustomerModel()` (l.617) loads the StripeCustomer row by the authenticated Magento customer id (`getByCustomerId($customerId, $pk)`, l.633-641) for logged-in users; only guests fall back to `sessionManager` / session id (l.642-659). So `getStripeId()` is the Stripe customer attached to the logged-in account. The comparison `subscription->customer == getStripeId()` is the correct tenancy check.

**Verdict:** No IDOR on Change/Cancel/Reactivate/ChangeShipping/ChangePaymentMethod (frontend + AJAX + GraphQL). Every one of them runs `ownsSubscriptionId()` BEFORE the mutation (Change l.67, Cancel l.61, ChangePaymentMethod l.73, Reactivate l.62, ChangeShipping l.79, Service.php l.1333). Arbitrary `sub_...` ids belonging to other customers are rejected with a generic error.

### Residual ownership concerns (for downstream attack modeling)
1. **`Controller/Customer/Subscriptions.php::viewOrder($incrementOrderId)` (l.69-80)** — takes the client param `viewOrder` (an order increment id), does `$this->order->loadByIncrementId($incrementOrderId)` and, if it resolves, redirects to `sales/order/view/?order_id=<entity_id>`. **There is no check that the order belongs to the logged-in customer here.** The redirect target (`Magento\Sales` order view controller) performs its own ownership enforcement, so this is most likely a redirect-only enumeration primitive (an attacker learns whether an increment id exists and its internal `entity_id`), not a direct data leak — but it is the weakest ownership posture in this domain and worth probing (e.g., does the core order view controller fully gate guest/owner access for the resolved entity_id?).
2. **The ownership check is a Stripe API round-trip on an attacker-supplied id.** `ownsSubscriptionId` calls `fromSubscriptionId` → `getObject($subscriptionId)` → Stripe `subscriptions->retrieve`. A logged-in attacker can therefore cause the server to issue arbitrary `subscriptions/retrieve` calls with attacker-chosen ids (mild SSRF-to-Stripe / id-enumeration / rate surface), though the result is only used for the boolean compare. Errors are caught and logged.
3. **`Api/Service.php::change_subscription_payment_method` (l.1337)** passes the client-supplied `$paymentMethodId` **directly** into `subscription->update(['default_payment_method' => $paymentMethodId])` after the ownership check on the subscription — but **no validation that the payment method belongs to the customer**. Scope is limited to the attacker's own subscription, but a customer could attach an arbitrary `pm_...` id they do not own as the default PM (Stripe will typically reject a PM attached to another customer, so impact is low; confirm Stripe-side enforcement). **Correction:** the frontend `ChangePaymentMethod.php` controller does NOT fully avoid this — it derives the PM from a client-supplied `setup_intent` (retrieved at l.59, before the ownership check and outside the try/catch) and never validates that the SetupIntent / resulting PM belongs to the current Stripe customer (l.81). It trades an arbitrary-`pm_` input for an arbitrary-`setup_intent` input; same class of gap, and it is the unprotected-CSRF controller.

---

## 2. CSRF on frontend subscription controllers

- **Change, Cancel, Reactivate, ChangeShipping**: all implement `Magento\Framework\App\CsrfAwareActionInterface`. Their `createCsrfValidationException()` returns `null` (so no auto-exception) and `validateForCsrf()` **requires a valid `form_key`**: `$formKey = $request->getParam('form_key'); $isValid = $this->formKeyValidator->validate($request); return $formKey && $isValid;` (Change l.112-117, Cancel l.92-97, Reactivate l.100-105, ChangeShipping l.188-193). These are CSRF-protected POST actions. Good.

- **`ChangePaymentMethod.php` — NOT CSRF-protected.** It implements only `\Magento\Framework\App\ActionInterface` (l.10), with no `CsrfAwareActionInterface`, no `validateForCsrf`, and no `form_key` check. For a `standard` (frontend) router action, Magento's default `CsrfValidator` treats non-CsrfAware actions... but because there is no form_key validation in the action and it is a plain ActionInterface, this endpoint is reachable by GET and is **not** form-key gated. It mutates state: `subscription->update(['default_payment_method' => <pm from setup_intent>])` (l.81). Exploitability is constrained because:
  - it still requires the victim to be logged in (l.40),
  - it requires a valid `setup_intent` id whose `payment_method` is set (l.59-64), and
  - the subscription must be owned by the victim (l.73).
  So a pure blind CSRF needs the attacker to know/seed a `setup_intent` id and the victim's `subscription_id`. Still, the inconsistency (4 of 5 controllers CSRF-hardened, this one not) is a real finding — flag it. The route is `stripe/subscriptions/changepaymentmethod` (frontName `stripe`, `etc/frontend/routes.xml`).

- **`Controller/Customer/Subscriptions.php`** is also a bare `ActionInterface` (l.7) with no CSRF. Its branches (`viewOrder`, `updateSuccess`, `paymentMethodUpdateSuccess`, `updateCancel`) are read/redirect/flash-message only; `updateCancel` calls `cancelSubscriptionUpdate()` which deletes the *pending* update items from the current cart/checkout session (`Helper/Subscriptions.php` l.1570-1604) — a self-scoped, low-impact mutation, but technically CSRF-triggerable.

---

## 3. Price integrity at creation / change

Subscription pricing is **server-derived from the product's saved subscription options + Magento cart totals**, not from client input.

Chain:
- `Helper/Subscriptions.php::getSubscriptionDetails()` (l.981-1121) builds the price "profile". The recurring `amount_magento` comes from `subscriptionCart->getSubscriptionPrice()` (l.1014), where `subscriptionCart` is a server-built `Model/Subscription/Cart` created from the order/quote item (l.1001/l.1009). `interval`/`interval_count`/`trial_days`/initial fee all come from `SubscriptionProduct` getters which read the persisted `SubscriptionOptions` row for that product id (`Model/SubscriptionProduct.php` l.360-378, l.209-231, l.348-358; options loaded in `getSubscriptionOptionDetails`, l.1707-1727 — keyed by product id from the DB).
- The Stripe Price is created in `createSubscriptionPriceForSubscription()` (l.1268-1282): `magentoAmount = getSubscriptionTotalWithDiscountAdjustmentFromProfile($profile)` → `convertMagentoAmountToStripeAmount`. The amount is the recomputed cart total, not a request field.
- `qty` is taken from the quote/order item (`$item->getQtyOrdered()` / `$item->getQty()`, l.1000/l.1008), i.e. the same qty that flows through Magento's own price/total calculation — not an independent client field.

**Client influence is limited to the normal cart surface** (which product, qty, coupon code, address/shipping selection) — the same inputs Magento already validates for one-time products. There is no `amount`/`price`/`interval` request parameter accepted by these flows. The `Model/Subscription/Cart::addItem()` sets `setCustomPrice()` from the **server** item's stored price (`getStripeOriginalSubscriptionPrice() ?? getOriginalCustomPrice() ?? getPrice()`, l.302-316) only when not placing a new order — i.e. for recurring/reorder it reuses the previously computed price, not a client value.

Initial fee: `SubscriptionProduct::getBaseInitialFeeAmount()` (l.348-358) and `getInitialFeeAmount()` (l.380-419) read `SubInitialFee` from the saved options and guard `!is_numeric || < 0 → 0`. Not client-settable at runtime.

Trial: `getTrialDays()` (l.209-231) reads `SubTrial` from saved options, requires numeric `>= 1`, returns null otherwise. Not client-settable.

**Coupons/discounts:** the coupon **code** is client-supplied through the normal Magento cart (`Cart.php` l.237-239 copies `$subject->getCouponCode()`), and discounts feed into the recomputed total. Expiring-coupon handling (l.1092-1118) inflates the recurring price by the discount and applies a Stripe coupon so the post-expiry amount returns to full price — server-computed. No path lets the client inject a discount amount directly into the Stripe price; the discount is whatever Magento's rule engine computed.

**Verdict:** No direct underpayment-via-parameter primitive found in subscription pricing. Attack surface, if any, is in the standard cart/coupon/shipping pipeline and currency-rate rounding (`getInitialFeeAmount` uses `$baseCurrency->getRate()` and `round(...,2)`; `getSubscriptionDetails` rounds to currency precision) — worth fuzzing for rounding/`< 0.005` zero-amount edge cases (see `isZeroAmountOrder`, l.1667-1702, threshold `$charge < 0.005`).

---

## 4. Proration / upcoming invoice (client-input trust)

`Model/Stripe/Subscription.php::getUpcomingInvoiceAfterUpdate()` (l.254-297) and `Helper/Subscriptions.php::getUpcomingInvoice()` (l.1451-1537):
- The "new price" for the preview is taken from the **current quote** built by the server (`getSubscriptionFromQuote($quote)` → `getSubscriptionItemsFromSubscriptionDetails`, l.266-271), and the old price from the existing Stripe subscription. The client does not pass a price id.
- `proration_behavior` is hardcoded `'none'` in both the preview (l.288) and the real `performUpdate()` (l.340). So no proration credit is computed/charged — switches are billed at full new price from next cycle (`trial_end = getCurrentPeriodEnd()` when interval changes, l.344-347). This avoids proration-credit abuse but also means an "upgrade" preview reflects only `quote->getGrandTotal()` (l.1521-1523), a server value.
- `getUpcomingInvoice()` displays `quote->getGrandTotal()` as the new price label — display only; the actual subscription update in `performUpdate()` rebuilds items from `getSubscriptionFromOrder($order)` (l.322-323), again server-derived.

**Verdict:** No client-trusted proration inputs. `subscription_id` for the upcoming-invoice preview comes from the **checkout session** (`getSubscriptionUpdateDetails()['_data']['subscription_id']`, l.1459-1462), which was populated by `setSubscriptionUpdateDetails()` only after the Change controller's ownership check (Change.php l.81). So the previewed subscription is one the customer already proved ownership of.

---

## 5. Reactivation flow

`Controller/Subscriptions/Reactivate.php` → `Model/Subscription.php::reactivate()` (l.179-276).

- Ownership enforced before reactivate (Reactivate.php l.62).
- Reactivation **reuses the cancelled subscription's stored Stripe price ids and quantities verbatim**: it iterates `$subscription->items->data` and copies `price->id` + `quantity` + `metadata` into the new `subscriptions->create` params (l.190-199). So the **price is the stale price object from the original subscription**, not recomputed against current catalog pricing. This is a deliberate "reactivate at the price you had" design, but flag it: if the merchant raised prices, reactivation re-subscribes the customer at the **old (possibly lower) price** because the Stripe Price object is reused. There is no re-pricing against current `SubscriptionOptions`.
- Re-payment: if the old `default_payment_method` is still present it is reused (l.234-238) and the subscription is created immediately (l.247). Trial/anchor handling (l.207-222): if still within the original trial or future billing anchor, those are carried over (`trial_end`, `billing_cycle_anchor` with `proration_behavior=none`) → **the customer is NOT charged again for the already-paid current period** (intended). If the latest invoice is paid and period not over, billing anchor is set to period end (l.218-221) — again no double charge.
- If no usable PM, `reactivateWithNewPaymentMethod()` (l.298-388) rebuilds a checkout cart from the original order's items and redirects to `checkout`, deferring creation until payment (params stashed in checkout session `subscription_data`, consumed in `Helper/Subscriptions.php::updateSubscriptionFromOrder` l.512-538). The stashed `subscription_data` (including the reused price ids) lives in the customer's checkout session — not a client request field — but note it is **trusted as-is** later (`createSubscription($params,...)` l.538) without re-validating the price against the product. Combined with the reuse-old-price behavior, downstream modeling should consider: can a customer cancel → (price goes up) → reactivate to lock the old price? Yes, by design.
- A `SubscriptionReactivation` DB row is written keyed by `order_increment_id` (l.228-232) and later used by the webhook (`InvoicePaymentSucceeded::isSubscriptionReactivation`, l.256-266) to force a recurring order on the reactivation invoice.

---

## 6. Recurring order creation from webhook

Trigger: `Model/Stripe/Event/InvoicePaymentSucceeded.php::process()` — fired by a **Stripe-signed webhook** (signature verified upstream in `Helper/Webhooks.php`), not a client request.

- For `billing_reason == subscription_cycle/_update` on a quote-linked sub: `recurringOrderHelper->createFromQuoteId($quoteId, $invoiceId)` (l.69) → `reOrderFromQuoteId` (`Helper/RecurringOrder.php` l.171-290).
- Otherwise `recurringOrderHelper->reOrder($order, $invoice)` (l.172/234) → `reOrder()` (l.138-169).

**Amount source:** the recurring order is built by replicating the **original order's subscription items** into a fresh quote (`setQuoteItemsFrom` l.417-427 → `subscriptionCart->addItem($quote, $orderItem, true)`), which re-derives item price from the server-side original order item (`Cart::addItem` l.302-316 sets `setCustomPrice` from `getStripeOriginalSubscriptionPrice() ?? getOriginalCustomPrice() ?? getPrice()`). Discounts are reapplied from the **original order's coupon** subject to the Stripe discount object still being present (`setQuoteDiscountFrom` l.313-345, using `$invoice->discounts[0]`). Payment is taken from the **Stripe invoice's** PaymentIntent (`getLatestPaymentIntentFromInvoiceId`, l.143/l.189) — i.e. the money was already collected by Stripe; the Magento order is invoiced **offline** (`CAPTURE_OFFLINE`, l.216). The Magento order grand total therefore mirrors what Stripe billed; there is no client input in this path.
- `validateSubscriptionItems()` (l.108-136) re-checks each invoice product id still maps to a real subscription product (throws `WebhookException` 202 / deleted-product). Product ids come from invoice line-item metadata (`getSubscriptionProductIds`, l.70-106) — controlled by what the module wrote into Stripe at creation, but ultimately attacker-influence would require forging a signed webhook or tampering Stripe metadata.

**Verdict:** Recurring-order amount is Stripe-authoritative + original-order-derived; not client-controllable. Trust assumption: webhook signature verification (out of this domain — see webhook/signature analysis) is the gate. If signature verification can be bypassed, `getSubscriptionProductIds` and `Order #`/`Original Order #` metadata are trusted to load/relabel Magento orders (`reOrderFromQuoteId` updates Stripe charge/PI/subscription metadata from the new order, l.242-270).

---

## 7. Notable trust assumptions / missing checks (for the attack-scenario agent)

1. **`ChangePaymentMethod.php` has no CSRF protection** (bare `ActionInterface`, no form_key) while its 4 sibling controllers do. State-changing. (§2)
2. **`Controller/Customer/Subscriptions.php::viewOrder()` loads any order by increment id with no local ownership check** before redirecting to the core order-view controller. Enumeration / relies entirely on downstream gate. (§1, l.69-80)
3. **`Api/Service.php::change_subscription_payment_method` trusts an arbitrary client `payment_method` id** (no "PM belongs to this customer" check) — bounded by Stripe's own attach rules. (§1)
4. **`ownsSubscriptionId` causes a server-side Stripe `retrieve` on any attacker-supplied `sub_...`** id (logged-in) — id-enumeration / Stripe-call amplification surface. (§1)
5. **Reactivation reuses the original (possibly stale/cheaper) Stripe Price** — a customer can lock in old pricing by cancel→reactivate after a price increase. Stashed `subscription_data` is trusted without re-pricing. (§5)
6. **Subscription update / reactivate-with-new-PM rely on checkout-session state** (`SubscriptionUpdateDetails`, `SubscriptionReactivateDetails`) that was set after an ownership check — but the session blob (incl. reused price ids) is then trusted verbatim at order placement (`updateSubscriptionFromOrder` l.512-538). Session-fixation / cross-flow contamination worth probing.
7. **`hasStartDate()`/`StartDate` parse `metadata->{"Start Date"}` and product option dates with `strtotime`** (`Model/Stripe/Subscription.php` l.515-524; `Model/Subscription/StartDate.php` l.29). Stripe metadata is module-written, but if mutable could shift billing anchors.
8. **`getStripeAmount()` / `getProductIDs()` / `getOrderID()` read Stripe `metadata` (`Product ID`, `SubscriptionProductIDs`, `Order #`)** as the source of truth for linking a Stripe subscription back to a Magento order/product (`Model/Stripe/Subscription.php` l.195-232; `Helper/Subscriptions.php` l.1380-1404). Whoever can write subscription metadata in Stripe controls the Magento order/product association used by the recurring-order builder.
9. **CLI commands** (`CreateFromOrderCommand`, `MigrateSubscriptionPriceCommand`) run in admin/area context with no per-customer auth; `MigrateSubscriptionPriceCommand::getOrders` builds a raw SQL `join`/`where` but parameters are validated `is_numeric` (l.149-159), so low SQLi risk. `SubscriptionSwitch` re-prices via `updateSubscriptionPriceFromOrder` (server-derived) and refuses subs with discount coupons on the upcoming invoice (`Helper/Subscriptions.php` l.597-606).

---

## Files reviewed (full)
Controllers: `Controller/Subscriptions/{Change,Cancel,ChangePaymentMethod,Reactivate,ChangeShipping}.php`, `Controller/Customer/Subscriptions.php`.
Models: `Model/Subscription.php`, `Model/SubscriptionProduct.php`, `Model/SubscriptionReactivation.php`, `Model/SubscriptionOptions.php`, `Model/SubscriptionOptions/{ReadHandler,SaveHandler}.php`, `Model/Subscription/{Cart,Flow,Payment,Schedule,StartDate}.php`, `Model/Stripe/{Subscription,SubscriptionSchedule}.php`, `Model/StripeCustomer.php` (ownership), `Model/GraphQL/Resolver/ChangeSubscriptionPaymentMethod.php`, `Model/Stripe/Event/InvoicePaymentSucceeded.php`.
Helpers: `Helper/Subscriptions.php`, `Helper/SubscriptionSwitch.php`, `Helper/SubscriptionUpdates.php`, `Helper/RecurringOrder.php`, `Helper/RecurringOrderData.php`, `Helper/Generic.php::getCustomerModel`.
API/CLI: `Api/Service.php::change_subscription_payment_method`, `Commands/Subscriptions/{CreateFromOrderCommand,MigrateSubscriptionPriceCommand}.php`.
Config: `etc/frontend/routes.xml`.
