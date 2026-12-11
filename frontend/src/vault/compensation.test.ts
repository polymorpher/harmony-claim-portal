import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import {
  accrue,
  books,
  changesFromLogs,
  counted,
  depositorPart,
  earnsFrom,
  estimate,
  feeFraction,
  formatShare,
  formatUsdt,
  PROGRAM_START,
  projectQuarter,
  QUARTER_USDT,
  QUARTERS,
  quarterAt,
  split,
  startingPlan,
  weight,
  whatIf,
  type AccrualInput,
  type AddressedLog,
  type TimedChange,
  type VaultNow,
} from "./compensation";

// Synthetic vaults and holders only.
const ONE = 10n ** 18n;
const M = 1_000_000n * ONE;
const Q1 = QUARTERS[0];
const L = Q1.end - Q1.start;
const vault = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const holder = (n: number) => `0x${(0xa000 + n).toString(16).padStart(40, "0")}`;
const RESERVE = "0x00000000000000000000000000000000000000ee";
const GOV_A = "0x00000000000000000000000000000000000000aa";
const GOV_B = "0x00000000000000000000000000000000000000bb";
const utc = (text: string) => Date.parse(text) / 1000;

const credit = (v: string, owner: string, amount: bigint, time: number, fromReserve = true): TimedChange => ({
  vault: v,
  kind: "credit",
  owner,
  amount,
  fromReserve,
  time,
});
const debit = (v: string, owner: string, amount: bigint, time: number): TimedChange => ({ vault: v, kind: "debit", owner, amount, time });

/** `count` vaults with `each` credited before the quarter, all eligible from the program start. */
function roster(count: number, each = M) {
  const vaults = Array.from({ length: count }, (_, i) => vault(i + 1));
  return {
    vaults,
    changes: vaults.map((v, i) => credit(v, holder(i + 1), each, Q1.start - 100)),
    starting: new Map(vaults.map((v) => [v, each])),
    earnsFrom: new Map(vaults.map((v) => [v, PROGRAM_START])),
  };
}

function run(over: Partial<AccrualInput> & Pick<AccrualInput, "changes" | "starting" | "earnsFrom" | "vault">) {
  return accrue({ fallbackFee: 0.1, initialGovernor: GOV_A, quarter: Q1, until: Q1.end, ...over });
}

describe("Smooth EPoS weight", () => {
  it("gives 100M ONE 6.3246 times the weight of 10M ONE", () => {
    expect(weight(100_000_000) / weight(10_000_000)).toBeCloseTo(6.3246, 4);
    expect(weight(0)).toBe(0);
  });

  it("keeps at most 20% of the weight when 10% of a starting deposit up to 250M ONE stays", () => {
    const kept = (a: number) => weight(0.1 * a) / weight(a);
    expect(kept(250_000_000)).toBeCloseTo(0.2, 12);
    for (const a of [10_000, 1_000_000, 42_000_000, 120_000_000, 249_000_000]) expect(kept(a)).toBeLessThan(0.2);
    expect(kept(300_000_000)).toBeGreaterThan(0.2);
  });
});

describe("quarters and earning start", () => {
  it("uses half-open quarters at 14:00 UTC", () => {
    expect(QUARTERS.map((q) => (q.end - q.start) / 86_400)).toEqual([91, 90, 92, 92]);
    expect(Q1.start).toBe(utc("2026-09-10T14:00:00Z"));
    expect(quarterAt(Q1.start)?.number).toBe(1);
    expect(quarterAt(Q1.end - 1)?.number).toBe(1);
    expect(quarterAt(Q1.end)?.number).toBe(2);
    expect(quarterAt(Q1.start - 1)).toBeNull();
    expect(quarterAt(QUARTERS[3].end)).toBeNull();
  });

  it("earns from the program start for a signature through 2026-10-01 UTC", () => {
    expect(earnsFrom(utc("2026-10-01T23:59:59Z"))).toBe(PROGRAM_START);
    expect(earnsFrom(utc("2026-08-01T00:00:00Z"))).toBe(PROGRAM_START);
    expect(earnsFrom(utc("2026-10-02T00:00:00Z"))).toBe(utc("2026-10-02T00:00:00Z"));
  });

  it("pays a late signer only from its own signature", () => {
    const r = roster(2);
    const late = earnsFrom(utc("2026-10-02T00:00:00Z"));
    const earns = new Map([[r.vaults[0], PROGRAM_START], [r.vaults[1], late]]);
    const early = run({ ...r, earnsFrom: earns, vault: r.vaults[0] });
    const second = run({ ...r, earnsFrom: earns, vault: r.vaults[1] });
    expect(second.vault).toBeCloseTo((QUARTER_USDT * (Q1.end - late)) / L / 2, 6);
    expect(early.vault + second.vault).toBeCloseTo(QUARTER_USDT, 6);
  });
});

describe("fee split", () => {
  it("splits 10,000 USDT at a 5% fee", () => {
    expect(split(10_000, 0.05)).toEqual({ governor: 500, delegators: 9_500 });
    expect(depositorPart(10_000, 0.05, 10n * ONE, 100n * ONE)).toBeCloseTo(950, 9);
  });

  it("reads a zero fee as the Harmony commission", () => {
    expect(feeFraction(0, "0.07")).toBe(0.07);
    expect(feeFraction(500, "0.07")).toBe(0.05);
  });

  it("pays the governor its fee and its own deposits' part", () => {
    const vaults: VaultNow[] = [{ vault: vault(1), deposits: 100n * M, eligible: true }];
    const own = estimate(vaults, vault(1), 0.05, 10n * M);
    expect(own.perQuarter).toBe(QUARTER_USDT);
    expect(own.governor + (own.yours ?? 0)).toBeCloseTo(QUARTER_USDT * (0.05 + 0.95 * 0.1), 6);
  });
});

describe("quarter replay", () => {
  it("earns 10,290 USDT for a 2% share for half a quarter and 4% for the other half", () => {
    const r = roster(50);
    const mid = Q1.start + L / 2;
    const changes = [...r.changes, ...r.vaults.slice(25).map((v, i) => debit(v, holder(26 + i), M, mid))];
    expect(run({ ...r, changes, vault: r.vaults[0] }).vault).toBeCloseTo(10_290, 6);
  });

  it("applies changes with the same timestamp together, in any order", () => {
    const r = roster(3);
    const t = Q1.start + 1_000_000;
    const moves = [debit(r.vaults[0], holder(1), M / 2n, t), credit(r.vaults[1], holder(2), M / 2n, t, false)];
    const a = run({ ...r, changes: [...r.changes, ...moves], vault: r.vaults[2] });
    const b = run({ ...r, changes: [...r.changes, ...moves.reverse()], vault: r.vaults[2] });
    const after = weight(1e6) / (weight(5e5) + weight(1.5e6) + weight(1e6));
    expect(a.vault).toBeCloseTo((QUARTER_USDT * ((t - Q1.start) / 3 + (Q1.end - t) * after)) / L, 6);
    expect(b.vault).toBeCloseTo(a.vault, 9);

    const fees: TimedChange[] = [
      { vault: r.vaults[2], kind: "fee", feeBps: 500, time: t },
      { vault: r.vaults[2], kind: "fee", feeBps: 800, time: t },
    ];
    const c = run({ ...r, changes: [...r.changes, ...fees], vault: r.vaults[2] });
    expect(c.governors.get(GOV_A)).toBeCloseTo((QUARTER_USDT / 3) * ((0.1 * (t - Q1.start) + 0.08 * (Q1.end - t)) / L), 6);
  });

  it("stops at the quarter end and ignores later changes", () => {
    const r = roster(4);
    const later = [debit(r.vaults[1], holder(2), M, Q1.end), debit(r.vaults[2], holder(3), M, Q1.end + 10)];
    const got = run({ ...r, changes: [...r.changes, ...later], vault: r.vaults[0], until: Q1.end + 1_000_000 });
    expect(got.to).toBe(Q1.end);
    expect(got.vault).toBeCloseTo(QUARTER_USDT / 4, 6);
    const half = run({ ...r, vault: r.vaults[0], until: Q1.start + L / 2 });
    expect(half.vault).toBeCloseTo(QUARTER_USDT / 8, 6);
  });

  it("reserves the budget while total weight is zero", () => {
    const v = vault(1);
    const mid = Q1.start + L / 2;
    const got = run({
      changes: [credit(v, holder(1), M, mid)],
      starting: new Map([[v, 0n]]),
      earnsFrom: new Map([[v, PROGRAM_START]]),
      vault: v,
    });
    expect(got.reserved).toBeCloseTo(QUARTER_USDT / 2, 6);
    expect(got.vault).toBeCloseTo(QUARTER_USDT / 2, 6);
  });

  it("uses the Harmony commission until a fee is set, and the initial governor before deployment", () => {
    const r = roster(1);
    const mid = Q1.start + L / 2;
    const changes: TimedChange[] = [
      { vault: r.vaults[0], kind: "governor", governor: GOV_A, time: Q1.start + 10 },
      ...r.changes.map((c) => ({ ...c, time: Q1.start + 10 })),
      { vault: r.vaults[0], kind: "fee", feeBps: 500, time: mid },
    ];
    const got = run({ ...r, changes, vault: r.vaults[0], initialGovernor: GOV_B });
    expect(got.governors.get(GOV_B)).toBeCloseTo((QUARTER_USDT * 0.1 * 10) / L, 6);
    expect(got.governors.get(GOV_A)).toBeCloseTo(QUARTER_USDT * (0.1 * (L / 2 - 10) + 0.05 * (L / 2)) / L, 6);
    expect(got.vault).toBeCloseTo(QUARTER_USDT, 6);
  });

  it("splits fees across a governor transfer within the quarter", () => {
    const r = roster(2);
    const mid = Q1.start + L / 2;
    const changes: TimedChange[] = [
      { vault: r.vaults[0], kind: "governor", governor: GOV_A, time: Q1.start - 200 },
      ...r.changes,
      { vault: r.vaults[0], kind: "governor", governor: GOV_B, time: mid },
    ];
    const got = run({ ...r, changes, vault: r.vaults[0], account: holder(1) });
    expect(got.governors.get(GOV_A)).toBeCloseTo((QUARTER_USDT / 2) * 0.1 * 0.5, 6);
    expect(got.governors.get(GOV_B)).toBeCloseTo((QUARTER_USDT / 2) * 0.1 * 0.5, 6);
    expect(got.delegators).toBeCloseTo((QUARTER_USDT / 2) * 0.9, 6);
    expect(got.account).toBeCloseTo(got.delegators, 6);
  });

  it("counts a starting deposit until the reserve credits it, once", () => {
    const v = vault(1);
    const book = (changes: TimedChange[]) => books(changes).get(v);
    expect(counted(undefined, 10n * M)).toBe(10n * M);
    expect(counted(book([credit(v, holder(1), 4n * M, 1)]), 10n * M)).toBe(10n * M);
    const funded = [credit(v, holder(1), 4n * M, 1), credit(v, holder(2), 6n * M, 2)];
    expect(counted(book([...funded, debit(v, holder(2), 5n * M, 3)]), 10n * M)).toBe(5n * M);
    expect(counted(book([...funded, credit(v, holder(3), 2n * M, 4), credit(v, holder(4), M, 5, false)]), 10n * M)).toBe(13n * M);

    const r = roster(2, 10n * M);
    const unfunded = [r.changes[0], credit(r.vaults[1], holder(2), 10n * M, Q1.start + L / 2)];
    expect(run({ ...r, changes: unfunded, vault: r.vaults[1] }).vault).toBeCloseTo(QUARTER_USDT / 2, 6);
    const noStart = new Map([...r.starting].map(([v, s], i) => [v, i === 1 ? 0n : s]));
    expect(run({ ...r, starting: noStart, changes: unfunded, vault: r.vaults[1] }).vault).toBeCloseTo(QUARTER_USDT / 4, 6);
  });

  it("counts an account's funding of the starting deposit from the program start", () => {
    const r = roster(2, 10n * M);
    const mid = Q1.start + L / 2;
    const funded = [
      r.changes[0],
      credit(r.vaults[1], holder(2), 4n * M, mid),
      credit(r.vaults[1], holder(3), 6n * M, mid),
      credit(r.vaults[1], holder(2), 5n * M, mid + 10),
    ];
    const got = (account: string) => run({ ...r, changes: funded, vault: r.vaults[1], account });
    const total = got(holder(2));
    expect(total.vault).toBeCloseTo(
      (QUARTER_USDT * (L / 2 + 10)) / L / 2 + (QUARTER_USDT * (Q1.end - mid - 10) * weight(15e6)) / L / (weight(10e6) + weight(15e6)),
      6,
    );
    const late = (QUARTER_USDT * (Q1.end - mid - 10) * weight(15e6)) / L / (weight(10e6) + weight(15e6));
    expect(total.account).toBeCloseTo(0.9 * ((total.vault - late) * 0.4 + late * (9 / 15)), 6);
    expect(got(holder(2)).account + got(holder(3)).account).toBeCloseTo(total.delegators, 6);
  });

  describe("starting deposits that left after funding", () => {
    const DAY = 86_400;
    const F = Q1.start + 41 * DAY;
    const [A, B, C] = [vault(1), vault(2), vault(3)];
    const funded = credit(A, holder(1), 10n * M, F);
    const plan = (extra: TimedChange[], signed = [A, B]) =>
      startingPlan([funded, ...extra], new Map([[A, 10n * M]]), { signed: new Set(signed), end: Q1.end });
    const counted = (extra: TimedChange[], signed?: string[]) => plan(extra, signed).planned.get(A)!.get(holder(1))!.counted;
    const out = (owner: string, amount: bigint, time: number, v = A, receiver?: string): TimedChange =>
      ({ vault: v, kind: "debit", owner, amount, time, receiver }) as TimedChange;

    it("counts a deposit that stayed in full, and only what stayed of one that left", () => {
      expect(counted([])).toBe(10n * M);
      expect(counted([out(holder(1), 10n * M, F + DAY)])).toBe(0n);
      expect(counted([out(holder(1), 4n * M, F + DAY)])).toBe(6n * M);
      expect(counted([credit(A, holder(1), 5n * M, F + 3 * DAY, false)])).toBe(10n * M);
    });

    it("counts a move to another signed vault within 7 days as staying", () => {
      const move = [out(holder(1), 10n * M, F + DAY), credit(B, holder(1), 10n * M, F + 2 * DAY, false)];
      expect(counted(move)).toBe(10n * M);
      expect(counted(move, [A])).toBe(0n);
      expect(counted([move[0], credit(B, holder(1), 10n * M, F + 9 * DAY, false)])).toBe(0n);
      const linked = [out(holder(1), 10n * M, F + DAY, A, holder(9)), credit(B, holder(9), 10n * M, F + DAY + 60, false)];
      expect(counted(linked)).toBe(10n * M);
      expect(counted([...linked, out(holder(8), 1n, F + DAY, C, holder(9))])).toBe(0n);
    });

    it("gives the weeks before funding to the vaults whose deposits stayed", () => {
      const both = { starting: new Map([[A, 10n * M], [B, 10n * M]]), earnsFrom: new Map([[A, PROGRAM_START], [B, PROGRAM_START]]) };
      const changes = [funded, credit(B, holder(2), 10n * M, F), out(holder(2), 10n * M, F + 60, B)];
      const withPlan = startingPlan(changes, both.starting, { signed: new Set([A, B]), end: Q1.end });
      const kept = run({ ...both, changes, vault: A, account: holder(1), plan: withPlan });
      expect(kept.vault).toBeCloseTo(QUARTER_USDT * (1 - 30 / L), 6);
      expect(kept.account).toBeCloseTo(kept.delegators, 6);
      expect(run({ ...both, changes, vault: B, plan: withPlan }).vault).toBeCloseTo((QUARTER_USDT * 30) / L, 6);
      const full = run({ ...both, changes, vault: A });
      expect(full.vault).toBeCloseTo(QUARTER_USDT * ((F - Q1.start) / L / 2 + 30 / L + (Q1.end - F - 60) / L), 6);
    });
  });

  it("ignores vaults outside the program and vaults without a signature", () => {
    const r = roster(2);
    const outside = credit(vault(99), holder(99), 1_000n * M, Q1.start);
    const got = run({ ...r, changes: [...r.changes, outside], earnsFrom: new Map([[r.vaults[0], PROGRAM_START]]), vault: r.vaults[0] });
    expect(got.vault).toBeCloseTo(QUARTER_USDT, 6);
  });

  it("projects the rest of the quarter at the current rate", () => {
    const r = roster(2);
    const soFar = run({ ...r, vault: r.vaults[0], until: Q1.start + L / 4 });
    const now = estimate(r.vaults.map((v) => ({ vault: v, deposits: M, eligible: true })), r.vaults[0], 0.1, M);
    const total = projectQuarter(soFar, now, Q1, GOV_B);
    expect(total.vault).toBeCloseTo(QUARTER_USDT / 2, 6);
    expect(total.governors.get(GOV_A)).toBeCloseTo((QUARTER_USDT / 2) * 0.1 * 0.25, 6);
    expect(total.governors.get(GOV_B)).toBeCloseTo((QUARTER_USDT / 2) * 0.1 * 0.75, 6);
  });
});

describe("what-if", () => {
  const vaults: VaultNow[] = [
    { vault: vault(1), deposits: 10n * M, eligible: true },
    { vault: vault(2), deposits: 40n * M, eligible: true },
    { vault: vault(3), deposits: 5n * M, eligible: false },
  ];

  it("recomputes this vault's weight and share with every other vault unchanged", () => {
    const got = whatIf(vaults, vault(1), 0.05, 5n * M, 2n * M);
    const w = weight(15e6);
    expect(got.weight).toBeCloseTo(w, 9);
    expect(got.share).toBeCloseTo(w / (w + weight(40e6)), 12);
    expect(got.perQuarter).toBeCloseTo(QUARTER_USDT * got.share, 6);
    expect(got.held).toBe(7n * M);
    expect(got.yours).toBeCloseTo(got.delegators * (7 / 15), 6);
    const after = vaults.map((v) => (v.vault === vault(1) ? { ...v, deposits: 15n * M } : v));
    expect(estimate(after, vault(2), 0.05).share).toBeCloseTo(1 - got.share, 12);
    expect(whatIf(vaults, vault(2), 0.05, 0n)).toEqual(estimate(vaults, vault(2), 0.05));
  });

  it("caps a withdrawal at the account's balance, or at the vault's deposits", () => {
    expect(whatIf(vaults, vault(1), 0.05, -5n * M, 2n * M).deposits).toBe(8n * M);
    const emptied = whatIf(vaults, vault(1), 0.05, -50n * M);
    expect(emptied.deposits).toBe(0n);
    expect(emptied.share).toBe(0);
    expect(emptied.perMillion).toBeNull();
    expect(whatIf(vaults, vault(3), 0.05, M).share).toBe(0);
  });

  it("reports delegators' USDT per 1M ONE after the fee", () => {
    const got = estimate(vaults, vault(1), 0.05);
    expect(got.perMillion).toBeCloseTo((got.perQuarter * 0.95) / 10, 9);
  });
});

describe("events and display", () => {
  it("reads deposits, withdrawals, fees and governors from vault logs in chain order", () => {
    const v = vault(7);
    const log = (eventName: string, args: Record<string, unknown>, block: number, logIndex: number) =>
      ({ address: v.toUpperCase().replace("0X", "0x"), eventName, args, blockNumber: BigInt(block), logIndex, transactionHash: "0x01" as Hex }) as AddressedLog;
    const changes = changesFromLogs(
      [
        log("Withdraw", { caller: holder(1), delegator: holder(2), assets: 3n }, 20, 0),
        log("Deposit", { caller: RESERVE, delegator: holder(1), assets: 10n }, 10, 5),
        log("FeeUpdated", { previousFeeBps: 0, newFeeBps: 250 }, 20, 1),
        log("GovernorTransferred", { previous: GOV_A, next: GOV_B }, 10, 1),
      ],
      RESERVE.toUpperCase().replace("0X", "0x"),
    );
    expect(changes.map((c) => c.kind)).toEqual(["governor", "credit", "debit", "fee"]);
    const book = books(changes).get(v)!;
    expect(book).toMatchObject({ credited: 7n, fromReserve: 10n, feeBps: 250, governor: GOV_B });
    expect(book.owners.get(holder(1))).toBe(7n);
  });

  it("rounds to whole USDT from 1,000 up and to cents below", () => {
    expect(formatUsdt(10_290.4)).toBe("≈ 10,290");
    expect(formatUsdt(950)).toBe("≈ 950.00");
    expect(formatUsdt(0.126)).toBe("≈ 0.13");
    expect(formatShare(0.023456)).toBe("2.35%");
  });
});
