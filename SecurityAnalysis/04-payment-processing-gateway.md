# 04 — Core Payment Processing & Gateway Commands

White-box security reference (authorized Patchstack pentest). Domain: PaymentIntent/SetupIntent lifecycle, gateway commands (authorize/capture/refund/void/order), order placement. Module base: `StripeIntegration/Payments`.

> **Audience note:** This is a factual map of how money flows and where trust boundaries sit. Each "TRUST" note flags an assumption a downstream attack-scenario agent should probe. Line references are exact at time of writing.

---

## Summary table — money-flow trust points

| # | Trust point | Where | Source of truth | Client influence | Risk flag |
|---|-------------|-------|-----------------|------------------|-----------|
| 1 | PaymentIntent **amount** | `Model/PaymentIntent.php:306,320,343-344` (`getParamsFrom`) | Server: `$order->getGrandTotal()` | None (server reads order) | Low — amount is server-derived |
| 2 | PaymentIntent **currency** | `Model/PaymentIntent.php:307,321` | Server: `$order->getOrderCurrencyCode()` | None | Low |
| 3 | Cents conversion / rounding | `Helper/Convert.php:22-36` | Server multiplier by currency table | None | Low (see rounding notes §1.3) |
| 4 | PI **re-sync to order total** before confirm | `Model/PaymentElement.php:142,176,192,287-295` + `Model/PaymentIntent.php:469-487` | Server recomputes params from order, updates Stripe PI | None directly | Medium — relies on `isInvalid`/`compare` correctness |
| 5 | PI **binding** to quote/order | `Model/PaymentElement.php` resource keyed by `quote_id`; `Model/PaymentIntent.php:208-262` | Server DB row `quote_id → pi_id` | Client never passes a PI id to confirm | Medium — binding is server-side, see §2 |
| 6 | **payment_method / confirmation_token** | `Helper/Generic.php:1065-1083` (`assignPaymentData`) | **Client-supplied**, stored verbatim in `additional_information` | **Full** | High — trusted token, see §3 |
| 7 | PM **ownership check** | `Model/PaymentElement.php:227-234` (`validatePaymentMethod`) | Server compares PM.customer vs logged-in customer | Client supplies PM id | Medium — only enforced when PM already attached to a customer; see §3.2 |
| 8 | **Confirmation** of PI | `Model/PaymentElement.php:434-482`; `Helper/PaymentIntent.php:60-106` | Server-side `paymentIntents->confirm` | Client supplies token only | Medium |
| 9 | **Capture amount** | `Helper/Generic.php:719-907`; `Model/PaymentMethod.php:232-316` | Server: invoice/order amount; caps at `availableAmount` | Admin can pass `custom_capture_amount` (overcapture only) | Medium — see §4.1 |
| 10 | **Refund amount** | `Helper/Refunds.php:141-401`; `Gateway/Command/RedirectFlow/RefundCommand.php` | Server: credit-memo grand total; capped at `refundableAmount` | Admin-driven credit memo | Medium — capped against live Stripe charges; see §4.2 |
| 11 | **Metadata `Order #`** trust anchor | `Model/Config.php:593-628` | Server: `$order->getIncrementId()` | None | High importance — webhooks key off this; see §6 |
| 12 | **Authorize-only / delayed capture** window | `Model/Config.php:482-526`; `Cron/CaptureAuthorizations.php` | Server config `payment_action` | None | Medium — fulfillment-before-capture window; see §5 |
| 13 | `transaction_result` field | `Observer/DataAssignObserver.php:20-25` | Client-supplied passthrough | Full (but unused downstream) | Low — see §3.3 |
| 14 | Bank Transfer / "order" PI amount | `Gateway/Command/BankTransfers/OrderCommand.php:78-121` | Server `$order->getGrandTotal()` (overrides the passed `$amount`) | None | Low |

---

## 1. Amount & currency integrity

### 1.1 Where amount/currency originate
For the standard PaymentElement flow the authoritative builder is **`Model/PaymentIntent::getParamsFrom(OrderInterface $order)`** (`Model/PaymentIntent.php:304-368`):

- `Model/PaymentIntent.php:306` — `$amount = $order->getGrandTotal();`
- `Model/PaymentIntent.php:307` — `$currency = $order->getOrderCurrencyCode();`
- `Model/PaymentIntent.php:320` — `$params['amount'] = $this->convert->magentoAmountToStripeAmount($amount, $currency);`
- `Model/PaymentIntent.php:321` — `$params['currency'] = strtolower($currency);`

Both come **exclusively from the server-side Order object**. There is no path where the HTTP request supplies the amount or currency for a normal card payment. The same is true for:
- Multishipping: `getMultishippingParamsFrom` sums `$order->getGrandTotal()` per order (`Model/PaymentIntent.php:264-302`, line 272).
- Bank transfer redirect: `Gateway/Command/BankTransfers/OrderCommand.php:83` **re-reads** `$amount = $order->getGrandTotal();`, deliberately ignoring the `$amount` argument passed by the gateway framework.
- Admin "create new charge" (order action): `Helper/Api.php:95-129` uses `$this->paymentIntent->getParamsFrom($order)` then forces `amount` from the converted base→order amount (line 107).

**TRUST:** amount/currency are server-derived from the Magento order. The order total itself is produced by Magento's quote-collect pipeline; tampering would have to occur at the quote-total layer (out of this domain — see cart/quote/discount analysis), not here.

### 1.2 The confirm path re-asserts the amount
The PI may be created early (during quote/checkout, `createPaymentIntentFrom`, `Model/PaymentIntent.php:173-193`) when totals can still change. Before the order is actually paid, **`PaymentElement::updateFromOrder`** (`Model/PaymentElement.php:99-206`) rebuilds params from the *final* order and pushes them to Stripe:
- line 142 `$params = $paymentIntentModel->getParamsFrom($order);`
- line 176/192 the existing PI is loaded and `updatePaymentIntentFrom($paymentIntent, $params)` is called, which issues `paymentIntents->update($id, $updateParams)` when the live PI differs (`Model/PaymentElement.php:287-295`).
- `getFilteredParamsForUpdate` keeps `amount`/`currency` in the update set when the PI is still mutable (`Helper/PaymentIntent.php:261-310`).

So even if the PI was created for a smaller cart, the amount is re-synced to the final order total immediately before `confirm()` (`Model/PaymentMethod.php:337,342`).

### 1.3 Conversion & rounding (`Helper/Convert.php:22-36`)
```
zero-decimal (JPY,KRW,...) : (int) round(amount)
three-decimal (BHD,KWD,...): (int) round(amount * 100) * 10
default                    : (int) round(amount * 100)
```
- Standard 2-decimal: `round($amount*100)` — half-up rounding, no client multiplier. No injectable currency multiplier; the currency code drives the table and the code comes from the order.
- **Three-decimal note:** `(int) round($amount*100)*10` rounds to 2 decimals then scales — i.e. it truncates the third decimal's precision to 0 (always a multiple of 10 minor units). This is a known Stripe requirement, not obviously exploitable, but flag for completeness.
- `magentoAmountToStripeAmount` returns `0` for non-numeric input (line 24-25); `createPaymentIntentFrom` rejects `amount <= 0` (`Model/PaymentIntent.php:175`), and `isInvalid` rejects `amount <= 0` (line 405).

**TRUST:** No client-controllable rounding/multiplier. Currency cross-checks exist in `Convert::stripeAmountToOrderAmount/stripeAmountToQuoteAmount` (lines 65-79), which throw if Stripe currency ≠ order/quote currency. **Correction:** these are not the *only* currency checks — capture also re-checks the live Stripe charge currency against the order/base currency and throws on mismatch (`Helper/Generic.php:762-767`).

---

## 2. PaymentIntent reuse / binding

### 2.1 How a PI is bound
- The local `stripe_payment_intents` row is **loaded/bound by `quote_id`** (an indexed column) and stores `pi_id`, `order_id`, `order_increment_id`, `customer_email`, `customer_id`, `pm_id` (`Model/PaymentIntent::updateModelFrom`, `Model/PaymentIntent.php:195-262`). (Precision: the table's actual primary key is `pi_id`, not `quote_id`; `quote_id` is the lookup index — `db_schema.xml:188`.)
- `PaymentElement` is also loaded **by `quote_id`** (`Model/PaymentElement.php:116,335,358`). The PI id used for confirmation is read from this server-side row, **never from the client request**. `confirm()` operates on `$this->getPaymentIntent()` which is the PI loaded from the bound row (`Model/PaymentElement.php:346-349,441`).

So the client cannot directly hand a chosen PI id to the confirm step — the server selects the PI bound to the quote.

### 2.2 Guard against a "succeeded cheap PI" reuse
`Model/PaymentIntent::isInvalid` (`Model/PaymentIntent.php:403-487`) is the central reuse guard. For a PI that is already successful / async-processing / awaiting-offline-action it compares:
```
expectedValues = ['amount' => $params['amount'], 'currency' => $params['currency']]
if compare->isDifferent(paymentIntent, expectedValues) -> invalid -> destroy & recreate
```
(lines 469-484). So a PI that already succeeded for a smaller amount will be flagged invalid against the larger current order total and a fresh PI is created (`invalidateFrom`, lines 102-106 + 117-120). This blocks "pay $1, fulfil $100" via a *previously succeeded* PI on the same quote.

For a still-mutable PI, the amount is simply updated up/down to match the order (§1.2), so there is no stale-amount window at confirm time.

### 2.3 OrderValidator — duplicate / replay guard
`Helper/OrderValidator::validate` (`Helper/OrderValidator.php:25-56`) runs at the start of `updateFromOrder` (`Model/PaymentElement.php:105`). It:
- finds an existing order by increment id or quote id,
- if that order's PI `isFinalized()` (succeeded/offline), throws `OrderPlacedAndPaidException($amountsMatch)` where `$amountsMatch` compares the finalized Stripe amount/currency to the new order total (`Helper/OrderValidator.php:50-54`).

**TRUST / probe points:**
- The amount-match boolean is computed but the exception is thrown **regardless** of whether amounts match — it only carries the flag. The caller (`Model/PaymentElement.php:108-112`) deactivates the quote and shows "already placed and paid" for *any* finalized PI. So matching is informational here, not an authorization gate. A scenario agent should check whether `$amountsMatch=false` is handled more leniently anywhere downstream (search `OrderPlacedAndPaidException`).
- Multishipping orders are explicitly skipped (`Helper/OrderValidator.php:32`, `!$existingOrder->getIsMultiShipping()`), and `validate` is skipped entirely for multishipping (`Model/PaymentElement.php:103-106`). Multishipping replay/binding therefore relies on a different path (`cancelInvalidOrders` is also `return`-early for multishipping, `Model/PaymentElement.php:244`).

### 2.4 Cross-quote PI collision handling
`PaymentElement::cancelInvalidOrders` (`Model/PaymentElement.php:240-285`) cancels other non-canceled orders sharing the same PI id, to prevent two orders bound to one PI. This is best-effort (`getOrdersByTransactionId`), wrapped in try/catch, and skipped for multishipping.

**TRUST:** Binding is server-side and reasonably defended for the single-shipping card flow. The highest-value probes are (a) multishipping, which opts out of validation, and (b) the `customer` immutability rule in `isInvalid` (lines 422-428) — once a PI has a customer, a different customer's params make it invalid (good), but an *empty* params customer also invalidates, forcing recreation.

---

## 3. DataAssignObserver and client-supplied tokens

### 3.1 What `DataAssignObserver` copies
`Observer/DataAssignObserver.php` is **minimal**: it only copies `transaction_result` into `additional_information` (lines 20-25). It does **not** handle Stripe tokens. (Misleadingly named relative to its small role.)

### 3.2 Where tokens actually enter — `Helper/Generic::assignPaymentData`
The real assignment is `Helper/Generic.php:1029-1108`, invoked from `Model/PaymentMethod::assignData` (`Model/PaymentMethod.php:114-128`, line 125). It reads the **client `additionalData`** and stores, verbatim:
- `additional_information['token']` ← `$data['payment_method']` (a `pm_…` PaymentMethod id) — lines 1067, 1072.
- `additional_information['confirmation_token']` ← `$data['confirmation_token']` — line 1081.
- `additional_information['save_payment_method']` ← `$data['save_payment_method']` (truthy) — line 1076.
- `additional_information['selected_installment_plan']` ← `$data['selected_installment_plan']` (must be a string, MSI enabled) — lines 1102-1107.

These are **fully client-controlled** and trusted as the payment instrument. `payment_intent_id` is **not** taken from the client — it is set server-side from the created PI (`Model/PaymentIntent.php:188`).

**Ownership / abuse controls:**
- `PaymentElement::validatePaymentMethod` (`Model/PaymentElement.php:227-234`) is the only ownership gate. It loads the PM from Stripe and throws **only if** `paymentMethod->customer` is set **and** differs from the logged-in customer's Stripe id. Crucially:
  - It is called only when `getParamsFrom` produced a `payment_method` param (`Model/PaymentElement.php:144-147`); in the normal PaymentElement flow `getParamsFrom` does **not** add `payment_method`, so this branch may not run for fresh `pm_` tokens.
  - If the PM is **not yet attached to any customer** (`paymentMethod->customer` empty), the check passes — expected for fresh tokens.
  - For a **guest** (`$this->customer->getStripeId()` empty), the condition short-circuits to allow.
  - **Probe:** Can an attacker pass another customer's *attached* `pm_…` id? If `getParamsFrom` doesn't surface it to `validatePaymentMethod`, the only protection is Stripe itself rejecting confirmation of a PM attached to a different customer on a PI that has a customer set. Worth a live test. See also `hasPaymentMethodChanged` (`Model/PaymentElement.php:668-721`) which detects PM swaps but only returns a boolean.

### 3.3 `transaction_result`
Copied by `DataAssignObserver` but no consumer was found that uses it for a money decision — treat as inert passthrough; still note it as attacker-writable info field.

### 3.4 confirm token precedence
`Helper/PaymentIntent::getConfirmParams` (`Helper/PaymentIntent.php:60-106`) prioritizes the client `confirmation_token`, else `token` (PM id). Mandate data (IP + UA) is attached from the request (`getMandateData`, lines 327-356). The return URL is server-built (line 83).

---

## 4. Capture & Refund

### 4.1 Capture — can it exceed authorization?
Path: `Gateway/Command/RedirectFlow/CaptureCommand.php` → `Helper/Generic::capture` (`Helper/Generic.php:719-907`), and admin captures via `Model/PaymentMethod::capture` (`Model/PaymentMethod.php:232-316`).

Controls in `Helper/Generic::capture`:
- Retrieves the **live** PI/charge from Stripe (lines 740, 751).
- Computes `$availableAmount` = `charge->amount` (or, if overcapture enabled, `overcapture.maximum_amount_capturable`) — lines 837-845.
- **Hard cap:** `if ($availableAmount < $stripeAmount) throw "maximum available amount to capture is …"` (lines 847-853). So capture cannot exceed the authorized amount (or the overcapture ceiling).
- Currency must match order or base currency, else throws (lines 762-767).
- Already-captured / refunded / expired authorizations are handled with offline fallbacks (lines 771-834).
- `final_capture` flag set only when `amount_capturable == stripeAmount` and multicapture enabled (lines 862-865).

`getMultiCurrencyAmount` (`Helper/Generic.php:297-326`): for partial multicurrency capture, **caps at `min($baseAmount*$rate, $grandTotal)`** unless overcapture is enabled (lines 314-321). Full capture ignores rate drift and returns `$grandTotal` (line 309).

**Admin override — `custom_capture_amount`:** `Model/PaymentMethod::getCustomCaptureAmount` (`Model/PaymentMethod.php:661-686`) reads `request->getPost('invoice')['custom_capture_amount']` — **only honored when overcapture is enabled** (line 663). It validates numeric & >0 but **does not cap to the authorized amount here**; the cap is enforced later in `Helper/Generic::capture` against `maximum_amount_capturable`. Default config disables overcapture (`config.xml:186 overcapture_enabled=0`).

**TRUST:** Capture is gated by the live Stripe authorization amount. The custom-capture admin input is the field to probe, but it still hits the `$availableAmount` ceiling.

### 4.2 Refund — can it exceed captured?
Path: `Gateway/Command/RedirectFlow/RefundCommand.php` → `Helper/Refunds::refund` (`Helper/Refunds.php:174-401`).

Controls:
- **Amount source:** for credit memos, `getRefundAmount` uses `creditmemo->getGrandTotal()` (`Helper/Refunds.php:141-172`, line 158). Magento itself bounds credit-memo totals to the invoiced amount. For cancellations it's `amountOrdered - amountPaid` (line 148).
- **Refundable cap from live Stripe:** `getAmountRefundable` sums `charge->amount - charge->amount_refunded` across the order's PIs (`Helper/Refunds.php:404-421`). If `refundableAmount < requestedAmount`, it throws in admin or falls back to offline on the frontend (lines 194-221). So an online refund cannot exceed what Stripe still shows as refundable.
- Each per-charge refund uses `min($remainingAmount, $charge->amount - $charge->amount_refunded)` (lines 306, 361) — cannot over-refund a charge.
- Authorizations (uncaptured) are canceled, not refunded; the PI is fully canceled (lines 233-284). Note `$refundedAmount` is left at 0 in that branch while `$canceledAmount` accumulates — accounting handled by `checkIfWeCanRefundMore`.
- `Model/Stripe/Refund` (`Model/Stripe/Refund.php`) is a thin wrapper; amount comes from the helper, status checked via `isPending/isSucceeded`.

The **Invoice (Stripe Billing) method** refund (`Model/Method/Invoice.php:186-235`) computes `amount` from credit memo × `baseToOrderRate`, rejects negative (line 216), and refunds against `latest_charge` — it does **not** independently re-check the live refundable balance before calling `refunds->create` (relies on Stripe to reject over-refunds). Flag for probing.

**TRUST:** Refund amounts are bounded by Magento credit-memo logic AND a live Stripe refundable check (except the Stripe Billing invoice path, which leans on Stripe-side rejection).

### 4.3 Void / Cancel
`Model/PaymentMethod::void` → `cancel` → `refundsHelper->refund` (or `refundMultishipping`) (`Model/PaymentMethod.php:458-534`). Multishipping cancel computes capture-vs-refund split with explicit bounds (`Helper/Refunds.php:472-571`), throwing if `stripeAmountToCapture > paymentIntent->amount` (line 538-541).

---

## 5. Authorize-only vs capture; manual review; delayed-capture window

- **Default config:** `payment_action = authorize_capture` (`config.xml:22`). `getCaptureMethod` returns `manual` only when `isAuthorizeOnly()` (`Model/Config.php:482-488`). `isAuthorizeOnly` = `payment_action == "authorize" && !hasSubscriptions` (`Model/Config.php:515-521`). Subscriptions force `authorize_capture` (`Model/PaymentMethod::getConfigPaymentAction` line 612-615).
- **Authorize-only invoicing:** `Model/PaymentIntent::processSuccessfulOrder` (lines 588-601) auto-creates an invoice only when `canInvoice() && isAuthorizeOnly() && isAutomaticInvoicingEnabled()`. `automatic_invoicing` is off by default (no default in config.xml). So in authorize-only mode without automatic invoicing, **the order is placed/authorized but not captured** until an admin invoices it — a normal manual-review/fulfilment gap, but the order can move to processing while funds are only authorized.
- **`order` payment action** (Stripe Checkout redirect / bank transfer): capture happens later via `createNewCharge` when admin invoices (`Model/PaymentMethod::capture` lines 246-249; `Helper/Api.php:95-129`). The `OrderCommand` sets `is_transaction_pending=true` and suppresses the order email until async collection (`Gateway/Command/RedirectFlow/OrderCommand.php:60-79`).
- **Delayed capture cron:** `Cron/CaptureAuthorizations.php` only processes **multishipping** uncaptured quotes (`getUncaptured`, line 28; `captureOrdersFromCronJob`, line 45). Non-multishipping authorize-only orders are **not** auto-captured by this cron — they wait for admin invoicing or authorization expiry. Expiry handling: `Helper/Generic::isAuthorizationExpired` (lines 353-367) + optional recreate-charge with saved card (`retryWithSavedCard`, `Model/Config.php:543-546`).
- **Radar manual review / hold:** `Helper/Order::holdOrder` / `setAsApproved` / `setAsRejected` (`Helper/Order.php:340-524`) manage held state; approval restores prior state. These are driven by webhook/admin, not this domain's commands.

**TRUST / window:** Between authorization and capture (authorize-only, or `order` action), an order may reach a fulfillable state with funds only held. Whether shipping is gated on capture is a Magento-config / merchant-workflow concern; flag the `processSuccessfulOrder` auto-invoice toggle and the multishipping-only cron as the relevant levers.

`processPendingOrder` (`Model/PaymentIntent.php:609-636`) and `processPendingOrderWithoutIntent` (653-666) mark the payment pending and **deregister** any prematurely-created Open invoice (lines 643-651) — the real invoice is (re)created PAID by the `charge.succeeded` webhook. This means for redirect/async methods, **the order can exist before payment confirmation**, and fulfilment depends on the webhook arriving. Cross-reference the webhooks analysis: the webhook is the actual payment-confirmation authority for these flows.

---

## 6. Metadata as a trust anchor

`Model/Config::getMetadata($order)` (`Model/Config.php:593-604`) sets on every Stripe PI/SI/Subscription/Invoice:
```
"Module" => <module name+version>
"Order #" => $order->getIncrementId()
"Guest"  => "Yes" (if guest)
```
Multishipping: `getMultishippingMetadata` sets `Cart #`, `Orders` (CSV of increment ids), `Multishipping=Yes` (`Model/Config.php:606-628`).

- **All metadata values are server-derived** from the order/quote — the client cannot set `Order #`. It is written at PI/SI creation and re-asserted at confirm time if missing (`Model/PaymentElement.php:448-453, 489-494, 603-609`).
- **Webhook reliance:** downstream webhook handlers resolve the Magento order from `metadata["Order #"]` (see `Model/Stripe/Event/*` and webhooks analysis). Because the value is set server-side from `getIncrementId()`, a client cannot forge it **through this module**. The residual risk is anyone who can write to the Stripe account/API directly (different threat model) or a webhook whose signature verification is weak (`webhook_origin_check=1` default, `Model/Config.php:490-506`) — out of this domain but the linkage is the key point: **`Order #` is the join key between Stripe events and Magento orders.**

**TRUST:** Metadata is a server-set trust anchor consumed by webhooks. No client influence on `Order #` was found in this domain. Probe the webhook signature path (separate analysis) for whether a forged event with attacker-chosen `Order #` could be accepted.

---

## 7. SetupIntent flow (no immediate charge)

`Helper/SetupIntent::getCreateParams/getConfirmParams` (`Helper/SetupIntent.php:46-116`): SetupIntents carry **no amount**; used for trial subscriptions, future-start subscriptions, saving PMs, ACH microdeposits. Confirmation uses client `confirmation_token`/`token` plus server-built return URL and mandate (IP/UA). `Model/PaymentMethod::order` (`Model/PaymentMethod.php:130-199`) creates+confirms the SI and rewrites `token` to the SI's resulting `payment_method` (line 164). No money moves until a later PI/invoice; capture of these is blocked (`token == "cannot_capture_subscriptions"`, `Helper/Generic.php:724-730`).

`processFutureSubscriptionOrder` / `processTrialSubscriptionOrder` (`Model/PaymentIntent.php:668-692`) set `is_transaction_pending` accordingly and **no** transaction id for trials (closed, not pending) — i.e. an order can be placed with zero captured for a trial.

---

## 8. Notable observations for the scenario agent

1. **`assignPaymentData` trusts client `payment_method`/`confirmation_token` verbatim** (`Helper/Generic.php:1065-1083`). The only ownership check (`validatePaymentMethod`, `Model/PaymentElement.php:227-234`) (a) may not run in the default PaymentElement path because `getParamsFrom` doesn't add a `payment_method` param, and (b) is a no-op for unattached PMs and guests. **Primary probe:** submit another customer's attached `pm_…`/`cus_…`-bound token and see if Stripe-side confirmation is the only thing stopping it.
2. **Multishipping opts out** of `OrderValidator::validate` and `cancelInvalidOrders` (`Model/PaymentElement.php:103-106, 244`). PI-to-order binding and double-spend defenses are weaker there.
3. **`OrderPlacedAndPaidException`** computes an `amountsMatch` flag but the throwing logic doesn't gate on it (`Helper/OrderValidator.php:39-55`). Confirm whether any consumer treats `amountsMatch=false` as "allow re-place".
4. **Authorize-only / `order`-action / redirect-async orders can exist before capture/confirmation**; fulfilment authority shifts to the `charge.succeeded` webhook (`Model/PaymentIntent.php:609-666`). Non-multishipping authorize-only orders are not auto-captured by the cron.
5. **Stripe Billing invoice refund** (`Model/Method/Invoice.php:186-235`) does not pre-check live refundable balance; relies on Stripe rejecting over-refunds.
6. **Custom capture amount** (`Model/PaymentMethod.php:661-686`) is an admin-supplied POST value, honored only under overcapture; capped downstream by `maximum_amount_capturable`.
7. Amount/currency for ordinary charges are **never client-supplied** — the integrity story for "pay less than the order" via tampered PI params is strong in the single-shipping card flow; weak points are at the quote-total layer (other domain) and in multishipping.
8. **Return controller IDOR candidate (W24, surfaced in verification):** `Controller/Payment/Index.php:104-194` accepts client `payment_intent` / `setup_intent` request params, retrieves the Stripe object, loads `PaymentElement` by that id, and then acts on the **stored order increment id** with no obvious session/customer ownership check. It does validate the Stripe object's status before routing to success/error, but the lack of an owner check on the resolved order is worth a dedicated test (e.g., can another session's `pi_`/`seti_` drive a state transition or success page for an order the caller doesn't own?).

---

### Files read in full for this analysis
`Model/PaymentIntent.php`, `Model/PaymentElement.php`, `Model/PaymentMethod.php`, `Model/Stripe/PaymentIntent.php`, `Model/Stripe/SetupIntent.php`, `Model/Stripe/Charge.php`, `Model/Stripe/Refund.php`, `Model/Stripe/PaymentMethod.php`, `Model/Method/{BankTransfers,Checkout,Invoice}.php`, `Gateway/Command/RedirectFlow/{Capture,Refund,Order}Command.php`, `Gateway/Command/BankTransfers/OrderCommand.php`, `Helper/{Payment,PaymentIntent,Order,OrderValidator,Refunds,SetupIntent,Convert}.php`, `Helper/Generic.php` (capture/charge/assignPaymentData sections), `Helper/Api.php` (createNewCharge), `Observer/{DataAssignObserver,SalesOrderPaymentCaptureObserver,AfterQuoteSubmit,InvoiceObserver,OrderObserver}.php`, `Cron/CaptureAuthorizations.php`, `Model/Config.php` (capture/metadata sections), `etc/config.xml`, `etc/payment.xml`.
