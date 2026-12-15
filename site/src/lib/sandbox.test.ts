import { describe, expect, it } from "vitest";
import { describeAnswer, distributeAmount, parseSplits, readAnswer, splitReceivers } from "./sandbox";

describe("readAnswer", () => {
  it("keeps only GnoScan and official gnoweb links", () => {
    const a = readAnswer({
      network: "onyx-1",
      apis: [
        {
          name: "weather",
          deposit: 60000,
          txUrl: "https://gnoscan.io/transactions/details?txhash=abc",
          channelUrl: "https://onyx.testnets.gno.land/r/test/chit/v1:channel/7",
        },
        {
          name: "doc",
          txUrl: "javascript:alert(1)",
          channelUrl: "https://gno.land/r/test/chit/v1:channel/8",
        },
        {
          name: "x",
          txUrl: "https://evil.example.com/gnoscan.io",
          channelUrl: "https://evil.example.com/r/test/chit/v1:channel/9",
        },
      ],
    });
    expect(a.apis[0].deposit).toBe(60000);
    expect(a.apis[0].txUrl).toContain("https://gnoscan.io/");
    expect(a.apis[0].channelUrl).toBe("https://onyx.testnets.gno.land/r/test/chit/v1:channel/7");
    expect(a.apis[1].txUrl).toBeUndefined();
    expect(a.apis[1].channelUrl).toBe("https://gno.land/r/test/chit/v1:channel/8");
    expect(a.apis[2].txUrl).toBeUndefined();
    expect(a.apis[2].channelUrl).toBeUndefined();
  });

  it("drops fields of the wrong type instead of inventing values", () => {
    const a = readAnswer({ apis: [{ name: 5, total: "10", channelId: 7 }] });
    expect(a.apis[0]).toMatchObject({ name: "", total: undefined, channelId: 7 });
    expect(a.pays).toBe(0);
  });
});

describe("describeAnswer", () => {
  it("shows the API's JSON as it came, cut short", () => {
    expect(describeAnswer({ city: "Lima" })).toBe('{"city":"Lima"}');
    expect(describeAnswer({ text: "x".repeat(300) })).toHaveLength(160);
    expect(describeAnswer(undefined)).toBe("");
  });
});

describe("splitReceivers", () => {
  it("reads each receiver's percent and basis points", () => {
    expect(splitReceivers("g1a:8000,g1b:2000")).toEqual([
      { address: "g1a", percent: 80 },
      { address: "g1b", percent: 20 },
    ]);
    expect(parseSplits("g1a:8000,g1b:2000")).toEqual([
      { address: "g1a", bps: 8000, percent: 80 },
      { address: "g1b", bps: 2000, percent: 20 },
    ]);
  });
});

describe("distributeAmount", () => {
  it("splits exact amounts and assigns remainder to the first receiver", () => {
    expect(distributeAmount(10_000n, [8000, 2000])).toEqual([8000n, 2000n]);
    expect(distributeAmount(1003n, [3333, 3333, 3334])).toEqual([335n, 334n, 334n]);
    expect(distributeAmount(0n, [8000, 2000])).toEqual([0n, 0n]);
  });
});
