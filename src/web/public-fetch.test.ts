import { lookup } from "node:dns/promises";
import { MockAgent, type RequestInit } from "undici";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  createPublicDispatcher,
  isPublicAddress,
  PrivateAddressError,
  publicFetch,
} from "./public-fetch.js";

const origin = "https://example.com";
const url = new URL("/start", origin);
const policy = {
  check: () => {},
  maxRedirects: 5,
  redirectRefusal: () => new Error("redirect refused"),
};

const dispatcher = new MockAgent();
dispatcher.disableNetConnect();
afterEach(() => dispatcher.assertNoPendingInterceptors());
afterAll(() => dispatcher.close());

describe("public transport", () => {
  it("only accepts public IPv4 and global IPv6 addresses", () => {
    const addresses = [
      "0.0.0.1",
      "10.0.0.3",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.31.1.1",
      "192.0.0.9",
      "192.0.2.1",
      "192.168.0.1",
      "198.18.2.1",
      "198.51.100.4",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::7",
      "fe80::1%lo0",
      "ff02::1",
      "2001:db8::1",
      "2001:2::5",
      "2002:7f00:1::",
      "3fff::1",
      "::ffff:127.0.0.1",
      "::ffff:a9fe:a9fe",
      "::ffff:8.8.8.8",
      "::FFFF:808:808",
      "not-an-address",
    ];
    expect(addresses.filter(isPublicAddress)).toEqual([]);
    const publicAddresses = ["8.8.8.8", "2606:4700:4700::1111"];
    expect(publicAddresses.filter(isPublicAddress)).toEqual(publicAddresses);
  });

  it.each<RequestInit>([
    { headers: { authorization: "secret" } },
    { headers: { cookie: "session=secret" } },
    { referrer: "https://sensitive.example/" },
    { method: "POST", body: "private" },
    { method: "POST" },
  ])("does not follow redirects with unsafe init %j", async (init) => {
    dispatcher
      .get(origin)
      .intercept({ path: "/start", method: init.method ?? "GET" })
      .reply(302, "", { headers: { location: "https://example.net/next" } });
    await expect(publicFetch(url, policy, init, dispatcher)).rejects.toThrow("redirect refused");
  });

  it("follows safe GET redirects and checks the policy before each hop", async () => {
    const checked: string[] = [];
    dispatcher
      .get(origin)
      .intercept({ path: "/start" })
      .reply(302, "", { headers: { location: "https://example.net/next" } });
    dispatcher.get("https://example.net").intercept({ path: "/next" }).reply(200, "public");
    const response = await publicFetch(
      url,
      { ...policy, check: (hop) => checked.push(hop.href) },
      { headers: { accept: "text/plain" } },
      dispatcher,
    );
    expect(await response.text()).toBe("public");
    expect(checked).toEqual([url.href, "https://example.net/next"]);
  });

  it("rejects a nonpublic redirect target before making that request", async () => {
    dispatcher
      .get(origin)
      .intercept({ path: "/start" })
      .reply(302, "", { headers: { location: "http://[::ffff:127.0.0.1]/" } });
    await expect(publicFetch(url, policy, {}, dispatcher)).rejects.toBeInstanceOf(
      PrivateAddressError,
    );
  });

  it("rejects private IPs in the DNS lookup supplied to the socket", async () => {
    const local = await lookup("localhost");
    expect(isPublicAddress(local.address)).toBe(false);
    const secureDispatcher = createPublicDispatcher({ connectTimeoutMs: 500 });
    try {
      await expect(
        publicFetch(new URL("http://localhost/"), policy, {}, secureDispatcher),
      ).rejects.toMatchObject({ cause: expect.any(PrivateAddressError) });
    } finally {
      await secureDispatcher.destroy();
    }
  });
});
