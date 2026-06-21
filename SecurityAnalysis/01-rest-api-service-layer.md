# White-Box Security Analysis — REST Web API Service Layer

**Module:** StripeIntegration_Payments (Magento 2 Stripe Payments)
**Domain:** Anonymous REST Web API service layer (`etc/webapi.xml` → `Api/ServiceInterface` → `Api/Service`)
**Engagement:** Authorized white-box pentest documentation for Patchstack. No code modified.
**Audience:** Downstream AI agent that will derive concrete attack scenarios.

---

## 0. Scope & Trust Model Overview

Every route in `etc/webapi.xml` (lines 6–164) is declared with `<resource ref="anonymous"/>`. In Magento, `anonymous` means **no ACL, no bearer token, no integration credential is required** — these endpoints are reachable by any unauthenticated HTTP client. Magento's REST framework also **disables form-key CSRF validation for Web API routes** (CSRF is only enforced for `frontend`/`adminhtml` controller actions, not `webapi.xml` services). The only implicit "authentication" is the **PHP session cookie** that Magento associates with the request, because several service methods reach into `\Magento\Customer\Model\Session` and `\Magento\Checkout\Model\Session`.

The single most important architectural fact for this layer:

> **The "current customer" / "current quote" / "current order" is almost always resolved from the server-side session, NOT from a client-supplied identifier.** This is what prevents most IDOR. The client generally cannot pass an arbitrary `quoteId`, `orderId`, or `customerId` to these methods — there is no such parameter on most signatures. The attack surface is therefore concentrated in (a) **the data the client CAN inject into its own session-bound quote** (addresses, line items, coupon, shipping method, confirmation token), and (b) **the few methods that take a Stripe object id (`pm_…`, `sub_…`, `ctoken_…`) as a parameter**, where ownership must be enforced against the session's resolved Stripe customer.

### How the "current customer" is resolved (critical)
`Service::$stripeCustomer` is set once in the constructor via `$paymentsHelper->getCustomerModel()` (`Api/Service.php:169`). `Helper/Generic.php::getCustomerModel()` (`Helper/Generic.php:617–667`) resolves the Stripe customer in this priority order:
1. If a logged-in Magento customer id exists → `customerCollection->getByCustomerId($customerId, $pk)` (line 635).
2. Else if `sessionManager->getStripeCustomerId()` is set → `getByStripeCustomerIdAndPk(...)` (line 649).
3. Else by **PHP session id** → `getBySessionId($sessionId, $pk)` (line 654).

So for guests, the binding between an HTTP request and a Stripe customer is the **PHP session id**. `isLoggedIn()` on the model is just `customerSession->isLoggedIn()` (`Model/StripeCustomer.php:652–655`).

### How the "current quote" is resolved (critical)
`Helper/Quote.php::getQuote()` (`Helper/Quote.php:110–137`):
- Admin area → backend session quote.
- Frontend → `checkoutSession->getQuote()` (session-bound).
- API request fallback → only loads by `$quoteId` **if that id was set internally on the helper (`$this->quoteId`) by server code**, never from a Web API parameter. None of the Service methods pass a client-supplied quote id into `getQuote()`. ⇒ **No quote-id IDOR via these endpoints.**

`loadQuoteById($quoteId)` (line 154) DOES load any quote by raw id with **no ownership check**, but it is only called internally with server-derived ids (e.g. from a checkout-session DB row matched to the session, or from `$order->getQuoteId()`), not with client input.

---

## 1. Summary Table

| # | Route (`/V1/stripe/payments/…`) | HTTP | Service method | Internal auth/ownership check? | Client-controlled amount / cart? | IDOR candidate? |
|---|---|---|---|---|---|---|
| 1 | `ece_shipping_address_changed` | POST | `ece_shipping_address_changed` | None (session quote only) | Indirect: client supplies address → recomputes shipping rates on **own** quote | No (session quote) |
| 2 | `ece_shipping_rate_changed` | POST | `ece_shipping_rate_changed` | None (session quote only) | Client picks shipping method id on **own** quote | No |
| 3 | `place_order` | POST | `place_order` | None beyond session; guest path explicitly allowed | **Yes — heavy.** Client supplies billing/shipping address, shipping-rate id, `confirmationToken`. Amount server-recomputed via `collectTotals()` | No quote id, but **address/shipping/token injection** + order placement |
| 4 | `addtocart` | POST | `addtocart` | None (session quote) | **Yes** — client supplies `product`, `qty`, `super_group`, `super_attribute`, `related_product` | Arbitrary product id add; no per-product ACL beyond catalog visibility |
| 5 | `ece_params` | POST | `ece_params` | None | Reads prices for a `productId` (read-only) | Product price disclosure only |
| 6 | `get_future_subscriptions` | POST | `get_future_subscriptions` | None (session quote) | Client supplies billing/shipping/shippingMethod → mutates own quote; **saves only when `billingAddress` is non-empty** (`:552-556`) | No |
| 7 | `get_checkout_payment_methods` | POST | `get_checkout_payment_methods` | None (session quote) | Client supplies billing/shipping/**couponCode** → mutates + **saves** own quote | No (own quote), but coupon set here |
| 8 | `get_checkout_session_id` | GET | `get_checkout_session_id` | Session quote / last-order matching | No | No (matched to session) |
| 9 | `get_checkout_session_url` | GET | `get_checkout_session_url` | Same as #8 | No | No |
| 10 | `restore_quote` | POST | `restore_quote` | Session last-order only | No | No |
| 11 | `update_cart` | POST | `update_cart` | Session quote; compares quote vs its own order | Client supplies `data.additional_data.token/confirmation_token` | **Can cancel the session's own pending order** |
| 12 | `add_payment_method` | POST | `add_payment_method` | **Yes** — `isLoggedIn()` required | Client supplies `paymentMethodId`/`ctoken` + `subscriptionId` | **`subscriptionId` NOT ownership-checked here** (see §12) |
| 13 | `delete_payment_method` | POST | `delete_payment_method` | **Yes** — `isLoggedIn()` + ownership in `verifyCanDeletePaymentMethod` | Client supplies `paymentMethodId` + `fingerprint` | Ownership enforced on detach; **`fingerprint` drives bulk delete** (see §13) |
| 14 | `list_payment_methods` | GET | `list_payment_methods` | **Yes** — `isLoggedIn()` | No | No (own Stripe customer) |
| 15 | `place_multishipping_order` | POST | `place_multishipping_order` | None beyond session quote | Places real orders + confirms PaymentIntent | No quote id (session); places order |
| 16 | `finalize_multishipping_order` | POST | `finalize_multishipping_order` | None beyond session quote | Client supplies `error` string (used in order comments + session errors; **no email on this path**) | No quote id (session) |
| 17 | `get_stripe_configuration` | GET/POST | `getStripeConfiguration` | None | No | Exposes publishable key only (by design) |
| 18 | `get_stripe_ece_configuration` | GET | `get_stripe_ece_configuration` | None | No | Publishable key only (no customerSession secret — see §18); the customerSession-secret risk is on `get_stripe_configuration` instead |
| 19 | `get_installment_plans` | POST | `getInstallmentPlans` | None (session) | No | No (session) |
| 20 | `get_requires_action` | GET | `get_requires_action` | Session last-order only | No | Returns a PaymentIntent **client_secret** (see §20) |
| 21 | `get_upcoming_invoice` | GET | `get_upcoming_invoice` | Session subscription-update only | No | No (subscription id from session) |
| 22 | `change_subscription_payment_method` | POST | `change_subscription_payment_method` | **Yes** — `isLoggedIn()` + `ownsSubscriptionId()` | Client supplies `subscriptionId` + `paymentMethodId` | Ownership enforced on subscription; **`paymentMethodId` not ownership-checked** (see §22) |

---

## 2. Cross-Cutting Findings (apply to most/all endpoints)

- **F-AUTH-1 (Anonymous + session-only):** All routes are `anonymous`. Methods that perform privileged customer actions (`add_payment_method`, `delete_payment_method`, `list_payment_methods`, `change_subscription_payment_method`) gate only on `$this->stripeCustomer->isLoggedIn()` / `customerSession->isLoggedIn()`. Everything else trusts the session-bound quote/order with no explicit check.
- **F-CSRF-1:** No CSRF token is validated (Web API design). Any state-changing POST (`place_order`, `addtocart`, `update_cart`, `place_multishipping_order`, `add_payment_method`, `delete_payment_method`, `change_subscription_payment_method`) is invokable cross-site if the victim's session cookie is sent. Note Magento session cookies are typically `SameSite=Lax`, which blocks cross-site POST in modern browsers — but this is browser/config dependent and should be flagged.
- **F-RATE-1:** No rate limiting, throttling, or replay protection is implemented in this layer. `add_payment_method` and `place_order` each create Stripe API objects (SetupIntents / PaymentIntents / customers) on every call — abusable for cost/enumeration/Stripe-side rate exhaustion.
- **F-SER-1 (JSON-decoded params trusted):** Parameters typed `mixed` in the interface (`$result`, `$params`, `$data`, `$billingAddress`, `$shippingAddress`, `$newAddress`, `$address`) arrive as **already-decoded PHP arrays** (Magento's `webapi` framework JSON-decodes the request body into the typed argument). There is **no `unserialize()`** anywhere in this layer (good — no PHP object injection here), but the decoded arrays are passed deep into quote/address mutation with minimal whitelisting. `Service::toSnakeCase()` (`Api/Service.php:1142–1152`) and `Service::adjustNestedFields()` (`Api/Service.php:428–439`) reshape arbitrary client keys directly onto quote address objects / product buy-requests.
- **F-ERR-1 (error leakage):** Many catch blocks return the raw exception message to the client, e.g. `update_cart` (`Api/Service.php:967, 979`), `get_upcoming_invoice` (`:1179, 1185`), `place_multishipping_order` (`:1092`), `finalize_multishipping_order` (`:1120`), `restore_quote` (`:715`). These can surface internal Stripe errors, order increment ids, currency mismatches, and stack-trace-adjacent detail. `place_order` returns `paymentsHelper->throwError($e->getMessage(), $e)` (`:423`).
- **F-AMOUNT-1 (server recompute, but client seeds inputs):** Charged amount is never read directly from the client. It is recomputed by `$quote->collectTotals()` after the client has injected address/shipping/coupon/items. The integrity therefore depends entirely on Magento's totals collector and the catalog/sales-rule config. The client controls every *input* to that computation (which product, which qty, which shipping method id, which coupon code, which destination region for tax). See §4, §7.

---

## 3. ECE address/rate endpoints — `ece_shipping_address_changed`, `ece_shipping_rate_changed`

### Routes
- `POST /V1/stripe/payments/ece_shipping_address_changed` → `ece_shipping_address_changed($newAddress, $location)` (`Api/Service.php:194–207`)
- `POST /V1/stripe/payments/ece_shipping_rate_changed` → `ece_shipping_rate_changed($address, $shipping_id = null)` (`Api/Service.php:219–231`)

### Auth / ownership
None. Both delegate to `eceResponseFactory->create()->fromNewShippingAddress(...)` / `fromNewShippingRate(...)`. The `ECEResponse` constructor loads `$this->quote = $this->quoteHelper->getQuote()` (`Api/Response/ECEResponse.php:71`) → **session quote only**. No client quote id. Not an IDOR.

### Inputs & handling
- `$newAddress` / `$address`: `mixed` (decoded array). Passed to `Helper/Address::getPartialMagentoAddressFromECEAddress()` (`Helper/Address.php:173–189`). Validation is minimal: throws only if not an array or `country` empty. `state`, `city`, `postal_code` flow into `region_id` lookup and onto the quote shipping+billing address (`ECEResponse.php:111–119`, `158–169`).
- Note: `clearPersonalAddressFields()` (`ECEResponse.php:202–222`) wipes name/street/phone/email before applying the partial address — a deliberate measure so stale saved-customer PII isn't reused for Apple/Google Pay partial addresses.
- `$shipping_id`: free-form string set as the shipping method (`ECEResponse.php:183`). No validation that the id is among collected rates; `collectShippingRates()` is called first, then `setShippingMethod($shippingMethodId)` is set unconditionally.

### Amount/price
Recomputed: `reCollectTotals()` + `saveQuote()` (`ECEResponse.php:146–147, 186–187`). Output `resolvePayload` exposes line-item names + amounts and available shipping rates (`getShippingResolvePayload`, `getLineItems` `:561–611`) for the **session's own** quote — limited disclosure.

### State changes
**Yes** — mutates and **persists the session quote** (`saveQuote`). An attacker with only a victim's session could rewrite the victim's quote shipping address/method (a session-fixation/CSRF-adjacent concern, gated by SameSite).

---

## 4. `place_order` — order placement (highest-value endpoint)

### Route
`POST /V1/stripe/payments/place_order` → `place_order($result, $location)` (`Api/Service.php:241–426`)

### Auth / ownership
- No explicit auth. Uses session quote: `$quote = $this->quoteHelper->getQuote()` (`:243`).
- Guest checkout is **explicitly supported**: if `!customerSession->isLoggedIn()`, the quote is set to guest with `customer_email` taken from the billing address the client just supplied (`:361–369`). Logged-in path binds `customerId` from the session (`:373`). ⇒ No quote-id IDOR; the order is always placed for the session's own quote.

### Inputs & handling (all from `$result`, a decoded client array)
- `$result['billingDetails']['name']` / `['shippingAddress']['name']` → parsed into first/middle/last via `nameParserFactory` (`:257–273`). Set as quote customer name.
- `$result['billingDetails']` → `addressHelper->getMagentoAddressFromECEAddress()` → quote billing address (`:276`, `Helper/Address.php:92–120`). **Client fully controls billing address fields** (street, city, postcode, country, region, email, phone, company).
- `$result['expressPaymentType']` → interpolated into placeholder strings when billing address is incomplete (`:287–291`). Reflected only into stored address strings ("Unavailable via $methodCode"), persisted to order — low-risk stored-text injection vector worth noting.
- `$result['shippingAddress']` → `getMagentoShippingAddressFromECEResult()` (`:313`, `Helper/Address.php:122–171`). Client controls shipping address. If absent, falls back to the quote's existing shipping address.
- `$result['shippingRate']['id']` → `setShippingMethod()` (`:344`). **Client picks the shipping method id**; `collectShippingRates()` is called first but there is no assertion the chosen id is a valid/collected rate.
- `$result['confirmationToken']['id']` → imported into payment `additional_data['confirmation_token']` (`:378–381`). This is the Stripe ConfirmationToken that authorizes the charge; the client supplies it.
- `$location` → stored as `payment_location` and influences the email-unset branch (`:278–281`).

### Amount/price
- **Recomputed server-side:** `setTotalsCollectedFlag(false); collectTotals()` (`:353–354`) before `quoteManagement->submit($quote)` (`:385`). The client cannot directly set a price/grand total. **However**, the client fully seeds the inputs: which shipping method, which destination region (drives tax), and — critically — the coupon was potentially applied earlier via `get_checkout_payment_methods` (§7) on the same session quote. Cross-endpoint amount manipulation should be examined (e.g. set a 100%-off coupon via #7, then place order via #4/#3).
- Telephone may be forced to `"0000000000"` (`:298`) and billing placeholders inserted, weakening downstream fraud signals.

### Redirect / output
- Returns JSON `{ redirect: urlBuilder->getUrl('stripe/payment/index', ...), client_secret: payment.getAdditionalInformation('client_secret') }` (`:412–415`). The redirect is a **server-built internal URL** (not client-controlled) — no open redirect here. The returned **`client_secret`** is the PaymentIntent/SetupIntent client secret for the order just placed (necessary for client-side confirmation, but it is sensitive — see §20).

### State changes
**Major:** reserves order id, mutates+saves quote, submits the quote → **places a real order** and dispatches `checkout_submit_all_after`. On exception, attempts `restoreQuoteById($order->getQuoteId(), ...)` (`:421`) — server-derived ids, no IDOR.

### Notable
The `confirmationToken` is trusted as supplied. There is no server-side check that the token's embedded amount/currency matches the recomputed quote total at this point (Stripe enforces this at confirm time elsewhere). Worth tracing whether amount/currency binding is validated before confirmation — see the PaymentElement/PaymentIntent domain (out of scope for this file, flag for downstream).

---

## 5. `addtocart`

### Route
`POST /V1/stripe/payments/addtocart` → `addtocart($params, $shipping_id = null)` (`Api/Service.php:450–519`)

### Auth / ownership
None. Operates on session quote (`:461`). No IDOR on the cart itself.

### Inputs & handling
- `$params` (decoded array) is reshaped by `adjustNestedFields()` (`:452`, `:428–439`) which turns `super_attribute[123]=>x` keys into nested arrays via regex `preg_match('/^(.*)\[(.*)\]$/')`. **Arbitrary client keys become nested buy-request data.**
- `$params['product']` → `productRepository->getById($productId, false, $storeId)` (`:466`). **Client supplies any product id.** Only catalog visibility/store scope constrains it (`false` = not editMode). Disabled/not-visible products may still be loadable depending on config; worth testing adding non-purchasable products.
- `$params['qty']` → normalized via `LocalizedToNormalized` locale filter (`:457–458`). Then passed into `quoteHelper->addProduct()`.
- `$params['super_group']`, `$params['super_attribute']`, `$params['related_product']` → control grouped/configurable selections and bulk-add of related product ids (`:474–493`). `related_product` is `explode(',')` then each id added with no validation (`addProductsByIds`).
- `quoteHelper->addProduct()` → `prepareBuyRequest()` strips keys containing `"custom"` (`Helper/Quote.php:591–598`) — a deliberate filter against custom-option price manipulation, but only blocks keys literally containing "custom".
- `$shipping_id` → set as shipping method if non-virtual (`:505–506`), unvalidated.

### Amount/price
Recomputed via `collectTotals()` (`:497`). Price comes from catalog; client cannot set price directly (custom-option filter noted above).

### State changes
**Yes** — adds/removes items and **saves the session quote**. Existing items for the same product/grouped ids are removed first (`:481–485`).

---

## 6. `ece_params`

### Route
`POST /V1/stripe/payments/ece_params` → `ece_params($location, $productId = null, $attribute = null)` (`Api/Service.php:521–525`)

### Auth / ownership
None. Read-only. Session quote used for cart line items.

### Inputs
- `$location` selects branch (`checkout`/`cart`/`minicart` vs product page) in `ECEResponse::fromClickAt()` (`:75–105`).
- `$productId` must be `is_numeric` (`ECEResponse.php:87`) else `CouldNotSaveException("Invalid product ID")`.
- `$attribute` passed into product resolve payload.

### Disclosure
Returns line items + element options + wallet options, including **product prices computed with tax** via `getProductResolvePayload()` / `getProductDataPrice()` (`:323–392`, `:623–648`). Effectively a price/tax oracle for any numeric product id — low severity but enumeration-capable.

### State
None (no quote save in this path).

---

## 7. `get_checkout_payment_methods` (and §6.5 `get_future_subscriptions`)

### Routes
- `POST .../get_checkout_payment_methods` → `get_checkout_payment_methods($billingAddress, $shippingAddress=null, $shippingMethod=null, $couponCode=null)` (`Api/Service.php:563–587`)
- `POST .../get_future_subscriptions` → `get_future_subscriptions($billingAddress=null, $shippingAddress=null, $shippingMethod=null)` (`Api/Service.php:527–561`)

### Auth / ownership
None. Session quote (`:565`, `:529`). No IDOR.

### Inputs & handling
- `$billingAddress`, `$shippingAddress`: decoded arrays passed through `toSnakeCase()` (`:1142`) then `addData()` directly onto the quote billing/shipping address with **no field whitelist** (`:567–571`). This means the client can write arbitrary address-object attributes onto the quote address (camelCase keys become snake_case). Flag: `addData` on a Magento address accepts any key; combined with `quoteRepository->save($quote)` (`:580`) this persists attacker-chosen address attributes.
- `$couponCode` (string): `$quote->setCouponCode($couponCode)` (`:574`) — **client applies any coupon code** to its own session quote, then `collectTotals()` + `save`. This is the canonical place a discount is introduced before `place_order`. Empty coupon clears it (`:576`).
- `$shippingMethod['carrier_code']` + `['method_code']` (in `get_future_subscriptions`) → concatenated and set as shipping method (`:540–545`).

### Amount/price
`collectTotals()` then `quoteRepository->save($quote)` (`:578–580`, `:549–556`). The discount/shipping the client requests is applied to the persisted quote. **This endpoint is the most direct lever for influencing the eventual charged amount** (coupon + shipping + tax-region), because the mutated+saved quote is the same one `place_order` later submits.

### Disclosure
Returns available payment methods for the quote (`checkoutSessionFactory->create()->getAvailablePaymentMethods($quote)`), and for subscriptions the future-subscription details.

### State changes
**Yes** — persists the session quote (coupon, addresses, shipping method).

---

## 8–9. `get_checkout_session_id` / `get_checkout_session_url`

### Routes
`GET .../get_checkout_session_id` → `get_checkout_session_id()` (`:591–605`); `GET .../get_checkout_session_url` → `get_checkout_session_url()` (`:609–623`). Both call private `getCheckoutSession()` (`:631–695`).

### Auth / ownership
Session-anchored. `getCheckoutSession()`:
- If session quote has an id → `checkoutSessionCollection->getByQuoteId($quote->getId())` (`:636`). The quote id is from the session, not the client.
- Else uses `checkoutSession->getLastRealOrderId()` (`:653`) → `getByOrderIncrementId()` (`:660`), then `loadQuoteById($checkoutSessionModel->getQuoteId())` (server-derived) and `restoreQuoteById()`.
- Verifies `quoteIsDifferentFromOrder()` (`:680`) and may cancel/forget the order.

⇒ No client id parameters; **not an IDOR**. `getByQuoteId`/`getByOrderIncrementId` (`Collection.php:14–26`) do raw `addFieldToFilter` lookups, but the values fed in are session-derived.

### Disclosure
Returns the Stripe Checkout **Session id** / **Session URL** for the session's own order. The URL is a Stripe-hosted checkout URL (off-site, Stripe domain) — not an open-redirect into an attacker URL.

### State changes
May **cancel/forget** the session's own order if quote≠order (`:682–689`).

---

## 10. `restore_quote`

### Route
`POST .../restore_quote` → `restore_quote()` (`:704–719`) → private `restoreQuote()` (`:721–733`).

### Auth / ownership
Session only: `checkoutHelper->getCheckout()->getLastRealOrder()` (`:726`). Only restores if `order->getState() == "pending_payment"`. Uses `$order->getQuoteId()` (server-derived). No client input. Not an IDOR.

### State changes
Reactivates the session's own last quote (`restoreQuoteById`, `:735–751` — `setIsActive(1)`, clears reserved order id, replaces session quote).

### Note
`restoreQuoteById` itself has no ownership guard, but is only ever called with ids from session-matched orders/checkout-session rows.

---

## 11. `update_cart`

### Route
`POST .../update_cart` → `update_cart($data = null)` (`:761–983`)

### Auth / ownership
Session quote (`:765`). Loads the **order tied to the session quote** via `paymentElement->load($quote->getId(),'quote_id')` → `getOrderIncrementId()` or `$quote->getReservedOrderId()` (`:780–795`), then `orderHelper->loadOrderByIncrementId($orderIncrementId)` (`:797`). The order is derived from the session quote, **not** from a client-supplied order id. ⇒ Not a classic IDOR.

### Inputs & handling
- `$data['additional_data']['token']` / `['confirmation_token']` (`:911–916`): compared against the order's stored token/confirmation_token. If the client sends a **different** token, the code interprets it as "payment method changed" and **cancels the existing pending order** (`cancelOrderWithComment`, `:920–940`). So a client can force-cancel its own session's pending order by sending a mismatched token. Limited to own order.

### Amount/price
This method is a **comparator**: it checks whether quote vs order differ in currency, email, subtotal, grand total, items, shipping, billing (`compare->isDifferent`, `:814–909`). If different, it cancels the order and tells the client to place a new one. It does not set amounts; it guards consistency. Relevant because it is the integrity gate between a failed payment and a re-placement.

### State changes
May **cancel/close the session's own order** and may **confirm the PaymentElement** (`paymentElement->confirm($order)`, `:956`). Returns raw error messages on failure (`:967`).

---

## 12. `add_payment_method` — saved card add (authenticated)

### Route
`POST .../add_payment_method` → `add_payment_method($paymentMethodId, $subscriptionId = null)` (`:1198–1242`)

### Auth / ownership
- **Requires login:** `if (!$this->stripeCustomer->isLoggedIn()) throw …` (`:1200`). Good.
- The SetupIntent is created with `"customer" => $this->customer->getStripeId()` (resolved from session, `Helper/SetupIntent.php:127`). So the new payment method is attached to the **session customer's** Stripe id — the client cannot target another customer via the PM id.

### Inputs & handling
- `$paymentMethodId`: may be a `pm_…` or a `ctoken_…` (confirmation token). Routed in `setupIntentHelper->getSavePaymentMethodParams()` (`SetupIntent.php:118–156`): if `isConfirmationToken` → `confirmation_token`, else `payment_method` + mandate data. Empty → LocalizedException (`:1203`).
- `$subscriptionId` (optional): passed straight into `getSavePaymentMethodParams($paymentMethodId, $subscriptionId)` and used **only to build a return_url**: `getReturnUrl()` → `getUrl("stripe/subscriptions/changepaymentmethod", ['subscription_id' => $subscriptionId])` (`SetupIntent.php:158–170`).
  - **F-IDOR-12 (flag):** `$subscriptionId` is **not** validated against `ownsSubscriptionId()` here (unlike §22). It is reflected into a `return_url` querystring. By itself this only seeds a URL the user is redirected to after SetupIntent confirmation; the actual subscription mutation happens in the `stripe/subscriptions/changepaymentmethod` controller (a different domain — flag for downstream to verify that controller re-checks ownership). If that controller trusts the `subscription_id` query param, this becomes a cross-customer subscription-PM-change vector. **Trace required outside this file.**

### Output
Returns the formatted payment method; if SetupIntent `requires_action`, includes its **`client_secret`** (`:1227`).

### State changes
Creates a Stripe SetupIntent and (on success) attaches/saves a PM to the session customer; may set `allow_redisplay=always` (`:1212–1215`). No rate limit (F-RATE-1) — repeated calls create SetupIntents.

---

## 13. `delete_payment_method` — saved card delete (authenticated)

### Route
`POST .../delete_payment_method` → `delete_payment_method($paymentMethodId, $fingerprint = null)` (`:1253–1279`)

### Auth / ownership
- **Requires login** (`:1255`) and `getStripeId()` (`:1261`).
- Ownership enforced in `StripeCustomer::deletePaymentMethod` → `detachPaymentMethod` → `verifyCanDeletePaymentMethod()` (`Model/StripeCustomer.php:335–408`). Final guard (`:404–407`): throws `InvalidPaymentMethod` unless `paymentMethod->customer == $this->getStripeId()`. So a logged-in attacker **cannot detach another customer's PM by id** — Stripe associates the PM with a customer and the code checks it.
- Also blocks deletion if the PM is used by in-flight orders (`processing`/`pending_payment`/etc.) or active/trialing subscriptions (`:343–402`).

### Inputs & handling — **F-FINGERPRINT-13 (flag)**
- `$fingerprint` (client-supplied string). After detaching the requested PM, `deletePaymentMethod` enumerates the customer's **own** remaining saved methods of the same type and detaches every one whose `fingerprint` matches the supplied `$fingerprint` — **or whose type has no fingerprint at all** (`Model/StripeCustomer.php:453–463`): `if (empty($method->{$type}->fingerprint) || $method->{$type}->fingerprint == $fingerprint)`. 
  - Scope is limited to the attacker's own Stripe customer (no cross-customer impact), but a client controlling `$fingerprint` can **bulk-delete its own saved methods**, and for fingerprint-less types (e.g. Revolut, per the code comment) **all methods of that type are deleted regardless of the supplied fingerprint**. Document as a logic/abuse issue rather than cross-tenant IDOR.

### Output
Returns a localized message including the deleted card's `last4` (`:1268–1271`).

---

## 14. `list_payment_methods` (authenticated)

### Route
`GET .../list_payment_methods` → `list_payment_methods()` (`:1287–1293`)

### Auth / ownership
Requires login (`:1289`). Returns `stripeCustomer->getSavedPaymentMethods(null, true, false)` — the **session customer's** methods only (resolved via Stripe id, `Model/StripeCustomer.php:475–524`). The `false` third arg (`$onlyWhenEnabled=false`) means it returns saved methods **even if the "save payment method" feature is disabled** in config (`:487–488` short-circuit is skipped). Minor info-exposure nuance worth noting. No IDOR.

---

## 15. `place_multishipping_order`

### Route
`POST .../place_multishipping_order` → `place_multishipping_order()` (`:1073–1095`)

### Auth / ownership
Session quote (`:1077`). If empty → redirect to cart. Calls `multishippingHelper->placeOrder($quote->getId())` (`:1081`) — the quote id is **session-derived**. Inside `Helper/Multishipping::placeOrder($quoteId)` (`Helper/Multishipping.php:143–259`), the quote and multishipping models are all loaded `byQuoteId` from that session id. No client quote id ⇒ not an IDOR.

### Inputs / amount
No request params. Payment method/confirmation token come from the persisted multishipping-quote DB model (`:152, 224`). PaymentIntent created server-side from quote totals (`getMultishippingParamsFrom`, `:208`). Charged amount is server-derived.

### Output / redirect
Returns `{ redirect: <internal url> }` from `getFinalRedirectUrl($quoteId)`, or `{ authenticate: <client_secret> }` on `SCANeededException` (`:1086` — exposes a PaymentIntent client_secret for SCA), or `{ error: <raw message> }` (`:1092`). Redirect targets are server-built Magento URLs.

### State changes
**Major:** creates multiple real orders, creates+confirms a Stripe PaymentIntent (`:209, 226`), saves orders/transactions.

---

## 16. `finalize_multishipping_order`

### Route
`POST .../finalize_multishipping_order` → `finalize_multishipping_order($error = null)` (`:1105–1123`)

### Auth / ownership
Session quote (`:1109`). Calls `multishippingHelper->finalizeOrder($quote->getId(), $error)` — session quote id. Not an IDOR.

### Inputs
- `$error` (client string): passed to `finalizeOrder` → if truthy, `onPaymentFailed($quote,$error)` which cancels the quote's orders and **embeds `$error` into order status comments and session error messages** (`Helper/Multishipping.php:288–313`). **Correction:** no customer "payment failed" email is sent on this finalize path — email sends occur only in `placeOrder()` exception handlers (`Helper/Multishipping.php:240`), not in `onPaymentFailed()`.
  - **F-INJECT-16 (flag):** Client-controlled `$error` is reflected into order history comments and session error output. Potential stored-text injection (e.g. misleading failure reasons). Limited to the session's own orders.

### State changes
Cancels/holds the session quote's orders; dispatches `checkout_submit_all_after`; returns server-built redirect or raw `{ error }`.

---

## 17–18. Configuration endpoints

### `getStripeConfiguration`
`GET|POST .../get_stripe_configuration` → `getStripeConfiguration()` (`:1299–1302`) → `initParams->getAPIModuleConfiguration()` (`Helper/InitParams.php:101–114`). Returns `apiKey` = **publishable key** (`pk_…`, by design public), locale, appInfo, betas, and serialized element options. **No secret key / webhook secret is exposed** here (grep confirms only `getPublishableKey()` is used). Low risk; exposure of betas/appInfo/config is informational.

### `get_stripe_ece_configuration`
`GET .../get_stripe_ece_configuration` → `get_stripe_ece_configuration($location)` (`:1312–1315`) → `initParams->geECEConfiguration($location)` (`Helper/InitParams.php:588+`). `$location` is client-controlled and selects config branch. Returns ECE wallet config (publishable key + options). 
- **Correction (verified):** the `geECEConfiguration` path does NOT reach the `customerSession`-creating branch — it returns `getStripeParams()` only (publishable key / locale / appInfo / options), `InitParams.php:588-601` → `:230-239`. So this endpoint does not leak a customerSession secret.
- **Flag for downstream (relocated to the correct endpoint):** the customerSession client_secret risk is real but lives on the anonymous **`get_stripe_configuration`** endpoint (§ Module Configuration), not here. `getElementOptions()` can include `elementsOptions.customerSessionClientSecret` when `Config::hasCustomerSessionFeatures($quote)` is true (`Helper/InitParams.php:389-404`, gated by `Model/Config.php:810-818`), bound to whatever Stripe customer the session resolves to. An anonymous caller could obtain a customer-session client secret for the session's customer — trace this branch.

---

## 19. `get_installment_plans`

### Route
`POST .../get_installment_plans` → `getInstallmentPlans()` (`:1307–1310`). Returns `checkoutSession->getInstallmentPlans()` — pulled from the **session** (set earlier server-side). No client input, no IDOR. Low risk.

---

## 20. `get_requires_action` — returns a PaymentIntent client_secret

### Route
`GET .../get_requires_action` → `get_requires_action()` (`:1005–1043`)

### Auth / ownership
- Uses `checkoutSession->getLastRealOrderId()` (`:1007`) → `loadOrderByIncrementId` (`:1013`). **Order id comes from the session**, not the client. Not a classic IDOR.
- Resolves a Stripe PaymentIntent/SetupIntent from that order; if status `requires_action`, returns **`intent->client_secret`** (`:1039`).

### F-SECRET-20 (flag)
The endpoint discloses a Stripe **client_secret** for the session's last order's intent. This is by design (client needs it to complete 3DS/SCA), but: it is an anonymous GET, the secret enables confirming/acting on that intent client-side, and it depends solely on session binding. If the session's `getLastRealOrderId()` can be influenced (e.g. via `restore_quote` / checkout-session flows that call `setLastRealOrderId`), examine whether a secret for a different order could be surfaced. Also note `restoreQuote()` is invoked as a side effect (`:1036`) for non-offline actions — a GET with a state-changing side effect.

---

## 21. `get_upcoming_invoice`

### Route
`GET .../get_upcoming_invoice` → `get_upcoming_invoice()` (`:1167–1188`) → `subscriptionsHelper->getUpcomingInvoice()` (`Helper/Subscriptions.php:1451–1537`).

### Auth / ownership
Subscription id comes from `checkoutSession->getSubscriptionUpdateDetails()['_data']['subscription_id']` (`Subscriptions.php:1454–1461`) — **session-derived**, not a client parameter. Not an IDOR.

### Output / errors
Returns invoice preview amounts/labels for the session's subscription-update flow. Catches `InvalidRequestException` and returns the **raw Stripe message** for non-currency cases (`Api/Service.php:1179`) and raw exception messages otherwise (`:1185`) — F-ERR-1.

---

## 22. `change_subscription_payment_method` — authenticated, ownership-checked

### Route
`POST .../change_subscription_payment_method` → `change_subscription_payment_method($subscriptionId, $paymentMethodId)` (`:1317–1352`)

### Auth / ownership — strongest in the file
- Requires login (`:1319`), non-empty ids (`:1322, 1325`), `getStripeId()` (`:1330`).
- **Ownership enforced:** `if (!$this->stripeCustomer->ownsSubscriptionId($subscriptionId)) throw …` (`:1333`). `ownsSubscriptionId()` retrieves the subscription from Stripe and checks `subscription->customer == $this->getStripeId()` (`Model/StripeCustomer.php:708–728`). ⇒ A logged-in attacker cannot change another customer's subscription. Good.

### F-IDOR-22 (flag) — the payment method id is NOT ownership-checked
- After ownership of the **subscription** is verified, the code does `stripeSubscriptionModel->update(['default_payment_method' => $paymentMethodId])` (`:1336–1337`) with the **client-supplied `$paymentMethodId` passed straight to Stripe with no verification that the PM belongs to the same customer** (no `attachPaymentMethod`/`paymentMethod->customer == getStripeId()` check, unlike `delete`/`attach` paths).
  - Stripe itself will usually reject setting a `default_payment_method` that isn't attached to the subscription's customer, so practical impact may be limited to a Stripe API error. But the **absence of an application-side ownership check on `$paymentMethodId` is inconsistent** with the rest of the module (`attachPaymentMethod` at `Model/StripeCustomer.php:638–646` explicitly logs+blocks cross-customer PMs). Downstream agent should test whether any PM id (e.g. `pm_…` of another customer, or a shared/guessable id) can be set, and whether errors leak info. Raw error message is returned via `CouldNotSaveException` (`:1349`) — F-ERR-1.

---

## 23. Consolidated Flag List (for the attack-scenario agent)

| ID | Endpoint(s) | Issue | Severity hint |
|---|---|---|---|
| F-AUTH-1 | all | Anonymous routes; privileged ones gate only on `isLoggedIn()` session | High context |
| F-CSRF-1 | all POST | No CSRF token (Web API); state changes ride session cookie (SameSite-dependent) | Med |
| F-RATE-1 | `add_payment_method`, `place_order`, `*multishipping*` | No rate limiting; each call creates Stripe objects | Med |
| F-SER-1 | `place_order`, `addtocart`, `get_*` | Decoded arrays `addData()`'d onto quote/address with no whitelist; `adjustNestedFields` regex; no `unserialize` (so no POI) | Med |
| F-AMOUNT-1 | `get_checkout_payment_methods` → `place_order` | Client seeds coupon/shipping/region on its own persisted quote before server recompute; cross-endpoint amount manipulation | High to verify |
| F-ERR-1 | many | Raw exception/Stripe messages returned to client | Low–Med |
| F-IDOR-12 | `add_payment_method` | `subscriptionId` reflected into return_url without ownership check; depends on downstream controller | Med (trace) |
| F-FINGERPRINT-13 | `delete_payment_method` | `fingerprint` drives bulk delete of own methods; fingerprint-less types deleted unconditionally | Low–Med |
| F-INJECT-16 | `finalize_multishipping_order` | Client `error` string injected into order comments + customer email | Low–Med |
| F-SECRET-20 | `get_requires_action` | Anonymous GET returns PaymentIntent `client_secret`; has state side effect (`restoreQuote`) | Med |
| F-CONFIG-18 | `get_stripe_configuration` (NOT the ECE config endpoint) | Anonymous exposure of a Stripe `customerSession` client_secret via `elementsOptions.customerSessionClientSecret` when customer-session features enabled (`InitParams.php:389-404`) | Med (trace) |
| F-IDOR-22 | `change_subscription_payment_method` | Subscription ownership checked, but `paymentMethodId` NOT verified to belong to the customer | Med |

### IDOR bottom line
The session-binding design (quote/order/customer all resolved from the PHP session, never from a Web API id parameter) **eliminates the obvious IDOR vectors** for quote/order/customer. The residual cross-user concerns are: (a) **F-IDOR-12** (`subscriptionId` → return_url, pending downstream controller behavior) and (b) **F-IDOR-22** (`paymentMethodId` not ownership-checked on subscription PM change). The richest non-IDOR attack surface is **amount/discount manipulation by seeding the session quote** (coupon via #7, shipping/product via #3/#4) and then placing the order, plus **client_secret disclosure** on anonymous GETs.
