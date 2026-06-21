# StripeIntegration — Bug Bounty Triage Summary

> **Scope of this folder.** These are the findings from the white-box review +
> live verification ([../SecurityAnalysis/](../SecurityAnalysis/)) that survive triage as
> **remotely reproducible vulnerabilities**, written as standalone bug-bounty reports.
> Triage was cross-checked by an independent agent (OpenAI Codex, read-only over the
> repo). Findings that depend on access the attacker does not have were dropped or
> downgraded — see the table below.

## Threat model used for triage

The attacker is **remote and external**:

- **No source-code access, no server/shell access, no database access, no backups.**
- **No admin credentials.** They may register an ordinary customer account and place
  their own legitimate orders.
- They reach the target **only over the network**: storefront, anonymous REST WebAPI,
  GraphQL, the webhook endpoint, and frontend HTTP controllers.

**Reproducibility is the gate.** A finding is reportable only if an attacker in this
model can reproduce an attacker-meaningful effect end-to-end with clear, repeatable
network steps. Anything whose only demonstrated path begins with *"read the database /
read a config file / already hold the signing secret / already compromised the server"*
is **out of scope** as a standalone external bug — at most defense-in-depth.

Target: `StripeIntegration_Payments` **v4.6.1**, `StripeIntegration_Tax` **v1.2.3**,
Magento 2.4.7-class (Mage-OS 1.0.6), PHP 8.3.

## Why the headline webhook chain did not survive

The verification pass rated C1/C2/C17/C18 as "CONFIRMED (impact)", but every one of those
POCs **started by reading the plaintext webhook signing secret (`whsec_…`) directly out of
`stripe_webhooks.secret` in the database** (finding C4). On the tested instance
`webhook_origin_check` defaulted **ON** and a signing secret was present, so an *unsigned*
forged webhook was rejected with `HTTP 400`. The forgeries only worked because the POC
operator could mint a valid signature from the **DB-stolen** secret.

A remote attacker with no DB access cannot obtain that secret. So under this threat model:

- **C4** (plaintext secret at rest) is a real hardening issue but needs DB/backup/server
  read → **not a remote exploit**.
- **C1/C2/C17/C18** lose their demonstrated path → **downgraded**. They remain reportable
  *only* in the conditional **fail-open** window (no signing secret stored, or origin-check
  disabled), which was **not present** on the tested instance. That conditional, code-level
  defect is captured separately in
  [04-CONDITIONAL-webhook-signature-fail-open.md](04-CONDITIONAL-webhook-signature-fail-open.md)
  and clearly marked NOT reproduced on a default install.

## Triage verdicts

| ID | Title | Live result | Triage verdict | Report |
|---|---|---|---|---|
| C19 | Unauthenticated cancellation of a victim's pending order | CONFIRMED (impact) | **DROP** (needs victim `pi_`/`seti_`) | [01](01-C19-unauthenticated-order-cancellation.md) |
| **C5** | Digital-goods tax underpayment via asserted destination | CONFIRMED (impact) | **KEEP** | [02](02-C5-digital-goods-tax-underpayment.md) |
| **C20** | Cross-customer order-id disclosure via `deleteStripePaymentMethod` | CONFIRMED (impact) | **KEEP** | [03](03-C20-cross-customer-order-id-disclosure.md) |
| C1 | Forge `charge.succeeded` → mark unpaid order paid | CONFIRMED via C4 | DOWNGRADE | see [04](04-CONDITIONAL-webhook-signature-fail-open.md) |
| C2 | `?dev=1` replay / idempotency bypass | CONFIRMED via C4 | DOWNGRADE | (amplifier; [04](04-CONDITIONAL-webhook-signature-fail-open.md)) |
| C17 | Forged dispute → offline credit memo | CONFIRMED via C4 | DOWNGRADE | see [04](04-CONDITIONAL-webhook-signature-fail-open.md) |
| C18 | Forged `payment_intent.canceled` → cancel order | CONFIRMED via C4 | DOWNGRADE | see [04](04-CONDITIONAL-webhook-signature-fail-open.md) |
| C4 | Plaintext webhook signing secret at rest | CONFIRMED | DOWNGRADE (insider/DB) | not remote |
| C8 | Radar accept/reject reachable on GET | CONFIRMED (mechanism) | DOWNGRADE (admin ctx) | not remote |
| C7 | Admin CSRF wipes tax classes | REFUTED | DROP | — |

## What is worth submitting

1. **[C5 — Digital-goods tax underpayment](02-C5-digital-goods-tax-underpayment.md)** — **Low/Medium.**
   Remote precondition: Stripe Tax enabled + a taxable virtual/digital product. Ordinary
   guest checkout/GraphQL; attacker declares a zero-tax billing destination.
2. **[C20 — Cross-customer order-id disclosure](03-C20-cross-customer-order-id-disclosure.md)** — **Low.**
   Remote precondition: a logged-in attacker who knows a *foreign* `pm_` used on an in-process
   order. Conditional oracle, not mass-exploitable.

> **Dropped by security-team rule:** **[C19 — Unauthenticated order cancellation](01-C19-unauthenticated-order-cancellation.md)**
> previously led this list, but its only remote precondition is the **victim's** pending
> `payment_intent` (`pi_`) / `setup_intent` (`seti_`) id. The security team does **not** accept
> findings that require a victim's `pi_`/`seti_` (no proven in-app enumeration → outside the
> accepted attacker model), so C19 is **not bounty-eligible**. The underlying missing-ownership
> code defect is still valid as vendor hardening.

Plus, vendor-facing and config-dependent:

4. **[Webhook signature verification fails open](04-CONDITIONAL-webhook-signature-fail-open.md)** —
   code-level defect; remotely exploitable only when a deployment has no signing secret stored
   or origin-check disabled. **Not reproduced on a default install.** Submit as conditional.

## Over-credited in the original verification

C1, C2, C17, C18 were presented as confirmed remote impact, but their POCs silently relied
on DB access to steal the signing secret. C4 itself is an at-rest storage weakness, not a
remote exploit. Under a real external attacker model they collapse to the single conditional
fail-open report above.
