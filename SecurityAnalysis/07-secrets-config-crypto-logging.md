# White-box Security Reference — Domain 07: Secrets, Config, Stripe API Client, Crypto & Logging

Module: StripeIntegration/Payments (Stripe Payments for Magento 2), module version 4.6.1
Scope: How API keys / signing secrets are stored, read, decrypted, exposed, and logged; Stripe client construction; test vs live mode; hardcoded credentials.
Base dir: `/Users/himal/Desktop/work/personal/white-box/StripeIntegration/Payments`

> This document describes HOW THINGS WORK and flags trust assumptions/weaknesses for a downstream agent that proposes attack scenarios. It does NOT modify code or assert exploitability.

---

## 1. Summary table of every secret / sensitive value

| Secret | Where stored | Encrypted at rest? | How read at runtime | Exposure paths / notes |
|---|---|---|---|---|
| **Stripe Secret Key (test)** | `core_config_data` path `payment/stripe_payments_basic/stripe_test_sk` | YES — `backend_model="Magento\Config\Model\Config\Backend\Encrypted"` + admin field `type="obscure"` (`etc/config.xml:20`, `etc/adminhtml/system/basic.xml:20-30`) | `Model/Config.php::getSecretKey()` → `getConfigData()` → `decrypt()` (Config.php:445-467) | Decrypted in-memory, passed to `Stripe\StripeClient` api_key. Returned in plaintext by `getStoreViewAPIKey()`, `getAllAPIKeys()`, `Stripe\Account::initializeStores()`. NOT sent to frontend / GraphQL (see §2). |
| **Stripe Secret Key (live)** | `core_config_data` path `payment/stripe_payments_basic/stripe_live_sk` | YES — same as above (`etc/config.xml:21`, `basic.xml:41-51`) | same `getSecretKey()` | same as test SK |
| **Stripe Publishable Key (test/live)** | `payment/stripe_payments_basic/stripe_{mode}_pk` | NO — admin field `type="text"`, no backend_model (`basic.xml:31-40`, `52-61`) | `getPublishableKey()` (Config.php:469-480) — `trim()` only, NOT decrypted | INTENDED to be public. Sent to browser (InitParams) and to anonymous GraphQL/REST (correct). |
| **Webhook signing secret (`whsec_…`)** | DB table `stripe_webhooks.secret` (`etc/db_schema.xml:42`, `varchar(255)`, comment "Webhook signing secret") | **NO — stored PLAINTEXT in DB**. No encryptor on write (`Model/Stripe/WebhookEndpoint.php:88`) or read (`Webhook::getSecret()` is a plain magic getter) | `Config::getWebhooksSigningSecrets()` (Config.php:490-506) iterates `stripe_webhooks` rows | Used only server-side in `\Stripe\Webhook::constructEvent` (Helper/Webhooks.php:340). Not sent to frontend. Plaintext-at-rest is the key weakness here. |
| **Stripe account secret-key fingerprint** | DB `stripe_account.secret_key` (`db_schema.xml`, comment "Encrypted Stripe API secret key") | Stored value is a **SHA-256 hash**, not the key and not Magento-encrypted (`Config.php:860,866,882` → `hash('sha256',$secretKey)`) | Used only as a lookup key for the cached account model | The DB column comment is misleading ("Encrypted"); it actually holds a hash. Low risk (hash, not reversible). |
| **Customer Session client_secret** | Not persisted; generated per-request via Stripe API | n/a | `InitParams.php:218,404`, `Service.php` | Intentionally sent to browser (Stripe Elements requires it). |
| **PaymentIntent / SetupIntent client_secret** | **Persisted** in payment `additional_information` (`Model/PaymentMethod.php:344`), not just transient | n/a | `Api/Service.php:414,1039,1227`; read back at `Plugin/QuoteGraphQl/Model/Resolver/PlaceOrder.php:30` | Returned to the buyer's own session AND stored on the order/payment record. Correction: an earlier draft said "not persisted long-term." |
| **Partner ID** | Hardcoded constant `pp_partner_Fs67gT2M6v3mH7` (`Model/Config.php:15`) | n/a (not secret) | `getAppInfo()` | Stripe co-marketing partner id, sent to Stripe + browser. Not a credential. |

---

## 2. KEY EXPOSURE — does any secret leave the server?

**Confirmed: only the PUBLISHABLE key is sent to the frontend / anonymous clients. The secret key is not.**

Frontend/anonymous config builders all read `getPublishableKey()` only:
- `Helper/InitParams.php` — every params builder (`getCheckoutParams` :65, `getAPIModuleConfiguration` :104, `getMultishippingParams` :126, `buildPaymentMethodsParams` :183, `getStripeParams` :233, `getStripeInitParams` :255) sets `"apiKey" => $this->config->getPublishableKey()`. No call to `getSecretKey()` anywhere in InitParams.
- `Model/GraphQL/Resolver/ModuleConfiguration.php:30` → `Api/Service::getStripeConfiguration()` (Service.php:1299) → `InitParams::getAPIModuleConfiguration()` → publishable key only.
- GraphQL `getStripeConfiguration` and REST `/V1/stripe/payments/get_stripe_configuration` (GET+POST) are declared with `<resource ref="anonymous"/>` (`etc/webapi.xml:131-143`). An unauthenticated client can call them, but the response only carries the publishable key, locale, appInfo, beta flags, and elementsOptions — no secret. This matches intent.

**Internal plaintext-secret accessors (server-side only, but broad):**
- `Config::getStoreViewAPIKey()` (Config.php:635-650) and `WebhooksSetup::getStoreViewAPIKey()` (WebhooksSetup.php:284-303) return `api_keys.sk` = **decrypted plaintext secret key** in an array alongside store data. Callers: `Model/Adminhtml/Notifications/WebhooksUnconfigured.php:46`, `Helper/WebhookEvent.php`, admin webhook setup. These run in admin/cron context. Trust assumption: callers never serialize these arrays into a frontend/admin-grid/AJAX response or log. A downstream agent should verify each consumer does not echo the array (e.g. AdminStripeParams block, notification rendering).
- `Config::getAllAPIKeys()` (Config.php:767-789) decrypts every store's keys into a map. **Note bug at Config.php:778** — `$pk` is read from the `..._sk` path (copy/paste error: reads the secret-key config path for the "pk" variable). Functionally the map ends up `[$decryptedSecret => $decryptedSecret-ish]`; not a direct leak but the logic is broken and any consumer treating the value as a publishable key would instead hold a secret. Caller of the buggy `Config::getAllAPIKeys()`: `Model/WebhookEvent.php:246`. **Correction:** `Cron/WebhooksPing.php:90` does NOT call this method — it calls the separate `Helper/WebhooksSetup::getAllAPIKeys()` (`WebhooksSetup.php:58`), which reads the correct `_pk` path and is unaffected by the bug.
- `Model/Stripe/Account::initializeStores()` (Account.php:49-67) decrypts each store SK to match against the active key — server-side only.

**No secret found in any error message returned to clients in this domain.** Error helpers return `$e->getMessage()` (Stripe API/validation messages), which Stripe does not populate with the secret key.

---

## 3. KEY STORAGE & DECRYPTION mechanics (detail)

### Secret keys (encrypted)
- Admin fields are `type="obscure"` with `backend_model="Magento\Config\Model\Config\Backend\Encrypted"` (`basic.xml:20-30, 41-51`). The encryption-at-rest is driven by these `_basic` admin field definitions. **Clarification:** `etc/config.xml:20-21` declares the non-`_basic` `payment/stripe_payments/stripe_*_sk` default paths (no backend_model there) — it is not where the `_basic` encryption is configured. On save, Magento encrypts via the configured `crypt/key`; the obscure type prevents the value being re-displayed in the admin form.
- **`Model/Config.php::decrypt()` (lines 455-467) is the central, security-relevant routine:**
  ```php
  if (!preg_match('/^[A-Za-z0-9_]+$/', $key))
      $key = $this->encryptor->decrypt($key);
  ```
  It uses a **heuristic** to decide whether a stored value is encrypted: if the string matches `^[A-Za-z0-9_]+$` it is treated as already-plaintext and returned as-is; otherwise it is run through `EncryptorInterface::decrypt()`. Rationale: Magento-encrypted blobs are base64 and contain `:`/`/`/`+`/`=` which fail the regex, whereas raw Stripe keys (`sk_test_...`, `sk_live_...`) are `[A-Za-z0-9_]` only.
  - Trust assumption / weakness: this is a content-sniffing decision rather than an explicit "is-encrypted" flag. A plaintext secret key written directly to `core_config_data` (bypassing the encrypted backend model, e.g. via a setup script, DB write, or `config:set` without the backend model) would be returned verbatim and "work", silently storing the live secret key in plaintext at rest. Tests do exactly this (`Test/Integration/_files/Data/ApiKeys.php` writes raw keys to `..._sk`). This is the intended escape hatch but also means encryption-at-rest is not enforced by this code path.
- `getSecretKey($mode,$storeId)` (Config.php:445-453): resolves mode (default = `getStripeMode()` = config `payment/stripe_payments_basic/stripe_mode`), reads `stripe_{mode}_sk`, decrypts.

### Webhook signing secret (PLAINTEXT)
- Stored verbatim in `stripe_webhooks.secret` on endpoint creation: `WebhookEndpoint.php:88` `"secret" => $this->getStripeObject()->secret`. No `$encryptor->encrypt(...)` call. db_schema column is a plain `varchar(255)`.
- Read back plaintext via `Config::getWebhooksSigningSecrets()` (Config.php:490-506) and used in `\Stripe\Webhook::constructEvent` (Helper/Webhooks.php:340).
- **Weakness:** unlike the API secret keys, the webhook signing secret is NOT encrypted at rest. Anyone with read access to the `stripe_webhooks` table (SQLi, DB dump, backup, read replica) obtains the live signing secret, which would let them forge webhook events that pass `verifyWebhookSignature()`. Also note `verifyWebhookSignature()` is gated entirely by `payment/stripe_payments/webhook_origin_check` (Config.php:492) — if that flag is 0, signature verification is skipped (returns `[]` → early return, no verification).

---

## 4. LOGGING — what is written, where, and at what risk

Loggers in this domain:
- **WebhooksLogger** (`Logger/WebhooksLogger.php`) → handler `Logger/Handler.php` writes to `<magento>/var/log/stripe_payments_webhooks.log` (level INFO). Wired in `etc/di.xml:185-191`.
- **CheckoutCrash logger** → `Logger/CheckoutCrash/Handler.php` → `var/log/stripe_checkout_crashes.log` (CRITICAL). (`di.xml:195-201`)
- **Warnings logger** → `Logger/Warnings/Handler.php` → `var/log/stripe_warnings.log` (WARNING), custom LineFormatter. (`di.xml:205-209`)
- **Helper/Logger.php** — general PSR logger wrapper used across the module (`logError`, `logInfo`, `log`, `backtrace`, `getPrintableObject`).

What actually gets logged:
- Webhook flow (`Helper/Webhooks.php:113,128`) logs only `"Received <eventType> (<eventId>)"` and `"200 OK (<eventId>)"`. **The raw request body is read into `$body` (Webhooks.php:102) but is NOT written to the log** — only the parsed event type and id are logged. Good: card data / PII inside the webhook body is not persisted to the log in the normal path.
- On signature failure, only the count of errors and the error strings are logged (Webhooks.php:360); the body and signature are not logged.
- `Helper/Logger.php::getPrintableObject()` (lines 22-44) will serialize arbitrary objects/arrays passed to `log()` to a depth-5 pretty string. **Trust assumption / weakness:** if a caller passes a Stripe object, a config array from `getStoreViewAPIKey()`/`getAllAPIKeys()`, a payment-method object, or a `$_POST`/quote payload into `Logger::log()`, the contents (potentially including a decrypted secret key, client_secret, or PII) would be written to the Magento exception/system log. The helper does **no redaction/masking** of `sk_`, `whsec_`, `client_secret`, card fields, or PII. A downstream agent should enumerate callers of `loggerHelper->log(...)` / `getPrintableObject(...)` to see whether any pass key-bearing arrays.
- `logError()` (Logger.php:52-63) prepends module name/version and optionally appends a stack trace; it suppresses only "Authentication Required: " messages. Stripe `$e->getMessage()` is logged for most exceptions (Service.php:601,619,975,1091,1119,1184,1348; Config.php:265). These messages can contain the offending object id (pi_, pm_, cus_) but not the secret key.
- **Log file location/permissions assumption:** all logs live under Magento `var/log/` with default OS/Magento file permissions. The module relies on `var/log` not being web-served and on filesystem ACLs. The webhook log is INFO-level and world-readable by the app user; the plaintext webhook secret is never logged, but operational data (event ids, order increment ids) is.

---

## 5. TEST vs LIVE MODE selection

- Mode is a single store-scoped config value `payment/stripe_payments_basic/stripe_mode` read by `getStripeMode($storeId)` (Config.php:440-443), source model `Model/Adminhtml/Source/Mode`.
- `getSecretKey()`/`getPublishableKey()` build the config path as `stripe_{$mode}_sk|pk` (Config.php:450,474). Mode and keys are read independently per store, so the SK and PK for a given resolved mode always come from the same `{mode}` prefix — no cross-mode (test SK + live PK) mixing in the normal accessors.
- **Insecure-ish default:** `etc/config.xml:18` sets `payment/stripe_payments/active = 1` (module enabled by default) but no default `stripe_mode` is defined, so an unconfigured store resolves `$mode` to empty/null → config path `stripe__sk` → empty → `initStripe()` returns false (module simply inactive until configured). Not exploitable, but means "enabled" is the shipped default.
- Mode can be toggled per store view (`showInStore=1`). Multi-store setups can run some stores in test and others live simultaneously; `Stripe\Account::initializeStores()` and `getAllAPIKeys()` walk all stores and decrypt every mode's keys. A misconfiguration mixing a test PK in a live store would be matched by publishable key in `initStripeFromPublicKey()` (Config.php:295-319) and could initialize with the wrong account.
- `reInitStripeFromCustomerId()` (Config.php:329-340) and `reInitStripeFromStoreCode()/Id()` re-select the secret key based on a **customer-supplied/looked-up publishable key or store code/customer id**. See §7.

---

## 6. API CLIENT construction

- Primary client built in `Config::initStripeFromSecretKey()` (Config.php:236-270):
  ```php
  new \Stripe\StripeClient([
      "api_key" => $key,
      "stripe_version" => $this->getStripeAPIVersion(),   // config stripe_settings/api/version + optional server betas
      "app_info" => $this->getAppInfo(),                  // name=Magento2, version, url, partner_id
      "max_network_retries" => 2
  ]);
  ```
  - **API version is pinned via config**, default `2026-05-27.dahlia` (`etc/config.xml:8`). Betas appended from `stripe_settings/api/betas_server` (Config.php:185-187).
  - TLS/transport is delegated entirely to `stripe/stripe-php` (no custom CURL/verify-peer overrides found in this domain). Library default is TLS to api.stripe.com with cert verification.
  - Minimum library version enforced: `20.1.0` (`Config.php:13`, checked in `canInitialize()` :144).
- A **second, separately-constructed client** exists in `Model/Stripe/Account.php:41-47`:
  ```php
  new \Stripe\StripeClient(["api_key"=>$secretKey, "stripe_version"=>$this->config->getApiVersion()]);
  ```
  This one omits `app_info` and `max_network_retries`, and uses `getApiVersion()` (without betas). Minor inconsistency; same secret key source.
- `Model/Stripe/Client.php` is a thin wrapper exposing `getStripeClient()` and an admin confirm helper; it requests MOTO/MIT exemptions (`moto=true`, `off_session=true`) for admin-initiated payments (Client.php:49,54,71) — relevant to fraud/strong-auth bypass analysis, not secrets.

---

## 7. Attacker-influenced key selection (flag for downstream)

`Config.php` exposes several re-init entry points where the *selection* of which secret key to load is driven by an externally-influenced parameter:
- `reInitStripeFromCustomerId($customerId)` (Config.php:329-340): looks up a `stripe_customers` row by Stripe customer id, takes its stored `pk`, then `initStripeFromPublicKey($pk)` (Config.php:295-319) scans all store views for a matching publishable key and loads the corresponding **secret key**. If an attacker can influence the customer id / pk mapping, they could steer which account's secret key is used.
- `reInitStripeFromStoreCode($storeCode)` (Config.php:342-356) / `reInitStripeFromStoreId($storeId)` (358-371): select the key set from a store code/id. Used by webhook and multi-store flows. Trust assumption: `$storeCode`/`$storeId` come from trusted internal context (matched order/webhook), not raw user input. A downstream agent should trace callers to confirm these are not reachable with attacker-controlled store identifiers that would cause the wrong (or attacker's) Stripe account key to process a payment/refund.
- `initStripeFromPublicKey()` matches on publishable key equality across all stores; publishable keys are public, so knowing a target store's PK is trivial — the protection is that you also need a corresponding stored SK on the server.

---

## 8. Hardcoded credentials / committed secrets

- **No real secret keys, publishable keys, or webhook secrets are hardcoded** in `etc/config.xml`, `system.xml`, or production PHP. `config.xml` defines only the encrypted SK backend_model wiring and non-secret defaults.
- `Model/Config.php:15` hardcodes `partner_id = "pp_partner_Fs67gT2M6v3mH7"` — a Stripe co-marketing partner id sent in `app_info`. Not a credential; public by design.
- `Model/Config.php:14` hardcodes a docs URL; `:11-13` module name/version/min-lib — not secrets.
- Test integration files (`Test/Integration/_files/Data/ApiKeys*.php`, `Tax/TaxApiKeys*.php`) read keys from PHP **constants** (`API_SK_TEST`, `API_PK_TEST`, etc.) via `get_defined_constants()` and write them to config — they do NOT contain literal keys in the repo. They write the secret key in PLAINTEXT to the `..._sk` config path (relying on the `decrypt()` regex passthrough described in §3), which is acceptable for the test harness but reinforces that plaintext-at-rest is technically possible.

---

## 9. Key weaknesses / trust assumptions (consolidated, for downstream attack modeling)

1. **Webhook signing secret stored PLAINTEXT** in `stripe_webhooks.secret` (db_schema.xml:42; written WebhookEndpoint.php:88). DB read access → forgeable webhooks. Highest-value secrets finding in this domain.
2. **Signature verification is feature-flagged off-able**: `getWebhooksSigningSecrets()` returns `[]` when `payment/stripe_payments/webhook_origin_check` is 0, and `verifyWebhookSignature()` then returns immediately without verifying (Config.php:490-494, Webhooks.php:322-324). Default is `1` (config.xml:36).
3. **`decrypt()` content-sniffing heuristic** (Config.php:460) means encryption-at-rest for the API secret key is not *enforced*; a plaintext value at the config path is silently accepted and used. No "is this actually encrypted" assertion.
4. **Broad plaintext-secret accessors** (`getStoreViewAPIKey`, `getAllAPIKeys`, `Stripe\Account::initializeStores`) return decrypted secrets into arrays; safety depends on every caller not logging/echoing them. `getAllAPIKeys()` additionally has a **path bug at Config.php:778** (reads `_sk` for the pk variable).
5. **`Helper/Logger.php` performs no secret/PII redaction** — any object/array passed to `log()`/`getPrintableObject()` is serialized verbatim into `var/log`. No masking of `sk_`, `whsec_`, `client_secret`, or card/PII fields.
6. **Attacker-influenceable key selection** via `reInitStripeFromCustomerId / FromStoreCode / FromStoreId` + `initStripeFromPublicKey` (Config.php:295-371) — trace callers for untrusted store/customer identifiers.
7. **Publishable key intentionally public** and correctly the only key reaching the browser / anonymous GraphQL+REST — verified, no secret leakage on those paths.
8. **`stripe_account.secret_key` column comment says "Encrypted"** but stores a SHA-256 hash (Config.php:860) — documentation/labeling mismatch, low risk.
