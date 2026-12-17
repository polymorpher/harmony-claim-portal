import { erc20Abi, type Address, type Hex, type PublicClient } from "viem";
import { depositEvent, transferEvent, vaultAbi, vaultEvents } from "./abi";
import type { VaultLog } from "./activity";
import { ONE_TOKEN_BLOCKS, type Catalog } from "./catalog";
import type { AddressedLog } from "./compensation";

import { publicClient } from "../chains";

export { chainById, explorer, publicClient } from "../chains";

export interface VaultState {
  deployed: boolean;
  governor: Address | null;
  feeBps: number | null;
  /** Token balance the vault holds. */
  size: bigint | null;
  /** The account's balance in the vault, when an account was given. */
  held: bigint | null;
}

const MULTICALL_BATCH_BYTES = 32_768;

/** Reads every catalog vault in a few eth_calls. A vault without code fails its governor() read. */
export async function readVaultStates(client: PublicClient, catalog: Catalog, account?: Address): Promise<Map<Address, VaultState>> {
  const perVault = account ? 4 : 3;
  const contracts = catalog.vaults.flatMap((v) => [
    { address: v.vault, abi: vaultAbi, functionName: "governor" } as const,
    { address: v.vault, abi: vaultAbi, functionName: "feeBps" } as const,
    { address: catalog.token, abi: erc20Abi, functionName: "balanceOf", args: [v.vault] } as const,
    ...(account ? [{ address: v.vault, abi: vaultAbi, functionName: "balanceOf", args: [account] } as const] : []),
  ]);
  const results = await client.multicall({ contracts, allowFailure: true, batchSize: MULTICALL_BATCH_BYTES });
  const out = new Map<Address, VaultState>();
  catalog.vaults.forEach((v, i) => {
    const [governor, fee, size, held] = results.slice(i * perVault, (i + 1) * perVault);
    const deployed = governor.status === "success";
    out.set(v.vault, {
      deployed,
      governor: deployed ? (governor.result as Address) : null,
      feeBps: deployed && fee.status === "success" ? Number(fee.result) : null,
      size: size.status === "success" ? (size.result as bigint) : null,
      held: deployed && held?.status === "success" ? (held.result as bigint) : null,
    });
  });
  return out;
}

export interface VaultDetail extends VaultState {
  asset: Address | null;
  /** The account's token balance, allowance to the vault, and balance in the vault. */
  wallet: { tokens: bigint; allowance: bigint; held: bigint } | null;
}

export async function readVaultDetail(client: PublicClient, catalog: Catalog, vault: Address, account?: Address): Promise<VaultDetail> {
  const [[governor, fee, asset, size], mine] = await Promise.all([
    client.multicall({
      contracts: [
        { address: vault, abi: vaultAbi, functionName: "governor" },
        { address: vault, abi: vaultAbi, functionName: "feeBps" },
        { address: vault, abi: vaultAbi, functionName: "asset" },
        { address: catalog.token, abi: erc20Abi, functionName: "balanceOf", args: [vault] },
      ],
      allowFailure: true,
    }),
    account
      ? client.multicall({
          contracts: [
            { address: vault, abi: vaultAbi, functionName: "balanceOf", args: [account] },
            { address: catalog.token, abi: erc20Abi, functionName: "balanceOf", args: [account] },
            { address: catalog.token, abi: erc20Abi, functionName: "allowance", args: [account, vault] },
          ],
          allowFailure: true,
        })
      : null,
  ]);
  const deployed = governor.status === "success";
  const held = mine?.[0].status === "success" ? mine[0].result : null;
  return {
    deployed,
    governor: governor.result ?? null,
    feeBps: fee.result ?? null,
    asset: asset.result ?? null,
    size: size.result ?? null,
    held,
    wallet:
      mine && deployed
        ? { held: held ?? 0n, tokens: mine[1].result ?? 0n, allowance: mine[2].result ?? 0n }
        : null,
  };
}

// Below Tenderly's keyless limit of 1,501 blocks per eth_getLogs, so halving reaches a range it serves.
const MIN_LOG_SPAN = 1_000n;

async function logsBetween(client: PublicClient, vault: Address, from: bigint, to: bigint): Promise<VaultLog[]> {
  try {
    const logs = await client.getLogs({ address: vault, events: vaultEvents, fromBlock: from, toBlock: to, strict: true });
    return logs as unknown as VaultLog[];
  } catch (err) {
    // Endpoints cap the block range differently; halve until one answers.
    if (to - from < MIN_LOG_SPAN) throw err;
    const mid = from + (to - from) / 2n;
    return [...(await logsBetween(client, vault, from, mid)), ...(await logsBetween(client, vault, mid + 1n, to))];
  }
}

async function reserveDepositsBetween(
  client: PublicClient,
  vaults: Address[],
  reserve: Address,
  from: bigint,
  to: bigint,
): Promise<{ address: Address; args: { assets: bigint } }[]> {
  try {
    return await client.getLogs({ address: vaults, event: depositEvent, args: { caller: reserve }, fromBlock: from, toBlock: to, strict: true });
  } catch (err) {
    if (to - from < MIN_LOG_SPAN) throw err;
    const mid = from + (to - from) / 2n;
    return [
      ...(await reserveDepositsBetween(client, vaults, reserve, from, mid)),
      ...(await reserveDepositsBetween(client, vaults, reserve, mid + 1n, to)),
    ];
  }
}

/** How much the reserve has deposited into each vault (lower-case address); vaults it has not funded are absent. */
export async function readFunding(client: PublicClient, vaults: Address[], reserve: Address, fromBlock: number): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  if (vaults.length === 0) return out;
  const toBlock = await client.getBlockNumber({ cacheTime: 0 });
  for (const log of await reserveDepositsBetween(client, vaults, reserve, BigInt(fromBlock), toBlock)) {
    const vault = log.address.toLowerCase();
    out.set(vault, (out.get(vault) ?? 0n) + log.args.assets);
  }
  return out;
}

/** One payment by the reserve: an ERC-20 transfer to `recipient`, or a vault deposit (`address`) credited to it. */
export interface ReservePayment {
  address: Address;
  recipient: Address;
  amount: bigint;
  blockNumber: bigint;
  transactionHash: Hex;
}

async function split<T>(from: bigint, to: bigint, read: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  try {
    return await read(from, to);
  } catch (err) {
    if (to - from < MIN_LOG_SPAN) throw err;
    const mid = from + (to - from) / 2n;
    return [...(await split(from, mid, read)), ...(await split(mid + 1n, to, read))];
  }
}

/**
 * Every ERC-20 transfer from the reserve to `recipients`, and every deposit the reserve made into
 * `vaults` for them as delegators, up to the latest block. Deposits in other contracts are not read.
 */
export async function readReservePayments(
  client: PublicClient,
  catalog: Catalog,
  recipients: Address[],
  vaults: Address[],
): Promise<{ transfers: ReservePayment[]; deposits: ReservePayment[]; toBlock: bigint }> {
  const toBlock = await client.getBlockNumber({ cacheTime: 0 });
  const tokenFrom = BigInt(ONE_TOKEN_BLOCKS[catalog.chain_id] ?? catalog.start_block);
  const [transfers, deposits] = await Promise.all([
    recipients.length === 0
      ? []
      : split(tokenFrom, toBlock, (fromBlock, to) =>
          client.getLogs({ address: catalog.token, event: transferEvent, args: { from: catalog.reserve, to: recipients }, fromBlock, toBlock: to, strict: true }),
        ),
    recipients.length === 0 || vaults.length === 0
      ? []
      : split(BigInt(catalog.start_block), toBlock, (fromBlock, to) =>
          client.getLogs({ address: vaults, event: depositEvent, args: { caller: catalog.reserve, delegator: recipients }, fromBlock, toBlock: to, strict: true }),
        ),
  ]);
  return {
    transfers: transfers.map((l) => ({ address: l.address, recipient: l.args.to, amount: l.args.value, blockNumber: l.blockNumber, transactionHash: l.transactionHash })),
    deposits: deposits.map((l) => ({ address: l.address, recipient: l.args.delegator, amount: l.args.assets, blockNumber: l.blockNumber, transactionHash: l.transactionHash })),
    toBlock,
  };
}

/** Every event the vault emitted since `fromBlock`, oldest first, and the block read up to. */
export async function readVaultLogs(client: PublicClient, vault: Address, fromBlock: number): Promise<{ logs: VaultLog[]; toBlock: bigint }> {
  const toBlock = await client.getBlockNumber({ cacheTime: 0 });
  const logs = await logsBetween(client, vault, BigInt(fromBlock), toBlock);
  return { logs, toBlock };
}

const blockTimes = new Map<string, number>();

/**
 * Block timestamps (seconds) for the given blocks; each block is read once per session. Up to 100
 * at a time, sent in batched JSON-RPC requests.
 */
export async function readBlockTimes(client: PublicClient, blocks: bigint[]): Promise<Map<bigint, number>> {
  const chain = client.chain?.id ?? 0;
  const reader = client.chain ? publicClient(client.chain.id, true) : client;
  const unique = [...new Set(blocks)];
  const missing = unique.filter((b) => !blockTimes.has(`${chain}:${b}`));
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    const got = await Promise.all(batch.map((blockNumber) => reader.getBlock({ blockNumber })));
    got.forEach((b, j) => blockTimes.set(`${chain}:${batch[j]}`, Number(b.timestamp)));
  }
  return new Map(unique.map((b) => [b, blockTimes.get(`${chain}:${b}`)!]));
}

/** The first block at or after `time` in [low, high], by bisection on block timestamps. */
export async function firstBlockAtOrAfter(client: PublicClient, time: number, low: bigint, high: bigint): Promise<bigint> {
  const timeOf = async (b: bigint) => (await readBlockTimes(client, [b])).get(b)!;
  if ((await timeOf(low)) >= time) return low;
  if ((await timeOf(high)) < time) return high + 1n;
  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    if ((await timeOf(mid)) >= time) high = mid;
    else low = mid;
  }
  return high;
}

/** The catalog vaults that are deployed: their governor() read succeeds. */
export async function readDeployed(client: PublicClient, catalog: Catalog): Promise<Address[]> {
  const results = await client.multicall({
    contracts: catalog.vaults.map((v) => ({ address: v.vault, abi: vaultAbi, functionName: "governor" }) as const),
    allowFailure: true,
    batchSize: MULTICALL_BATCH_BYTES,
  });
  return catalog.vaults.filter((_, i) => results[i].status === "success").map((v) => v.vault);
}

/** Blocks re-read on each refresh, so a reorged log near the head is replaced. */
const REORG_DEPTH = 64n;
const programLogs = new Map<string, { logs: AddressedLog[]; toBlock: bigint }>();

/**
 * Every event of `vaults` since `fromBlock`, the block read up to and its time. Later calls
 * read only the blocks since the previous call (and the last few before it).
 */
export async function readProgramLogs(
  client: PublicClient,
  vaults: Address[],
  fromBlock: number,
): Promise<{ logs: AddressedLog[]; toBlock: bigint; time: number }> {
  const key = `${client.chain?.id ?? 0}:${vaults.map((v) => v.toLowerCase()).sort().join(",")}`;
  const head = await client.getBlock({ blockTag: "latest" });
  const cached = programLogs.get(key);
  if (cached && head.number <= cached.toBlock) {
    return { logs: cached.logs, toBlock: cached.toBlock, time: (await readBlockTimes(client, [cached.toBlock])).get(cached.toBlock)! };
  }
  const first = BigInt(fromBlock);
  const from = cached && cached.toBlock - REORG_DEPTH > first ? cached.toBlock - REORG_DEPTH + 1n : first;
  const fresh = await split(from, head.number, (fromBlock, toBlock) =>
    client.getLogs({ address: vaults, events: vaultEvents, fromBlock, toBlock, strict: true }),
  );
  const logs = [...(cached?.logs.filter((l) => l.blockNumber < from) ?? []), ...(fresh as unknown as AddressedLog[])];
  programLogs.set(key, { logs, toBlock: head.number });
  blockTimes.set(`${client.chain?.id ?? 0}:${head.number}`, Number(head.timestamp));
  return { logs, toBlock: head.number, time: Number(head.timestamp) };
}
