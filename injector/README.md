# Claim injector

`inject_claims.py` reads the WONE-aware cutoff claims, final account-policy
categories, migration-stage policy, materialized initial-stage plan, contract
treatments, exchange audits, staged validator-vault partitions, and sparse
routing exceptions from a local `harmony-migration` checkout and loads them
into the claim portal database.

The load is atomic: every data table is filled in a `claims_staging` schema
with `COPY`, verified, and then swapped into `public` inside one transaction,
so the API never observes partial data.

## Setup

```sh
cd injector
python3 -m venv .venv && . .venv/bin/activate
pip install -e .
```

Requires Python 3.12+, `psycopg[binary]` and `pycryptodome` (Keccak-256 for
the secure-key check).

## Usage

```sh
# validate the real inputs without touching a database
python3 inject_claims.py --migration-repo ~/git/harmony-migration --dry-run

# load synthetic rows into a local dev database
python3 inject_claims.py --fixture --dsn "$(../scripts/dev-postgres.sh url claims)" --data-version fixture-1

# production load through the IAP tunnel (backend/deploy/tunnel-db.sh)
# Refused unless global, routing initial-stage, and materialized initial-stage
# statuses all report ready, or --allow-held-routing is passed for a preview.
PGPASSWORD=... python3 inject_claims.py \
  --migration-repo ~/git/harmony-migration \
  --dsn postgres://claimapi@localhost:5433/claims \
  --data-version 2026-09-17 --validator-names
```

The database must have every migration through
`db/migrations/007_exchange_manual_delivery.sql`; the injector checks for it
before creating the staging schema.

Flags:

- `--migration-repo PATH` root of the harmony-migration checkout (default `~/git/harmony-migration`);
- `--dsn URL` PostgreSQL DSN (default `postgres://claimapi@localhost:5433/claims`, i.e. the IAP tunnel);
- `--data-version TEXT` label recorded in `snapshot_meta` and `load_runs`;
- `--dry-run` parse and verify everything, print the summary, do not connect;
- `--fixture` load a deterministic synthetic data set instead of the real files;
- `--validator-names` enrich `validator_vaults.validator_name` through `hmyv2_getAllValidatorInformation` (`--rpc-url`, default `https://api.harmony.one`);
- `--no-activity` skip the optional last-activity enrichment file;
- `--limit N` only read the first N rows of the all-accounts CSV (development);
- `--allow-held-routing` load real data while routing release gates are on hold.
  The held statuses are recorded in `snapshot_meta` and the site labels its
  results as a preview.

## Checks performed

- `keccak256(address) == secure_key` for every resolved address (hard error);
- `wallet_airdrop + staked_to_vault == total_claim` per row (hard error);
- `native_total_claim + wone_balance == qualification_total` and
  `native_wallet_airdrop + wone_airdrop == wallet_airdrop` (hard errors);
- exception sums per `(source, component)` never exceed the source component
  (hard error);
- only `ready`, `hold`, `exchange_manual`, `not_issuing`, and terminal
  `redistributed` routing statuses are accepted, and each must carry its
  matching issuance treatment (hard error);
- every threshold-qualified row appears exactly once in the stage policy, and
  compiled terminal deductions reconcile to its migration allocation;
- exchange manual-delivery routes (`exchange_manual_reserve_delivery`) cover
  exactly the remaining entitlement of each source; that source's account is
  stored as stage `exchange_manual`, treatment `manual_from_reserve`, with the
  routed amounts as its allocation (hard error);
- every exchange audit row with planned delivery has compiled routes whose
  amounts and destinations match the audit, same-address tiers route to the
  source, Gate's same-address tier equals the ordinary `initial` stage, no
  address is listed by two exchanges, and no route lacks an inventory row
  (hard errors);
- materialized initial-stage wallet, vault-share, and validator-vault amounts
  exactly match the stage policy minus exchange-routed sources and the staged
  vault partition;
- each vault partition closes as
  `post_policy = base - not_issued - exchange_manual`, its base equals the
  deposit file, and its `exchange_manual` assets equal the compiled exchange
  vault routes (hard error);
- delegation sums per delegator equal the account's `staked_to_vault`
  (reported as warnings);
- every referenced validator has a vault row (hard error).

## Vault catalog

`build_vault_catalog.py` writes the static file the `/vault` page loads
(default `frontend/public/vault-catalog.json`). Standard library only; it
imports harmony-migration's `airdrop/tools/vault_batch.py` for the audited
`GovernorDelegator` artifact, the CREATE2 address, and the cutoff-checked
Harmony RPC.

```sh
E=../data/confirmed-wallets/confirmed-wallets-<time>-decision-approved-vault-pending-vault-shares.csv
python3 build_vault_catalog.py --migration-repo ~/git/harmony-migration --portal-export $E   # mainnet
python3 build_vault_catalog.py --chain-id 11155111 --portal-export $E \
  --out ../frontend/public/vault-catalog.sepolia.json                                    # Sepolia rehearsal
```

`--portal-export` (repeatable) takes confirmed-wallets `*-vault-shares.csv`
exports. Each confirmed position must be inactive stake at the cutoff with a
matching delegation; it moves to the `confirmed` stage. The catalog records each
export's name, SHA-256 and time.

For each planned vault (validators whose governor is not on hold) it writes
the CREATE2 address for the chain's ONE token, the validator's Harmony name and
commission rate at the cutoff block, the initial governor, and totals of the
positive cutoff delegations by stage. It joins
`artifacts/cutoff-20260910/state/staked-to-vault-by-delegation-rpc.csv` with
the stage policy and the vault-share routing exceptions, and stops unless:

- every stage total equals `validator-vault-stages.csv` for that validator;
- each validator's delegation count and stake equal Harmony's own record at the
  cutoff block.

`--start-block` defaults to the earliest deployment recorded for the chain in
`airdrop/vault/deployments-*.csv` and `airdrop/runs/*/deployments-*.csv`.

Each vault's governor agreement id comes from governors.country's
`agreements.json`, with a snapshot of whether it is signed read from the
registry on Base. governors.country replaces an expired agreement with a new
one under a new id, so after a renewal the catalog points at the old
agreements. `--agreements-only` reads `agreements.json` and the registry again
and rewrites only each vault's `agreement` and the catalog's
`governor_agreements` in the existing `--out` file; it needs neither the
migration repo nor the Harmony RPC. The registry is read through `--base-rpc`
(repeatable) or `$BASE_RPC_URLS` (comma-separated), else public Base RPCs.

```sh
BASE_RPC_URLS=https://base-mainnet.g.alchemy.com/v2/<key> python3 build_vault_catalog.py --agreements-only
```

On mainnet each of the Smooth EPoS design's migration vaults also gets a
`compensation` entry, and the catalog a top-level `compensation` record of the
eligibility snapshot. The inputs are a pinned copy, in
`--compensation-inputs` (default `../data/smooth-epos-20261104`, git-ignored),
of the design's `inputs.json` (the migration vaults and their starting
deposits) and the agreement eligibility audit's `current-eligibility.json`.
The folder's `SHA256SUMS` must list both and match every file it lists; the
hashes stay there, out of the published catalog. Entries go to the vaults with
a positive starting deposit. Each entry has:

- `starting_deposit_atto`;
- `accepted`, when a signature counted at the audit's Base snapshot: the
  agreement ids (earlier versions included), the first signature time, and the
  earning start (a signature through 2026-10-01 UTC earns from
  2026-09-10T14:00:00Z, a later one from its own time);
- otherwise `watch_ids`, the agreement ids the page reads for a later signature.

The build stops if one of these vaults is missing from the catalog or has
another validator there, or if an audited earning start does not follow that
rule. Other vaults carry no entry; the page counts them from a signature it
reads live, and their credited deposits only. `--compensation-only` rewrites only
these entries and the top-level record in the existing `--out` catalog,
without network access. Without the inputs folder, or on another chain, the
full build writes no compensation block and warns.

## Transaction archive

`inject_archive.py` loads the transaction archive for `/history` from the
output directory of harmony-migration's `make tx-archive`
(`docs/tx-archive.md` there): `transactions.csv`, `internal_transfers.csv`,
`cross_shard.csv`, `staking.csv`, `manifest.json`, and `method_names.csv` when
the manifest lists it.

```sh
python3 inject_archive.py --archive-dir <archive dir> --dry-run
python3 inject_archive.py --fixture --dsn "$(../scripts/dev-postgres.sh url claims)" --data-version archive-fixture-1
python3 inject_archive.py --archive-dir <archive dir> \
  --dsn postgres://claimapi@localhost:5433/claims --data-version archive-2026-10-21
```

Checks before anything is written:

- every file's SHA-256 and row count equal `manifest.json`;
- every hash is 32 bytes, every address 20 bytes, every method selector
  1–4 bytes (shorter only when the calldata itself is shorter);
- a transaction with a selector has calldata, and the calldata begins with it;
- every amount is at least the archive's `min_value_atto`;
- kinds, branches, statuses and cross-shard destination statuses are known values.

Records from all four files are merged into `archive_records` in
chronological order (time, shard, block, transaction index, record type, call
path), so `id` 1 is the oldest record and the API pages on `id`. A cross-shard
receipt takes the Ethereum-style hash of its source transaction when that
transaction is archived. Transactions keep their full calldata in `input`;
`method_names.csv` (selector to signature, from public signature databases)
goes into `archive_methods`, which the API joins for a function label. The
load fills an `archive_staging` schema, swaps `archive_meta`,
`archive_records` and `archive_methods` into `public` in one transaction, then
vacuums and analyzes them. It never touches the claim tables, and
`inject_claims.py` never touches these. It needs
`db/migrations/009_tx_archive.sql` and `010_tx_archive_calldata.sql`, and holds
all records in memory (about 1.6 GB for 1.1 million records with calldata).

The archive is chain data, not claim results, so the embargo below does not
apply to it.

## Embargo

The inputs are under the numerical embargo described in
`harmony-migration/docs/numerical-embargo.md`. The injector prints only counts
to the terminal and writes nothing but the database. Do not paste its output
into tracked files. Loading real data into the public VM is an operator
decision taken after the embargo is lifted; use `--fixture` until then.
