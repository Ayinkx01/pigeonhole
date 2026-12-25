# Pigeonhole

**One Stellar contract, a deposit address for every invoice.**

Pigeonhole gives each invoice its own `W...` address. All of those addresses pay into a single contract, and each payment is matched to its invoice automatically. Payers have no memo to forget, and the business has no wallets to sweep.

It is built on muxed contract addresses ([CAP-84](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide)), which arrived with Protocol 30 in November 2026.

## Who it is for

Businesses and apps on Stellar that need to know who paid them: merchants, payment processors, marketplaces and wallets that hold customer balances.

Today they usually share one address and ask each payer to add a memo. When the memo is missing, the payment [has to be recovered by hand](https://stellar.org/blog/developers/fixing-memo-less-payments). Muxed `M...` accounts solve that for ordinary accounts, but then a single key usually controls all the money. Pigeonhole brings the same convenience to a contract, which can enforce rules about who does what with the funds.

## How to run

You need Node.js 22.18 or later. You do not need Rust or any environment variables. A wallet is optional.

```
npm install
npm start
```

The first start takes a minute or two. It creates three testnet accounts, deploys a contract of your own, and opens the app at <http://localhost:4173>.

Then try this:

1. Create an invoice and open it.
2. Click **Send to the address**. This is a plain token transfer from a separate demo account. The invoice turns to Paid when the settlement lands, typically within a few ledgers.
3. To pay from your own wallet, install the [Varial](https://varialwallet.com) (formerly Freighter) browser extension, switch it to Test Net, and click **Connect wallet**. Your key stays in the wallet, which signs a payment that the app has prepared.
4. Click **Forget the ID** to send money with no invoice ID. It appears on the dashboard under "Needs a decision", where you can assign it.
5. Move money as the owner, from a second terminal:

```
npm run owner -- balance
npm run owner -- withdraw <G... address> 5
```

## How it works

```
payer ── transfer to W… ──▶ token contract ──▶ Pigeonhole contract balance
                                 │
                                 └─ event: to_muxed_id = 42
                                                │
                          watcher reads event ──┘── settle(42, amount, receipt) ──▶ invoice 42 credited
```

A token transfer does not call the contract that receives it, so the contract cannot see the ID by itself. Pigeonhole credits invoices in two ways:

| | Plain transfer to the `W...` address | `pay()` on the contract |
| --- | --- | --- |
| Works from | Any wallet that supports `W...` addresses | Any wallet that can call a contract |
| Credited | A few seconds later, by the watcher | In the same transaction |
| Who is trusted | The operator, to name the right invoice | Nobody |

### What the contract guarantees

- **No invented money.** An invoice can only be credited with tokens that the contract holds and has not credited already.
- **No double credit.** Each transfer is identified by its transaction hash and event index. It can be credited or sent back once, never both.
- **The server cannot spend.** The operator key can create, cancel and settle invoices. Every outgoing payment needs the owner key, which the web server never loads.
- **Nothing gets stuck.** Overpayments can be refunded. Transfers without a usable ID can be assigned or sent back.

### What you still trust the operator for

The contract cannot read past events, so it cannot check that a plain transfer named the invoice the operator credits. A compromised operator could credit the wrong invoice, but could not move funds. Every settlement records the transfer it refers to, so anyone can check it against the ledger. Use `pay()` where this matters.

## Verified on testnet

Contract: [`CAQOJOJ544BU2OOTL2NJZTK76UNCJ47RABMPCBRTKI4TTEQJHQNHKVPA`](https://stellar.expert/explorer/testnet/contract/CAQOJOJ544BU2OOTL2NJZTK76UNCJ47RABMPCBRTKI4TTEQJHQNHKVPA)

Wasm SHA-256: `e44d2e45ccfb953f46c512f02fe5c66a66921f7a880a4ce1ef3075ca0929a260`

These transactions come from one run of `npm run test:e2e`:

| Step | Transaction |
| --- | --- |
| Invoice created | [`737ebe8c…`](https://stellar.expert/explorer/testnet/tx/737ebe8cf11a9186c618272dd6cf57dc8057eef9c69e31e19e5f2ff44ed63f3b) |
| Plain transfer to its `W...` address | [`0a604249…`](https://stellar.expert/explorer/testnet/tx/0a6042496f7ec989fed5557b6a2cedab3692efe49c572790dcfeb6f863d447d0) |
| Watcher settles that transfer | [`342c85eb…`](https://stellar.expert/explorer/testnet/tx/342c85eb85f1b78c2a024ee5e5702dd63f0fbdf4be1ce76dac1e79c8aa099b07) |
| Direct payment with `pay()` | [`a9c546ea…`](https://stellar.expert/explorer/testnet/tx/a9c546eaf70475909fdd804cdad0fa6668e63767efffd0f328c19f23e84892e5) |
| Refund by the owner | [`5251312a…`](https://stellar.expert/explorer/testnet/tx/5251312aea5c168b1af77478676e0add670e56bc37d96175b38a5f606475abfb) |
| Withdrawal by the owner | [`615cf655…`](https://stellar.expert/explorer/testnet/tx/615cf655c5ded7742d91c5ab39a5108614e70e6bdb08327a13775e43e7ff4419) |
| Transfer with no ID | [`ce728f1b…`](https://stellar.expert/explorer/testnet/tx/ce728f1b2713950e54564712560b5f4dc837c31907c0cfe5a563e036b96c13dc) |
| That transfer assigned to an invoice by hand | [`d08ca7ac…`](https://stellar.expert/explorer/testnet/tx/d08ca7ac4dab1f0c8d41c537f9cf03f82d57984314d3d4d3795e8b607fe4b61e) |
| Another stray transfer sent back | [`faa612c4…`](https://stellar.expert/explorer/testnet/tx/faa612c41f645081f4d942fa2c1a860228c7d9cee505467b0fe1200680918b4f) |

## Tests

| Command | What it covers |
| --- | --- |
| `npm test` | Amounts, addresses, event decoding and matching |
| `npm run test:contract` | The contract's accounting, roles and limits (needs Rust) |
| `npm run test:e2e` | The whole system on testnet, including refused double credits (stop the app first) |
| `npm run typecheck` | Types |

## Project layout

| Path | Purpose |
| --- | --- |
| `contract/src/lib.rs` | The contract |
| `contract/pigeonhole.wasm` | The compiled contract that `npm start` deploys |
| `src/events.ts`, `src/ledger.ts` | Turn ledger events into invoice state. No network access, so easy to test |
| `src/watcher.ts` | Follows events and settles payments |
| `src/payments.ts`, `public/wallet.js` | Payments from the payer's own wallet |
| `src/server.ts`, `public/` | Local API and web pages |
| `src/owner.ts` | Owner commands |

To rebuild the contract, install Rust and Stellar CLI v30 or later, then run `npm run build:contract`.

Optional settings: `PORT`, `RPC_URL`, `DATA_DIR`, and `STELLAR_CLI` (the path to the CLI, for rebuilding).

## Limits

- **Testnet only, and not audited.** Setup uses Friendbot and keeps test keys in `.data/`.
- **Wallet support is early.** `W...` addresses are new. Freighter has supported them [since version 5.52.0](https://github.com/stellar/freighter/releases/tag/5.52.0). Other wallets may not yet, and `pay()` is the fallback. We have tested our wallet flow on testnet with a test key standing in for the wallet, but not yet with a real wallet extension.
- **The app is for local use.** It has no login and only accepts connections from your own computer.
- **The app handles one token,** testnet XLM. The contract keeps separate accounts for any number of tokens.
- **Keep the watcher running.** RPC nodes keep about a week of events. If the watcher is off for longer than that, it can miss transfers. The money stays safe in the contract as unallocated funds.
- **Invoice references are public.** Do not put personal data in them.

## License

MIT
