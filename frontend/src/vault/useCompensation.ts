import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Hex } from "viem";
import { readSignatureTimes, type SignatureWatch } from "./agreements";
import type { Catalog, CatalogVault } from "./catalog";
import { firstBlockAtOrAfter, publicClient, readBlockTimes, readRosterLogs } from "./chain";
import {
  accrue,
  books,
  changesFromLogs,
  counted,
  earnsFrom,
  feeFraction,
  quarterAt,
  type Accrual,
  type Change,
  type Quarter,
  type TimedChange,
  type VaultBook,
  type VaultNow,
} from "./compensation";

export interface RosterVault {
  entry: CatalogVault;
  book: VaultBook | undefined;
  /** Counted deposit S. */
  deposits: bigint;
  /** Starting deposit the reserve has not credited yet, included in `deposits`. */
  waiting: bigint;
  firstSigned: number | null;
  earnsFrom: number | null;
  /** Signed after the eligibility snapshot (read live from Base). */
  late: boolean;
  eligible: boolean;
  fee: number;
}

export interface Compensation {
  asOf: { block: bigint; time: number };
  roster: Map<string, RosterVault>;
  vaults: VaultNow[];
  changes: (Change & { blockNumber: bigint })[];
  starting: Map<string, bigint>;
  earnsFrom: Map<string, number>;
  /** False when the live read of later signatures failed and only the snapshot counts. */
  signaturesLive: boolean;
}

const seconds = (utc: string) => Date.parse(utc) / 1000;

/** The estimate's inputs for every roster vault; null until all of them have loaded. */
export function useCompensation(catalog: Catalog): { data: Compensation | null; error: boolean } {
  const roster = useMemo(() => catalog.vaults.filter((v) => v.compensation), [catalog.vaults]);
  const addresses = useMemo(() => roster.map((v) => v.vault), [roster]);
  const logs = useQuery({
    queryKey: ["roster-logs", catalog.chain_id, addresses.length],
    queryFn: () => readRosterLogs(publicClient(catalog.chain_id), addresses, catalog.start_block),
    enabled: addresses.length > 0,
    refetchInterval: 60_000,
  });
  const watches = useMemo<SignatureWatch[]>(
    () =>
      roster
        .filter((v) => !v.compensation!.accepted)
        .map((v) => ({
          vault: v.vault,
          validator: v.validator,
          ids: [...new Set([...(v.compensation!.watch_ids ?? []), ...(v.agreement ? [v.agreement.id.toLowerCase()] : [])])] as Hex[],
        }))
        .filter((w) => w.ids.length > 0),
    [roster],
  );
  const signatures = useQuery({
    queryKey: ["signature-times", watches.map((w) => w.ids.join()).join()],
    queryFn: () => readSignatureTimes(watches),
    enabled: watches.length > 0,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: 1,
  });
  const waitingForSignatures = watches.length > 0 && signatures.isPending;

  const data = useMemo((): Compensation | null => {
    if (!logs.data || waitingForSignatures) return null;
    const changes = changesFromLogs(logs.data.logs, catalog.reserve);
    const state = books(changes);
    const late = signatures.data;
    const out = new Map<string, RosterVault>();
    const starting = new Map<string, bigint>();
    const starts = new Map<string, number>();
    for (const entry of roster) {
      const key = entry.vault.toLowerCase();
      const c = entry.compensation!;
      const lateTime = c.accepted ? undefined : late?.get(key);
      const firstSigned = c.accepted ? seconds(c.accepted.first_signed_utc) : (lateTime ?? null);
      const start = c.accepted ? seconds(c.accepted.earns_from_utc) : lateTime !== undefined ? earnsFrom(lateTime) : null;
      const book = state.get(key);
      const deposits = counted(book, BigInt(c.starting_deposit_atto));
      starting.set(key, BigInt(c.starting_deposit_atto));
      if (start !== null) starts.set(key, start);
      out.set(key, {
        entry,
        book,
        deposits,
        waiting: deposits - (book?.credited ?? 0n),
        firstSigned,
        earnsFrom: start,
        late: lateTime !== undefined,
        eligible: start !== null && start <= logs.data.time,
        fee: feeFraction(book?.feeBps ?? 0, entry.commission_rate),
      });
    }
    return {
      asOf: { block: logs.data.toBlock, time: logs.data.time },
      roster: out,
      vaults: [...out].map(([vault, r]) => ({ vault, deposits: r.deposits, eligible: r.eligible })),
      changes,
      starting,
      earnsFrom: starts,
      signaturesLive: watches.length === 0 || signatures.data !== undefined,
    };
  }, [logs.data, waitingForSignatures, signatures.data, roster, watches.length, catalog.reserve]);

  return { data, error: logs.isError };
}

/**
 * This quarter so far for one eligible roster vault: every roster vault's balance changes and
 * this vault's fee and governor changes, timed by their blocks. Null while the block times load.
 */
export function useQuarterSoFar(
  catalog: Catalog,
  comp: Compensation | null,
  entry: CatalogVault,
  account: string | undefined,
): { quarter: Quarter | null; soFar: Accrual | null; error: boolean } {
  const client = publicClient(catalog.chain_id);
  const quarter = comp ? quarterAt(comp.asOf.time) : null;
  const key = entry.vault.toLowerCase();
  const inRoster = comp?.roster.get(key)?.eligible ?? false;
  const first = useQuery({
    queryKey: ["quarter-first-block", catalog.chain_id, quarter?.start ?? 0],
    queryFn: () => firstBlockAtOrAfter(client, quarter!.start, BigInt(catalog.start_block), comp!.asOf.block),
    enabled: !!quarter && inRoster,
    staleTime: Infinity,
  });
  const relevant = useMemo(
    () =>
      comp && inRoster && first.data !== undefined
        ? comp.changes.filter((c) => (c.kind === "credit" || c.kind === "debit" || c.vault === key) && c.blockNumber >= first.data!)
        : null,
    [comp, inRoster, first.data, key],
  );
  const blocks = useMemo(() => [...new Set((relevant ?? []).map((c) => c.blockNumber))], [relevant]);
  const times = useQuery({
    queryKey: ["block-times", catalog.chain_id, blocks.join(",")],
    queryFn: () => readBlockTimes(client, blocks),
    enabled: relevant !== null,
    staleTime: Infinity,
  });
  const soFar = useMemo(() => {
    if (!comp || !quarter || !inRoster || first.data === undefined || !times.data) return null;
    const changes: TimedChange[] = comp.changes
      .filter((c) => c.kind === "credit" || c.kind === "debit" || c.vault === key)
      .map((c) => ({ ...c, time: c.blockNumber < first.data! ? quarter.start - 1 : times.data.get(c.blockNumber)! }));
    if (changes.some((c) => c.time === undefined)) return null;
    return accrue({
      changes,
      starting: comp.starting,
      earnsFrom: comp.earnsFrom,
      vault: key,
      fallbackFee: Number(entry.commission_rate),
      initialGovernor: entry.governor,
      account: account?.toLowerCase(),
      quarter,
      until: comp.asOf.time,
    });
  }, [comp, quarter, inRoster, first.data, times.data, key, entry.commission_rate, entry.governor, account]);
  return { quarter, soFar, error: first.isError || times.isError };
}
