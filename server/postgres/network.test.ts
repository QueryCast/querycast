import { describe, expect, it } from "vitest";
import { BlockedHost, classifyAddress, resolveAllowedAddress } from "./network";

describe("which addresses a PostgreSQL connection may reach", () => {
  it.each([
    ["8.8.8.8", "public"],
    ["2606:4700::1111", "public"],
    ["127.0.0.1", "private"],
    ["::1", "private"],
    ["10.1.2.3", "private"],
    ["172.20.0.5", "private"],
    ["192.168.1.1", "private"],
    ["100.100.0.1", "private"],
    ["fd12:3456::1", "private"],
    ["fec0::1", "private"],
    ["2001:0:4136:e378::1", "private"],
    ["64:ff9b:1::a00:1", "private"],
    ["169.254.169.254", "blocked"],
    ["fe80::1", "blocked"],
    ["fd00:ec2::254", "blocked"],
    ["0.0.0.0", "blocked"],
    ["::", "blocked"],
    ["224.0.0.1", "blocked"],
    // IPv4 inside IPv6: judged by the IPv4 address.
    ["::ffff:169.254.169.254", "blocked"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:8.8.8.8", "public"],
    ["64:ff9b::a9fe:a9fe", "blocked"],
    ["::169.254.169.254", "blocked"],
    ["2002:a9fe:a9fe::1", "blocked"],
    ["2002:0a00:0001::1", "private"],
    ["not-an-ip", "blocked"],
  ])("%s is %s", (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  it("refuses a name when any address it resolves to is refused, and connects to the address it checked", async () => {
    const resolve = async (host: string) => (host === "split.example" ? ["8.8.8.8", "10.0.0.1"] : ["8.8.4.4"]);
    await expect(resolveAllowedAddress("split.example", "deny", resolve)).rejects.toMatchObject({ reason: "private" });
    await expect(resolveAllowedAddress("split.example", "allow", resolve)).resolves.toBe("8.8.8.8");
    await expect(resolveAllowedAddress("db.example", "deny", resolve)).resolves.toBe("8.8.4.4");
    await expect(resolveAllowedAddress("169.254.169.254", "allow", resolve)).rejects.toMatchObject({ reason: "blocked" });
    await expect(
      resolveAllowedAddress("gone.example", "allow", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toBeInstanceOf(BlockedHost);
  });
});
