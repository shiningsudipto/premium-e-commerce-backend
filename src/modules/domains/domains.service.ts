import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { env } from "../../config/env.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { writeEvent } from "../../core/outbox.js";
import { prisma } from "../../lib/prisma.js";
import { HostnameError, judge, normalizeHostname, recordsFor, type DnsAnswers, type Target } from "./domains.engine.js";

// The store's addresses (spec: hosted stores). Every store has a free platform subdomain from
// configuration; owners can connect their own domains, which go live once DNS points at the
// platform and a TXT record proves they control the name. One address is primary: links in
// emails, sitemaps and canonical URLs use it, and the storefront redirects the others to it.

const MAX_DOMAINS = 10;
// pending domains are checked automatically for a week; after that the owner presses "Check"
const AUTO_CHECK_DAYS = 7;

const hostOf = (value: string) => value.replace(/:\d+$/, "");

export function platformHost(): string | null {
  return env.PLATFORM_DOMAIN && env.STORE_SLUG ? `${env.STORE_SLUG}.${env.PLATFORM_DOMAIN}` : null;
}

export function domainTarget(): Target {
  const cname = env.CUSTOM_DOMAIN_TARGET ?? (env.PLATFORM_DOMAIN ? `stores.${hostOf(env.PLATFORM_DOMAIN)}` : null);
  return { cname, ips: env.CUSTOM_DOMAIN_IPS };
}

const originOf = (host: string) => `${env.DOMAIN_SCHEME}://${host}`;

// ---- what's live, cached ------------------------------------------------------------------------

type Live = { primaryUrl: string; hosts: string[]; origins: Set<string>; loadedAt: number };

const TTL_MS = 30_000;
let live: Live | null = null;
let loading: Promise<Live> | null = null;

async function load(): Promise<Live> {
  const rows = await prisma.domain.findMany({ where: { status: "ACTIVE" }, select: { hostname: true, isPrimary: true } });
  const platform = platformHost();
  const primary = rows.find((r) => r.isPrimary)?.hostname;
  const hosts = [...(platform ? [platform] : []), ...rows.map((r) => r.hostname)];
  return {
    primaryUrl: primary ? originOf(primary) : platform ? originOf(platform) : env.STOREFRONT_URL.replace(/\/+$/, ""),
    hosts,
    origins: new Set(hosts.map(originOf)),
    loadedAt: Date.now(),
  };
}

// The live addresses, from memory for 30 seconds (and refreshed at once on a domain change).
export async function liveDomains(): Promise<Live> {
  if (live && Date.now() - live.loadedAt < TTL_MS) return live;
  loading ??= load()
    .then((l) => (live = l))
    .finally(() => (loading = null));
  return loading;
}

export function clearDomainCache() {
  live = null;
  void liveDomains().catch((err) => logger.warn({ err }, "domain cache refresh failed"));
}

// Synchronous, for the CORS / CSRF origin check: the last known live origins.
export function isDomainOrigin(origin: string): boolean {
  if (!live || Date.now() - live.loadedAt >= TTL_MS) void liveDomains().catch(() => undefined);
  return live?.origins.has(origin) ?? false;
}

export async function primaryUrl(): Promise<string> {
  return (await liveDomains().catch(() => null))?.primaryUrl ?? env.STOREFRONT_URL.replace(/\/+$/, "");
}

// ---- DNS -------------------------------------------------------------------------------------------

const systemResolver = new Resolver({ timeout: 4_000, tries: 2 });
const publicResolver = new Resolver({ timeout: 4_000, tries: 2 });
publicResolver.setServers(["1.1.1.1", "8.8.8.8"]);
const none = () => [] as string[];

async function dohLookup(name: string, type: "A" | "CNAME" | "TXT"): Promise<string[]> {
  try {
    const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] };
    if (data.Status !== 0 || !Array.isArray(data.Answer)) return [];
    const typeCode = type === "A" ? 1 : type === "CNAME" ? 5 : 16;
    return data.Answer.filter((a) => a.type === typeCode && typeof a.data === "string").map((a) =>
      type === "TXT" ? a.data!.replace(/^"|"$/g, "") : a.data!,
    );
  } catch {
    return [];
  }
}

async function resolveWithFallback(res: Resolver, hostname: string, target: Target): Promise<DnsAnswers> {
  const [cname, a, txt, targetIps] = await Promise.all([
    res.resolveCname(hostname).catch(none),
    res.resolve4(hostname).catch(none),
    res
      .resolveTxt(`_shop-verify.${hostname}`)
      .then((rows) => rows.map((parts) => parts.join("")))
      .catch(none),
    target.cname ? res.resolve4(target.cname).catch(none) : Promise.resolve([] as string[]),
  ]);
  return { cname, a, txt, targetIps };
}

async function lookup(hostname: string, target: Target): Promise<DnsAnswers> {
  const pub = await resolveWithFallback(publicResolver, hostname, target);
  if (pub.a.length || pub.cname.length || pub.txt.length) return pub;

  const sys = await resolveWithFallback(systemResolver, hostname, target);
  if (sys.a.length || sys.cname.length || sys.txt.length) return sys;

  const [cname, a, txt, targetIps] = await Promise.all([
    dohLookup(hostname, "CNAME"),
    dohLookup(hostname, "A"),
    dohLookup(`_shop-verify.${hostname}`, "TXT"),
    target.cname ? dohLookup(target.cname, "A") : Promise.resolve([] as string[]),
  ]);
  return { cname, a, txt, targetIps };
}

// ---- views -----------------------------------------------------------------------------------------

type Row = Awaited<ReturnType<typeof prisma.domain.findFirstOrThrow>>;

function view(row: Row) {
  return {
    id: row.id,
    hostname: row.hostname,
    url: originOf(row.hostname),
    status: row.status,
    isPrimary: row.isPrimary,
    verifiedAt: row.verifiedAt,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
    records: recordsFor(row.hostname, row.verificationToken, domainTarget()),
  };
}

export async function overview() {
  const rows = await prisma.domain.findMany({ orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }] });
  const platform = platformHost();
  const primary = rows.find((r) => r.isPrimary && r.status === "ACTIVE");
  return {
    platform: platform ? { hostname: platform, url: originOf(platform), isPrimary: !primary } : null,
    primaryUrl: primary ? originOf(primary.hostname) : platform ? originOf(platform) : env.STOREFRONT_URL.replace(/\/+$/, ""),
    target: domainTarget(),
    canConnect: !!domainTarget().cname || domainTarget().ips.length > 0,
    domains: rows.map(view),
  };
}

// ---- changes ---------------------------------------------------------------------------------------

function changed() {
  clearDomainCache();
}

export async function addDomain(actor: Actor, input: { hostname: string }) {
  const target = domainTarget();
  if (!target.cname && !target.ips.length) {
    throw new DomainError("BAD_REQUEST", "Connecting domains isn't set up on this server (CUSTOM_DOMAIN_TARGET or CUSTOM_DOMAIN_IPS)");
  }
  let hostname: string;
  try {
    hostname = normalizeHostname(input.hostname);
  } catch (err) {
    throw new DomainError("VALIDATION_FAILED", err instanceof HostnameError ? err.message : "That isn't a valid domain name");
  }
  const platform = env.PLATFORM_DOMAIN ? hostOf(env.PLATFORM_DOMAIN) : null;
  if (platform && (hostname === platform || hostname.endsWith(`.${platform}`))) {
    throw new DomainError("BAD_REQUEST", "Addresses on the platform domain are assigned automatically; connect a domain you own");
  }
  if (await prisma.domain.findUnique({ where: { hostname } })) throw new DomainError("ALREADY_EXISTS", `${hostname} is already added`);
  if ((await prisma.domain.count()) >= MAX_DOMAINS) throw new DomainError("BAD_REQUEST", `A store can have up to ${MAX_DOMAINS} domains`);

  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.domain.create({
      data: { hostname, verificationToken: randomBytes(12).toString("hex"), createdById: actor.id },
    });
    await recordAudit(tx, actor, { action: "domain.added", entityType: "Domain", entityId: created.id, after: { hostname } });
    return created;
  });
  // the records may already be in place (moving from another platform): check straight away
  return checkDomain(actor, row.id);
}

export async function checkDomain(actor: Actor | null, id: string) {
  const row = await prisma.domain.findUnique({ where: { id } });
  if (!row) throw notFound("Domain");
  const target = domainTarget();
  const verdict = judge(await lookup(row.hostname, target), row.verificationToken, target);
  const connected = verdict.pointing && verdict.owned;
  // a live domain stays live when a check fails (DNS hiccups, a record being edited): the
  // problem is shown instead, so the store's address never flips on its own
  const status = connected || row.status === "ACTIVE" ? "ACTIVE" : "PENDING";
  const saved = await prisma.$transaction(async (tx) => {
    const next = await tx.domain.update({
      where: { id },
      data: {
        status,
        lastCheckedAt: new Date(),
        lastError: verdict.error,
        ...(connected && !row.verifiedAt ? { verifiedAt: new Date() } : {}),
      },
    });
    if (status !== row.status) {
      if (actor) await recordAudit(tx, actor, { action: "domain.connected", entityType: "Domain", entityId: id, after: { hostname: row.hostname } });
      await writeEvent(tx, "domain.updated", { id, hostname: row.hostname, status }, actor ?? { type: "system", id: "domains" });
    }
    return next;
  });
  if (status !== row.status) changed();
  return view(saved);
}

// domainId null = the platform subdomain becomes primary again.
export async function setPrimary(actor: Actor, domainId: string | null) {
  if (domainId) {
    const row = await prisma.domain.findUnique({ where: { id: domainId } });
    if (!row) throw notFound("Domain");
    if (row.status !== "ACTIVE") throw new DomainError("BAD_REQUEST", "Only a connected domain can be the primary address");
  } else if (!platformHost()) {
    throw new DomainError("BAD_REQUEST", "This store has no platform address to fall back to");
  }
  await prisma.$transaction(async (tx) => {
    await tx.domain.updateMany({ where: { isPrimary: true }, data: { isPrimary: false } });
    if (domainId) await tx.domain.update({ where: { id: domainId }, data: { isPrimary: true } });
    await recordAudit(tx, actor, { action: "domain.primary_changed", entityType: "Domain", entityId: domainId ?? "platform" });
    await writeEvent(tx, "domain.updated", { id: domainId, primary: true }, actor);
  });
  changed();
  return overview();
}

export async function removeDomain(actor: Actor, id: string) {
  const row = await prisma.domain.findUnique({ where: { id } });
  if (!row) throw notFound("Domain");
  if (row.isPrimary && !platformHost()) {
    // without a platform subdomain the store would be left with no address
    const others = await prisma.domain.count({ where: { status: "ACTIVE", id: { not: id } } });
    if (!others) throw new DomainError("BAD_REQUEST", "Make another domain primary before removing this one");
  }
  await prisma.$transaction(async (tx) => {
    await tx.domain.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "domain.removed", entityType: "Domain", entityId: id, before: { hostname: row.hostname, isPrimary: row.isPrimary } });
    await writeEvent(tx, "domain.updated", { id, hostname: row.hostname, removed: true }, actor);
  });
  changed();
}

// Worker, every 5 minutes: pending domains from the last week, and live ones once a day.
export async function checkDueDomains(): Promise<number> {
  const since = new Date(Date.now() - AUTO_CHECK_DAYS * 86_400_000);
  const dayAgo = new Date(Date.now() - 86_400_000);
  const due = await prisma.domain.findMany({
    where: {
      OR: [
        { status: "PENDING", createdAt: { gte: since } },
        { status: "ACTIVE", OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: dayAgo } }] },
      ],
    },
    select: { id: true, status: true },
    take: 50,
  });
  let connected = 0;
  for (const d of due) {
    try {
      const after = await checkDomain(null, d.id);
      if (d.status === "PENDING" && after.status === "ACTIVE") connected++;
    } catch (err) {
      logger.warn({ err, domainId: d.id }, "domain check failed");
    }
  }
  return connected;
}

// For the storefront's proxy: where to send visitors, and which hosts belong to this store.
export async function storeDomains() {
  const l = await liveDomains();
  return { primaryUrl: l.primaryUrl, hosts: l.hosts };
}

// For the TLS terminator (Caddy on-demand TLS "ask"): issue a certificate only for this
// store's own addresses, so nobody can make the platform request certificates for other names.
export async function isServedHost(host: string): Promise<boolean> {
  let hostname: string;
  try {
    hostname = normalizeHostname(host);
  } catch {
    return false;
  }
  const platform = env.PLATFORM_DOMAIN ? hostOf(env.PLATFORM_DOMAIN).toLowerCase() : null;
  if (platform && (hostname === platform || hostname.endsWith(`.${platform}`))) {
    return true;
  }
  return (await liveDomains()).hosts.includes(hostname);
}
