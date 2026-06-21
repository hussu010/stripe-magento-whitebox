# Cross-customer order-id / status disclosure via `deleteStripePaymentMethod` (missing customer scoping before ownership check)

| | |
|---|---|
| **Severity** | Low |
| **CVSS 3.1** | 4.3 — `AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:N/A:N` |
| **Component** | `StripeIntegration_Payments` v4.6.1 |
| **Endpoint** | GraphQL `deleteStripePaymentMethod` (also REST `delete_payment_method`) |
| **Auth required** | Any logged-in customer (login-gated) |
| **Attacker prerequisite** | Knowledge of a *foreign* `pm_` id used on a victim's in-process order |
| **Status** | Reproduced live (impact) |

## Summary

`deleteStripePaymentMethod` is meant to be self-scoped: a customer can only delete their own
saved cards. But the in-use guard that runs first, `getCustomerOrdersWithoutTransaction()`,
queries orders **with no `customer_id` filter** — it filters only on `created_at`, `status`,
and `additional_information LIKE '%pm%'`. So when an attacker passes a foreign `pm_` that is
attached to another customer's in-process order, the resulting "payment method in use" error
message leaks **that other customer's order increment id and state**, and it is thrown
**before** the PM-ownership check.

## Affected code

`StripeIntegration/Payments/Model/StripeCustomer.php`

- `:411-424` — `getCustomerOrdersWithoutTransaction()` filters `created_at` + `status` +
  `additional_information LIKE '%pm%'`, **no `customer_id` filter**.
- `:375` — throws the message *"…order #<increment_id> which was placed using it is still
  being processed."* containing the foreign order id + state.
- `:404` — the actual PM-ownership check runs **after** the leak point.
- Reached via `Api/Service.php:1255,1276`.

## Steps to reproduce (network only)

1. **Attacker** registers/logs in as an ordinary customer and obtains a customer token
   (GraphQL `generateCustomerToken`). The attacker account needs a Stripe customer id, which
   is created by placing any one Stripe order.
2. **Attacker** calls, with a *foreign* `pm_` id (one used by a victim on a `processing`-class
   order):
   ```graphql
   mutation { deleteStripePaymentMethod(input:{ payment_method:"pm_<victim>" }) }
   ```
3. **Observed response** (a different customer than the owner):
   > "Sorry, it is not possible to delete this payment method because order #000000008 which
   > was placed using it is still being processed."

The attacker — a different customer — learns victim order `#000000008` exists and is in
process. Control: same call with no token → *"The customer is not logged in."*
Full trace: [../SecurityAnalysis/VerificationResults/01-REPRODUCTION-STEPS.md](../SecurityAnalysis/VerificationResults/01-REPRODUCTION-STEPS.md) (C20 section).

## Impact

Cross-customer information disclosure: an authenticated customer can confirm the existence of,
and read the increment id + state of, another customer's order — bypassing the intended
per-customer scoping — given a foreign payment-method id.

## Attacker prerequisite — honest assessment

The attacker must already know a victim's `pm_` id, and there is **no proven in-app
enumeration** of foreign `pm_` ids, so this is a **conditional oracle**, not mass-exploitable.
`pm_` ids can leak client-side (checkout/saved-card UI state, shared device, leaked logs).
Severity is Low on that basis. The transparency note from verification applies: in the live
POC the victim order's `additional_information.token` was set to the documented saved-card
shape (the value the module itself writes for a saved-card reuse order); the **delete-side
query under test ran unmodified**.

## Remediation

Add a `customer_id` filter to `getCustomerOrdersWithoutTransaction()` so it only considers the
caller's own orders, **and** run the PM-ownership check (`:404`) *before* emitting any
order-identifying message. Fail with a generic, non-identifying error when the PM does not
belong to the caller.
