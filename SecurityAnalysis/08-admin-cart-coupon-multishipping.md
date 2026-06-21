# 08 — Admin Controllers, Multishipping, Price/Discount Manipulation, Zero-Total Bypass

White-box reference for the StripeIntegration_Payments (Magento 2) module. Domain: admin Radar review controllers + ACL, multishipping anonymous order placement, coupon/sales-rule/initial-fee/zero-total price surfaces, and admin order-view XSS. Factual "how it works" + trust-assumption flags for a downstream attack-scenario agent.

BASE: `/Users/himal/Desktop/work/personal/white-box/StripeIntegration/Payments`

---

## Summary table

| # | Area | File:line | Mechanism | Trust / missing-check finding | Severity (research only) |
|---|------|-----------|-----------|-------------------------------|--------------------------|
| 1 | AcceptReview ACL | `Controller/Adminhtml/Order/AcceptReview.php:52` | `_authorization->isAllowed('StripeIntegration_Payments::accept_reject_manual_review')` checked | ACL enforced. **Correction:** only the `order_id` request param is read before ACL; the order entity is loaded *after* ACL (`:57`), and the privileged Stripe `reviews->approve` is gated. CSRF = standard admin `form_key` via `Magento\Backend\App\Action` (framework-level; not validated in module code). **GET request mutates state** (approves Radar review) — no explicit POST/HttpPostActionInterface. | Low (CSRF needs valid admin form_key in URL secret) |
| 2 | RejectReview ACL/CSRF | `RejectReview.php:54` | Same ACL gate; triggers online creditmemo/refund or cancel | Same as #1. State-mutating refund on a GET admin action. Generic catch swallows errors (`:110`). | Low |
| 3 | Admin router | `etc/adminhtml/routes.xml` | frontName `stripe`, `before="Magento_Backend"` | Controllers extend `Magento\Backend\App\Action` ⇒ admin session auth + Secret-key URL (form_key) enforced by framework. No custom `_isAllowed` bypass. | Info |
| 4 | acl.xml | `etc/acl.xml:16` | Single resource `accept_reject_manual_review` under `Magento_Sales::actions` | Both controllers reference the same resource string — consistent. No other custom ACL. | Info |
| 5 | **ZeroTotalCheck plugin** | `Plugin/Validations/ZeroTotalCheck.php:34-64` | `afterIsApplicable` on `Magento\Payment\Model\Checks\ZeroTotal` | **Forces ZeroTotal payment-check to PASS for $0 carts** when subscriptions enabled + quote has subscriptions + (non-billable trial / 100%-discounted / fully-credit-redeemed). Lets a $0-today order be "placed" via a Stripe method that normally collects payment. Intended for trials/future subs but the three predicates are the abuse surface. | Med (by-design but broad) |
| 6 | Zero-total predicate: full discount | `Helper/Quote.php:374-404` | `hasFullyDiscountedSubscriptions` returns true if `basePrice>0 && basePrice<=baseDiscountAmount` | A 100%-off coupon on a subscription ⇒ $0 today passes ZeroTotal. Coupon expiry handled elsewhere (#11) so future charges still occur, but **the first order is placed with no payment auth**. | Med |
| 7 | Zero-total predicate: credit adjustment | `Helper/Quote.php:414-434` | `isZeroTotalSubscriptionFromAdjustment`: `grandTotal==0 && (reward+giftcard+customerBalance)>0` | Gift cards / reward points / store credit zeroing the cart is accepted as a valid $0 Stripe order. Values are Magento-server totals (not client-set), but combined with a subscription this bypasses payment collection for the today-portion. | Med |
| 8 | Multishipping endpoints anonymous | `etc/webapi.xml:118-129` | `place_multishipping_order` / `finalize_multishipping_order` = `<resource ref="anonymous"/>` (REST) + GraphQL resolvers | Quote resolved from **session only** (`quoteHelper->getQuote()`), not from an authenticated customer id or a request param. See #9. | Med |
| 9 | Multishipping quote resolution | `Api/Service.php:1073-1123`, `Helper/Quote.php:110-137` | `getQuote()` → admin: backend session; else checkout session; API fallback to `$this->quoteId`/repo | Endpoints operate on the caller's **checkout-session quote**. No customer-id ownership check inside the multishipping path; relies on session = quote binding. `finalize_multishipping_order` takes attacker-controlled `$error` string used in cancel comments + session errors (`Helper/Multishipping.php:288-313`) — **no email on this path** (correction). | Med |
| 10 | Multishipping validation weaker than checkout | `Model/Checkout/Type/Multishipping.php:85-118`, `Helper/Multishipping.php:143-259` | `createOrders()` → core `_validate()` + per-PM PlaceOrderService; **does NOT run the module's OrderValidator** used in normal `place_order` | Confirmed: multishipping path builds the PaymentIntent directly (`getMultishippingParamsFrom`) and confirms, bypassing the single-order OrderValidator. Amount is summed server-side from `order->getGrandTotal()` (`Model/PaymentIntent.php:264-302`). | Med |
| 11 | Coupon expiry / sales-rule | `Plugin/SalesRule/Model/Utility.php:28-41` | `afterCanProcessRule` returns false (skip rule) if stripe coupon `expires()` and `discountObject=="none"` | Affects only recurring/future subscription rebilling discount application. First-order discount = standard Magento. No client-influenceable amount here. | Low |
| 12 | Coupon model fields | `Model/Coupon.php`, `Model/SalesRule/SaveHandler.php` | Admin-only sales-rule extension (`coupon_duration`, `coupon_months`) | Saved via admin sales-rule form behind `isSubscriptionsEnabled`. `coupon_months` validated numeric (`SaveHandler.php:95-100`). Not customer-reachable. | Info |
| 13 | Initial fee amount | `Model/InitialFee.php:66-164`, `Model/SubscriptionProduct.php:348-388`, `Helper/InitialFee.php` | Fee read from product/admin attribute `sub_initial_fee`; **clamped: `<0 ⇒ 0`, `<=0 ⇒ 0`** | Cannot be made negative; no negative line item. Source is product config, not request. `collect()` throws if >1 subscription in cart. | Low |
| 14 | Initial fee removal flags | `Model/InitialFee.php:113-119`, `Helper/InitialFee.php:42,84,100,115` | Fee zeroed when payment additionalInfo `remove_initial_fee` / `is_recurring_subscription` set | These flags are set server-side during recurring/migration flows; if an attacker could seed `remove_initial_fee` on a quote payment they would only *reduce* a fee they owe (lower charge), not gain credit. Worth tracing how additionalInformation is populated from request (see domain 01/07). | Low-Med |
| 15 | Future-subscription credit plugins | `Plugin/Cart/FutureSubscriptions{Giftcards,Rewards,StoreCredit}.php` → `Helper/Subscriptions.php:1841-1854` | `checkCustomerBalancesAvailability` throws if cart has trial/start-date subs | **Blocks** applying credit to trial/start-date subs — a restriction, not an inflation path. No way to *inflate* credit here. | Info |
| 16 | Admin order-view XSS | `view/adminhtml/templates/paymentInfo/element.phtml` | Several `@noEscape` echoes | All `@noEscape` values are **server-formatted currency strings** (`formatStripePrice`, `addCurrencySymbol`, `formatInterval` over integer Stripe amounts) or `(string)` of those — not raw Stripe/customer text. Risk score/level cast via `ucfirst` + `escapeHtml`. No stored-XSS sink found in this template. | Low |

---

## Detail

### 1–4. Admin Radar review controllers (AcceptReview / RejectReview)

Both controllers extend `Magento\Backend\App\Action` and live under the admin router (`etc/adminhtml/routes.xml`, frontName `stripe`). That means the Magento backend framework enforces:
- **Authentication**: a valid admin session.
- **CSRF**: admin URLs carry the per-session secret URL key (`form_key` equivalent for backend); the framework rejects requests without it. There is no custom `CsrfAwareAction`/`csrfBypass`, so default protection applies.

**ACL** is explicitly enforced in both `execute()`:
- `AcceptReview.php:52` and `RejectReview.php:54`: `if (!$this->_authorization->isAllowed('StripeIntegration_Payments::accept_reject_manual_review'))` → error + redirect. The resource is declared once in `etc/acl.xml:16` under `Magento_Sales::actions`. A lower-privilege admin without that resource cannot approve/reject.

**Behavioural notes for attack modelling:**
- The order is loaded via `orderRepository->get($orderId)` *after* the ACL gate (`:57`), and the privileged operations (`reviews->approve`, refund/cancel) are all *after* the ACL gate, so no privileged side-effect happens pre-ACL. The only pre-ACL effect is reading the `order_id` param.
- **State-mutating GET**: neither controller implements `HttpPostActionInterface`; they act on `getRequest()->getParam('order_id')` for any method. State change (Stripe review approve at `AcceptReview.php:72`; online creditmemo/refund or cancel at `RejectReview.php:84-93`) happens on a GET. Combined with admin CSRF protection this is not a classic CSRF, but any XSS in admin or a leaked secret-key URL would let an attacker approve a fraudulent order's Radar review or trigger a refund.
- `AcceptReview` writes the approving admin's username into Stripe PI metadata (`:79-80`) and a cache key `admin_reviewed_<id>` (`:75`) so the `review.closed` webhook becomes a no-op — relevant if the downstream agent models webhook-vs-admin race conditions.
- `RejectReview` catch block (`:110-112`) swallows the real exception and shows a generic message; the order may be left in `Radar::MANUAL_REVIEW_STATE_CODE` (`:105-107`). `canCancelOrder` (`:119-131`) decides cancel vs online creditmemo by invoice state.

### 5–7. Zero-total bypass — `Plugin/Validations/ZeroTotalCheck.php`

This is the most security-relevant price-integrity item. It is an `afterIsApplicable` plugin on Magento's `Magento\Payment\Model\Checks\ZeroTotal` (the core check that normally disallows a payment method when the grand total is 0).

```
afterIsApplicable($subject, $result, $paymentMethod, $quote):
  if $result            -> return $result          // already allowed
  if !supportsSubscriptions(method) -> return $result
  if !isSubscriptionsEnabled()      -> return $result
  if !hasSubscriptions($quote)      -> return $result
  return hasNonBillableSubscriptionItems
       || hasFullyDiscountedSubscriptions
       || isZeroTotalSubscriptionFromAdjustment
```

So for a **Stripe subscription-capable method, subscriptions enabled, quote containing a subscription**, a $0 grand-total order is allowed to be placed when ANY of:

- **`getNonBillableSubscriptionItems`** (`Helper/Quote.php:333-371`): subscription items with `hasZeroInitialOrderPrice()` (trials / future start dates). Legitimate: the card is set up (SetupIntent) and billed later.
- **`hasFullyDiscountedSubscriptions`** (`Helper/Quote.php:374-404`): a sales rule discounts the subscription's base price 100% (`basePrice>0 && basePrice<=baseDiscountAmount`). The order is placed with $0 collected today; future bills resume after the stripe-coupon `expires()` (#11). Attack-modelling angle: any 100%-off coupon a customer can apply to a subscription yields an accepted no-payment order.
- **`isZeroTotalSubscriptionFromAdjustment`** (`Helper/Quote.php:414-434`): `grandTotal==0 && (RewardCurrencyAmount + GiftCardsAmountUsed + CustomerBalanceAmountUsed) > 0`. Store credit / gift card / reward points fully cover the cart.

**Trust assessment:** the adjustment and discount amounts are Magento *server-computed* totals (`getGrandTotal`, `getBaseDiscountAmount`, `getGiftCardsAmountUsed`, …), not client-submitted, so this is not a direct client-controlled value injection. The risk is the *breadth of the bypass*: it converts the global zero-total guard into "allowed whenever a subscription is in the cart and the today-total is 0", which is precisely the situation a coupon/credit-abuse scenario engineers. Pair with the multishipping path (#10) where OrderValidator is skipped.

### 8–10. Multishipping anonymous placement

- **Endpoints** (`etc/webapi.xml:118-129`) `place_multishipping_order` and `finalize_multishipping_order` are `anonymous`. GraphQL equivalents (`Model/GraphQL/Resolver/PlaceMultishippingOrder.php`, `FinalizeMultishippingOrder.php`) just delegate to `Api\Service`.
- **Quote resolution** (`Api/Service.php:1073-1123`): `quote = $this->quoteHelper->getQuote()`; if no quote/id → redirect to cart. `getQuote()` (`Helper/Quote.php:110-137`) returns the **checkout-session quote** (frontend) or backend session quote (admin), with an API fallback to a stored `$this->quoteId` / repo lookup. There is **no customer-id ownership re-verification** within the multishipping flow — security relies on the session↔quote binding established earlier in checkout.
- **`finalize_multishipping_order($error)`**: `$error` is an attacker-controllable string (`Model/GraphQL/Resolver/FinalizeMultishippingOrder.php:29`, REST passes through). It flows to `Helper/Multishipping.php:288-313 onPaymentFailed` → `setAddressErrorForRemainingOrders` (session) and order-cancel comments. **Correction:** `onPaymentFailed()` does NOT call `sendPaymentFailedEmail` — payment-failed emails are sent only from `placeOrder()` exception handlers (`:240`), not this finalize path. So an unauthenticated caller holding a session for a placed multishipping quote can force its orders into a "Payment failed: <error>" cancel state with attacker text in the order comment + session error (no email). Model this as a tampering / spoofing surface.
- **Validation gap (confirms payment-processing analysis)**: normal single-order Stripe placement runs the module's OrderValidator; the multishipping path does NOT. `Model/Checkout/Type/Multishipping::createOrders()` (`:85-118`) calls core `_validate()` + the per-payment-provider `PlaceOrderService`, then `Helper/Multishipping::placeOrder` (`:205-259`) builds the PaymentIntent via `Model/PaymentIntent::getMultishippingParamsFrom` (`:264-302`) and confirms it directly. The charged amount is the server-side sum of `order->getGrandTotal()` across successful orders (`PaymentIntent.php:270-277`) — not client supplied — but the module's extra single-order integrity checks are not applied here.
- **Capture amount safety**: `captureOrdersFromAdminArea`/`FromCronJob` (`Helper/Multishipping.php:458-657`) cap capture at the authorized PI amount (`if stripeAmount > paymentIntent->amount → capture paymentIntent->amount`), and skip $0 captures. No over-capture path.

### 11–12. Coupons / sales rules

- `Plugin/SalesRule/Model/Utility::afterCanProcessRule` (`:28-41`) only *suppresses* a rule for recurring/future subscription rebilling once the stripe-coupon has expired (`coupon->expires() && recurringOrderData->discountObject=="none"`). It cannot increase a discount and does not affect the first/checkout order.
- `Model/SalesRule/SaveHandler.php` / `ReadHandler.php` persist admin-only extension attributes (`coupon_duration`, `coupon_months`) to `stripe_coupons`. `coupon_months` is validated numeric for `repeating` (`SaveHandler.php:95-100`). `DataProviderPlugin.php` only serializes the coupon object into the admin form grid. None are customer-reachable.
- `Helper/Discount.php` maps applied sales-rule ids to stripe-coupon records and reads per-item discount data from quote-item extension attributes for building Stripe subscription coupons; amounts originate from Magento's own SalesRule discount data, not request input.

### 13–14. Initial / setup fees

- `Model/InitialFee.php` is a quote totals collector. The per-product fee comes from `SubscriptionProduct::getBaseInitialFeeAmount()` (`:348-358`) which reads the product attribute `sub_initial_fee` and **returns 0 if non-numeric or `< 0`**; `getInitialFeeAmount` (`:380-388`) returns 0 if `<= 0`. So the fee is non-negative and config-sourced — no negative line item, no client-set value.
- `collect()` throws `LocalizedException("You can only purchase one subscription at a time.")` if more than one subscription product is in the cart (`InitialFee.php:105-107`).
- The fee is zeroed (not negated) when payment additionalInfo carries `remove_initial_fee` / `is_recurring_subscription`, or during subscription update/reactivate (`Helper/InitialFee.php:42, 84, 100, 113-134`, `Model/InitialFee.php:113-119`). Worst case from tampering with these flags is the customer paying *less* setup fee; flag-population should be cross-checked against domains 01/07 (PaymentMethod/additionalInformation from request).
- `Plugin/Order/{Load,Save}InitialFee.php` and `Plugin/Quote/InitialFeeToOrder.php` just persist/restore the computed fee on the order/order-item via `InitialFeeManagement`; no recomputation from request.
- `Plugin/Order/AddInitialFeeToTotalsBlock.php` only adds a display total (>0 guard at `:68`) in the order/invoice/creditmemo totals block.

### 15. Future-subscription credit plugins

`Plugin/Cart/FutureSubscriptionsGiftcards|Rewards|StoreCredit` are `before` plugins on the respective Magento balance/giftcard/reward management classes; each calls `Subscriptions::checkCustomerBalancesAvailability()` (`Helper/Subscriptions.php:1841-1854`) which **throws** if the cart has trial or start-date subscriptions. This is a restriction (prevents applying credit to not-yet-billed subscriptions), not a credit-inflation path. No logic here increases a balance or reduces a non-zero today-total beyond standard Magento behaviour.

### 16. Admin order-view XSS review

`view/adminhtml/templates/paymentInfo/element.phtml` (block `Block/PaymentInfo/Element.php`, parent `Checkout.php`):
- `@noEscape` echoes: `getFormattedAmount`, `getFormattedMultishippingAmount`, `getFormattedSubscriptionAmount`, `getPreviousSubscriptionAmount`, `getFormattedNewSubscriptionAmount`.
  - `getFormattedAmount` → `currencyHelper->formatStripePrice(paymentIntent->amount, currency)` (integer Stripe amount → formatted currency).
  - `getFormattedMultishippingAmount` → `addCurrencySymbol(info->getAmountOrdered(), …)` (numeric order field).
  - subscription amounts → `subscriptions->formatInterval(plan->amount(int), currency, interval_count(int), interval)` (`Checkout.php:136-149`), and `previous/new_subscription_amount` are `(string)` of that same `formatInterval` output set server-side in `Model/Stripe/Subscription.php:416-431`.
  - All are numeric/server-formatted; no raw customer- or Stripe-text (e.g. no charge description, statement descriptor, or customer name) reaches a `@noEscape` sink here.
- Risk score/level: `ucfirst($block->getRiskScore())` and `getRiskEvaluation()` are wrapped in `escapeHtml`/`escapeHtmlAttr` (`element.phtml:123-135`).
- Payment-method name and icons use `escapeHtml`/`escapeHtmlAttr`/`escapeUrl`. Stripe dashboard links use `escapeUrl` on mode/id segments.

No stored-XSS sink identified in this template. If the downstream agent wants to chase admin XSS, the higher-value targets are elsewhere (charge descriptions, error/decline messages, customer-supplied metadata) rendered in other admin templates/comments — out of scope of the files above but worth cross-referencing order-comment generation in `Helper/Multishipping.php` (capture/cancel messages embed admin/user data) and `Api/Service.php` error strings.

---

## Cross-domain pointers for the attack-scenario agent
- ZeroTotalCheck (#5-7) + multishipping OrderValidator skip (#10) together describe the cleanest "place an order without paying today" surface.
- `finalize_multishipping_order($error)` (#9) is an anonymous, attacker-string-controlled state mutation (cancel + order comment + session error; no email) on a session-bound quote.
- Trace `remove_initial_fee` / `is_recurring_subscription` additionalInformation population (domains 01/07) to confirm whether a customer can self-set them to reduce setup fees (#14).
- Admin Radar approve/reject are GET state-mutators (#1-2): combine with any admin-context XSS or secret-key-URL leak for a fraud-approval scenario.
