# Stripe Webhook Ingestion & Processing — White-box Security Reference

**Module:** StripeIntegration/Payments (Magento 2)
**Surface:** Anonymous, CSRF-exempt HTTP endpoint `POST /stripe/webhooks` (frontName `stripe`, controller `Controller/Webhooks/Index.php`).
**Audience:** Downstream attack-scenario agent. This document describes HOW the code works and explicitly flags every trust assumption and missing check. All references are `file:line`.

---

## 0. Entry point & routing recap

`Controller/Webhooks/Index.php`:

- Implements `CsrfAwareActionInterface`.
- `validateForCsrf()` returns `true` (line 39-42) → **CSRF disabled** for this route.
- `createCsrfValidationException()` returns `null` (line 34-37).
- No ACL, no auth, no IP allowlisting in the controller. `execute()` (line 27-32) simply calls `$this->webhooks->dispatchEvent()` and returns the response.
- The endpoint is therefore reachable unauthenticated by anyone on the internet. The ONLY thing standing between an attacker and order-state mutation is `verifyWebhookSignature()` inside `Helper/Webhooks.php`.

---

## 1. SIGNATURE VERIFICATION ANALYSIS  (most important section)

### 1.1 Verdict

Signature verification **EXISTS** and uses the official `\Stripe\Webhook::constructEvent()` HMAC check (`Helper/Webhooks.php:340`), BUT it is **conditional and fails open**. There are multiple ways the HTTP endpoint processes an event with NO cryptographic verification:

1. **`webhook_origin_check` config flag OFF → verification is completely skipped** (no signature checked at all). `getWebhooksSigningSecrets()` returns `[]`, and `verifyWebhookSignature()` returns immediately without verifying. (`Config.php:490-494`, `Helper/Webhooks.php:322-324`). **NB: this flag defaults to ON (`1`) in `etc/config.xml:36`** — it is not off by default. It becomes off only when an operator/CLI disables it (and developer mode then stops the hourly cron at `WebhooksConfigure.php:40` from re-enabling it). The more likely real-world fail-open trigger is condition #2 below.
2. **No webhook rows / empty secrets in DB → verification skipped** even if the flag is on, because `getWebhooksSigningSecrets()` returns `[]` (`Config.php:497-505`).
3. **CLI `process-event*` commands and the retry cron re-dispatch events with `$stdEvent` set, which bypasses `verifyWebhookSignature()` entirely** (`Helper/Webhooks.php:97-129` — the verification call at line 115 is only inside the `if (!$stdEvent)` branch).

### 1.2 Where the check happens and what secret is used

`dispatchEvent()` (`Helper/Webhooks.php:91-233`):

```php
if (!$stdEvent)
{
    $this->verifyRequestMethod();
    $body = $this->request->getContent();
    $event = json_decode($body, true);
    $stdEvent = json_decode($body);
    $eventType = $this->getEventType($event);
    ...
    $this->verifyWebhookSignature();   // line 115  ← ONLY for live HTTP requests
}
else
{
    $event = json_decode(json_encode($stdEvent), true);
    ...                                 // NO signature verification in this branch
}
```

`verifyWebhookSignature()` (`Helper/Webhooks.php:320-363`):

```php
$signingSecrets = $this->config->getWebhooksSigningSecrets();
if (empty($signingSecrets))
    return;                                            // line 323-324  ← FAILS OPEN

$success = false;
$errors = [];
foreach ($signingSecrets as $signingSecret)
{
    try
    {
        $httpStripeSignature = $this->request->getHeader('Stripe-Signature');
        if (empty($httpStripeSignature)) { ...; continue; }
        $event = \Stripe\Webhook::constructEvent($this->request->getContent(), $httpStripeSignature, $signingSecret); // line 340
        $success = true;
    }
    catch(\UnexpectedValueException $e) { ...; throw new WebhookException("Invalid webhook payload.", 400); }
    catch(\Stripe\Exception\SignatureVerificationException $e) { continue; }  // line 349-352
}
if (!$success) { ...; throw new WebhookException("Webhook origin check failed.", 400); }  // line 355-362
```

Notes:
- The Stripe SDK `constructEvent()` performs the standard HMAC-SHA256 + timestamp tolerance check, so when it runs, forgery is properly blocked and replay outside the default 5-minute tolerance is blocked.
- The verifier loops over **all** signing secrets from **all** stored webhook rows and accepts the event if **any one** verifies (`Helper/Webhooks.php:328-353`). Cross-store / cross-account isolation does not exist at the signature layer — a signature valid for ANY configured endpoint is accepted regardless of which order/store the event later targets.
- The constructed/verified `$event` returned at line 340 is **discarded**; processing continues to use the attacker-supplied `json_decode($body)` from line 103-104. Verification and use are on the same raw `$body`, so this is not itself exploitable, but it shows the verified object is not the one processed.

### 1.3 Where the signing secret is stored

- Per-endpoint secret lives in the custom DB table behind `Model/Webhook.php` (resource `stripe_webhooks`, `Model/ResourceModel/Webhook.php:16`; column `secret` at `db_schema.xml:42`). It is populated at endpoint creation from Stripe's response: `Model/Stripe/WebhookEndpoint.php:88` `"secret" => $this->getStripeObject()->secret`.
- `Config::getWebhooksSigningSecrets()` (`Config.php:490-506`) collects `getSecret()` from every row returned by `webhookCollection->getAllWebhooks()`.
- Gating flag: `payment/stripe_payments/webhook_origin_check` (`Config.php:492`). If falsy → returns `[]` → no verification.

### 1.4 The origin-check flag can be turned off, and stays off for up to an hour

- CLI `stripe:webhooks:origin-check 0` disables it: `Commands/Webhooks/OriginCheckCommand.php:32-73` → `Config::disableOriginCheck()` (`Config.php:752-755`) writes `0`.
- Re-enable is only automatic via cron `Cron/WebhooksConfigure.php:38-48`, and only when `MODE != developer`. The CLI message itself says "We will re-enable the setting automatically within the hour" (`OriginCheckCommand.php:57`). So there is a window (up to ~1 hour, or indefinitely in developer mode) during which the **public endpoint processes fully unsigned/forged events**.
- In developer mode the flag stays off permanently after disabling.

### 1.5 Can an attacker POST a forged event JSON to /stripe/webhooks and have it processed?

**Yes, under any of these conditions:**
- `webhook_origin_check` is off (it defaults ON, so this means after a manual/CLI disable, with developer mode preventing the hourly re-enable cron), OR
- No webhook row with a non-empty `secret` exists in the DB (e.g., before auto-configuration succeeds, or if the row was deleted as "outdated" — see `Model/Webhook.php:49-66` / `WebhooksSetup::cleanupOldWebhookEntries()`),

then `getWebhooksSigningSecrets()` returns `[]`, `verifyWebhookSignature()` returns early, and the attacker-controlled JSON body flows directly into `eventManager->dispatch($eventType, ...)` (`Helper/Webhooks.php:153-158`) and into the full event-handler map (Section 4). The attacker fully controls `event['type']`, `event['data']['object']`, and all metadata.

When verification IS active and a valid secret exists, forged events are rejected with HTTP 400. So the security of this entire surface hinges on a single config boolean + the presence of a DB secret, with multiple fail-open paths.

### 1.6 GET requests

`verifyRequestMethod()` (`Helper/Webhooks.php:85-89`) throws `WebhookException("Your webhooks endpoint is accessible from your location.", 200)` for GET — i.e. it returns 200 and a confirmation string. This is a mild information disclosure (confirms the endpoint exists/handler is wired) but does not process events.

---

## 2. ENDPOINT REGISTRATION, PER-STORE / MULTI-ACCOUNT HANDLING

### 2.1 Secret is per-endpoint, effectively per (store-mode → Stripe account)

- Auto-configuration: `Helper/WebhooksSetup.php::configure()` (line 72-117) iterates `getAllActiveAPIKeys()` (per active store, current mode; `WebhooksSetup.php:49-70`) and calls `$account->configureWebhooks($url)` to create a Stripe webhook endpoint via the API. The endpoint URL is derived from the store base URL + `/stripe/webhooks` (`WebhooksSetup.php:194-206`, also `Helper/Webhooks.php:796-809`).
- The created endpoint object (incl. `secret`) is stored locally via `Model/Stripe/WebhookEndpoint.php::fromUrl()` (line 70-96). `enabled_events` come from `Model/Webhooks/EnabledEvents.php` (the fixed list in Section 4).
- A single store can produce both a `test` and `live` configuration (`WebhooksSetup.php:262-282`), keyed by secret key, so each Stripe account/mode gets its own webhook secret.

### 2.2 But verification is NOT bound to store/account

- At verification time, the code tries **every** secret across **all** webhook rows and accepts on first match (`Helper/Webhooks.php:328-353`; `getWebhooksSigningSecrets()` returns a flat list). There is no check that the matching secret belongs to the store/account the event's order belongs to.
- `findFromRequest()` (`Model/ResourceModel/Webhook/Collection.php:14-44`) similarly loops all webhooks and returns the first whose secret validates — used only for the `pong()` liveness update (`Helper/Webhooks.php:136-140`), not for authorization.

### 2.3 Endpoint activation uses an unauthenticated `product.created` side-channel

- `dispatchEvent()` special-cases `event['type'] == "product.created"` BEFORE the main dispatch (`Helper/Webhooks.php:144-150`), calling `onProductCreated()`.
- `onProductCreated()` (`Helper/Webhooks.php:258-268`): if `data.object.name == "Webhook Configuration"` it dispatches `automatic_webhook_configuration` (handled by `WebhooksConfigurationObserver` → `WebhooksSetup::onWebhookCreated()`, which **activates the local webhook row** identified by `data.object.metadata.webhook_id`, `WebhooksSetup.php:305-317`). If name == `"Webhook Ping"`, it calls `webhookCollection->pong($metadata['pk'])` (`Helper/Webhooks.php:266`).
- **Trust assumption:** if signature verification is off/empty, an attacker can POST a forged `product.created` event with `name="Webhook Configuration"` and an arbitrary `metadata.webhook_id` to **activate** a webhook row, or `name="Webhook Ping"` with arbitrary `metadata.pk` to mark webhooks live (`pong`). This is a self-attestation channel: the module treats an inbound event named "Webhook Configuration" as proof the endpoint is reachable/valid.

---

## 3. REPLAY / IDEMPOTENCY

### 3.1 Dedup mechanism

- Dedup is enforced by a UNIQUE DB constraint on `stripe_webhook_events.event_id` (`etc/db_schema.xml:65-67`, `STRIPE_WEBHOOK_EVENTS_EVENT_ID_UNIQUE`).
- `Model/WebhookEvent.php::fromStripeObject()` (line 46-95): inserts a row keyed by `event['id']`. On `AlreadyExistsException` it loads the existing row; if `!$processMoreThanOnce`:
  - if `getIsProcessed()` → throws `WebhookException("Already processed in previous request.", 202)` (line 83),
  - else → throws `WebhookException("Event is queued for processing.", 202)` (line 87).
- So a **replay of the same `event['id']` is blocked** once the first copy is recorded (even before it's fully processed, due to the queued check). Parallel duplicates rely on InnoDB serial unique-constraint failure (comment at line 71-72).

### 3.2 Replay / duplication gaps

1. **Event ID is attacker-controlled when signatures are off.** Dedup keys on `event['id']`, which is part of the unverified JSON body. An attacker simply increments `evt_...` ids to defeat dedup entirely and replay the same effect N times with N distinct ids. Dedup provides NO protection in the fail-open scenario.
2. **`processMoreThanOnce` bypasses dedup.** Set via:
   - `?dev` query param on the live HTTP request (`Helper/Webhooks.php:131-134`) → `processMoreThanOnce = true`. **This is reachable on the public endpoint** — appending `?dev=1` to `/stripe/webhooks` forces re-processing of an already-processed event id. (When signatures are ON this still requires a validly-signed body, but it defeats the idempotency guarantee for any captured-and-replayed legitimate event within the signature time tolerance.)
   - CLI `--force` (`ProcessEventCommand.php:59-66`). **Correction:** `process-events-range` / `process-events-date-range` do NOT force reprocessing — they call `dispatchEvent($event)` without the second `$processMoreThanOnce` argument (`ProcessEventsRangeCommand.php:71`, `ProcessEventsDateRangeCommand.php:72`), so normal dedup still applies. They do still bypass the signature check (`$stdEvent` branch), but they fetch authentic events from Stripe by id.
3. **Idempotency at the action layer is partial.** Several handlers guard against double state changes with business checks rather than event-id dedup:
   - `ChargeSucceeded::onTransaction()` skips if a matching server-side transaction id already recorded (`ChargeSucceeded.php:235-250`), and `invoiceOrder()` checks amounts; but `addTransaction` / `addStatusToHistory` can still append duplicate comments/transactions in some paths.
   - `ChargeRefunded::process()` blocks a second credit memo via `if ($order->hasCreditmemos())` (`ChargeRefunded.php:118-124`) and exact-amount comparison — so a literal duplicate refund event won't double-refund, but only because of order-state checks, not event dedup. With attacker-chosen distinct event ids + crafted object, the amount/credit-memo guards are the real defense.

---

## 4. EVENT → ACTION MAP

Routing: `dispatchEvent()` builds `$eventType = "stripe_payments_webhook_" . str_replace(".", "_", $event['type'])` (`Helper/Webhooks.php:240`) and `eventManager->dispatch($eventType, [...])` (`Helper/Webhooks.php:153-158`). `Observer/WebhooksObserver.php::execute()` (line 89-232) switches on the event name and calls the matching `Model/Stripe/Event/*` processor. The `object`, `arrEvent`, `stdEvent`, and a derived `paymentMethod` are passed in (`Helper/Webhooks.php:153-158`).

Enabled events (registered with Stripe) are fixed in `Model/Webhooks/EnabledEvents.php:9-41`. Note the observer ALSO handles event names not in that list if they arrive (e.g. `invoice.marked_uncollectible`, `setup_intent.canceled`, `setup_intent.setup_failed`), since dispatch is purely string-driven — an attacker (signatures off) can send ANY type string.

| Stripe event | Handler (`Model/Stripe/Event/…`) | Order-state effect |
|---|---|---|
| `charge.succeeded` | `ChargeSucceeded.php:65` | Records auth/capture transaction, sets order PROCESSING, invoices order (offline) if `amount_captured >= order total`, sets Radar risk, may put order in manual-review state, updates addresses from `billing_details`/`shipping`. Multishipping branch handles multiple orders. |
| `charge.captured` | `ChargeCaptured.php:36` | Adds CAPTURE transaction, creates offline invoice if `amount_captured == order total`; comments only on partial/over-capture. |
| `charge.refunded` | `ChargeRefunded.php:47` | Records REFUND transaction, creates offline/pending credit memo or cancels/closes order on full refund. Heavy amount/currency/invoice-count guards. |
| `charge.dispute.created` | `ChargeDisputeCreated.php` | Puts order into dispute state (saves prior state). |
| `charge.dispute.closed` | `ChargeDisputeClosed.php:68` | Restores prior order state; on lost dispute creates offline credit memo; on won adds comment. |
| `payment_intent.succeeded` | (none — `WebhooksObserver.php:163-165` empty) | No-op. |
| `payment_intent.canceled` / `setup_intent.canceled` | `PaymentIntentCanceled.php` | Cancels/closes order. |
| `payment_intent.payment_failed` / `setup_intent.setup_failed` | `PaymentIntentPaymentFailed.php` | Marks payment failed. |
| `payment_intent.processing` | `PaymentIntentProcessing.php` | Marks async payment pending. |
| `payment_intent.partially_funded` | `PaymentIntentPartiallyFunded.php` | Handles partial funding (multibanco/bank). |
| `setup_intent.succeeded` | `SetupIntentSucceeded.php` | Post-processing for saved-card / trial subscription orders. |
| `checkout.session.completed` | `CheckoutSessionCompleted.php` | Order post-processing after trial-subscription checkout. |
| `checkout.session.expired` | `CheckoutSessionExpired.php` | Handles expired checkout session. |
| `invoice.payment_succeeded` | `InvoicePaymentSucceeded.php:57` | Recurring subscription payments → creates renewal orders. |
| `invoice.paid` | `InvoicePaid.php` | Marks invoice paid. |
| `invoice.upcoming` | `InvoiceUpcoming.php` | Pre-renewal handling. |
| `invoice.voided` / `invoice.marked_uncollectible` | `InvoiceVoided.php` | Voids associated state. |
| `invoice.payment_failed` | (none — `WebhooksObserver.php:224-226` empty) | No-op. |
| `customer.subscription.created/updated/deleted` | `CustomerSubscription*.php` | Updates local subscription status. |
| `payment_method.attached` | `PaymentMethodAttached.php` | Deduplicates saved payment methods. |
| `refund.updated` | `RefundUpdated.php` | Updates pending credit memo state. |
| `refund.failed` | `RefundFailed.php` | Handles failed refund. |
| `review.closed` | `ReviewClosed.php:37` | Approves / rejects / cancels order based on `object['reason']` (`approved` → setAsApproved; `canceled` → cancel/close; else → setAsRejected). |
| `product.created` | inline `onProductCreated()` (`Helper/Webhooks.php:258`) | Webhook config activation / ping (see 2.3). Processed BEFORE signature-independent dispatch and returns 200 immediately. |

### 4.1 How the order is located, and whether metadata is attacker-influenced

`loadOrderFromEvent()` → `getOrderIdFromObject()` (`Helper/Webhooks.php:366-482`) is the central order resolver. Order is found primarily from **client/event-controlled metadata**:

1. `object['metadata']['Order #']` — **first and primary lookup** (`Helper/Webhooks.php:369-370`). This is a free-text Stripe metadata field set by the module at order creation, but **fully attacker-controlled in a forged event** (signatures off). An attacker can set `metadata['Order #']` to **any target order increment id** and have the handler operate on that arbitrary order.
2. `object['metadata']['Multishipping']` + `object['metadata']['Orders']` → comma list of order ids (`Helper/Webhooks.php:373-379`) — also attacker-controllable.
3. For `invoice` objects: local invoice table lookup by `invoice_id`; then subscription metadata; then line-item `metadata['Order #']` (`Helper/Webhooks.php:381-428`).
4. For `setup_intent` / `refund` / `charge` / `checkout.session` / generic `payment_intent`: resolves via local DB tables (pi_id, subscription_id, checkout_session_id) or by **re-fetching the object from Stripe** (`getOrderIncrementIdFromCharge` line 484-520, `retrieveOrderIncrementIdFromPaymentIntent` line 588-596, `getOrderIdFromObject` refund branch line 437-444).

**Key trust split:**
- For events where the order id comes from `metadata['Order #']` directly in the JSON (charge/payment_intent/invoice with metadata), the resolution trusts attacker-supplied JSON → **arbitrary order targeting** when signatures are off.
- For events where resolution re-fetches the real object from Stripe by id (`config->getStripeClient()->...->retrieve(...)`, e.g. lines 439, 496, 590), the re-fetched object's metadata is authentic IF the supplied id (`object['id']` / `object['payment_intent']`) corresponds to a real Stripe object in the merchant's account. But the attacker still chooses **which** real id to reference, and the rest of `object` (amounts, status, reason, currency) used by handlers is the unverified JSON, not the re-fetched object. Handlers mix authentic-by-refetch fields with attacker-JSON fields inconsistently (see Section 5).

After resolution, `loadWebhookOrderByIncrementId()` (`Helper/Webhooks.php:658-686`) loads the Magento order and calls `initStripeFrom()` which only checks the order's payment method starts with `"stripe"` (`Helper/Webhooks.php:646-647`) — no check that the event actually belongs to that order's payment.

`recordOrderIdAgainstEvent()` (line 547-564) writes the resolved order id onto the webhook-event row.

---

## 5. AMOUNT / CURRENCY TRUST

When marking orders paid / refunded, the code generally re-derives the order total from the **Magento order** and compares against amounts in the event **object** (which is attacker-JSON unless re-fetched). Findings per handler:

- **`ChargeSucceeded::invoiceOrder()`** (`ChargeSucceeded.php:199-218`): uses `$object['amount_captured']` (from event JSON) vs `magentoAmountToStripeAmount($order->getGrandTotal(), ...)`. If `amount_captured >= orderTotal` it creates a FULL offline invoice (line 207-211). **If signatures are off, an attacker sets `amount_captured` to any value ≥ the order total and the order is invoiced/marked paid with zero real money moved.** Partial → only a comment (no invoice). Currency used is `$object['currency']` (attacker JSON).
- **`ChargeSucceeded::onTransaction()`** (`ChargeSucceeded.php:230-272`): transaction amount taken from `$object['amount']` / `$object['amount_captured']` + `$object['currency']` (attacker JSON). Sets order to PROCESSING and writes a "Captured/Authorized amount of X" history comment regardless of whether the comparison gates invoicing.
- **`ChargeRefunded::process()`** (`ChargeRefunded.php:47-231`): the refund amount/currency are taken from a **re-fetched** refund object (`getCurrentRefundFrom()` calls `refunds->all(['charge' => $chargeId])`, line 233-251) — authentic. Compares Stripe amounts to order grand total in Stripe units (line 85-86, avoiding rounding). Multiple guards prevent over-refund / duplicate credit memo (lines 102-133). This handler is comparatively robust because it re-fetches the refund from Stripe rather than trusting JSON. However `$chargeId = $object['id']` is attacker-chosen, so an attacker (signatures off) could reference a real charge with a real refund to drive a credit memo against a different `metadata['Order #']` order (amount-mismatch guards then mostly block it, downgrading to comments).
- **`ChargeCaptured::process()`** (`ChargeCaptured.php:36-122`): uses `$object['amount_captured']` and `$object['currency']` (attacker JSON) vs order grand total; only creates an offline invoice when `orderTotal == amountCaptured` and invoice amount matches. Over/under capture → comment only.
- **`ChargeDisputeClosed::process()`** (`ChargeDisputeClosed.php:87-124`): dispute amount/currency from `$object` (JSON); compares to `order->getTotalPaid()` in Stripe units; creates offline credit memo on a lost full-amount single-invoice dispute. The `object['charge']` is re-fetched in the inquiry branch (line 78) but the lost-dispute branch trusts `$object['amount']`.
- **`MissingOrderHandler`** (the order-recreation path, Section 7) DOES validate: `grandTotalMatches()` (line 366-370) and `currencyMatches()` (line 372-375) compare the quote total/currency to `charge['amount']`/`charge['currency']`. But it gates only on the **10-minute age** and `charge.succeeded` type with a `metadata['Order #']` (lines 68-77), and the `charge['amount']`/`currency` are attacker-JSON in the forged case.

**Summary:** The strongest amount guard is exact-match-or-reject (refund/capture). The weakest is `ChargeSucceeded::invoiceOrder()` which marks paid on `amount_captured >= orderTotal` using attacker-controllable JSON when signatures are off. Currency comparisons exist in refund/dispute/missing-order paths but use event-JSON currency in several places.

---

## 6. ERROR HANDLING, HTTP STATUS, RETRIES, LOGGING

### 6.1 Status codes (drive Stripe's retry behavior)

`dispatchEvent()` sets `setStatusCode(500)` before dispatch and `setStatusCode(200)` after success (`Helper/Webhooks.php:152,160`). Exception mapping:
- `OrderNotFoundException` → 200 (after attempting order recreation) or 200 with "Event queued for processing" (`Helper/Webhooks.php:165-195`). Returning 200 tells Stripe NOT to retry — the event is intentionally queued for the local retry cron instead.
- `RetryLaterException` → **409**, and the webhook-event row is **deleted** (`Helper/Webhooks.php:196-202`) so Stripe will retry. Used for race conditions (`detectRaceCondition()`, `Helper/Webhooks.php:728-736`).
- `WebhookException` → uses `$e->statusCode` if set else **202** (`Helper/Webhooks.php:203-218`). 202 = accepted, no Stripe retry.
- Generic `\Exception` → **500** (`Helper/Webhooks.php:219-232`) → Stripe retries.

So failures variously cause Stripe to retry (409/500) or not (200/202). The local `Cron/RetryFailedWebhookEvents.php` independently re-processes failed rows up to 6 times (`shouldRetry()`, `WebhookEvent.php:179-194`), **without re-verifying signatures** (it calls `process()` which uses the `$stdEvent` branch).

### 6.2 Information leak in error responses

`error()` (`Helper/Webhooks.php:270-297`): when `$displayError` is true (which it is for all `WebhookException`/`OrderNotFound`/`RetryLater` paths, lines 194, 201, 212) the **raw exception message is written into the HTTP response body** as `text/plain`. Generic 500s pass `$displayError=false` (line 226) so they show the generic "check the log" message UNLESS `$this->debug` is true. The verbose `WebhookException` messages disclosed to the caller include order increment ids and event types, e.g. `"Received %1 webhook with Order #%2 but could not find the order in Magento."` (`Helper/Webhooks.php:680`), `"Order #$orderId was not placed using Stripe"` (line 647). An unauthenticated attacker can therefore **probe order existence / payment method by crafting events and reading the response body** (an order-id oracle), especially when signatures are off.

### 6.3 Logging of secrets / PII

- All webhook activity logs to `var/log/stripe_payments_webhooks.log` via `log()` (`Helper/Webhooks.php:299-309`).
- `setLastErrorFromException()` stores full messages + **stack traces** into the `stripe_webhook_events.last_error` DB column (`Model/WebhookEvent.php:109-123`).
- `MissingOrderHandler` builds emails containing customer email, full billing/shipping addresses, order items, payment links, and **exception stack traces** (`MissingOrderHandler.php:230-301`) sent to the store "general" contact. The recurring-failure email (`Helper/Webhooks.php:688-726`) also includes stack traces and Stripe dashboard deep links. No evidence signing secrets/API keys are logged in plaintext, but PII and internal stack traces are persisted/emailed.

---

## 7. UNAUTHENTICATED ORDER CREATION PATH (MissingOrderHandler)

This is a notable behavior: when a `charge.succeeded` event arrives for which no Magento order exists, the catch block at `Helper/Webhooks.php:165-184` invokes `MissingOrderHandlerFactory->create()->fromEvent($event)`, which can **place a brand-new Magento order from a stored quote and submit it** (`MissingOrderHandler.php:111` → `quoteManagement->submit($quote)` at line 203). Guards:
- type must be `charge.succeeded` and `metadata['Order #']` present (`MissingOrderHandler.php:68-72`);
- charge must be ≥ 10 minutes old (`isLessThanMinutesOld`, line 74, 167-170);
- quote located via `stripe_payment_intents` table by `order_increment_id` or `pi_id` (line 172-189);
- `grandTotalMatches` + `currencyMatches` (lines 90-102).

It then re-runs `ChargeSucceeded::process()` on the (Stripe-updated) charge (`MissingOrderHandler.php:129-145`). On success it returns **HTTP 200** and marks the event processed. **Trust assumption:** in the signatures-off scenario, an attacker who knows/guesses a valid pending quote's `order_increment_id` or `pi_id`, and supplies a matching `amount`/`currency`, can drive automatic order placement. The amount/currency checks here are the main defense; `pi_id` and `Order #` are guessable/sequential identifiers.

---

## 8. CLI & CRON RE-PROCESSING (signature-free internal paths)

These do not touch the public endpoint but process events with NO signature verification and are worth noting for completeness / insider or chained scenarios:

- `Commands/Webhooks/ProcessEventCommand.php:41-73` — fetches event from Stripe by id (`WebhookEvent` helper `getEvent()`, authentic) and dispatches with `$stdEvent` set (no signature check). `--force` sets `processMoreThanOnce` → bypasses dedup.
- `ProcessEventsRangeCommand.php` / `ProcessEventsDateRangeCommand.php` — bulk dispatch of events fetched from Stripe; both call `dispatchEvent($event)` with no `$processMoreThanOnce` arg, so signature is bypassed but **dedup still applies** (events are authentic, fetched by id).
- `Cron/RetryFailedWebhookEvents.php:18-40` — re-runs failed stored events via `WebhookEvent::process()` (`Model/WebhookEvent.php:140-168`), which **re-fetches the event from Stripe by id** before dispatching. Because it re-fetches from Stripe (`events->retrieve`), the replayed event content is authentic — this is the safe pattern. It searches for the right Stripe account via `findStripeClientByOrder()` / `findEventAcrossAllAccounts()` (lines 214-263).
- `Helper/WebhookEvent.php::getEvent()/initStripeClientForEventID()` (lines 66-109) re-fetch events from Stripe across all configured store accounts — authentic source, but iterates **all** accounts (cross-account fetch).

The CLI `process-event` path is the safe analogue of the HTTP path because it pulls the event from Stripe by id rather than trusting a POST body; the HTTP path is the dangerous one precisely because it trusts the POST body when verification is off.

---

## 9. CONSOLIDATED TRUST ASSUMPTIONS & MISSING CHECKS (for the attack agent)

1. **Fail-open signature verification.** `verifyWebhookSignature()` returns without verifying when `webhook_origin_check` is off OR no DB secret exists (`Helper/Webhooks.php:322-324`, `Config.php:490-505`). The flag defaults ON, so the practical trigger is **first-run / pre-auto-config (no stored secret)** or an operator/CLI disable held open by developer mode.
2. **`?dev` query param forces reprocessing** on the public endpoint, defeating idempotency (`Helper/Webhooks.php:131-134`).
3. **Event id, event type, object, and all metadata are attacker-controlled** in the no-signature case; `getEventType()` string-builds the dispatch name so any handler can be reached, including types not in `EnabledEvents`.
4. **`metadata['Order #']` is the primary order locator and is trusted verbatim** (`Helper/Webhooks.php:369-370`) → arbitrary order targeting.
5. **Amount/paid decisions in `ChargeSucceeded::invoiceOrder()` use attacker-JSON `amount_captured` with a `>=` comparison** → forge "paid" (`ChargeSucceeded.php:199-218`).
6. **No binding between the verifying secret and the event's store/account** (`Helper/Webhooks.php:328-353`).
7. **`product.created` is processed before the main path and can activate/ping webhook rows from a forged event** (`Helper/Webhooks.php:144-150`, `258-268`).
8. **Error response bodies echo internal messages (order ids, payment-method state)** → unauthenticated information-disclosure / order oracle (`Helper/Webhooks.php:270-297`, `647`, `680`).
9. **Automatic order placement from `charge.succeeded` for missing orders** (`MissingOrderHandler.php`), gated only by amount/currency/age and guessable identifiers.
10. **The origin-check flag can be disabled via CLI for up to an hour (or permanently in developer mode)**, opening a window of fully unverified processing (`OriginCheckCommand.php`, `Cron/WebhooksConfigure.php`).
11. **Retry cron and CLI bypass signature verification** but mitigate by re-fetching the event from Stripe by id (authentic) — except the live HTTP `$stdEvent`-less path which does not.

---

## Appendix — Key file/line index

- Controller: `Controller/Webhooks/Index.php` (CSRF off: 39-42).
- Core dispatcher: `Helper/Webhooks.php` — `dispatchEvent` 91-233; signature check call 115; `verifyWebhookSignature` 320-363 (constructEvent 340, fail-open 322-324); `getOrderIdFromObject` 366-482; `loadOrderFromEvent` 598-640; `initStripeFrom` 642-656; `onProductCreated` 258-268; `error` 270-297; `?dev` 131-134; GET handling 85-89.
- Dedup model: `Model/WebhookEvent.php` 46-95; retry policy 179-194; signature-free re-dispatch 140-168.
- Signing secret source: `Config.php::getWebhooksSigningSecrets` 490-506; origin toggles 747-755; `reInitStripeFromCustomerId` 329-340; `getAllAPIKeys` 767-.
- Endpoint registration: `Helper/WebhooksSetup.php` (configure 72-117, onWebhookCreated 305-317, isConfigureNeeded 319-347); `Model/Stripe/WebhookEndpoint.php` (fromUrl + secret store 70-96; enabled events 38-46).
- Dispatch router: `Observer/WebhooksObserver.php` 89-232; config observer `Observer/WebhooksConfigurationObserver.php`.
- Event handlers: `Model/Stripe/Event/*` (ChargeSucceeded, ChargeCaptured, ChargeRefunded, ChargeDisputeClosed, ReviewClosed, InvoicePaymentSucceeded, etc.).
- Missing-order auto-placement: `Model/Webhooks/MissingOrderHandler.php`.
- Resource/dedup constraint: `etc/db_schema.xml:48-67`; collections `Model/ResourceModel/Webhook(/Collection).php`, `Model/ResourceModel/WebhookEvent(/Collection).php`.
- CLI: `Commands/Webhooks/{ProcessEventCommand,ProcessEventsRangeCommand,ProcessEventsDateRangeCommand,OriginCheckCommand,ConfigureCommand}.php`.
- Cron: `Cron/{RetryFailedWebhookEvents,WebhooksConfigure,WebhooksPing}.php`.
