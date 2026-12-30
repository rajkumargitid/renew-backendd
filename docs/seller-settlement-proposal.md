# AminoWeb — Seller Settlement Capability Assessment & Technical Proposal (Phase D3)

## 1. Current Implementation Status
- **Internal Seller Accounting**: Implemented (`seller_orders.item_subtotal_paise`, `commission_bps`, `commission_paise`, `seller_earning_paise`, `seller_order_refund_obligations`, and `GET /api/v1/seller/earnings`).
- **Actual Seller Bank Settlements / Transfers**: **Not implemented** (`settlementImplemented: false`). No Razorpay Route linked accounts, transfer records, payout records, or automated bank transfers exist.

## 2. Provider & Business Prerequisites
1. Business approval of commission policy (currently optional & disabled by default via `settings.default_commission_bps` `{ enabled: false, value: 800 }`), settlement hold window (e.g., `T+N` days post-delivery), and dispute/return rules.
2. Activation of **Razorpay Route** on the merchant account and verification of live/test Route API credentials.
3. Seller bank account & KYC verification (account holder name, IFSC, account number, PAN/GSTIN) before creating linked accounts.

## 3. Proposed Settlement Architecture (Future Phase)
- **Seller Linked Accounts**: `seller_payout_accounts` (`seller_id`, `provider`, `provider_account_id`, `status`, encrypted/masked bank metadata, `verified_at`, `created_at`).
- **Settlement Eligibility**: Only `seller_orders` in `delivered` or `completed` state past the hold window, with `payment_state IN ('paid', 'partially_refunded')` and zero open refund obligations or payment exceptions.
- **Transfer Ledger & Idempotency**: `seller_settlement_batches` and `seller_transfers` with unique `idempotency_key`, integer `amount_paise` (`seller_earning_paise - prior_adjustments`), `provider_transfer_id`, `status` (`requested` | `dispatching` | `pending` | `processed` | `failed` | `reversed` | `reconciliation_required`), and `on_hold` flag.
- **Refunds & Reversals**: If a refund occurs after transfer, initiate a Razorpay Route transfer reversal before or alongside customer refund, or deduct from the seller's next eligible settlement balance.
- **Audit & Recovery**: Append-only `seller_settlement_events`, stale `dispatching` lease recovery, and webhook + polling reconciliation (`transfer.processed`, `transfer.failed`, `transfer.reversed`).
