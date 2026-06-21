# Unauthenticated cancellation of a victim's pending order (missing ownership check on payment-return controller)

> **OUT OF SCOPE for bounty.** The security team does not accept findings whose
> reproduction requires knowledge of the **victim's** `payment_intent` (`pi_`) or
> `setup_intent` (`seti_`) id — there is no proven in-app enumeration of these ids, so they
> fall outside the accepted remote-attacker model. This report is gated on exactly that
> prerequisite, so it is **not bounty-eligible**. Retained for completeness / vendor hardening
> only. (The code defect — missing ownership binding in `Controller/Payment/Index.php` — is
> still real and worth fixing.)

| | |
|---|---|
| **Severity** | Medium |
| **CVSS 3.1** | 6.5 — `AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:H/A:L` |
| **Component** | `StripeIntegration_Payments` v4.6.1 |
| **Endpoint** | `GET /stripe/payment` (`Controller/Payment/Index.php`) |
| **Auth required** | **None** (anonymous, no cookies, no CSRF token) |
| **Attacker prerequisite** | Knowledge of the victim's pending `payment_intent` (`pi_…`) or `setup_intent` (`seti_…`) id |
| **Status** | Reproduced live (impact) |

## Summary

The checkout-return controller `Controller/Payment/Index.php` is an anonymous
`ActionInterface` (no authentication, no CSRF validation). It reads the `payment_intent`
(or `setup_intent`) id **from the request**, looks up the payment-element row, and resolves
**the order that owns that payment intent** — then acts on that order's state. The order is
derived **solely from the attacker-supplied id**; there is no check that the caller's
session / customer / quote owns it.

When the request carries `redirect_status=failed` (or any non-success status) and the
resolved order is not yet paid, the controller routes to its error path and **cancels the
order**. An unauthenticated attacker who knows a victim's pending `pi_`/`seti_` can therefore
cancel that victim's order.

## Affected code

`StripeIntegration/Payments/Controller/Payment/Index.php`

- `:104-106` — reads `payment_intent` / `setup_intent` from the request params.
- `:149-165` — loads the `PaymentElement` row by that id and resolves the owning order
  increment id. **No session/customer/quote ownership binding.**
- `:170` — on `redirect_status=failed`, routes to `error()`.
- `:83` — `error()` → `cancelOrCloseOrder()` performs the state change.
- `:90-102` — `isPaid()` is the only gate; it protects *paid* orders, but pending /
  not-yet-authorized orders (`requires_action`, `requires_payment_method`,
  `requires_confirmation`) fall through to cancellation.

## Steps to reproduce (network only)

A redirect/async payment method that **persists the Magento order before the payment
resolves** leaves an order in `pending_payment` with a non-authorized PI. **Cash App Pay**
(enabled in the Payment Element) does exactly this. The card flow, by contrast, only persists
the order after authentication, so use an async/redirect method for the victim order.

1. **Victim** starts a Cash App Pay checkout and abandons the authorization. Their order is
   left in `pending_payment`; its `payment_intent` is in `requires_action`
   (`isPaid()` → false).
2. **Attacker** (no account, no cookies) sends a single request, supplying only the victim's PI:
   ```
   GET https://<target>/stripe/payment?payment_intent=<victim_pi>&redirect_status=failed
   → HTTP 302  Location: /checkout/cart/
   ```
3. The victim's order transitions `pending_payment → canceled`.

Observed live: victim order `#000000007` moved from `pending_payment` to `canceled` from a
cookieless request carrying only the victim's `pi_`.
Full trace: [../SecurityAnalysis/VerificationResults/01-REPRODUCTION-STEPS.md#c19](../SecurityAnalysis/VerificationResults/01-REPRODUCTION-STEPS.md#c19).

## Impact

Targeted order sabotage / denial of fulfillment against any customer whose pending
`pi_`/`seti_` the attacker can learn. No funds move, but the victim's order is force-canceled
without their action and without any authenticated session on the attacker side.

## Attacker prerequisite — honest assessment

The attack needs the victim's pending payment-intent id. There is **no proven in-app
enumeration** of these ids, so this is **"known-victim-PI" IDOR**, not mass exploitation.
Realistic ways an attacker obtains it without server access: client-side exposure of the
return URL / checkout client data (PIs and client secrets appear in front-end checkout
state and redirect URLs), shared/leaked return links, or referer/analytics leakage. Severity
is rated Medium on that basis; it would rise if a separate disclosure primitive made
victim PIs enumerable.

## Remediation

Bind the loaded order to the caller's session/quote (or the customer id for logged-in
users) **before any state change** in `Controller/Payment/Index.php`. Reject the request if
the resolved order does not belong to the current session/quote. Do not derive a state
transition target solely from a client-supplied Stripe object id.
