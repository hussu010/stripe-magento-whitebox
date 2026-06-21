# (CONDITIONAL) Webhook signature verification fails open → forged Stripe events accepted

| | |
|---|---|
| **Severity** | High **if** the fail-open window exists; otherwise not remotely exploitable |
| **Component** | `StripeIntegration_Payments` v4.6.1 |
| **Endpoint** | `POST /stripe/webhooks` (anonymous, CSRF-exempt) |
| **Auth required** | None |
| **Status** | **NOT reproduced on a default install** — see below |

> **Read this first.** This report bundles the webhook-forgery family (the white-box C1 /
> C2 / C17 / C18 chains) into the *one* form that is reachable by a remote attacker with no
> server/DB access. On the tested instance this was **NOT exploitable**: `webhook_origin_check`
> defaulted ON and a signing secret was stored, so unsigned forged events were rejected with
> `HTTP 400`. The "confirmed" C1/C2/C17/C18 results in the verification pass all relied on
> first stealing the plaintext signing secret out of the **database** (finding C4) — access a
> remote attacker does not have. Submit this only as a **conditional, code-level defect**, and
> only against a target you can show is actually in the fail-open window.

## The code-level defect

`Helper/Webhooks::verifyWebhookSignature()` **fails open** when
`getWebhooksSigningSecrets()` returns `[]` — i.e. when **no non-empty signing secret is
stored**. In that state the anonymous, CSRF-exempt `/stripe/webhooks` endpoint processes
**forged event JSON** with no authentication.

- `StripeIntegration/Payments/Helper/Webhooks.php:322-353` — signature verification path;
  fails open on empty secret set.
- `StripeIntegration/Payments/Model/Config.php:490-494` — secret retrieval.
- `StripeIntegration/Payments/etc/config.xml:36` — `webhook_origin_check` defaults ON
  (so the fail-open window is: ON-but-no-secret-stored, e.g. first-run / pre-auto-config, OR
  origin-check disabled by an operator).
- `StripeIntegration/Payments/Controller/Webhooks/Index.php` — anonymous + CSRF-exempt sink.

The order-targeting join key is attacker-influenceable `metadata["Order #"]`, and the handlers
trust amount/status fields straight from the event body:

- **C1** `ChargeSucceeded.php:199-211` — marks an unpaid order fully paid (offline invoice)
  when forged `amount_captured >= orderTotal`; **no funds captured at Stripe**.
- **C17** `ChargeDisputeClosed.php:70-114` — forged `charge.dispute.created` then
  `…closed{status:"lost"}` creates an **offline credit memo** (refund-by-forgery); does **not**
  re-fetch the dispute from Stripe.
- **C18** `PaymentIntentCanceled.php:92-95` — forged `payment_intent.canceled` cancels a
  pending order.
- **C2** `Helper/Webhooks.php:131-134` — the **public** `?dev=1` query param forces
  reprocessing, defeating event-id dedup. This is an *amplifier*: it runs **after** signature
  verification, so it only multiplies events that already passed (valid or fail-open). It is
  not, by itself, a forgery primitive.

## Why it is conditional

To reach these handlers remotely, the attacker must get past signature verification **without
the secret**. That requires the deployment to be in the fail-open window (no signing secret
stored, or origin-check disabled). A correctly auto-configured install stores a secret and
enforces the check — which is exactly what blocked the unsigned forgery on the tested instance
(`HTTP 400 "Webhook origin check failed."`). Additionally, the `charge.succeeded` (C1) handler
dereferences the real `ch_`/`pi_`/`pm_` triple, so even in the fail-open window the attacker
needs valid Stripe object ids for the target order — obtainable for *their own* order, less so
for an arbitrary victim's.

## How to validate against a target (no server access)

Send an **unsigned** forged event and observe the response:

```
POST /stripe/webhooks   Content-Type: application/json
{"id":"evt_probe","type":"charge.succeeded","data":{"object":{ ... "metadata":{"Order #":"<own_order>"} }}}
```

- `HTTP 400 "Webhook origin check failed."` → **not vulnerable** (signature enforced). Stop.
- Event processed (2xx / downstream 500 on a fake id) → **fail-open window confirmed**; the
  C1/C17/C18 chains then apply against orders for which you can supply the required Stripe ids.

## Remediation

1. **Encrypt `stripe_webhooks.secret` at rest** the same way `secret_key` is encrypted
   (`encryptor->encrypt/decrypt`) — closes the C4 secret-theft primitive that the verification
   POCs relied on.
2. **Fail closed**: if no signing secret is configured, reject webhooks rather than processing
   unsigned events.
3. **Re-fetch authoritative amounts/status from Stripe** in the `charge.succeeded`,
   dispute, and `payment_intent.canceled` handlers — do not trust `captured` /
   `amount_captured` / dispute `amount`/`status` from the event body (as `charge.refunded`
   already does).
4. **Remove the unauthenticated `?dev=1` reprocessing switch** in production.
