#!/usr/bin/env python3
# Stripe webhook signer for authorized POC testing.
# Usage: sign.py <secret> <body_file>  -> prints "Stripe-Signature: t=...,v1=..."
import sys, hmac, hashlib, time

secret = sys.argv[1]
body = open(sys.argv[2], 'rb').read()
# allow caller to pin timestamp for reproducibility; default now
ts = sys.argv[3] if len(sys.argv) > 3 else str(int(time.time()))
signed_payload = f"{ts}.".encode() + body
sig = hmac.new(secret.encode(), signed_payload, hashlib.sha256).hexdigest()
print(f"t={ts},v1={sig}")
