import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import {
  Agent,
  buildConnector,
  type Dispatcher,
  fetch,
  Headers,
  type RequestInit,
  type Response,
} from "undici";

const IPV4_SPECIAL = new BlockList();
const ipv4Special = (network: string, prefix: number) =>
  IPV4_SPECIAL.addSubnet(network, prefix, "ipv4");
ipv4Special("0.0.0.0", 8);
ipv4Special("10.0.0.0", 8);
ipv4Special("100.64.0.0", 10);
ipv4Special("127.0.0.0", 8);
ipv4Special("169.254.0.0", 16);
ipv4Special("172.16.0.0", 12);
ipv4Special("192.0.0.0", 24);
ipv4Special("192.0.2.0", 24);
ipv4Special("192.88.99.0", 24);
ipv4Special("192.168.0.0", 16);
ipv4Special("198.18.0.0", 15);
ipv4Special("198.51.100.0", 24);
ipv4Special("203.0.113.0", 24);
ipv4Special("224.0.0.0", 3);

const IPV6_GLOBAL = new BlockList();
IPV6_GLOBAL.addSubnet("2000::", 3, "ipv6");

const IPV6_SPECIAL = new BlockList();
const ipv6Special = (network: string, prefix: number) =>
  IPV6_SPECIAL.addSubnet(network, prefix, "ipv6");
ipv6Special("2001::", 23);
ipv6Special("2001:db8::", 32);
ipv6Special("2002::", 16);
ipv6Special("3fff::", 20);

/**
 * A public address can still be this machine's own, which reaches services bound to every
 * interface from inside, past any outside firewall. Interfaces change, so they are read per call.
 */
function isOwnAddress(address: string, family: "ipv4" | "ipv6"): boolean {
  const own = new BlockList();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const entryFamily = entry.family === "IPv4" ? "ipv4" : "ipv6";
      if (entryFamily === family) own.addAddress(entry.address.split("%")[0], family);
    }
  }
  return own.check(address, family);
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !IPV4_SPECIAL.check(address, "ipv4") && !isOwnAddress(address, "ipv4");
  if (family === 6 && !address.includes("%")) {
    return (
      IPV6_GLOBAL.check(address, "ipv6") &&
      !IPV6_SPECIAL.check(address, "ipv6") &&
      !isOwnAddress(address, "ipv6")
    );
  }
  return false;
}

export function isPublicHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return isIP(host) === 0 || isPublicAddress(host);
}

export class PrivateAddressError extends Error {
  constructor(host: string) {
    super(`${host} is not a public address`);
    this.name = "PrivateAddressError";
  }
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function publicLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(new PrivateAddressError(hostname), []);
    }
    const eligible =
      options.family === 4 || options.family === 6
        ? addresses.filter(({ family }) => family === options.family)
        : addresses;
    if (!eligible.length) {
      return callback(
        Object.assign(new Error(`No eligible address for ${hostname}`), { code: "ENOTFOUND" }),
        [],
      );
    }
    if (options.all) return callback(null, eligible);
    return callback(null, eligible[0].address, eligible[0].family);
  });
}

export function createPublicDispatcher(
  options: { connectOptions?: Record<string, unknown>; connectTimeoutMs?: number } = {},
): Agent {
  const dial = buildConnector({
    ...options.connectOptions,
    socketPath: undefined,
    path: undefined,
    lookup: publicLookup,
    timeout: options.connectTimeoutMs ?? 10_000,
  });
  return new Agent({
    connect: (target, callback) => {
      if (!isPublicHost(target.hostname)) {
        callback(new PrivateAddressError(target.hostname), null);
        return;
      }
      dial(target, callback);
    },
    // The caller's deadline covers headers and body.
    headersTimeout: 0,
    bodyTimeout: 0,
  });
}

export interface PublicFetchPolicy {
  check(url: URL): void;
  maxRedirects: number;
  redirectRefusal(status: number): Error;
}

type FetchInit = Omit<RequestInit, "dispatcher" | "redirect">;
const REDIRECT_SAFE_HEADERS = new Set(["accept", "accept-language", "user-agent"]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const defaultDispatcher = createPublicDispatcher();

/**
 * undici's fetch adds `sec-fetch-mode: cors` as a browser script would. Some sites
 * (web.archive.org) answer every request that carries it with 429, so page requests drop it.
 */
const withoutFetchMetadata: Dispatcher.DispatcherComposeInterceptor =
  (dispatch) => (options, handler) => {
    const { "sec-fetch-mode": _, ...headers } = options.headers as Record<string, string>;
    return dispatch({ ...options, headers }, handler);
  };

function carriesNothing(init: FetchInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  if ((method !== "GET" && method !== "HEAD") || init.body != null || init.referrer) return false;
  return [...new Headers(init.headers).keys()].every((name) => REDIRECT_SAFE_HEADERS.has(name));
}

export async function walkPublicRedirects<T>(
  url: URL,
  policy: PublicFetchPolicy,
  init: FetchInit,
  dispatcher: Dispatcher | undefined,
  consume: (response: Response, url: URL) => T | Promise<T>,
  visit: <R>(url: URL, fetchHop: (signal?: AbortSignal) => Promise<R>) => Promise<R>,
): Promise<T> {
  const maxRedirects = carriesNothing(init) ? policy.maxRedirects : 0;
  let next = url;
  for (let hop = 0; ; hop++) {
    const target = next;
    policy.check(target);
    if (!isPublicHost(target.hostname)) throw new PrivateAddressError(target.hostname);
    const result = await visit(target, async (signal) => {
      const response = await fetch(target, {
        ...init,
        signal: signal ?? init.signal,
        dispatcher: (dispatcher ?? defaultDispatcher).compose(withoutFetchMetadata),
        redirect: "manual",
      });
      if (!REDIRECT_STATUS.has(response.status)) return { value: await consume(response, target) };
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hop >= maxRedirects) throw policy.redirectRefusal(response.status);
      const redirect = new URL(location, target);
      redirect.hash = "";
      return { redirect };
    });
    if (!result.redirect) return result.value;
    next = result.redirect;
  }
}

export function publicFetch(
  url: URL,
  policy: PublicFetchPolicy,
  init: FetchInit = {},
  dispatcher?: Dispatcher,
): Promise<Response> {
  return walkPublicRedirects(
    url,
    policy,
    init,
    dispatcher,
    (response) => response,
    (_, fetchHop) => fetchHop(),
  );
}
