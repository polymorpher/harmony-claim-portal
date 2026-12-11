import { useState, type ReactNode } from "react";
import { getAddress } from "viem";
import { formatDate, formatUtc, shortAddress } from "../format";
import type { Totals } from "./activity";
import { formatRounded } from "./breakdown";
import type { Catalog, CatalogVault } from "./catalog";
import {
  estimate,
  formatShare,
  formatUsdt,
  formatWeight,
  projectQuarter,
  REFERENCE_ONE,
  SIGNING_GRACE_END,
  whatIf,
  type VaultEstimate,
} from "./compensation";
import { SMOOTH_EPOS_BEFORE_FUNDING, SMOOTH_EPOS_ESTIMATE, SMOOTH_EPOS_PAYOUT } from "./CompensationNotice";
import { effectiveFee, parseOne } from "./format";
import { useCompensation, useEstimatesShown, useLastQuarter, useQuarterSoFar, type Compensation, type ProgramVault } from "./useCompensation";

const dateOf = (t: number) => formatDate(new Date(t * 1000).toISOString());
const usdt = (n: number) => `${formatUsdt(n)} USDT`;
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function Eligibility({ entry, r }: { entry: CatalogVault; r: ProgramVault }) {
  if (!r.eligible || r.earnsFrom === null || r.firstSigned === null) {
    return (
      <p>
        <strong>Not earning:</strong>{" "}
        {entry.agreement
          ? "the governor agreement is not signed. Once it is, the vault earns from the time of the signature."
          : "governors.country lists no governor agreement for this validator yet. Once one is signed, the vault earns from the time of the signature."}
      </p>
    );
  }
  const accepted = entry.compensation?.accepted;
  const current = entry.agreement?.id.toLowerCase();
  const earlier = !!accepted && !!current && !accepted.ids.some((id) => id.toLowerCase() === current);
  const signed = `the governor agreement${earlier ? " (an earlier version, which counts)" : ""} was signed on ${dateOf(r.firstSigned)}`;
  return (
    <p>
      <strong>Earning since {dateOf(r.earnsFrom)}.</strong>{" "}
      {r.firstSigned < SIGNING_GRACE_END
        ? `The program started on that day and ${signed}; signatures through 1 October 2026 earn from the start.`
        : `That is when ${signed}${r.late ? " (read live from Base)" : ""}.`}
    </p>
  );
}

function Cell({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div>
      <span className="label">{label}</span>
      <span className="big">{value}</span>
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

/** The account's part: its deposits' share, plus the fee when it governs the vault. */
function yoursOf(e: VaultEstimate, isGovernor: boolean): number {
  return (e.yours ?? 0) + (isGovernor ? e.governor : 0);
}

type QuarterRow = { vault: number; governors: Map<string, number>; delegators: number; account: number };

/** Rows of a quarter's amounts; the last row's fees split by governor when the role changed. */
function QuarterTable({ rows, account, governor }: { rows: [string, QuarterRow][]; account: string | undefined; governor: string }) {
  const fees = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const mine = (row: QuarterRow) => row.account + (account ? (row.governors.get(account.toLowerCase()) ?? 0) : 0);
  const governors = [...rows[rows.length - 1][1].governors].filter(([, v]) => v > 0);
  return (
    <>
      <table className="compensation">
        <thead>
          <tr>
            <th />
            <th className="num">Vault</th>
            <th className="num">Governor's fee</th>
            <th className="num">Delegators</th>
            {account && <th className="num">You</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, row]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="num">{formatUsdt(row.vault)}</td>
              <td className="num">{formatUsdt(fees(row.governors))}</td>
              <td className="num">{formatUsdt(row.delegators)}</td>
              {account && <td className="num">{formatUsdt(mine(row))}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      {governors.length > 1 && (
        <p className="small">
          The governor role changed this quarter, so each governor receives the fee for the time it governed:{" "}
          {governors.map(([g, v], i) => (
            <span key={g}>
              {i > 0 && "; "}
              <code>{shortAddress(getAddress(g))}</code>
              {same(g, governor) && " (now)"} {usdt(v)}
            </span>
          ))}
          .
        </p>
      )}
    </>
  );
}

function WhatIf({ comp, vaultKey, r, held, isGovernor }: { comp: Compensation; vaultKey: string; r: ProgramVault; held: bigint | undefined; isGovernor: boolean }) {
  const [mode, setMode] = useState<"deposit" | "withdraw">("deposit");
  const [text, setText] = useState("");
  const amount = parseOne(text);
  const result = amount === null ? null : whatIf(comp.vaults, vaultKey, r.fee, mode === "deposit" ? amount : -amount, held);
  const now = estimate(comp.vaults, vaultKey, r.fee, held);
  const capped = result !== null && amount !== null && mode === "withdraw" && result.deposits !== r.deposits - amount;
  const rows: [string, (e: VaultEstimate) => string][] = [
    ["Counted deposits (ONE)", (e) => formatRounded(e.deposits)],
    ["Share of all eligible weight", (e) => formatShare(e.share)],
    ["Vault, per quarter", (e) => usdt(e.perQuarter)],
    ["Delegators, per 1M ONE", (e) => (e.perMillion === null ? "-" : usdt(e.perMillion))],
  ];
  if (held !== undefined) rows.push(["You, per quarter", (e) => usdt(yoursOf(e, isGovernor))]);
  return (
    <form className="action block" onSubmit={(e) => e.preventDefault()}>
      <h3>What if</h3>
      <div className="row">
        <select aria-label="Deposit or withdraw" value={mode} onChange={(e) => setMode(e.target.value as "deposit" | "withdraw")}>
          <option value="deposit">Deposit</option>
          <option value="withdraw">Withdraw</option>
        </select>
        <input aria-label="Amount (ONE)" inputMode="decimal" autoComplete="off" placeholder="Amount (ONE)" value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      {result && (
        <table className="compensation">
          <thead>
            <tr>
              <th />
              <th className="num">Now</th>
              <th className="num">After</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, show]) => (
              <tr key={label}>
                <td>{label}</td>
                <td className="num">{show(now)}</td>
                <td className="num">{show(result)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="small">
        Every other vault stays as it is now.{" "}
        {held !== undefined ? "The change applies to your balance in this vault." : "Connect a wallet to include your own balance."}
        {capped && " The withdrawal is capped at what can be withdrawn."}
      </p>
    </form>
  );
}

function Body({
  catalog,
  entry,
  comp,
  account,
  pending,
}: {
  catalog: Catalog;
  entry: CatalogVault;
  comp: Compensation;
  account: string | undefined;
  pending: Totals;
}) {
  const key = entry.vault.toLowerCase();
  const r = comp.program.get(key)!;
  const held = account ? (r.book?.owners.get(account.toLowerCase()) ?? 0n) : undefined;
  const now = estimate(comp.vaults, key, r.fee, held);
  const governor = r.book?.governor ?? entry.governor.toLowerCase();
  const isGovernor = same(governor, account);
  const fee = effectiveFee(r.book?.feeBps ?? 0, entry.commission_rate);
  const { quarter, soFar, error } = useQuarterSoFar(catalog, comp, entry, account);
  const total = soFar && quarter ? projectQuarter(soFar, now, quarter, governor) : null;
  const last = useLastQuarter(catalog, comp, entry, account);
  const notCounted = pending.atto - r.waiting;
  const signaturesAsOf = catalog.compensation ? formatDate(catalog.compensation.signatures_as_of.time_utc) : null;

  return (
    <>
      <Eligibility entry={entry} r={r} />
      {r.eligible && (
        <div className="summary">
          <Cell
            label="Counted deposits"
            value={`${formatRounded(r.deposits)} ONE`}
            hint={r.waiting > 0n ? `Includes ${formatRounded(r.waiting)} ONE of the starting deposit not credited yet.` : "Credited in the vault."}
          />
          <Cell label="Weight" value={formatWeight(now.weight)} hint={`S ÷ √(S + ${REFERENCE_ONE.toLocaleString("en-US")}), S in ONE`} />
          <Cell label="Share of all eligible weight" value={formatShare(now.share)} />
          <Cell label="Vault, per quarter at current deposits" value={usdt(now.perQuarter)} />
          <Cell label={`Governor's fee (${fee.percent}%)`} value={usdt(now.governor)} hint={<>To <code>{shortAddress(getAddress(governor))}</code>, the current governor.</>} />
          <Cell label="Delegators, after the fee" value={usdt(now.delegators)} />
          <Cell label="Delegators, per 1M ONE" value={now.perMillion === null ? "-" : usdt(now.perMillion)} />
          {held !== undefined && (held > 0n || isGovernor) && (
            <Cell
              label="Your estimate, per quarter"
              value={usdt(yoursOf(now, isGovernor))}
              hint={
                isGovernor
                  ? `${usdt(now.governor)} as governor plus ${usdt(now.yours ?? 0)} for your deposits.`
                  : `For your ${formatRounded(held)} ONE in this vault.`
              }
            />
          )}
        </div>
      )}
      {last.quarter && (
        <div className="block">
          <h3>
            Quarter {last.quarter.number}: {dateOf(last.quarter.start)} to {dateOf(last.quarter.end)} (ended)
          </h3>
          {last.total ? (
            <QuarterTable rows={[["Whole quarter", last.total]]} account={account} governor={governor} />
          ) : last.error ? (
            <p className="error">Could not read the event times. Try again in a moment.</p>
          ) : (
            <p className="muted">Reading the times of the quarter's deposits and withdrawals…</p>
          )}
        </div>
      )}
      {quarter && r.eligible && (
        <div className="block">
          <h3>
            Quarter {quarter.number}: {dateOf(quarter.start)} to {dateOf(quarter.end)}
          </h3>
          {soFar && total ? (
            <QuarterTable
              rows={[
                [`So far, to ${formatUtc(new Date(comp.asOf.time * 1000).toISOString())}`, soFar],
                ["Projected for the quarter", total],
              ]}
              account={account}
              governor={governor}
            />
          ) : error ? (
            <p className="error">Could not read the event times. Try again in a moment.</p>
          ) : (
            <p className="muted">Reading the times of this quarter's deposits and withdrawals…</p>
          )}
          <p className="small">The projection adds the rest of the quarter at the current rate.</p>
        </div>
      )}
      {r.eligible && <WhatIf comp={comp} vaultKey={key} r={r} held={held} isGovernor={isGovernor} />}
      <ul className="small compensation-notes">
        <li>{SMOOTH_EPOS_ESTIMATE}</li>
        <li>{SMOOTH_EPOS_PAYOUT}</li>
        <li>{SMOOTH_EPOS_BEFORE_FUNDING}</li>
        <li>
          As of Ethereum block {comp.asOf.block.toLocaleString()}, {formatUtc(new Date(comp.asOf.time * 1000).toISOString())}.
        </li>
        {notCounted > 0n && (
          <li>
            {pending.count > 0 && r.waiting === 0n
              ? `${pending.count.toLocaleString()} confirmed ${pending.count === 1 ? "delegator" : "delegators"} with `
              : "Confirmed wallets with "}
            {formatRounded(notCounted)} ONE wait for funding. They are not counted until the vault is funded.
          </li>
        )}
        {r.waiting > 0n && <li>The starting deposit counts until the reserve credits it; funding replaces it, so it never counts twice.</li>}
        <li>
          A signature on the vault's governors.country agreement counts, including earlier versions of it.
          {signaturesAsOf && ` Signatures after ${signaturesAsOf} are read live from Base.`}
          {!comp.signaturesLive && " That read failed, so only earlier signatures count for now."} A change of governor does not
          affect eligibility; it changes only who receives the fee. A fee change counts from the time it is made, not before.
        </li>
      </ul>
    </>
  );
}

export function CompensationCard({
  catalog,
  entry,
  account,
  pending,
}: {
  catalog: Catalog;
  entry: CatalogVault;
  account: string | undefined;
  pending: Totals;
}) {
  const [shown, show] = useEstimatesShown();
  const comp = useCompensation(catalog, shown);
  return (
    <section className="card">
      <h2>Smooth EPoS compensation (estimate)</h2>
      {!shown ? (
        <>
          <p className="small">
            The estimate reads every vault's deposits on Ethereum and the governor agreements on Base, which takes a few
            seconds.
          </p>
          <p>
            <button type="button" onClick={show}>
              Estimate compensation
            </button>
          </p>
        </>
      ) : comp.data ? (
        comp.data.program.has(entry.vault.toLowerCase()) ? (
          <Body catalog={catalog} entry={entry} comp={comp.data} account={account} pending={pending} />
        ) : (
          <p>No vault is deployed for this validator, so it has nothing to earn on.</p>
        )
      ) : comp.error ? (
        <p className="error">Could not read the vaults from Ethereum. Try again in a moment.</p>
      ) : (
        <p className="muted">Reading every vault; the estimate needs all of them…</p>
      )}
    </section>
  );
}
