# Security Analysis — StripeIntegration_Tax (Magento 2)

White-box, read-only security reference for a downstream attack-scenario agent. Module version `1.2.3` (`Model/Config.php:15`). Stripe API pinned `2026-05-27.dahlia` (`Model/Config.php:18`). All paths relative to `/Users/himal/Desktop/work/personal/white-box/StripeIntegration/Tax`.

The module replaces Magento's native tax engine: it builds a request from the server-side quote/order, calls Stripe Tax (`tax->calculations->create`), trusts the returned tax verbatim, records a Stripe tax *transaction* on invoice, and creates *reversals* on credit-memo/CLI.

---

## Summary table

| # | Area | Finding | Trust / weakness | Severity |
|---|------|---------|------------------|----------|
| 1 | IP handling | Customer IP sent to Stripe Tax comes from `RemoteAddress->getRemoteAddress()` (default = `$_SERVER['REMOTE_ADDR']`). IP is used **only as a location fallback** when no quote/customer address resolves. Local/private IPs rejected via regex; missing IP throws. | IP **not** spoofable via `X-Forwarded-For` *unless* the merchant has globally configured Magento `RemoteAddress` to trust proxy headers (common behind CDNs/load balancers). When trusted, a guest with no address can spoof location to a 0-tax jurisdiction. | Medium (config-dependent) |
| 2 | Tax underpayment via address | Tax location is the **client-supplied quote shipping/billing address** (or default customer address). Address is server-validated only minimally (US requires postcode else falls back to IP). | A guest controls their own shipping address; choosing a low/zero-tax destination reduces tax. This is normal e-commerce behavior, but combined with the IP fallback there is no cross-check that the IP matches the claimed address. | Low–Medium |
| 3 | API key storage | Secret keys stored encrypted (`system.xml` `backend_model=Magento\Config\Model\Config\Backend\Encrypted`, field type `obscure`). Read+decrypted via `Helper/Config::getSecretKey()`/`decrypt()`. Never logged in plaintext. | `decrypt()` uses a heuristic (`preg_match('/^[A-Za-z0-9_]+$/')`) to decide whether a value is encrypted — a raw key pasted via API/CLI that matches the charset is used **as-is, unencrypted**. No secret leak to logs found. | Low–Medium |
| 4 | PII in logs | `var/log/stripe_tax.log` (DEBUG handler). `logError()` always writes full stack traces + Stripe error messages (which echo address / postal / tax-id). `Helper\Logger::log()` can dump entire quote/order/address objects. | Customer address, tax-location, possibly VAT/tax IDs land in a non-access-controlled log. No redaction. No secret key found in logs. | Medium |
| 5 | Admin controller CSRF | `Controller/Adminhtml/Tax/Classes.php` implements bare `ActionInterface`, not `Backend\App\Action`/`CsrfAwareActionInterface`. Destructive POST writes with **no form_key validation**. **Correction:** the empty-blob branch deletes the **entire** injected tax-class collection with no `class_type` filter (`:130`) — i.e. ALL tax classes, not just product classes (the non-empty branch does filter product classes at `:163`). | CSRF can wipe ALL tax classes against an authenticated admin. ACL is enforced *manually* (works today, fragile). | High |
| 6 | Reversal CLI validation | `Commands/RevertItem.php` (`stripe:tax:revert-item`): `--quantity`/`--shipping-amount` never cast to number or checked for negative/zero. Negative qty bypasses all upper-bound guards, flips refund sign, corrupts the `qty_remaining` ledger. | Operator-only (CLI = no ACL). Item-qty over-reversal is otherwise double-bounded; shipping bounded above only. | Medium |
| 7 | Reversal idempotency | No Stripe idempotency key and no row lock around read→reverse→decrement. Stripe `reference` is timestamp-unique so Stripe will not dedupe. | Concurrent CLI runs / credit memos can **double-refund tax** (TOCTOU). Sequential double-run is blocked by the `qty_remaining > 0` filter. | Medium–High |
| 8 | Tax exemption / reverse charge | Purely **admin-config-driven**: customer *groups* listed in `tax/stripe_tax_exemptions/*`. Not client-controllable. **Correction:** `tax_ids` is defined as a property/const but never populated or emitted in the request (`Request/CustomerDetails.php:10,56`) — so tax IDs are not actually sent to Stripe by this code, not merely "validation delegated to Stripe." | Mutual-exclusion enforced by observer. Risk is operational (placing a customer in an exempt group), not a code vuln. | Low |
| 9 | Request cache | Persistent shared Magento cache, key = SHA-256 of the **whole** request (currency + full `customer_details` incl. address/IP + line items + shipping), key-sorted. 1h TTL. Cached responses re-trusted without re-validation. | Collision requires identical currency+address+line items ⇒ tax genuinely equal ⇒ benign. Guest SKU-only `reference` does not break this because address is in the hash. Stale-config-within-1h is the only minor risk. | Low |
| 10 | Tax integrity (amounts) | Line-item amount/qty/tax_code all read from server-side quote/order item objects (`getRowTotal`, product `tax_class_id`). Stripe response trusted as source of truth; not recomputed locally. | A client cannot set price/qty/tax_code in the request directly. Fail-open to **zero tax** on API/IP exceptions; new orders gated by `TaxFlow::canOrderProceed()`. | Low–Medium |

---

## 1. API key storage, mode, exposure (CRITICAL Q1)

**Storage / encryption.** `etc/adminhtml/system.xml`:
- Secret keys: `stripe_test_sk` (`:33-43`) and `stripe_live_sk` (`:55-65`) — field `type="obscure"`, `backend_model = Magento\Config\Model\Config\Backend\Encrypted`. So secret keys are stored **encrypted** in `core_config_data` via Magento's encryptor (crypt key). Publishable keys (`stripe_test_pk`/`stripe_live_pk`) are plain `type="text"` — fine, publishable keys are non-secret.
- Mode selector `stripe_mode` (`:14-21`) → source `Model/Adminhtml/Source/Mode.php` (test/live). `getSecretKey($mode)` builds the config field name `stripe_{$mode}_sk` (`Helper/Config.php:71`).

**Read path.** `Helper/Config::getSecretKey()` (`:66-74`) → `getConfigData("stripe_{mode}_sk")` (scope STORE) → `decrypt()`.

**`decrypt()` heuristic — flagged (`Helper/Config.php:90-105`):**
```php
if (!preg_match('/^[A-Za-z0-9_]+$/', $key)) {
    $key = $this->encryptor->decrypt($key);
}
```
The code decrypts only if the stored value contains characters outside `[A-Za-z0-9_]`. Magento ciphertext (base64 with `:` `/` `+` `=`) always contains such chars, so normal admin-saved keys decrypt correctly. But a Stripe **restricted/secret key written directly** to config (e.g. via `bin/magento config:set`, env override, or a data patch) that happens to match `^[A-Za-z0-9_]+$` (Stripe keys like `sk_live_...` are alnum+`_`) is treated as **already-plaintext and used un-decrypted** — and would have been stored unencrypted in that path. This is a storage-bypass footgun, not a direct leak, but it can leave a live secret key in plaintext in `core_config_data`.

**Client init.** `Model/Config::initStripeFromSecretKey()` (`:95-123`) builds `\Stripe\StripeClient(['api_key'=>$key, ...])`. The key is passed only to the Stripe SDK. On failure, only `$e->getMessage()` is logged (`:118`) — not the key. **No plaintext key is written to logs anywhere in the module** (grep of all log calls confirms). `Helper/Logger` even suppresses `"Authentication Required: "` messages (`Helper/Logger.php:55-58`).

---

## 2. IP handling — spoofing / SSRF / tax-location (CRITICAL Q2)

**Source of the IP.** `Helper/CustomerDetails::getCurrentUserIp()` (`:39-42`):
```php
return $this->remoteAddress->getRemoteAddress();
```
`RemoteAddress` = `Magento\Framework\HTTP\PhpEnvironment\RemoteAddress`, injected with **no constructor arguments** (no `di.xml` preference or argument for it in this module — confirmed). Magento's default `RemoteAddress` returns `$_SERVER['REMOTE_ADDR']` and **does not** honor `X-Forwarded-For` unless it was constructed with `$alternativeHeaders` (e.g. `HTTP_X_FORWARDED_FOR`) and `$trustedProxies`. The module never sets those.

**Consequence:**
- Out of the box, the IP is **not** spoofable via `X-Forwarded-For` — it is the TCP peer address.
- **However**, in real deployments behind Cloudflare/ALB/Varnish, merchants frequently rebind `RemoteAddress` (or set `Magento\Framework\App\Request\Http` proxy trust) so `getRemoteAddress()` returns the forwarded client IP. In that configuration the IP **becomes attacker-controllable via `X-Forwarded-For`** for any request the merchant's proxy passes through verbatim. The module performs no independent validation of header provenance.

**When the IP is even used.** Critically, the IP is a *fallback only*. `Model/StripeTax/Request/CustomerDetails::formData()` (`:27-41`):
1. Tries `getAddressFromShippingAssignment($address)` (the quote address).
2. If empty and a customer is logged in, tries default customer address.
3. **Only if no address resolves** does it set `$this->ipAddress = getCurrentUserIp()` (`:38`).

`toArray()` (`:56-68`) sends `address`+`address_source` **or** `ip_address`, never both. So the IP matters mostly for **guests with no/partial address** (notably US with no postcode — `Helper/CustomerDetails::getDetailsFromAddress():85` returns null to force the IP path).

**Validation of the IP** — `Model/StripeTax/Request::validate()` (`:263-273`):
```php
if ($this->customerDetails->getIpAddress() === false)   throw new IpNotFoundException(...);
if (preg_match('/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/', $ip)) throw new LocalIpException(...);
```
- `LocalIpException` (`Exceptions/LocalIpException.php`) → caught in `StripeTax::calculate()` (`:61-64`) → **zero-tax fallback** + debug log. Local/private IPs are rejected (regex covers 127/8, 10/8, 192.168/16, 172.16–31). **Gaps:** no IPv6 handling (e.g. `::1`, `fc00::/7` ULA, link-local `fe80::` all pass), `169.254/16` link-local passes, `0.0.0.0`/`100.64/10` CGNAT pass. These would be forwarded to Stripe; impact is limited (Stripe just rejects or geolocates), no SSRF since the IP is data sent to Stripe, not a URL fetched.
- `IpNotFoundException` only triggers on strict `=== false`. `getRemoteAddress()` returning `null`/empty does **not** equal `false`, so an empty IP can slip into the request as `ip_address => null`.

**Spoofing → tax underpayment summary.** Two stacked conditions are needed for IP-based underpayment: (a) the buyer has no resolvable address (guest, or US-without-postcode), and (b) the merchant trusts proxy headers in `RemoteAddress`. Under both, a forged `X-Forwarded-For` pointing at a 0-tax jurisdiction yields zero/low tax. The far simpler vector (no preconditions) is **#2 below**: just supply a low-tax shipping address.

---

## 3. Tax integrity — can the client influence the computed tax? (CRITICAL Q3)

**Address is the dominant location signal and it is client-supplied.** The Stripe `customer_details.address` is taken from the quote **shipping** address (or billing for virtual carts), built in `Helper/CustomerDetails::getDetailsFromAddress()` (`:80-102`): `country`, `postal_code`, `state`, `city`, `line1` — all from the quote/order address the shopper enters. There is **no validation** that the address is real or matches the IP/payment. A shopper picking a no-tax state/country legitimately lowers tax; the module trusts it. (This is standard, but the downstream agent should note there is zero address-vs-IP-vs-card cross-check.)

**Amounts/qty/tax_code are server-derived (not client-controllable in the request):**
- Amount: `Helper/LineItems::getAmount()` (`:72-85`) uses `getRowTotal()`/`getRowTotalInclTax()` minus `getDiscountAmount()` — server-computed quote-item totals.
- Quantity: `Model/StripeTax/Request/LineItem::formData()` `(int)$item->getQty()` — server-side quote item.
- Tax code: `Helper/LineItems::getTaxCode()` from product type / `getTaxClassId()` → admin-configured Stripe tax code. A shopper cannot set a product's tax class. If a tax class has no mapped Stripe code, the `tax_code` key is **omitted** and Stripe applies the account default (misconfiguration, not client-controlled).

**Stripe result is trusted as-is.** `StripeTax::calculateStripeTax()` (`:73-100`) writes the Stripe calculation straight into the response; `Helper/TaxCalculator` only redistributes/redenominates Stripe's numbers into Magento fields — it never recomputes a rate. So integrity of the *rate* depends entirely on the address/location inputs above.

**Fail-open to zero tax.** Every failure path (generic exception `:96`, API error `:119`, local/missing IP `:63`) sets `zeroTaxResponse()`. For a *new order*, `Observer/OrderProceed` calls `TaxFlow::canOrderProceed()` (requires `orderTaxCalculationSuccessful`, which is `false` on these paths) and blocks checkout — good. But any display/quote-collection consumer that does not gate on `hasValidResponse()` would surface **zero tax**. Worth probing whether an attacker can deliberately trigger an exception (e.g. malformed address that makes Stripe 400) to coast on the cached/zero result during checkout.

**Reference-mismatch → silent zero tax.** `Model/StripeTax/Response::getLineItemData()` returns `getDataForZeroTax($id)` when a line item's `reference` is not found in the response (`Response.php:39-52`). If request/response references ever desync, that item is taxed at zero. References are server-derived (quote item id / SKU), so this is mostly a robustness concern.

---

## 4. Tax exemption / reverse charge (CRITICAL Q4)

Entirely **admin-config-driven**, not client-controllable:
- Config paths `tax/stripe_tax_exemptions/tax_exempt_customer_groups` and `.../reverse_charge_customer_groups` (`Helper/Config.php:13-14`), selected from Magento customer groups (`Model/Adminhtml/Source/CustomerGroups.php`).
- `Helper/CustomerDetails::getTaxabilityOverride()` (`:132-150`) maps the quote/order's **customer group id** to `customer_exempt` / `reverse_charge` / `none` and sends it as `taxability_override` to Stripe.
- The customer group is derived server-side (`getCustomerGroupId()` `:119-130`; guests → NOT_LOGGED_IN group). A shopper cannot self-assign a group via the cart.
- `Observer/TaxExemptionsSaveObserver` only enforces that a group isn't in **both** lists (deletes config + throws on overlap). Fires on `admin_system_config_changed_section_tax` only.
- **No local VAT/tax-id validation.** The `tax_ids` key is defined but **never populated or sent** to Stripe (`Request/CustomerDetails.php:10,56` — `toArray()` omits it), so there is no tax-id handling at all in this code path, delegated or otherwise. The exemption decision is group membership only.

Residual risk is operational: any path (admin, mass-action, customer-import) that places a customer into an exempt group makes them tax-exempt globally.

---

## 5. Reversal / RevertItem (CRITICAL Q5)

`Commands/RevertItem.php`, name `stripe:tax:revert-item` (`:63`), registered in `etc/di.xml`. Runs in CLI/global area with full DB + Stripe-secret privileges — **no ACL, no admin-user binding** (inherent to CLI; anyone with shell access can run it).

**Argument handling (`:79-83`):** five string options; `--order-item-sku`, `--order-increment-id`, `--quantity` required; `--shipping-amount`, `--additional-fee` optional. **None are cast to int/float or validated for sign/range.**

**Guards present (and effective for the happy path):**
- `checkOrder()` (`:282-309`) rejects pending / pending_payment / closed / canceled.
- `checkOrderItem()` (`:252-274`) requires `qtyInvoiced > 0`, `qtyInvoiced > qtyRefunded`, and `quantity <= qtyInvoiced - qtyRefunded`.
- `checkLineItems()` (`:223-243`) rejects when no recorded line items (`qty_remaining > 0` filter) and when `quantity > totalRemainingQty`.
- Per-item reversal amount is computed from the **stored** transaction (`amountRemaining/qtyRemaining * qty`), not operator input — over-reversal of item tax is double-bounded.
- `checkShipping()` (`:192-213`) rejects shipping reversal above `getAmountRemaining()`.

**Weaknesses:**
- **No numeric/sign validation.** `--quantity=-5` passes `qtyAvailableForReversal < -5` (false) and `totalRemainingQty < -5` (false); a negative qty then flips the sign of the computed reversal amount and, on persistence, *increases* `qty_remaining` (ledger corruption). Real money movement is only blocked by Stripe-side rejection. `--shipping-amount` similarly has no lower bound / sign check.
- **Bad SKU = null deref.** `getOrderItemBySku()` can return null → `checkOrderItem()` dereferences `$orderItem->getQtyInvoiced()` → fatal, rather than a clean error.
- **No idempotency key / no lock (TOCTOU).** No Stripe idempotency key and no row lock around read (`getItemsByReference`) → Stripe reversal call → `updateAmounts` decrement. The Stripe `reference` embeds a ms timestamp (unique per call) so Stripe will not dedupe. Two concurrent CLI runs, or a CLI run racing the credit-memo observer (`Observer/CreateTransactionReversal`), can both pass validation on the same `qty_remaining` and issue **two reversals = double tax refund**. Sequential re-runs are blocked because the second read sees `qty_remaining = 0`.

**Observer reversal path** (`Observer/CreateTransactionReversal`, credit-memo trigger) guards with `!isFullyReverted()` + `refresh()` but has the same lack of atomic locking; concurrent credit memos on one invoice can race identically. Reversal amounts there are bounded by recorded line-item `getAmountRemaining()` and the credit-memo grand total.

All DB access uses Magento ORM `addFieldToFilter` with hard-coded column names and bound values — **no SQL injection** in the reversal/transaction resource models.

---

## 6. Admin controller ACL & CSRF (CRITICAL Q6)

`Controller/Adminhtml/Tax/Classes.php`:
- Implements bare `Magento\Framework\App\ActionInterface` (`:9`), **not** `Backend\App\Action` and **not** `HttpPostActionInterface`/`CsrfAwareActionInterface`.
- ACL resource `StripeIntegration_Tax::stripe_tax_classes` (`:11`), declared in `etc/acl.xml` under `Magento_Tax::manage_tax`. Because it is a plain `ActionInterface`, the framework's automatic `_isAllowed` gate does **not** run; the controller checks ACL **manually** at `:53-60` (`auth->isLoggedIn()` + `authorization->isAllowed(ADMIN_RESOURCE)`). Effective today but fragile (any future early-return refactor bypasses it).
- **CSRF — HIGH.** No `form_key` validation and no `CsrfAwareActionInterface::validateForRequest()`. The controller branches on `request->isPost()` (`:62`) and performs destructive writes: upsert tax classes, and **delete-all** product tax classes when the posted blob is empty (`deleteAllTaxClasses()` `:130-134`) or delete any class not in the posted list (`deleteTaxClassesNotIn` `:159-168`, `walk('delete')`). The block exposes a `formKey` to JS (`Block/Adminhtml/TaxClasses.php:89`) but the controller never verifies it. A CSRF against an authenticated admin who holds the ACL can silently delete/rewrite tax classes (store-wide tax disruption); note the empty-blob `deleteAllTaxClasses()` path has no `class_type` filter and removes the entire collection, not just product classes.
- It writes `Magento\Tax\Model\ClassModel` records (product tax classes incl. `stripe_product_tax_code*`) — **not** `core_config_data`. Input `class_id`/codes come from a POSTed serialized blob (`:65,94`) with only a name-not-empty check.

**`Model/Adminhtml/Frontend/ConfigManagedByStripe`**: "Managed by Stripe" merely **hides/disables** config fields in the admin form (`:24-44`) when Stripe Tax is enabled. It is **UI-only** — it does not enforce immutability server-side, so a direct config write (API/CLI/CSRF) can still change those values; the calculation code does not re-assert them from this renderer.

---

## 7. Caching — poisoning / collision (CRITICAL Q7)

Two caches:
- **`Model/StripeTax/Request/Cache.php`** — persistent shared `Magento\Framework\App\CacheInterface`, tag `stripe_tax`, **1h TTL** (`:68-74`). Key = `sha256(serialize(ksort_recursive(request)))` (`:34-40`). `prepareRequest()` is a **no-op** (`:48-51`), so the hash covers the **entire** request: `currency`, full `customer_details` (address **or** ip_address + `taxability_override`), all line items (amount, tax_code, tax_behavior, quantity, reference), and shipping. Confirmed against `Model/StripeTax/Request::toArray()` (`:241-261`).
  - **Collision assessment:** two requests collide only if currency + full address/IP + line items + override are all identical — in which case Stripe would compute identical tax anyway, so a collision is **benign / correct**. The guest SKU-only `reference` does *not* create a cross-customer under-tax bug because the destination address is part of the hashed key. The only residual risk is **stale config within the 1h TTL** (e.g. a tax-class→Stripe-code remap not reflected until the cached entry expires).
- **`Model/StripeTax/Response/Cache.php`** — in-memory `static $cache` per PHP process; cleared each `clearResponse()`. No cross-request leakage.

**Cache re-trust — flagged.** On a cache hit, `isValidResponse()` short-circuits `true` for any array (`:159-161`) without re-checking line items or HTTP 200. So a cached entry is trusted wholesale; this amplifies the impact of *any* future change that weakens the key, but with the current full-request key it is not independently exploitable.

---

## 8. Logging — PII / secret leakage (CRITICAL Q8)

- Log file: `var/log/stripe_tax.log`, handler level DEBUG (`Logger/Handler.php:14,21`).
- **No plaintext Stripe secret key written** anywhere (verified across `Model/Config`, `StripeTax`, `StripeTransaction`, logger helpers). `"Authentication Required: "` messages are suppressed (`Helper/Logger.php:55-58`).
- **PII exposure (flagged):** `Helper/Logger::logError()` always (ignores the debug flag) appends the full stack trace (`:60-66`). Callers `Model/StripeTax.php:95,109,114,117` and `Model/StripeTransaction.php:45` pass `$e->getTraceAsString()`; Stripe `ApiErrorException` messages routinely echo the offending field (invalid address / postal / tax id). `Helper/Logger::log()`/`getPrintableObject()` (`:25-52,94-118`) can serialize an entire quote/order/address object with **no redaction**. Net: customer address, tax-location, and possibly VAT/tax IDs can accumulate in a log file that is not access-controlled like config. Recommend redaction + gating verbose dumps behind the debug flag.

---

## Observers / plugins (no request-id trust)

- `Observer/OrderProceed` (`sales_model_service_quote_submit_before`): gets order from event, blocks new order if `TaxFlow::canOrderProceed()` is false. No request input.
- `Observer/AddTransactionIdToInvoice` (`sales_order_invoice_save_before`): creates the Stripe tax *transaction* from the invoice object; store id from the invoice, not the request.
- `Plugin/Quote/Api/CartTotalRepositoryPlugin`, `Plugin/Quote/Model/QuoteManagement`, the Tax calculation plugins: operate on server-side quote/Stripe-response data; display-only or flag-setting; no client-id trust. Calculation-plugin exceptions are swallowed to `logger->debug` (debug-gated) + a `TaxFlow` issue flag.

---

## Highest-value targets for the attack-scenario agent

1. **IP spoofing → location-based tax reduction (#1/#2):** only when (a) buyer has no resolvable address (guest / US-no-postcode) **and** (b) the merchant has configured Magento `RemoteAddress` to trust `X-Forwarded-For` (common behind CDNs). Probe whether the target site trusts proxy headers.
2. **Address-driven under-tax (#2/#3):** no precondition — supply a zero/low-tax shipping address; no address-vs-IP-vs-card cross-check. Also test deliberately malformed addresses to force the fail-open zero-tax path.
3. **Admin CSRF on `Tax/Classes.php` (#5/#6):** forge a POST to `stripe_tax/tax/classes` against a logged-in admin to wipe/rewrite product tax classes (no form_key check).
4. **Reversal double-refund (#7):** race two `stripe:tax:revert-item` runs, or CLI vs credit-memo, on the same line item (no idempotency key / lock); also test negative `--quantity`/`--shipping-amount` for ledger corruption.
5. **Plaintext-key footgun (#3):** a Stripe key written to config outside the admin form (charset `[A-Za-z0-9_]`) is stored/used unencrypted.
6. **PII harvesting via `stripe_tax.log` (#8):** addresses / tax ids in traces if log file is readable.
