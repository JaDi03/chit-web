import { describe, expect, it } from "vitest";
import { buildCloseChannelMessage, buildReclaimChannelMessage, parseOwnerRender } from "./adena";
import { base64ToBytes } from "./format";

describe("owner close and reclaim", () => {
  const owner = "g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5";
  const realm = "gno.land/r/example/chit/v1";

  it("sends the settled total and a 64-byte signature the realm can parse", () => {
    for (const build of [buildCloseChannelMessage, buildReclaimChannelMessage]) {
      const msg = build(owner, realm, 12n, 3_000n);
      const [id, total, sig] = msg.value.args;
      expect(id).toBe("12");
      expect(total).toBe("3000");
      expect(base64ToBytes(sig)).toHaveLength(64);
    }
  });

  it("names the right realm function", () => {
    expect(buildCloseChannelMessage(owner, realm, 1n, 0n).value.func).toBe("Close");
    expect(buildReclaimChannelMessage(owner, realm, 1n, 0n).value.func).toBe("Reclaim");
  });
});

const SAMPLE_RENDER = `# Channels of g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5

## Channel 12

- Owner: g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5
- Receivers: g1provider11111111111111111111111111111111:10000
- Capacity: 100000 ugnot
- Spent: 3000 ugnot
- Expires: 2026-12-21 18:00 UTC
- Status: open, owner can [close](/r/demo/chit/v1$help&func=Close&id=12)

## Channel 11

- Owner: g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5
- Receivers: g1provider11111111111111111111111111111111:10000
- Capacity: 50000 ugnot
- Spent: 12000 ugnot
- Expires: 2026-12-20 12:00 UTC
- Status: closed, provider can settle until 2026-12-21 12:00 UTC

## Channel 9

- Owner: g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5
- Receivers: g1provider11111111111111111111111111111111:10000
- Capacity: 40000 ugnot
- Spent: 5000 ugnot
- Expires: 2026-12-12 10:00 UTC
- Status: ended, owner can [reclaim](/r/demo/chit/v1$help&func=Reclaim&id=9)
`;

describe("parseOwnerRender", () => {
  it("parses open, closed, and reclaimable channels from Render output", () => {
    const channels = parseOwnerRender(SAMPLE_RENDER);
    expect(channels).toHaveLength(3);

    expect(channels[0]).toEqual({
      id: 12n,
      depositUgnot: 100_000n,
      settledUgnot: 3_000n,
      status: "open",
      endsLabel: "2026-12-21 18:00 UTC",
      splits: "g1provider11111111111111111111111111111111:10000",
    });

    expect(channels[1].id).toBe(11n);
    expect(channels[1].status).toBe("closing");

    expect(channels[2].id).toBe(9n);
    expect(channels[2].status).toBe("reclaimable");
  });

  it("returns an empty list when owner has no channels", () => {
    expect(parseOwnerRender("# Channels of g1...\n\nNo channels.\n")).toEqual([]);
  });
});
