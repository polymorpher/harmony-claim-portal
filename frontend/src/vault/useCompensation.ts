import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Hex } from "viem";
import { readSignatureTimes, type SignatureWatch } from "./agreements";
import type { Catalog, CatalogVault } from "./catalog";
import { firstBlockAtOrAfter, publicClient, readBlockTimes, readDeployed, readProgramLogs } from "./chain";
import {
  accrue,
  books,
  changesFromLogs,
  counted,
  earnsFrom,
  feeFraction,
  quarterAt,
  QUARTERS,
  startingPlan,
  type Accrual,
  type Change,
  type Quarter,
  type TimedChange,
  type VaultBook,
  type VaultNow,
} from "./compensation";

export interface ProgramVault {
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
  /** Every deployed vault: each takes part from its governor agreement's signature. */
  program: Map<string, ProgramVault>;
  vaults: VaultNow[];
  changes: (Change & { blockNumber: bigint })[];
  starting: Map<string, bigint>;
  earnsFrom: Map<string, number>;
  /** False when the live read of later signatures failed and only the snapshot counts. */
  signaturesLive: boolean;
}

const seconds = (utc: string) => Date.parse(utc) / 1000;
const ESTIMATES_KEY = "hcp.vault.estimates";

/** Estimates are read only after the visitor asks for them; the choice lasts for the browser tab. */
export function useEstimatesShown(): [boolean, () => void] {
  const [shown, setShown] = useState(() => {
    try {
      return sessionStorage.getItem(ESTIMATES_KEY) === "1";
    } catch {
      return false;
    }
  });
  const show = useCallback(() => {
    try {
      sessionStorage.setItem(ESTIMATES_KEY, "1");
    } catch {
      // Without storage the choice lasts until the page is left.
    }
    setShown(true);
  }, []);
  return [shown, show];
}

/** The estimate's inputs for every deployed vault; null until all of them have loaded or while `enabled` is false. */
export function useCompensation(catalog: Catalog, enabled: boolean): { data: Compensation | null; error: boolean } {
  const client = publicClient(catalog.chain_id);
  const deployed = useQuery({
    queryKey: ["vault-deployed", catalog.chain_id],
    queryFn: () => readDeployed(client, catalog),
    enabled,
    refetchInterval: 300_000,
  });
  const program = useMemo(() => {
    const live = new Set(deployed.data ?? []);
    return deployed.data ? catalog.vaults.filter((v) => live.has(v.vault)) : null;
  }, [catalog.vaults, deployed.data]);
  const addresses = useMemo(() => program?.map((v) => v.vault) ?? [], [program]);
  const logs = useQuery({
    queryKey: ["program-logs", catalog.chain_id, addresses.join()],
    queryFn: () => readProgramLogs(client, addresses, catalog.start_block),
    enabled: enabled && addresses.length > 0,
    refetchInterval: 60_000,
  });
  const watches = useMemo<SignatureWatch[]>(
    () =>
      (program ?? [])
        .filter((v) => !v.compensation?.accepted)
        .map((v) => ({
          vault: v.vault,
          validator: v.validator,
          ids: [...new Set([...(v.compensation?.watch_ids ?? []), ...(v.agreement ? [v.agreement.id.toLowerCase()] : [])])] as Hex[],
        }))
        .filter((w) => w.ids.length > 0),
    [program],
  );
  const signatures = useQuery({
    queryKey: ["signature-times", watches.map((w) => w.ids.join()).join()],
    queryFn: () => readSignatureTimes(watches),
    enabled: enabled && watches.length > 0,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: 1,
  });
  const waitingForSignatures = watches.length > 0 && signatures.isPending;

  const data = useMemo((): Compensation | null => {
    if (!enabled || !program || !logs.data || waitingForSignatures) return null;
    const changes = changesFromLogs(logs.data.logs, catalog.reserve);
    const state = books(changes);
    const late = signatures.data;
    const out = new Map<string, ProgramVault>();
    const starting = new Map<string, bigint>();
    const starts = new Map<string, number>();
    for (const entry of program) {
      const key = entry.vault.toLowerCase();
      const accepted = entry.compensation?.accepted;
      const lateTime = accepted ? undefined : late?.get(key);
      const firstSigned = accepted ? seconds(accepted.first_signed_utc) : (lateTime ?? null);
      const start = accepted ? seconds(accepted.earns_from_utc) : lateTime !== undefined ? earnsFrom(lateTime) : null;
      const book = state.get(key);
      const startingDeposit = BigInt(entry.compensation?.starting_deposit_atto ?? 0);
      const deposits = counted(book, startingDeposit);
      starting.set(key, startingDeposit);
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
      program: out,
      vaults: [...out].map(([vault, r]) => ({ vault, deposits: r.deposits, eligible: r.eligible })),
      changes,
      starting,
      earnsFrom: starts,
      signaturesLive: watches.length === 0 || signatures.data !== undefined,
    };
  }, [enabled, program, logs.data, waitingForSignatures, signatures.data, watches.length, catalog.reserve]);

  return { data, error: deployed.isError || logs.isError };
}

/**
 * This quarter so far for one eligible vault: every deployed vault's balance changes and this
 * vault's fee and governor changes, timed by their blocks. Null while the block times load.
 */
export function useQuarterSoFar(
  catalog: Catalog,
  comp: Compensation | null,
  entry: CatalogVault,
  account: string | undefined,
): { quarter: Quarter | null; soFar: Accrual | null; error: boolean } {
  const quarter = comp ? quarterAt(comp.asOf.time) : null;
  const eligible = comp?.program.get(entry.vault.toLowerCase())?.eligible ?? false;
  const { result, error } = useReplay(catalog, comp, entry, account, eligible ? quarter : null, comp?.asOf.time ?? 0);
  return { quarter, soFar: result, error };
}

/** The quarter before the current one, whole, for a vault that earned in it. */
export function useLastQuarter(
  catalog: Catalog,
  comp: Compensation | null,
  entry: CatalogVault,
  account: string | undefined,
): { quarter: Quarter | null; total: Accrual | null; error: boolean } {
  const quarter = comp ? (QUARTERS.filter((q) => q.end <= comp.asOf.time).at(-1) ?? null) : null;
  const start = comp?.earnsFrom.get(entry.vault.toLowerCase());
  const earned = !!quarter && start !== undefined && start < quarter.end;
  const { result, error } = useReplay(catalog, comp, entry, account, earned ? quarter : null, quarter?.end ?? 0);
  return { quarter: earned ? quarter : null, total: result, error };
}

/** One vault's accrual over `quarter` until `until`; null while disabled or while block times load. */
function useReplay(
  catalog: Catalog,
  comp: Compensation | null,
  entry: CatalogVault,
  account: string | undefined,
  quarter: Quarter | null,
  until: number,
): { result: Accrual | null; error: boolean } {
  const client = publicClient(catalog.chain_id);
  const key = entry.vault.toLowerCase();
  const eligible = quarter !== null;
  const first = useQuery({
    queryKey: ["quarter-first-block", catalog.chain_id, quarter?.start ?? 0],
    queryFn: () => firstBlockAtOrAfter(client, quarter!.start, BigInt(catalog.start_block), comp!.asOf.block),
    enabled: !!quarter && eligible,
    staleTime: Infinity,
  });
  const relevant = useMemo(
    () =>
      comp && eligible && first.data !== undefined
        ? comp.changes.filter((c) => (c.kind === "credit" || c.kind === "debit" || c.vault === key) && c.blockNumber >= first.data!)
        : null,
    [comp, eligible, first.data, key],
  );
  const blocks = useMemo(() => [...new Set((relevant ?? []).map((c) => c.blockNumber))], [relevant]);
  const times = useQuery({
    queryKey: ["block-times", catalog.chain_id, blocks.join(",")],
    queryFn: () => readBlockTimes(client, blocks),
    enabled: relevant !== null,
    staleTime: Infinity,
  });
  const result = useMemo(() => {
    if (!comp || !quarter || !eligible || first.data === undefined || !times.data) return null;
    const changes: TimedChange[] = comp.changes
      .filter((c) => c.kind === "credit" || c.kind === "debit" || c.vault === key)
      .map((c) => ({ ...c, time: c.blockNumber < first.data! ? quarter.start - 1 : times.data.get(c.blockNumber)! }));
    if (changes.some((c) => c.time === undefined)) return null;
    const end = Math.min(until, quarter.end);
    const plan = startingPlan(changes, comp.starting, {
      signed: new Set([...comp.earnsFrom].filter(([, start]) => start <= end).map(([v]) => v)),
      end: Math.min(until + 1, quarter.end),
    });
    return accrue({
      changes,
      starting: comp.starting,
      earnsFrom: comp.earnsFrom,
      vault: key,
      fallbackFee: Number(entry.commission_rate),
      initialGovernor: entry.governor,
      account: account?.toLowerCase(),
      quarter,
      until,
      plan,
    });
  }, [comp, quarter, eligible, first.data, times.data, key, entry.commission_rate, entry.governor, account, until]);
  return { result, error: first.isError || times.isError };
}
