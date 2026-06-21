# White-Box Security Reference — GraphQL Resolvers (Stripe Payments for Magento 2)

Scope: every resolver in `Model/GraphQL/Resolver/` (22 files), the GraphQL schema `etc/schema.graphqls`, and the shared backend `Api/Service.php` plus the ownership/auth primitives in `Model/StripeCustomer.php`, `Helper/Generic.php`, and `Helper/SetupIntent.php` that the resolvers ultimately depend on.

Audience: a downstream agent that will propose attack scenarios. This document describes HOW the resolvers work, where trust is placed, and where checks are present vs absent. It is factual; it does not propose exploits.

---

## 0. Architecture: the resolvers are thin pass-throughs

CRITICAL STRUCTURAL FACT: **Not a single resolver in `Model/GraphQL/Resolver/` reads `$context`.** None of them call `$context->getUserId()`, `$context->getExtensionAttributes()->getIsCustomer()`, or any other authentication primitive. The `$context` argument is declared in every `resolve()` signature and then ignored.

Every resolver does the same three things:
1. (Sometimes) validate that a required scalar input is non-empty, throwing `GraphQlInputException`.
2. (Sometimes) `json_decode()` a client-supplied JSON string.
3. Call a method on `\StripeIntegration\Payments\Api\Service` (constructor-injected as `$this->api`), then `unserialize()` the result via `\Magento\Framework\Serialize\SerializerInterface` and return it.

Therefore **all authentication, authorization, and ownership enforcement happens inside `Api/Service.php` and the models/helpers it calls — never in the resolver layer.** The schema's `@doc` strings ("logged in customer") are NOT enforced by the resolver; they are only enforced if the underlying `Service` method calls `$this->stripeCustomer->isLoggedIn()`.

The "current customer" is resolved lazily in `Api/Service.php:169`:
```php
$this->stripeCustomer = $paymentsHelper->getCustomerModel();
```
`Helper/Generic::getCustomerModel()` (Generic.php:617-667) builds a `StripeCustomer` model bound to the Magento customer id returned by `getCustomerId()`.

`Helper/Generic::getCustomerId()` (Generic.php:217-251) for a GraphQL request resolves identity from the JWT/OAuth context:
```php
else if ($this->userContext->getUserType() == UserContextInterface::USER_TYPE_CUSTOMER)
    return $this->userContext->getUserId();             // GraphQL Bearer token path
else if ($this->customerSession->isLoggedIn())
    return $this->customerSession->getCustomerId();     // session path
```
`StripeCustomer::isLoggedIn()` (StripeCustomer.php:652-655) returns `$this->customerSession->isLoggedIn()`. NOTE the asymmetry: identity for *binding the Stripe customer* comes from `userContext` (the GraphQL token) in `getCustomerId()`, but the `isLoggedIn()` gate reads `customerSession`. For a token-authenticated GraphQL request these are expected to be consistent (Magento populates the session from the token), but this is a trust assumption worth flagging — the "is logged in" gate and the "which customer am I" lookup read from two different sources.

`json_decode()` returns `null` on malformed JSON without throwing; resolvers that decode then pass the `null`/partial array straight to the Service. There is no schema validation of the *contents* of any JSON-string input.

---

## Summary Table

| Resolver | GraphQL op | Requires auth? (where enforced) | Ownership check? | Client-controlled Stripe IDs passed to Stripe? | IDOR candidate? |
|---|---|---|---|---|---|
| AddStripePaymentMethod | mutation `addStripePaymentMethod` | YES — `Service::add_payment_method` → `isLoggedIn()` | Implicit — PM attached to caller's own Stripe customer via SetupIntent `customer=>own id` | YES — `payment_method`/`ctoken_` token (client-chosen) | LOW (see §1) |
| ListStripePaymentMethods | mutation `listStripePaymentMethods` | YES — `isLoggedIn()` | N/A — lists only caller's `getStripeId()` PMs | No client IDs | NO |
| DeleteStripePaymentMethod | mutation `deleteStripePaymentMethod` | YES — `isLoggedIn()` + `getStripeId()` | YES — `verifyCanDeletePaymentMethod` asserts `pm.customer == own stripeId` (StripeCustomer.php:404) | YES — `payment_method`, plus `fingerprint` | MEDIUM (primary PM guarded; see §3 fingerprint blast radius) |
| ChangeSubscriptionPaymentMethod | mutation `changeSubscriptionPaymentMethod` | YES — `isLoggedIn()` + `getStripeId()` | PARTIAL — `ownsSubscriptionId()` checks subscription owner; **payment_method is NOT ownership-checked** | YES — `subscription_id` AND `payment_method` | HIGH-INTEREST (see §4) |
| GetUpcomingInvoice | query `getUpcomingInvoice` | Depends on `Service::get_upcoming_invoice` (no auth in resolver) | Backend-dependent | No client IDs | review backend |
| GetFutureSubscriptions | query `getFutureSubscriptions` | NO auth in resolver | N/A (quote-scoped) | No Stripe IDs; 3 JSON blobs `json_decode`'d | Address/price influence |
| GetCheckoutPaymentMethods | query `getCheckoutPaymentMethods` | NO auth in resolver | N/A (quote-scoped) | No Stripe IDs; JSON blobs + `couponCode` | Coupon/address influence |
| UpdateCart | mutation `updateCart` | NO auth in resolver | N/A (quote-scoped) | No Stripe IDs; `data` JSON `json_decode`'d | review backend |
| GetCheckoutSessionId | query `getCheckoutSessionId` | NO auth in resolver | Quote-scoped | No client IDs | review backend |
| GetCheckoutSessionUrl | query `getCheckoutSessionUrl` | NO auth in resolver | Quote-scoped | No client IDs | redirect output |
| GetInstallmentPlans | query `getInstallmentPlans` | NO auth in resolver | Quote-scoped | No client IDs | NO |
| GetRequiresAction | query `getRequiresAction` | NO auth in resolver | Quote/session-scoped | No client IDs | returns client_secret |
| ModuleConfiguration | query `getStripeConfiguration` | NO (public config) | N/A | No client IDs | info exposure (pk) |
| GetStripeECEConfiguration | query `getStripeECEConfiguration` | NO auth in resolver | N/A | No client IDs; `location` whitelisted to 3 values | NO |
| GetECEParams | **mutation** `getECEParams` | NO auth in resolver | N/A (quote/product-scoped) | No Stripe IDs; `location`,`productId`,`attribute` | price/product influence |
| AddToCart | mutation `addToCart` | NO auth in resolver | N/A (quote-scoped) | No Stripe IDs; `params` JSON `json_decode`'d, `shipping_id` | cart manipulation |
| ECEShippingAddressChanged | mutation `eceShippingAddressChanged` | NO auth in resolver | N/A | No Stripe IDs; `newAddress` array, `location` | address/price influence |
| ECEShippingRateChanged | mutation `eceShippingRateChanged` | NO auth in resolver | N/A | No Stripe IDs; `address` array, `shippingMethodId` | shipping/price influence |
| ECEPlaceOrder | mutation `ecePlaceOrder` | NO auth in resolver | N/A (quote-scoped) | `result` JSON `json_decode`'d → may carry confirmation token | order placement; redirect/client_secret out |
| RestoreQuote | mutation `restoreQuote` | NO auth in resolver | Session-scoped (last order) | No client IDs | review backend |
| PlaceMultishippingOrder | mutation `placeMultishippingOrder` | NO auth in resolver | Quote-scoped | No client IDs | redirect + authenticate (client_secret) out |
| FinalizeMultishippingOrder | mutation `finalizeMultishippingOrder` | NO auth in resolver | Quote-scoped | No client IDs; `error` string | redirect output |

"NO auth in resolver" means the resolver itself contains no auth code; the effective requirement depends on the named `Service` method (the payment-method/subscription methods do gate on `isLoggedIn()`; the cart/ECE methods are scoped to the active quote/session and are designed to work for guests).

---

## 1. AddStripePaymentMethod.php

- File: `Model/GraphQL/Resolver/AddStripePaymentMethod.php`
- Mutation: `addStripePaymentMethod(input: StripePaymentMethodId!): StripePaymentMethod`
- `@doc`: "Saves a payment method on the logged in customer"
- Input type `StripePaymentMethodId` (schema.graphqls:16-19): `payment_method: String!` (required), `fingerprint: String` (optional, ignored by this mutation — only delete uses it).

Resolver body (AddStripePaymentMethod.php:20-39):
- Validates `payment_method` non-empty (line 27), else `GraphQlInputException`.
- Calls `$this->api->add_payment_method($args['input']['payment_method'])`. Does NOT forward `fingerprint`. Does NOT pass `subscriptionId` (the Service signature has an optional 2nd arg, never used from GraphQL).
- `unserialize`s the result and returns it.
- No `$context` use.

Backend `Service::add_payment_method` (Api/Service.php:1198-1242):
- AUTH: line 1200 `if (!$this->stripeCustomer->isLoggedIn()) throw`. Enforced. Anonymous callers are rejected.
- `payment_method` non-empty re-checked (line 1203).
- Builds SetupIntent params via `SetupIntent::getSavePaymentMethodParams($paymentMethodId, $subscriptionId)` (SetupIntent.php:118-156). KEY: params hard-bind `"customer" => $this->customer->getStripeId()` (SetupIntent.php:127) — i.e. the caller's OWN Stripe customer. The token is placed in `payment_method` or `confirmation_token` (SetupIntent.php:137-153) and confirmed server-side. Stripe attaches the PM to the caller's customer.
- After confirmation it loads `$setupIntent->payment_method` and may flip `allow_redisplay => always` (Service.php:1212-1215).

`payment_method` flagged: it is a raw client-supplied string passed verbatim into a Stripe API call (SetupIntent confirm). The token type is sniffed by `tokenHelper->isConfirmationToken()`. Trust assumption: Stripe will reject a `pm_`/`ctoken_` that the caller is not entitled to confirm; the module does not pre-validate that the token belongs to / was created for this customer. Because the SetupIntent forcibly sets `customer` to the caller's own Stripe id, the saved PM lands on the caller's account — so this is LOW IDOR risk (you can only attach to yourself). Worth the downstream agent verifying Stripe's behavior when confirming a SetupIntent with a `payment_method` that is already attached to a *different* customer (Stripe normally errors), and the error-message leakage path (line 1239 includes `$e->getMessage()` in the thrown exception, surfaced to the GraphQL client).

Error/info leakage: the resolver re-throws `__($e->getMessage())` (line 37). `Service` wraps Stripe errors with the raw Stripe message (Service.php:1235, 1239). Stripe error strings can reach the client.

---

## 2. ListStripePaymentMethods.php

- File: `Model/GraphQL/Resolver/ListStripePaymentMethods.php`
- Mutation: `listStripePaymentMethods: [StripePaymentMethod]` (declared as a Mutation, takes no args)
- `@doc`: "List all saved payment methods of a logged in customer"

Resolver (lines 20-36): no inputs, no validation, no `$context`. Calls `$this->api->list_payment_methods()`, unserializes, returns.

Backend `Service::list_payment_methods` (Service.php:1287-1293):
- AUTH: line 1289 `isLoggedIn()` gate.
- Returns `$this->stripeCustomer->getSavedPaymentMethods(null, true, false)`.

`StripeCustomer::getSavedPaymentMethods` (StripeCustomer.php:475-523): calls `customers->allPaymentMethods($this->getStripeId(), ...)` — STRICTLY scoped to the caller's own Stripe customer id (StripeCustomer.php:494). No client-supplied id is involved. NO IDOR. Note the 3rd arg `false` (`$onlyWhenEnabled=false`) bypasses the `getSavePaymentMethod()` config gate (StripeCustomer.php:487) — listing works even when "save payment method" is disabled in admin. Each listed PM may be silently mutated to `allow_redisplay => always` as a side effect of a read query (StripeCustomer.php:500-503).

---

## 3. DeleteStripePaymentMethod.php  (fingerprint blast radius)

- File: `Model/GraphQL/Resolver/DeleteStripePaymentMethod.php`
- Mutation: `deleteStripePaymentMethod(input: StripePaymentMethodId!): String`
- `@doc`: "Deletes a saved payment method from a logged in customer"
- Input `StripePaymentMethodId`: `payment_method: String!`, `fingerprint: String` (schema.graphqls:16-19). Schema `@doc` on fingerprint: "When this is passed, the action will be performed on all duplicate payment methods which match the fingerprint."

Resolver (lines 17-41): validates `payment_method` non-empty; copies `fingerprint` if present; calls `$this->api->delete_payment_method($payment_method, $fingerprint)`. No `$context`.

Backend `Service::delete_payment_method` (Service.php:1253-1279):
- AUTH: `isLoggedIn()` (1255) AND `getStripeId()` must be non-empty (1261), else "The payment method does not exist."
- Delegates to `StripeCustomer::deletePaymentMethod($paymentMethodId, $fingerprint)`.

`StripeCustomer::deletePaymentMethod` (StripeCustomer.php:434-473):
- For `pm_` tokens: builds a `StripePaymentMethod` model, gets its type, then `detachPaymentMethod($paymentMethodId)` for the **primary** target.
- `detachPaymentMethod` (StripeCustomer.php:427-431) calls `verifyCanDeletePaymentMethod($paymentMethodId)` **before** detaching.

OWNERSHIP CHECK — `verifyCanDeletePaymentMethod` (StripeCustomer.php:335-408). The decisive ownership assertion is at the END (lines 404-407):
```php
if (!$this->getStripeId() || !$paymentMethod->customer || $paymentMethod->customer != $this->getStripeId())
    throw new InvalidPaymentMethod("This payment method could not be deleted...");
```
So the **primary** `payment_method` cannot belong to a different customer — the detach is gated on `pm.customer == own stripeId`. Earlier in the same method it also refuses deletion if the PM is tied to in-flight orders (lines 343-377) or to an active/trialing subscription (lines 379-402). Those Stripe queries (`paymentIntents->all`, `subscriptions->all`) are scoped to `customer => $customerId = own getStripeId()` (lines 346, 382), so they cannot leak other customers' data.

FINGERPRINT BLAST RADIUS (StripeCustomer.php:448-463): after detaching the primary PM, the code fetches `getSavedPaymentMethods([$paymentMethodType], false)` — again strictly the **caller's own** PMs (via `allPaymentMethods(own getStripeId())`) — and loops:
```php
if (empty($method->{$type}->fingerprint) || $method->{$type}->fingerprint == $fingerprint) {
    $this->detachPaymentMethod($method->id);
}
```
Analysis of blast radius:
- The duplicate-deletion loop is **customer-scoped**: the candidate set comes from the caller's own Stripe customer. A client-supplied `fingerprint` cannot reach another customer's PMs through this path, because the loop never enumerates anyone else's PMs. So fingerprint is NOT a cross-customer IDOR vector here.
- HOWEVER, two over-deletion behaviors within the caller's OWN account are worth flagging to the downstream agent:
  1. `empty($method->{$type}->fingerprint)` short-circuits the OR: **any** saved PM of the same `type` that has no fingerprint field (the code comment cites Revolut) is detached **regardless of the `fingerprint` argument**. So deleting one card of a fingerprint-less type can cascade-delete all other saved methods of that type on the caller's account.
  2. The fingerprint is matched by raw string equality with a **client-supplied** value (`$method->...->fingerprint == $fingerprint`). A caller can pass a `fingerprint` that matches several of *their own* stored PMs and have them all detached in one call. Each secondary detach goes through `detachPaymentMethod` → `verifyCanDeletePaymentMethod`, so each is still individually ownership- and in-use-checked (a secondary PM tied to an active subscription/order would throw and abort the loop).
- `src_`/`card_` legacy ids take a different branch (StripeCustomer.php:467-470): `customers->deleteSource($this->getStripeId(), $paymentMethodId)` — scoped to own customer, but NOTE this branch does NOT call `verifyCanDeletePaymentMethod`, so the in-flight-order / active-subscription protections are skipped for legacy source/card ids. Ownership is still enforced by Stripe (deleteSource on own customer), but the "don't delete a PM that's in use" safety net is absent on this branch.

Output/leakage: returns a localized success string possibly including the card last4 (Service.php:1268-1271). Errors re-thrown with `$e->getMessage()` (resolver line 39).

---

## 4. ChangeSubscriptionPaymentMethod.php  (subscription IDOR surface)

- File: `Model/GraphQL/Resolver/ChangeSubscriptionPaymentMethod.php`
- Mutation: `changeSubscriptionPaymentMethod(input: SubscriptionPaymentMethodInput!): Boolean`
- `@doc`: "Changes the default payment method of a Stripe subscription for the logged in customer"
- Input `SubscriptionPaymentMethodInput` (schema.graphqls:21-24): `subscription_id: String!`, `payment_method: String!` — BOTH required, BOTH raw client-controlled Stripe IDs.

Resolver (lines 20-41): validates both non-empty; calls `$this->api->change_subscription_payment_method($subscription_id, $payment_method)`; returns `!empty($result['success'])`. No `$context`.

Backend `Service::change_subscription_payment_method` (Service.php:1317-1352):
- AUTH: `isLoggedIn()` (1319) + `getStripeId()` non-empty (1330).
- OWNERSHIP of subscription: line 1333
  ```php
  if (!$this->stripeCustomer->ownsSubscriptionId($subscriptionId))
      throw new LocalizedException(...);
  ```
  `ownsSubscriptionId` (StripeCustomer.php:708-728) loads the subscription from Stripe and returns `subscription->customer == $this->getStripeId()`. So a caller cannot point this at **another customer's subscription** — good, this closes the obvious subscription IDOR.
- THE ACTION (Service.php:1336-1337):
  ```php
  $stripeSubscriptionModel = $this->stripeSubscriptionFactory->create()->fromSubscriptionId($subscriptionId);
  $stripeSubscriptionModel->update(['default_payment_method' => $paymentMethodId]);
  ```

GAP TO FLAG (highest-interest item in this domain): the `payment_method` argument is **NOT ownership-validated**. The code verifies the subscription belongs to the caller, then sets `default_payment_method` to whatever raw `pm_...` string the client supplies, with no check that the PM is attached to the caller's Stripe customer (no `verifyCanDeletePaymentMethod`-equivalent, no `pm.customer == own id` assertion). The PM id flows directly into a Stripe `subscriptions.update` call. Downstream agent should evaluate Stripe-side behavior: Stripe generally rejects setting a subscription's `default_payment_method` to a PM not attached to that subscription's customer, so cross-customer assignment is likely blocked by Stripe — but the **module performs no such check itself**, and any error message is surfaced verbatim to the client (Service.php:1349; resolver line 39). This is an explicit trust-in-Stripe assumption, not a defense in the module. Contrast with `add`/`delete`, which constrain the PM to the caller's own customer; `changeSubscriptionPaymentMethod` does not.

---

## 5. ModuleConfiguration.php  (public Query getStripeConfiguration)

- Query `getStripeConfiguration: ModuleConfiguration`. Resolver (lines 21-36) calls `$this->api->getStripeConfiguration()` (Service.php:1299-1301 → `initParams->getAPIModuleConfiguration()`) and `json->unserialize`s it. No auth, no inputs. Returns publishable key (`apiKey`), locale, app info, betas, and a serialized `elementsOptions` string (schema.graphqls:222-228). Intended public config for initializing Stripe Elements. Info-exposure surface: confirms Stripe is enabled and leaks the publishable key + module version (fingerprinting). Publishable keys are designed to be public; flag only the version disclosure.

## 6. GetStripeECEConfiguration.php

- Query `getStripeECEConfiguration(input: ECEConfigurationInput): ECEConfiguration`. Input: `location: String`.
- Resolver (lines 20-47): requires `location` non-empty; maps it through `getLocationConfigName()` (lines 56-68) which **whitelists** `cart|minicart|product` → config names and returns `null` for anything else. Good input constraint. Calls `Service::get_stripe_ece_configuration($location)`; re-serializes `buttonConfig` to JSON when enabled. No auth, no client Stripe IDs. NO IDOR.

## 7. GetECEParams.php

- **Mutation** `getECEParams(input: ECEParamsRequest!): ECEParams` (declared under `type Mutation`, schema.graphqls:194-200 — corrected from "Query"). Input (schema.graphqls:39-42): `location: String!`, `productId: String`. Resolver (lines 20-48) also reads an undeclared `attribute` key (line 37) — not in the schema, so unreachable from a schema-validated request, but the code path exists.
- Requires `location` non-empty. `productId`/`attribute` passed raw to `Service::ece_params($location, $productId, $attribute)`. No auth in resolver. `productId` is client-controlled and used to build the express-checkout amount/line-items — price/product-influence surface (a real cart/quote is built downstream). No Stripe IDs accepted. Returns `elementOptions.amount`, `lineItems`, etc. — amounts originate server-side from the product/quote.

## 8. AddToCart.php

- Mutation `addToCart(input: AddToCartECERequest!): [String]`. Input (schema.graphqls:97-100): `params: String` (JSON), `shipping_id: String`.
- Resolver (lines 20-50): requires `params` non-empty; `json_decode($params, true)` (line 33 — `true` = assoc array; no error handling on malformed JSON → silently `null`/partial). Forces `related_product` key to `null` if absent. Calls `Service::addToCart($params, $shippingId)`. No auth — designed for guest express checkout. `params` is an unvalidated JSON blob (product id, qty, options) consumed by the cart builder — cart-manipulation / quantity / option-injection surface lives in `Service::addToCart`, not here. No Stripe IDs.

## 9. ECEShippingAddressChanged.php

- Mutation `eceShippingAddressChanged(input: ECEShippingAddressChange): ECEParams`. Input (schema.graphqls:109-112): `location: String`, `newAddress: ECEAddress` (city/country/postal_code/state).
- Resolver (lines 20-44): requires `newAddress` and `location` non-empty; passes `$args['input']['newAddress']` (already a typed array from the schema) and `location` to `Service::ece_shipping_address_changed(...)`. No auth, no Stripe IDs. Address influences shipping-rate/tax calculation → price-influence surface downstream. Returns recalculated `ECEParams` (amount/shippingRates).

## 10. ECEShippingRateChanged.php

- Mutation `eceShippingRateChanged(input: ECEShippingRateChange): ECEParams`. Input (schema.graphqls:114-117): `shippingMethodId: String`, `address: ECEAddress`.
- Resolver (lines 20-44): requires `address` non-empty (error text says "new address"); `shippingMethodId` optional. Calls `Service::ece_shipping_rate_changed($address, $shippingId)`. `shippingMethodId` is a client-chosen shipping-method selector consumed by the quote/rate logic (Magento carrier_method code, not a Stripe id). No auth, no Stripe IDs. Price/shipping-influence surface in the backend.

## 11. ECEPlaceOrder.php

- Mutation `ecePlaceOrder(input: ECEPlaceOrder): ECEPlaceOrderResponse`. Input (schema.graphqls:119-122): `location: String`, `result: String` ("Event being sent by the ECE. Can have the confirmation token added to it.").
- Resolver (lines 20-43): requires `location` non-empty. `result = json_decode($args['input']['result'], true)` (line 34) — **client-supplied JSON decoded with no validation**, then passed wholesale to `Service::place_order($result, $location)`. This is the express-checkout order-placement entry point; `result` may embed a Stripe confirmation token and ECE event payload. The structure/trust of `$result` (amounts, tokens, addresses) is entirely defined by the backend `place_order`; the resolver applies zero validation. No auth in resolver. Output: `redirect` URL and `client_secret` (for 3DS) — both returned to the client. The `result` JSON is the principal untrusted-input surface here; downstream agent should trace `Service::place_order` for how it reconciles the client `result` against the server-side quote/PaymentIntent.

## 12. RestoreQuote.php

- Mutation `restoreQuote: RestoreQuoteOutput`. No inputs. Resolver (lines 20-36) calls `Service::restore_quote()`. No auth in resolver — operates on the session's last-placed order/quote. Returns `{ error }`. Session-scoped; no client IDs. Backend should be reviewed for which quote it restores (session vs id).

## 13. UpdateCart.php

- Mutation `updateCart(input: UpdateCartInput): UpdateCartOutput`. Input (schema.graphqls:141-143): `data: String` (JSON).
- Resolver (lines 20-37): `data = json_decode($args['input']['data'], true)` if present, else `null`; passes to `Service::update_cart($data)`. No auth, no validation of `data` contents. Returns `{ placeNewOrder, reason, error }`. The `data` JSON blob is unvalidated client input consumed by the cart-update logic — review backend. No Stripe IDs.

## 14. PlaceMultishippingOrder.php

- Mutation `placeMultishippingOrder: PlaceMultishippingOrderOutput`. No inputs. Resolver (lines 20-36) calls `Service::place_multishipping_order()`. No auth in resolver; multishipping is normally a logged-in flow but the gate (if any) is in the backend. Returns `{ redirect, error, authenticate }` where `authenticate` is a PaymentIntent **client_secret** returned to the client for 3DS. Quote/session-scoped; no client IDs accepted.

## 15. FinalizeMultishippingOrder.php

- Mutation `finalizeMultishippingOrder(error: String): FinalizeMultishippingOrderOutput`. Top-level `error` string arg.
- Resolver (lines 20-38): `error = $args['error'] ?? null`; calls `Service::finalize_multishipping_order($error)`. No auth in resolver. Returns `{ redirect, error }`. The client controls the `error` string fed into finalize logic. Quote/session-scoped; no Stripe IDs.

## 16. GetRequiresAction.php

- Query `getRequiresAction: String`. No inputs. Resolver (lines 20-37) calls `Service::get_requires_action()` and unserializes. No auth in resolver. Returns a **client_secret** (the schema field is `String`; the resolver name and `unserialize` indicate it returns the PaymentIntent/SetupIntent client secret for the current quote/session) to drive 3DS. Session/quote-scoped; no client IDs accepted. Flag: any session-fixation or quote-confusion that lets one session read another's pending client_secret would be a backend concern — the resolver applies no scoping itself.

## 17. GetCheckoutSessionId.php

- Query `getCheckoutSessionId: String`. No inputs. Resolver (lines 17-32) → `Service::get_checkout_session_id()`. No auth in resolver. Returns a Stripe Checkout session id. Quote/session-scoped; no client IDs.

## 18. GetCheckoutSessionUrl.php

- Query `getCheckoutSessionUrl: String`. No inputs. Resolver (lines 17-32) → `Service::get_checkout_session_url()`. No auth in resolver. Returns a **redirect URL** (Stripe-hosted Checkout). Redirect-output surface; the URL is built by Stripe/the backend, not from client input here.

## 19. GetInstallmentPlans.php

- Query `getInstallmentPlans: String`. No inputs. Resolver (lines 17-32) → `Service::getInstallmentPlans()` (Service.php:1307-1309 → `checkoutSession->getInstallmentPlans()`). No auth, no inputs, quote-scoped. Returns serialized plan data. NO IDOR.

## 20. GetUpcomingInvoice.php

- Query `getUpcomingInvoice: UpcomingInvoiceOutput`. No inputs. Resolver (lines 20-36) → `Service::get_upcoming_invoice()`. No auth in resolver. Returns `{ new_price{amount,currency,label}, credit, error }` — pricing/proration preview for a subscription change. The selection of *which* subscription/quote is server-side (session-scoped); review `Service::get_upcoming_invoice` for whether it trusts session state or any client-influenced quote.

## 21. GetFutureSubscriptions.php

- Query `getFutureSubscriptions(input: FutureSubscriptionsInput): FutureSubscriptionsOutput`. Input (schema.graphqls:128-132): `billingAddress: String` (JSON), `shippingAddress: String` (JSON), `shippingMethod: String` (JSON).
- Resolver (lines 20-40): each of the three is `json_decode(..., true)` when non-empty else `null` (lines 29-31), with **no content validation**, then passed to `Service::get_future_subscriptions($billingAddress, $shippingAddress, $shippingMethod)`. No auth in resolver. Returns subscription title/labels/`formatted_amount`. The three JSON blobs influence tax/shipping/price computation of the subscription preview — price/address-influence surface; no Stripe IDs.

## 22. GetCheckoutPaymentMethods.php

- Query `getCheckoutPaymentMethods(input: CheckoutPaymentMethodsInput!): CheckoutPaymentMethodsOutput`. Input (schema.graphqls:134-139): `billingAddress: String!` (JSON, required), `shippingAddress: String`, `shippingMethod: String`, `couponCode: String`.
- Resolver (lines 20-45): requires `billingAddress` non-empty; `json_decode`s all three address/method blobs (lines 33-35, no validation); `couponCode = $args['input']['couponCode'] ?? null` (line 36). Calls `Service::get_checkout_payment_methods($billingAddress, $shippingAddress, $shippingMethod, $couponCode)`. No auth in resolver. Returns the list of available payment-method type identifiers. Surfaces: (a) `couponCode` is applied to the quote during this query — coupon-enumeration/validity-probing and price-influence surface; (b) address JSON influences which methods are offered (country-gated methods). No Stripe IDs. Downstream agent should check whether applying a coupon in a *query* mutates persistent quote state.

---

## Cross-cutting observations for the attack-scenario agent

1. **Auth is backend-enforced, not resolver-enforced.** Only the four payment-method/subscription `Service` methods call `isLoggedIn()`. Every other resolver's "who am I / which quote" trust comes from session/quote state resolved inside `Service`. If any of those backend methods can be invoked against a quote not belonging to the caller (quote-id confusion, session fixation, masked-cart handling), the resolver provides no second line of defense. The resolvers themselves never look at `$context`.

2. **`isLoggedIn()` vs `getCustomerId()` source mismatch** (Generic.php:235-242 vs StripeCustomer.php:652-655): the logged-in gate reads `customerSession`, while the Stripe-customer binding reads `userContext->getUserId()` for token requests. Verify these always agree under GraphQL token auth.

3. **Ownership checks that exist:** delete (`verifyCanDeletePaymentMethod` → `pm.customer == own stripeId`, StripeCustomer.php:404) and changeSubscription (`ownsSubscriptionId` → `subscription.customer == own stripeId`, StripeCustomer.php:727). Both compare against the caller's own `getStripeId()` — solid when `getStripeId()` is correctly bound.

4. **Ownership check that is MISSING:** `changeSubscriptionPaymentMethod` does not validate that the supplied `payment_method` belongs to the caller before calling `subscriptions.update(default_payment_method => pm)` (Service.php:1336-1337). Module relies entirely on Stripe to reject foreign PMs.

5. **Fingerprint over-deletion (own account only):** the `empty(fingerprint)` OR-branch (StripeCustomer.php:459) detaches all fingerprint-less PMs of the same type irrespective of the supplied fingerprint; the legacy `src_`/`card_` delete branch (StripeCustomer.php:467-470) skips the in-use safety checks entirely. Not cross-customer (candidate set is the caller's own PMs), but a self-inflicted/accidental mass-detach surface.

6. **Unvalidated JSON inputs** passed straight to backend services: `ecePlaceOrder.result`, `addToCart.params`, `updateCart.data`, `getFutureSubscriptions.{billingAddress,shippingAddress,shippingMethod}`, `getCheckoutPaymentMethods.{billingAddress,shippingAddress,shippingMethod}`. All `json_decode(..., true)` with no schema/shape validation and no malformed-JSON handling (`null` flows downstream). These are the primary structured-input attack surfaces; their real risk lives in the corresponding `Service` methods (out of this domain's file set but flagged for follow-up).

7. **Secrets/redirects returned to clients:** `getRequiresAction`, `ecePlaceOrder.client_secret`, `placeMultishippingOrder.authenticate` return PaymentIntent/SetupIntent client_secrets; `getCheckoutSessionUrl`, `placeMultishippingOrder.redirect`, `finalizeMultishippingOrder.redirect` return redirect URLs. Scoping of these to the correct quote/session is a backend responsibility.

8. **Verbatim error propagation:** every resolver catch-block re-throws `new GraphQlInputException(__($e->getMessage()))`, and `Service` frequently embeds raw Stripe exception messages. Stripe/internal error text can reach the GraphQL client (info leakage / oracle for the IDOR-by-Stripe-rejection behaviors in §1 and §4).
