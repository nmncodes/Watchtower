import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ALLOW_PRIVATE_TARGETS } from "@/lib/config";

function isPrivateV4(address: string): boolean {
  const [a, b] = address.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224 // multicast and reserved
  );
}

export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return isPrivateV4(address);
  const lower = address.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateV4(mapped[1]);
  return (
    lower === "::" ||
    lower === "::1" ||
    /^fe[89ab]/.test(lower) ||
    /^f[cd]/.test(lower) ||
    lower.startsWith("::ffff:")
  );
}

/**
 * Throws unless the URL is http(s) and every address it resolves to is public.
 * DNS errors are passed through, so callers can tell "does not resolve" apart
 * from "not allowed".
 */
export async function assertPublicUrl(urlString: string): Promise<void> {
  const url = new URL(urlString);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Blocked: ${url.protocol} is not allowed`);
  }
  if (ALLOW_PRIVATE_TARGETS) return;
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("Blocked: private address");
  }
}

export async function isSSRFSafeUrl(urlString: string): Promise<boolean> {
  try {
    await assertPublicUrl(urlString);
    return true;
  } catch {
    return false;
  }
}
