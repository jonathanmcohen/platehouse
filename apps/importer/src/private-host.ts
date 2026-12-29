// Whether a URL hostname names a machine on a private, loopback or link-local
// network, or a name that only resolves inside one. Used on the hostname the
// URL parser produced, so decimal, hex and octal IPv4 forms are already
// dotted quads and an IPv6 literal still has its brackets. Names are never
// looked up: a public-looking name that resolves to a private address is not
// caught here. Also parses --allow-redirect-host entries (host and port), and
// refuses loopback, link-local and unspecified hosts there in every spelling.
import { isIPv4, isIPv6 } from "node:net";

function privateV4(a: number, b: number, c = 1): boolean {
  return (
    (a === 192 && b === 0 && c === 0) ||
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // multicast, reserved and broadcast
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** The eight 16-bit groups of an IPv6 literal, or null when it is not one. */
function groupsOf(address: string): number[] | null {
  let text = address;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  // A trailing dotted quad stands for the last two groups.
  const tail = text.lastIndexOf(":");
  const quad = text.slice(tail + 1);
  if (quad.includes(".")) {
    if (!isIPv4(quad)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = quad.split(".").map(Number);
    text = `${text.slice(0, tail + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const rest = halves.length === 2 ? (halves[1] === "" ? [] : (halves[1] ?? "").split(":")) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const parts = [...head, ...Array<string>(fill).fill("0"), ...rest];
  const groups = parts.map((p) => Number.parseInt(p, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

/** A hostname as the URL parser writes it: lowercase, no trailing dots. */
function normalised(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

/**
 * The IPv4 address an IPv6 address carries, or null when it carries none:
 * 6to4 (2002::/16), mapped, compatible, ::ffff:0:a.b.c.d and NAT64
 * (64:ff9b::/96).
 */
function carriedV4(groups: number[]): [number, number, number, number] | null {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const quad = (hi: number, lo: number): [number, number, number, number] => [
    hi >> 8,
    hi & 0xff,
    lo >> 8,
    lo & 0xff,
  ];
  // 2002::/16 (6to4) carries its IPv4 in the next 32 bits.
  if (g0 === 0x2002) return quad(g1, g2);
  // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible) and ::ffff:0:a.b.c.d.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0) {
    if ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0)) {
      return quad(g6, g7);
    }
  }
  // 64:ff9b::/96 (NAT64) carries its IPv4 in the last 32 bits.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return quad(g6, g7);
  }
  return null;
}

/** IPv4 loopback (127/8), unspecified (0/8) or link-local (169.254/16). */
function localV4(a: number, b: number): boolean {
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

/**
 * The names hosts files commonly give the loopback address, besides
 * localhost. Names are never looked up, so only these fixed spellings count.
 */
const LOOPBACK_ALIASES = new Set([
  "localhost.localdomain",
  "localhost4",
  "localhost6",
  "localhost4.localdomain4",
  "localhost6.localdomain6",
  "ip6-localhost",
  "ip6-loopback",
]);

/**
 * Whether a URL hostname is loopback, link-local or unspecified, in any IPv6
 * form that carries such an IPv4 address too, in local-use NAT64, or
 * localhost, a name under it or a common loopback alias. These can never be
 * allowed as a redirect target.
 */
export function isLocalHost(hostname: string): boolean {
  const host = normalised(hostname);
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIPv4(bare)) {
    const [a = 0, b = 0] = bare.split(".").map(Number);
    return localV4(a, b);
  }
  if (isIPv6(bare)) {
    const g = groupsOf(bare);
    if (g === null) return true; // cannot read it, so do not allow it
    if (g.slice(0, 7).every((x) => x === 0) && ((g[7] ?? 0) === 0 || g[7] === 1)) return true;
    if (((g[0] ?? 0) & 0xffc0) === 0xfe80) return true;
    // 64:ff9b:1::/48 is local-use NAT64: whatever it carries, no object
    // store lives there, so the whole /48 is never allowed.
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
    const v4 = carriedV4(g);
    return v4 !== null && localV4(v4[0], v4[1]);
  }
  return host === "localhost" || host.endsWith(".localhost") || LOOPBACK_ALIASES.has(host);
}

/** A host --allow-redirect-host allows, as the URL parser writes a hostname. */
export interface AllowedHost {
  host: string;
  port: number;
}

export type AllowedHostRefusal = "malformed" | "port" | "local" | "wildcard" | "brackets";

/**
 * An --allow-redirect-host entry: host, host:port or [v6]:port, with 443 when
 * no port is given. The host is checked as the URL parser writes it, so a
 * spelling the parser maps (fullwidth letters, a decimal IPv4) is refused the
 * same as its plain form.
 */
export function parseAllowedHost(entry: string): AllowedHost | { refused: AllowedHostRefusal } {
  const text = entry.trim();
  if (text === "") return { refused: "malformed" };
  if (text.includes("*")) return { refused: "wildcard" };
  if (/[\s/?#@\\%,]/.test(text)) return { refused: "malformed" };
  let host: string;
  let port: string | undefined;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close === -1) return { refused: "malformed" };
    if (!isIPv6(text.slice(1, close))) return { refused: "brackets" };
    host = text.slice(0, close + 1);
    const after = text.slice(close + 1);
    if (after !== "") {
      if (!after.startsWith(":")) return { refused: "malformed" };
      port = after.slice(1);
    }
  } else if (text.split(":").length > 2) {
    if (!isIPv6(text)) return { refused: "malformed" };
    host = `[${text}]`;
  } else {
    const colon = text.indexOf(":");
    host = colon === -1 ? text : text.slice(0, colon);
    port = colon === -1 ? undefined : text.slice(colon + 1);
  }
  let portNumber = 443;
  if (port !== undefined) {
    portNumber = /^\d{1,5}$/.test(port) ? Number(port) : 0;
    if (portNumber < 1 || portNumber > 65535) return { refused: "port" };
  }
  // Brackets are only ever an IPv6 literal's, already checked above.
  if (!host.startsWith("[") && /[[\]]/.test(host)) return { refused: "malformed" };
  let parsed: string;
  try {
    parsed = normalised(new URL(`https://${host}/`).hostname);
  } catch {
    return { refused: "malformed" };
  }
  if (parsed === "" || parsed.split(".").some((label) => label === "")) {
    return { refused: "malformed" };
  }
  if (parsed.includes("*")) return { refused: "wildcard" };
  if (isLocalHost(parsed)) return { refused: "local" };
  return { host: parsed, port: portNumber };
}

/** An allowed host as host:port, the form allowedKey writes a redirect in. */
export function formatAllowedHost(a: AllowedHost): string {
  return `${a.host}:${a.port}`;
}

/** A redirect's host and port, written as formatAllowedHost writes an entry. */
export function allowedKey(url: URL): string {
  return `${normalised(url.hostname)}:${url.port || "443"}`;
}

const INTERNAL_SUFFIXES = [".localhost", ".local", ".home.arpa", ".internal", ".localdomain"];

export function isPrivateHost(hostname: string): boolean {
  const host = normalised(hostname);
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIPv4(bare)) {
    const [a = 0, b = 0, c = 0] = bare.split(".").map(Number);
    return privateV4(a, b, c);
  }
  if (isIPv6(bare)) {
    const g = groupsOf(bare);
    if (g === null) return true; // cannot read it, so do not follow it
    const [g0 = 0, g1 = 0, g2 = 0] = g;
    const g7 = g[7] ?? 0;
    if (g.slice(0, 7).every((x) => x === 0) && (g7 === 0 || g7 === 1)) return true;
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
    if ((g0 & 0xfe00) === 0xfc00 || g0 >> 8 === 0xff) return true;
    // 64:ff9b:1::/48 is local-use NAT64: refused whole, whatever it carries.
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
    const v4 = carriedV4(g);
    return v4 !== null && privateV4(v4[0], v4[1], v4[2]);
  }
  if (host.split(".").some((label) => label === "")) return true;
  return (
    !host.includes(".") ||
    host === "localhost" ||
    INTERNAL_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix)) ||
    LOOPBACK_ALIASES.has(host)
  );
}
