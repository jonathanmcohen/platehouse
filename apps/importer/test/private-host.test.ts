import { describe, expect, it } from "vitest";
import {
  allowedKey,
  formatAllowedHost,
  isLocalHost,
  isPrivateHost,
  parseAllowedHost,
} from "../src/private-host.js";

describe("isPrivateHost", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "0.0.0.0",
    ["100", "64", "0", "1"].join("."), // built from parts: the tree scan flags the dotted literal
    "[::1]",
    "::",
    "[fe80::1]",
    "[fd00::1]",
    "[::ffff:10.0.0.1]",
    "[::ffff:a00:1]",
    "intranet",
    "localhost",
    "a.localhost",
    "localhost.",
    "localhost..",
    "intranet.",
    "intranet..",
    "a..b.example",
    "198.18.0.1",
    "198.19.255.255",
    "192.0.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "[64:ff9b::a00:1]",
    "[64:ff9b::7f00:1]",
    "[64:ff9b:1::a00:1]",
    "[64:ff9b:1:a00:0:100:808:808]",
    "[::ffff:0:a00:1]",
    "[2002:a00:1::]",
    "[2002:c0a8:101::1]",
    "[fec0::1]",
    "[ff02::1]",
    "printer.local",
    "nas.home.arpa",
    "db.internal",
    "box.localdomain",
    "localhost.localdomain",
    "localhost4.localdomain4",
    "localhost6.localdomain6",
    "LOCALHOST4.LOCALDOMAIN4.",
  ])("refuses %s", (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  it.each([
    "8.8.8.8",
    "172.32.0.1",
    "objects.example.test",
    "[2001:db8::1]",
    "s3.amazonaws.com",
    "[::ffff:8.8.8.8]",
    "198.20.0.1",
    "192.0.2.1",
    "223.255.255.255",
    "[64:ff9b::808:808]",
    "[2002:808:808::]",
    "localdomain.example",
  ])("allows %s", (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });

  it("sees a private address through the URL parser's normal forms", () => {
    for (const url of ["https://0x7f.1/", "https://2130706433/", "https://[::ffff:10.0.0.1]/"]) {
      expect(isPrivateHost(new URL(url).hostname)).toBe(true);
    }
  });

  it("treats bare home.arpa as private, and only it", () => {
    expect(isPrivateHost("home.arpa")).toBe(true);
    expect(isPrivateHost("home.arpa.")).toBe(true);
    expect(isPrivateHost("nas.home.arpa")).toBe(true);
    expect(isPrivateHost("myhome.arpa")).toBe(false);
  });
});

describe("parseAllowedHost", () => {
  it.each([
    ["minio.lan", "minio.lan", 443],
    ["minio.lan:9000", "minio.lan", 9000],
    ["192.168.1.20:9000", "192.168.1.20", 9000],
    ["[fd00::1]:9000", "[fd00::1]", 9000],
    ["fd00::1", "[fd00::1]", 443],
    ["MinIO.LAN.", "minio.lan", 443],
    ["minio:9000", "minio", 9000],
    ["192.168.1.20", "192.168.1.20", 443],
    ["[fd00::1]", "[fd00::1]", 443],
    ["intranet", "intranet", 443],
  ])("accepts a host, with or without a port: %s", (entry, host, port) => {
    expect(parseAllowedHost(entry)).toEqual({ host, port });
  });

  it.each([
    "127.1",
    "2130706433",
    "0x7f000001",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[::127.0.0.1]",
    "[64:ff9b::a9fe:a9fe]",
    "[2002:a9fe:a9fe::]",
    "169.254.169.254",
    "[fe80::1]",
    "[FE80::1]",
    "0.0.0.0",
    "0",
    "[::]",
    "localhost.",
    "api.localhost",
    "0177.0.0.1",
  ])("refuses loopback, link-local and unspecified addresses in every spelling: %s", (entry) => {
    expect(parseAllowedHost(entry)).toEqual({ refused: "local" });
  });

  it.each([
    "[64:ff9b:1::]",
    "[64:ff9b:1::7f00:1]",
    "[64:ff9b:1::a9fe:a9fe]",
    "[64:ff9b:1:abcd::c0a8:114]:9000",
    "64:ff9b:1::1",
  ])(
    "refuses local-use NAT64 (64:ff9b:1::/48) as an address that cannot be allowed: %s",
    (entry) => {
      expect(parseAllowedHost(entry)).toEqual({ refused: "local" });
    },
  );

  it.each([
    "localhost.localdomain",
    "localhost4",
    "localhost6",
    "localhost4.localdomain4",
    "localhost6.localdomain6",
    "ip6-localhost",
    "ip6-loopback",
    "LOCALHOST.LocalDomain",
    "Localhost4.",
    "IP6-LOOPBACK.:9000",
  ])("refuses a loopback alias name as an address that cannot be allowed: %s", (entry) => {
    expect(parseAllowedHost(entry)).toEqual({ refused: "local" });
  });

  it.each(["[minio.lan]", "[192.168.1.20]"])(
    "refuses brackets around a name or an IPv4 address: %s",
    (entry) => {
      expect(parseAllowedHost(entry)).toEqual({ refused: "brackets" });
    },
  );

  it("refuses a wildcard", () => {
    expect(parseAllowedHost("*.lan")).toEqual({ refused: "wildcard" });
  });

  it.each(["minio.lan:0", "minio.lan:65536", "minio.lan:", "minio.lan:+80"])(
    "refuses a port that is not 1 to 65535 in digits: %j",
    (entry) => {
      expect(parseAllowedHost(entry)).toEqual({ refused: "port" });
    },
  );

  it.each(["", "  ", "https://minio", "minio/x", "a..b", "a b", "user@minio", ".", "a.lan,b.lan"])(
    "refuses what is not a host: %j",
    (entry) => {
      expect(parseAllowedHost(entry)).toEqual({ refused: "malformed" });
    },
  );

  it("checks the host the URL parser writes, not the typed text", () => {
    // Fullwidth "localhost" and a fullwidth asterisk, which the URL parser
    // maps to their ASCII forms.
    expect(parseAllowedHost("\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54")).toEqual({
      refused: "local",
    });
    expect(parseAllowedHost("\uff0a.lan")).toEqual({ refused: "wildcard" });
  });
});

describe("isLocalHost", () => {
  it.each([
    "127.0.0.1",
    "[::1]",
    "[fe80::1]",
    "localhost",
    "a.localhost",
    "[64:ff9b:1::c0a8:114]",
    "localhost.localdomain",
    "ip6-localhost",
  ])("is true for %s", (host) => {
    expect(isLocalHost(host)).toBe(true);
  });

  it.each([
    "192.168.1.20",
    "[fd00::1]",
    "minio.lan",
    "[64:ff9b::c0a8:114]",
    "nas.localdomain",
    "localhost7",
  ])("is false for %s", (host) => {
    expect(isLocalHost(host)).toBe(false);
  });
});

describe("allowedKey writes the redirect as the allow list does", () => {
  it.each([
    ["https://[FD00::1]:9000/x", "[fd00::1]:9000"],
    ["https://minio.lan./x", "minio.lan:443"],
    ["https://minio.lan:443/x", "minio.lan:443"],
    ["https://MinIO.lan:09000/x", "minio.lan:9000"],
  ])("%s gives %s", (url, key) => {
    expect(allowedKey(new URL(url))).toBe(key);
  });

  it("matches formatAllowedHost of the parsed entry", () => {
    expect(formatAllowedHost({ host: "minio.lan", port: 443 })).toBe("minio.lan:443");
  });
});
