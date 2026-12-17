import { describe, expect, it } from "vitest";
import type { Address, PublicClient } from "viem";
import { withFallbacks } from "../chains";
import { readVaultLogs } from "./chain";

const VAULT: Address = "0xb75b9f48cf1e66e89727364c4df1d90fd84f6ba8";

describe("withFallbacks", () => {
  it("puts configured endpoints first and keeps the public ones behind them", () => {
    expect(withFallbacks(["https://keyed.example/v2/k"], ["https://a.example", "https://b.example"])).toEqual([
      "https://keyed.example/v2/k",
      "https://a.example",
      "https://b.example",
    ]);
    expect(withFallbacks([], ["https://a.example"])).toEqual(["https://a.example"]);
    expect(withFallbacks(["https://a.example"], ["https://a.example", "https://b.example"])).toEqual(["https://a.example", "https://b.example"]);
  });
});

describe("readVaultLogs", () => {
  it("splits a long read until every range fits an endpoint that serves 1,501 blocks", async () => {
    const ranges: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => 26_646_000n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (toBlock - fromBlock > 1_500n) throw new Error("Block range too large: maximum 1500 blocks without an access key");
        ranges.push([fromBlock, toBlock]);
        return [];
      },
    } as unknown as PublicClient;
    const { logs, toBlock } = await readVaultLogs(client, VAULT, 26_172_162);
    expect(logs).toEqual([]);
    expect(toBlock).toBe(26_646_000n);
    const sorted = [...ranges].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    expect(sorted[0][0]).toBe(26_172_162n);
    expect(sorted.at(-1)![1]).toBe(26_646_000n);
    sorted.slice(1).forEach(([from], i) => expect(from).toBe(sorted[i][1] + 1n));
  });

  it("reads the whole range at once when the endpoint allows it", async () => {
    let calls = 0;
    const client = {
      getBlockNumber: async () => 26_646_000n,
      getLogs: async () => {
        calls += 1;
        return [];
      },
    } as unknown as PublicClient;
    await readVaultLogs(client, VAULT, 26_172_162);
    expect(calls).toBe(1);
  });
});
