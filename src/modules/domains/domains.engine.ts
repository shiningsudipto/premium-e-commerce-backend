import { domainToASCII } from "node:url";

// Pure rules for connecting a domain: cleaning up what the owner typed, which DNS records it
// needs, and whether looked-up DNS answers count as connected. No I/O here (domains.service.ts
// does the lookups), so it's all unit-tested.

export const VERIFY_LABEL = "_shop-verify";
export const verifyValue = (token: string) => `shop-verify=${token}`;

// Second-level suffixes under which names are registered (rahim.com.bd is a root domain, not a
// subdomain of com.bd). Not the full public suffix list: the ones shop owners here and nearby use.
const SECOND_LEVEL = new Set([
  "com.bd", "net.bd", "org.bd", "edu.bd", "gov.bd", "ac.bd", "info.bd",
  "co.uk", "org.uk", "me.uk", "co.in", "net.in", "org.in", "com.au", "net.au", "org.au",
  "com.pk", "com.my", "com.sg", "co.nz", "com.np", "com.lk", "co.jp", "com.br", "com.cn",
]);

export class HostnameError extends Error {}

// "https://Shop.Example.com/about" → "shop.example.com"; international names become punycode.
export function normalizeHostname(input: string): string {
  let raw = input.trim().toLowerCase();
  if (!raw) throw new HostnameError("Enter a domain, e.g. www.example.com");
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0]!;
  raw = raw.replace(/:\d+$/, "").replace(/\.$/, "");
  if (raw.includes("@") || raw.includes(" ")) throw new HostnameError("Enter just the domain, e.g. www.example.com");
  const host = domainToASCII(raw);
  if (!host) throw new HostnameError("That isn't a valid domain name");
  if (/^\d+(\.\d+){3}$/.test(host) || host.includes(":")) throw new HostnameError("Enter a domain name, not an IP address");
  const labels = host.split(".");
  if (labels.length < 2) throw new HostnameError("Include the ending, e.g. example.com");
  if (host.length > 253 || labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    throw new HostnameError("That isn't a valid domain name");
  }
  if (!/^[a-z]{2,}$|^xn--/.test(labels.at(-1)!)) throw new HostnameError("That domain ending isn't valid");
  return host;
}

// The registered (root) domain and the part in front of it: www.rahim.com.bd → rahim.com.bd + www.
export function splitHost(host: string): { apex: string; sub: string } {
  const labels = host.split(".");
  const take = labels.length >= 3 && SECOND_LEVEL.has(labels.slice(-2).join(".")) ? 3 : 2;
  return { apex: labels.slice(-take).join("."), sub: labels.slice(0, -take).join(".") };
}

export type DnsRecord = {
  purpose: "point" | "verify";
  type: "CNAME" | "A" | "TXT";
  // the full name, and the part DNS panels ask for (relative to the root domain; @ = the root)
  name: string;
  host: string;
  value: string;
};

export type Target = { cname: string | null; ips: string[] };

// What the owner adds at their DNS provider. Subdomains (www.…) point with a CNAME; a root domain
// can't have one, so it gets A records (or, without fixed IPs, the provider's ALIAS/flattening).
export function recordsFor(hostname: string, token: string, target: Target): DnsRecord[] {
  const { sub } = splitHost(hostname);
  const rel = (label: string) => [label, sub].filter(Boolean).join(".") || "@";
  const records: DnsRecord[] = [];
  if (sub && target.cname) {
    records.push({ purpose: "point", type: "CNAME", name: hostname, host: rel(""), value: target.cname });
  } else if (target.ips.length) {
    for (const ip of target.ips) records.push({ purpose: "point", type: "A", name: hostname, host: rel(""), value: ip });
  } else if (target.cname) {
    // root domain without fixed IPs: CNAME flattening / ALIAS at providers that support it
    records.push({ purpose: "point", type: "CNAME", name: hostname, host: rel(""), value: target.cname });
  }
  records.push({ purpose: "verify", type: "TXT", name: `${VERIFY_LABEL}.${hostname}`, host: rel(VERIFY_LABEL), value: verifyValue(token) });
  return records;
}

export type DnsAnswers = {
  cname: string[];
  a: string[];
  txt: string[];
  // the addresses the platform's target resolves to (plus any fixed ones)
  targetIps: string[];
};

export type DnsVerdict = { pointing: boolean; owned: boolean; error: string | null };

const bare = (h: string) => h.toLowerCase().replace(/\.$/, "");

// Connected = the name reaches the platform (CNAME to the target, or only the platform's
// addresses) AND the TXT record proves the owner of this store added it.
export function judge(answers: DnsAnswers, token: string, target: Target): DnsVerdict {
  const cnameOk = !!target.cname && answers.cname.some((c) => bare(c) === bare(target.cname!));
  const allowed = new Set([...target.ips, ...answers.targetIps]);
  const aOk = answers.a.length > 0 && allowed.size > 0 && answers.a.every((ip) => allowed.has(ip));
  const pointing = cnameOk || aOk;
  const owned = answers.txt.some((t) => t.trim() === verifyValue(token));
  let error: string | null = null;
  if (!pointing) {
    error = answers.a.length || answers.cname.length
      ? `The domain points somewhere else (${[...answers.cname, ...answers.a].slice(0, 3).join(", ")}). Update the record shown below.`
      : "The pointing record isn't there yet. DNS changes can take a few minutes, sometimes up to a few hours.";
  } else if (!owned) {
    error = answers.txt.length
      ? "The verification TXT record has a different value. Copy it again from below."
      : "The verification TXT record isn't there yet.";
  }
  return { pointing, owned, error };
}
