/** Shown above the vault search, and on a vault whose governor agreement is not signed. */
export const COMPENSATION_NOTICE =
  "Only vaults whose governors have signed the governor agreement receive quarterly compensation under the migration plan. Delegators who staked with a validator that has not signed the governor agreement will not receive any compensation.";

export const SMOOTH_EPOS_NOTICE =
  "Under Smooth EPoS, each quarter's 343,000 USDT is shared among the vaults in the program by their deposits: larger vaults earn more in total, smaller ones more per ONE.";

export const SMOOTH_EPOS_ESTIMATE =
  "Estimates assume today's deposits and signers stay unchanged. Payments depend on time-weighted balances and on every other vault.";

export const SMOOTH_EPOS_BEFORE_FUNDING =
  "Before a vault was funded, each delegator's planned deposit counts only as far as the delegator kept it in signed vaults afterwards; moving to another signed vault within 7 days counts as keeping it.";

export const SMOOTH_EPOS_PAYOUT =
  "Each address is paid once a quarter: its total across all vaults, rounded down to the cent. Totals under 1 USDT are not paid.";

export function CompensationNotice() {
  return (
    <div className="banner warn">
      <p>{COMPENSATION_NOTICE}</p>
      {/* TODO(design link): link "Smooth EPoS" to the published design once it has a public URL. */}
      <p>
        {SMOOTH_EPOS_NOTICE} {SMOOTH_EPOS_ESTIMATE} {SMOOTH_EPOS_PAYOUT}
      </p>
    </div>
  );
}
