# Purchase receipts

Every paid credits and x402 response the gateway delivers carries a signed receipt (session reads
too, if switched on: see below). Once an hour the new receipts
are anchored on Base. Anyone holding a receipt can later prove, without asking us, which data was
bought, when, by whom, for how much, and that none of it has changed since.

What this is for: an evidence trail. A customer that schedules load on our carbon data (the TwinCAT
library) can show an auditor exactly which grid data drove each decision, for Scope 2 reporting
under the GHG Protocol and ESRS E1.

What it is not:

- **Not "ERC-8004 receipts".** ERC-8004 defines agent identity, reputation and validation. It does
  not define receipts. The receipt is ours. It is signed by the wallet of our ERC-8004 agent, which
  lets a buyer tie it to that on-chain identity.
- **Not proof of CO2.** A receipt proves what forecast was bought. The CO2 of a run also needs the
  site's metered kWh (for example Beckhoff EL34xx power terminals on EtherCAT) and the actual
  intensity for the half-hours the load ran. That is the next step, not built yet.
- **Not a compliance certificate.** No "CSRD compliant" or "ISO 50001" claims.

## What a buyer sees

On every paid `2xx` response on credits and x402. Session reads get one only with
`RECEIPT_SESSION_READS=true` (see below):

| Header | Contents |
|---|---|
| `X-Receipt` | base64url JSON `{"v":1,"receipt":{…},"signature":"0x…","signer":"0x…","chainId":84532}` |
| `X-Receipt-Id` | `rcpt_` + 32 hex characters |

No receipt is issued when nothing was charged: a `402`, stale data, a failed handler (refunded or
cancelled), and free endpoints. Push streams get none: they don't go through per-call billing and
have no final bytes to hash. An x402 payment whose response never reached the client
(`X-Payment-Owed`) gets its receipt when the same signature is resent and the data is delivered.

**Async x402** (`SETTLEMENT_MODE=async`, the default) serves data before the payment settles. Its
receipt is signed with `paymentStatus: "pending"`. It is anchored only after that payment settles.
If the payment fails, the receipt is never anchored, and `GET /v1/receipts/{id}` shows the
payment's live status under `payment`. Every other receipt says `paid`: the money had moved when
the data went out.

**Session reads** carry no receipt by default. Signing costs about 1 ms, and session reads are the
sub-millisecond path. The x402 payment that bought the session gets its receipt like any other x402
call. Set `RECEIPT_SESSION_READS=true` to sign every read as well.

If the query string is so long that the header would pass 8 KB, only `X-Receipt-Id` is sent. The
full receipt is at `/v1/receipts/{id}`.

The receipt is EIP-712 typed data, domain `{ name: "AIRivets Receipt", version: "1", chainId }`:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The receipt id |
| `sellerAgentId` | uint256 | Our ERC-8004 agent id (`SELLER_AGENT_ID`), 0 if unset |
| `resource` | string | Path and query served |
| `responseHash` | bytes32 | SHA-256 of the response body bytes as delivered |
| `rail` | string | `credits`, `x402` or `session` |
| `payer` | string | Credits: account id. x402: payer wallet. Session: the session id (the x402 payment that bought it, which names the wallet) |
| `paymentRef` | string | Credits: request id (`x-request-id`, in the usage journal). x402: payment id. Session: session id |
| `amount` | uint256 | In `unit` |
| `unit` | string | `GBP_MICROS` (credits) or `USDC_ATOMIC` (x402, sessions) |
| `paymentStatus` | string | `paid`, or `pending` for async x402 (see above) |
| `issuedAt` | uint64 | Unix seconds |

`GET /v1/receipts/{id}` (free; the unguessable id is the capability) returns the receipt, its
signature, the EIP-712 types, and the anchor status: `queued` (not in a batch yet), `submitted`
(batch sent to Base), `anchored` (with `root`, `proof`, `tx_hash`, `explorer`), or `not_anchored`
(this server signs but does not anchor).

## How to verify one

1. Recover the signer from the EIP-712 signature (`viem.recoverTypedDataAddress`, ethers
   `verifyTypedData`). It must equal `signer`.
2. Check `signer` is our agent's wallet: `getAgentWallet(sellerAgentId)` on the ERC-8004 Identity
   Registry (Base `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, Base Sepolia
   `0x8004A818BFB912233c491871b3d84c89A494BD9e`).
3. Hash the bytes you received with SHA-256. The result must equal `responseHash`.
4. Once anchored: call `ReceiptAnchor.verify(root, digest, proof)` on Base. It returns true only if
   the root was anchored and the receipt is in it. `digest` is the EIP-712 hash of the receipt.

## How it works

```text
paid request ──> billing (charge stands, 2xx) ──> sign receipt (~1 ms, local key)
                                                      │  X-Receipt header goes out with the data
                                                      v
                                     in-memory queue ── bulk insert every 1 s ──> receipts table
                                                                                      │
             every RECEIPT_ANCHOR_INTERVAL_MINUTES, one replica (advisory lock):       v
             batch unbatched receipts (Merkle tree, proofs stored) ──> anchor(root) on Base
```

- **Off the request path.** Receipts are signed in-process (about 1 ms) and written in bulk: nothing
  touches the database while the buyer waits. A crash loses at most the last second of queued receipts from the *anchor*. The
  buyer still holds each one, signed, in its header. If the database is down, up to 100k receipts
  wait in memory. Past that the oldest are dropped from the queue (`receipts_dropped_total`), never
  one that is being written at that moment.
- **Never costs the buyer their data.** If signing fails, the paid response goes out without a
  receipt (`receipts_skipped_total{reason="error"}`).
- **Merkle tree.** OpenZeppelin `StandardMerkleTree` over the `bytes32` digests: leaf is
  `keccak256(keccak256(digest))` and pairs are hashed sorted. A 10k-receipt batch builds in under 2 s.
- **Shutdown.** The gateway stops taking requests and waits (up to 15 s) for the ones in flight
  before stopping sessions, the feed and settlement, then writes every queued receipt before
  closing the database. It exits by 25 s whatever happens: if the database is down, receipts still
  queued then are lost from the anchor (each buyer still holds theirs, signed). It does not wait for an anchor tick that is waiting on the
  chain: the tick is crash-safe and the next process finishes its batch.
- **Crash-safe anchoring.** The batch (root and every proof) is committed before any transaction is
  sent. The chain decides whether a root is anchored: a pending batch is first checked with
  `anchoredAt(root)`, so a transaction whose confirmation was lost is never sent twice. If the last
  send is still in the mempool, the tick waits for it (`receipt_anchor_batches_total{result="still_pending"}`)
  instead of queueing a second send behind it on the next nonce. A send still stuck after two
  ticks is replaced on the same nonce with fees 30% higher (or the market rate, if higher):
  `receipt_anchor_batches_total{result="replaced"}`. Whichever send lands, the batch links the
  transaction that anchored it. A duplicate
  that lands second reverts with `AlreadyAnchored` (a little gas, never a second record).
- **Cost.** `anchor()` uses about 50k gas: one transaction per batch, up to 10 batches per tick.
  With hourly batches that is 24 transactions a day, fractions of a cent each on Base.

## Running it

| Variable | Default | |
|---|---|---|
| `RECEIPT_SIGNER_KEY` | unset (off) | Dedicated key. Never `PAY_TO`'s. Register its address as the agent wallet of `SELLER_AGENT_ID` |
| `RECEIPT_ANCHOR_ADDRESS` | unset | ReceiptAnchor deployed with the signer as publisher. Needs `BASE_RPC_URL` |
| `RECEIPT_ANCHOR_INTERVAL_MINUTES` | 60 | 5 to 1440 |
| `RECEIPT_BATCH_MAX` | 10000 | Receipts per anchor transaction |
| `RECEIPT_SESSION_READS` | false | `true`: a receipt on every session read too (about 1 ms each) |

Deploy the contract once per network:

```sh
cd contracts
PUBLISHER=0x<signer address> forge script script/DeployReceiptAnchor.s.sol \
  --rpc-url $BASE_RPC_URL --broadcast --private-key $DEPLOYER_KEY
```

Fund the signer with a little ETH on Base (the gas keeper, `docs/gas-keeper.md`, can top it up).
At boot the gateway logs an error if the signer is not the agent's registered wallet, or not the
contract's publisher. Neither blocks boot. The agent-wallet result shows in
`/v1/receipts/{id}` as `seller.signer_is_agent_wallet`.

Metrics: `receipts_issued_total{rail}`, `receipts_skipped_total{reason}`,
`receipts_write_errors_total`, `receipts_dropped_total`, `receipts_unbatched`,
`receipt_anchor_ticks_total{result}`, `receipt_anchor_batches_total{result}`,
`receipts_anchored_total`. Alert if `receipts_unbatched` keeps rising across two intervals, or on
any `receipt_anchor_batches_total{result="reverted"}` or `{result="replaced"}` (Base fees spiked
past the signer's budget; check its ETH balance).

## Where the code is

- `apps/gateway/src/receipts/`: `receipt.ts` (EIP-712, header), `issuer.ts` (sign and queue),
  `store.ts` (memory and Postgres, Merkle), `anchor.ts` (the hourly worker), `index.ts` (wiring)
- `apps/gateway/src/payments/billing.ts`: `attachReceipt`, one hook after every rail
- `apps/gateway/src/routes/receipts.ts`: `GET /v1/receipts/{id}`
- `contracts/src/ReceiptAnchor.sol`, `db/migrations/011_receipts.sql`
- Demo: `/demo/twincat` shows the receipts behind each plan, right under the verdict
