import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { AiSettingsError } from "./ai-provider-settings.js";

/** Deny local control planes, link-local/metadata, multicast and special-use addresses. */
export function aiAddressAllowed(address: string) {
  if (isIP(address) !== 4) return false; // Explicit IPv4 transport; no mapped-v6 bypass.
  const [a = 0, b = 0] = address.split(".").map(Number);
  return !(
    a === 0 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}
async function boundedLookup(hostname: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(hostname, { all: true, family: 4, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new AiSettingsError("ai_endpoint_dns_timeout")), 5000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export async function resolveAiEndpoint(url: URL) {
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new AiSettingsError("ai_endpoint_forbidden");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await boundedLookup(hostname);
  if (!addresses.length || addresses.some((x) => !aiAddressAllowed(x.address)))
    throw new AiSettingsError("ai_endpoint_forbidden");
  const privateV4 = (ip: string) => /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(ip);
  if (url.protocol === "http:" && addresses.some((x) => !privateV4(x.address)))
    throw new AiSettingsError("ai_endpoint_https_required");
  return addresses[0]!;
}
/** Support Node20 autoSelectFamily without re-resolving a validated address. */
export function pinnedAiLookup(address: string): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
}
/** Pin validated DNS address, preserve TLS hostname, never redirect or echo provider errors. */
export const aiProviderFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const endpoint = await resolveAiEndpoint(url);
  init.signal?.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const fail = () => reject(new AiSettingsError("ai_provider_unavailable"));
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: init.method ?? "GET",
        headers,
        lookup: pinnedAiLookup(endpoint.address),
        signal: init.signal ?? undefined,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 262144) {
            response.destroy();
            request.destroy();
            fail();
          } else chunks.push(chunk);
        });
        response.on("error", fail);
        response.on("end", () => {
          const status = response.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            fail();
            return;
          }
          const safeHeaders = new Headers();
          for (const name of ["content-type", "x-request-id"]) {
            const value = response.headers[name];
            if (typeof value === "string") safeHeaders.set(name, value);
          }
          resolve(
            new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
              status,
              headers: safeHeaders,
            }),
          );
        });
      },
    );
    request.setTimeout(300000, () => request.destroy());
    request.on("error", fail);
    if (typeof init.body === "string") request.write(init.body);
    else if (init.body != null) {
      request.destroy();
      fail();
      return;
    }
    request.end();
  });
};
