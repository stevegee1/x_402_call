-- Purchase receipts (docs/receipts.md, apps/gateway/src/receipts).
--
-- Every delivered paid response gets an EIP-712 receipt signed by the seller's receipt key (the
-- ERC-8004 agent wallet). Receipts are written in small batches off the request path; once an
-- interval the anchoring replica (advisory lock) groups the unbatched ones into a Merkle batch and
-- posts its root to ReceiptAnchor on Base. Append-only by design: a receipt row is never deleted,
-- and only batch_id/proof are set, once.

create table receipt_batches (
  id          bigserial primary key,
  root        text not null unique check (root ~ '^0x[0-9a-f]{64}$'),
  count       integer not null check (count > 0),
  from_time   timestamptz not null,
  to_time     timestamptz not null,
  -- pending: built, not yet confirmed on chain; anchored: ReceiptAnchor.anchoredAt(root) > 0.
  status      text not null check (status in ('pending', 'anchored')),
  -- The last anchor transaction sent for this root (a resend after a dropped tx replaces it).
  tx_hash     text,
  anchored_at timestamptz,
  chain       text not null,
  contract    text not null,
  created_at  timestamptz not null default now(),
  check (from_time <= to_time),
  check ((status = 'anchored') = (anchored_at is not null))
);

create table receipts (
  id         text primary key check (id ~ '^rcpt_[0-9a-f]{32}$'),
  digest     text not null unique check (digest ~ '^0x[0-9a-f]{64}$'),
  message    jsonb not null,
  signature  text not null,
  signer     text not null,
  issued_at  timestamptz not null,
  -- An async x402 payment served before it settled: the receipt says "pending" and is batched only
  -- once this payment is settled. If the payment fails it is never anchored. No foreign key: a
  -- receipt row must never fail its bulk insert (the payment row always exists first anyway).
  awaiting_payment uuid,
  batch_id   bigint references receipt_batches (id),
  proof      jsonb,
  created_at timestamptz not null default now(),
  check ((batch_id is null) = (proof is null))
);

-- The anchor's work queue: only unbatched receipts, oldest first.
create index receipts_unbatched on receipts (issued_at, id) where batch_id is null;
create index receipts_batch on receipts (batch_id);
create index receipt_batches_pending on receipt_batches (id) where status = 'pending';
