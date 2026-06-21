# Digital-goods tax underpayment via attacker-asserted billing destination (no IP/card-country corroboration)

| | |
|---|---|
| **Severity** | Low / Medium |
| **CVSS 3.1** | 5.3 — `AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:N` (financial integrity; per-order, low value) |
| **Component** | `StripeIntegration_Tax` v1.2.3 (Stripe Tax module) |
| **Endpoint** | GraphQL cart / storefront checkout (billing address) |
| **Auth required** | None (guest checkout) |
| **Attacker prerequisite** | Store has Stripe Tax enabled and sells a taxable virtual/digital product |
| **Status** | Reproduced live (impact) |

## Summary

For virtual/digital goods, the Stripe Tax module computes sales tax **entirely from the
client-supplied billing address**. There is no shipment to corroborate the destination
(virtual good), and the module performs **no cross-check against the card country or the
buyer's IP**. A remote buyer simply declares a zero-tax destination (e.g. Oregon, or a
foreign unregistered country) and the tax drops to `$0`, with no friction and no other change
to the cart.

## Affected code

- `StripeIntegration/Tax/Helper/CustomerDetails.php:80-102` — place-of-supply is taken from
  the client-entered address.
- `StripeIntegration/Tax/.../Request/CustomerDetails.php:27-41` — falls back to IP **only when
  no address resolves**; with an address present, no IP/card-country corroboration occurs.

## Steps to reproduce (network only)

Preconditions (store side): Stripe Tax enabled, account has an origin + at least one tax
registration (so a registered destination *is* taxed), and a taxable virtual SKU exists.

On a single $100 virtual-product cart, change **only** the asserted billing destination via
GraphQL `setBillingAddressOnCart` and read `prices.applied_taxes` / `grand_total`:

| Asserted destination | `applied_taxes` | `grand_total` |
|---|---|---|
| San Francisco, **CA** (registered) | California + SF + BART + … = **$8.63** | 108.63 |
| Portland, **OR** (0% sales tax) | **[] ($0)** | 100.00 |
| Dubai, **AE** (foreign, unregistered) | **[] ($0)** | 100.00 |

Same item, same shopper, no card and no IP involved — only the typed destination changed.
Full GraphQL transcript:
[../SecurityAnalysis/VerificationResults/01-REPRODUCTION-STEPS.md](../SecurityAnalysis/VerificationResults/01-REPRODUCTION-STEPS.md) (C5 section).

## Impact

A buyer physically in a taxed jurisdiction evades sales tax on digital goods by declaring a
0%-tax address. Per-transaction value is low, but it is systematic, frictionless, and
unauditable from the order record (the order legitimately shows the declared address).
This is merchant/tax-authority financial-integrity exposure, not buyer-vs-buyer.

## Remediation

For virtual/digital goods, derive or corroborate the place-of-supply from the **card country
and/or buyer IP**, not solely the typed billing address. At minimum, flag orders where the
declared tax destination diverges from the card country / IP geolocation for digital line
items. (Note: the broader "tax fails open to $0 on any exception" claim from the white-box
pass was *refuted* in verification; this report is scoped strictly to the destination-choice
underpayment, which was reproduced.)
