import { createPublicClient, fallback, http, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { base } from "viem/chains";
import type { CatalogVault } from "./catalog";

/** governors.country: each validator's governor agreement, a MetaLeX cyberSign agreement on Base. */
export const AGREEMENTS_SITE = "https://governors.country/";
export const AGREEMENT_REGISTRY = "0xa9E808B8eCBB60Bb19abF026B5b863215BC4c134";
const BASE_RPC_URLS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.gateway.tenderly.co"];

// The getter returns more fields; the signature count is the second word, which is what governors.country reads.
const registryAbi = parseAbi([
  "function agreements(bytes32) view returns (bytes32 templateId, uint256 numSignatures)",
  "function getSignatureTimestamp(bytes32 agreementId, address signer) view returns (uint256)",
  "function getParties(bytes32 agreementId) view returns (address[])",
]);

export function agreementUrl(id: Hex): string {
  return `https://app.metalex.tech/cybersign/8453/${id}`;
}

let client: PublicClient | null = null;

function baseClient(): PublicClient {
  client ??= createPublicClient({
    chain: base,
    transport: fallback(BASE_RPC_URLS.map((url) => http(url, { retryCount: 1, timeout: 15_000 }))),
  }) as PublicClient;
  return client;
}

/** Agreement id (lower case) to whether it is signed, read live from the registry. */
export async function readAgreements(ids: Hex[]): Promise<Map<string, boolean>> {
  const results = await baseClient().multicall({
    contracts: ids.map((id) => ({ address: AGREEMENT_REGISTRY, abi: registryAbi, functionName: "agreements", args: [id] }) as const),
    allowFailure: true,
    batchSize: 32_768,
  });
  const out = new Map<string, boolean>();
  results.forEach((r, i) => {
    if (r.status === "success") out.set(ids[i].toLowerCase(), r.result[1] > 0n);
  });
  return out;
}

export interface SignatureWatch {
  vault: string;
  validator: Address;
  ids: Hex[];
}

async function signatureTimes(pairs: { id: Hex; signer: Address }[]): Promise<number[]> {
  const results = await baseClient().multicall({
    contracts: pairs.map(
      ({ id, signer }) => ({ address: AGREEMENT_REGISTRY, abi: registryAbi, functionName: "getSignatureTimestamp", args: [id, signer] }) as const,
    ),
    allowFailure: false,
    batchSize: 32_768,
  });
  return results.map((t) => Number(t));
}

/**
 * Vault (lower case) to the earliest signature on any of its watched agreement ids, read live
 * from the registry: the validator's signature, else any party's when the agreement has
 * signatures but none by the validator. Vaults without a signature are absent.
 */
export async function readSignatureTimes(watches: SignatureWatch[]): Promise<Map<string, number>> {
  const pairs = watches.flatMap((w) => w.ids.map((id) => ({ vault: w.vault.toLowerCase(), id, signer: w.validator })));
  const out = new Map<string, number>();
  if (pairs.length === 0) return out;
  const note = (vault: string, time: number) => {
    if (time > 0 && (!out.has(vault) || time < out.get(vault)!)) out.set(vault, time);
  };
  const [times, counts] = await Promise.all([signatureTimes(pairs), readAgreements(pairs.map((p) => p.id))]);
  pairs.forEach((p, i) => note(p.vault, times[i]));
  const others = pairs.filter((p, i) => times[i] === 0 && counts.get(p.id.toLowerCase()));
  if (others.length > 0) {
    const parties = await baseClient().multicall({
      contracts: others.map(({ id }) => ({ address: AGREEMENT_REGISTRY, abi: registryAbi, functionName: "getParties", args: [id] }) as const),
      allowFailure: false,
      batchSize: 32_768,
    });
    const byParty = others.flatMap((p, i) => parties[i].map((signer) => ({ ...p, signer })));
    const partyTimes = await signatureTimes(byParty);
    byParty.forEach((p, i) => note(p.vault, partyTimes[i]));
  }
  return out;
}

/** Live statuses once read, and the date of the catalog's snapshot shown until then (or if the read fails). */
export interface AgreementInfo {
  live: Map<string, boolean> | undefined;
  asOf: string | null;
}

export interface AgreementStatus {
  /** `none`: governors.country has no agreement for this validator. */
  state: "signed" | "unsigned" | "none";
  url: string | null;
  /** False while the live read is pending or failed and the catalog's snapshot is shown. */
  live: boolean;
  /** Signed through an earlier version of the agreement, which the compensation audit accepted. */
  earlier?: true;
}

/** The live status when known, else the catalog's snapshot; an accepted earlier version counts as signed. */
export function agreementStatus(vault: CatalogVault, live: Map<string, boolean> | undefined): AgreementStatus {
  const accepted = vault.compensation?.accepted;
  const known = vault.agreement ? live?.get(vault.agreement.id.toLowerCase()) : undefined;
  const signed = vault.agreement ? (known ?? vault.agreement.signed) : false;
  if (!signed && accepted) {
    return { state: "signed", url: agreementUrl(accepted.ids[accepted.ids.length - 1]), live: false, earlier: true };
  }
  if (!vault.agreement) return { state: "none", url: null, live: true };
  return { state: signed ? "signed" : "unsigned", url: agreementUrl(vault.agreement.id), live: known !== undefined };
}
