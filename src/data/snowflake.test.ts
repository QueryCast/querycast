import { expect, it } from "vitest";
import { snowflakeHost, validateSnowflakeConnection } from "./snowflake";

it("an account can only ever name a Snowflake host", () => {
  const hostOf = (account: string) => {
    const checked = validateSnowflakeConnection({ account, user: "u", privateKey: "k", warehouse: "w" });
    return checked.ok ? snowflakeHost(checked.connection.account) : null;
  };
  expect(hostOf("MyOrg-My_Account")).toBe("myorg-my-account.snowflakecomputing.com");
  expect(hostOf("xy12345.eu-west-1.aws")).toBe("xy12345.eu-west-1.aws.snowflakecomputing.com");
  expect(hostOf("https://myorg-acct1.snowflakecomputing.com/console#/")).toBe("myorg-acct1.snowflakecomputing.com");
  for (const account of ["evil.example#", "evil.example?x=", "user@evil.example", "evil.example:443", "evil.example\\", "a..b", ".a", "a b", "a\nb", "%2e", "éa", "https://evil.example#.snowflakecomputing.com"]) {
    expect(hostOf(account)).toBeNull();
  }
});
