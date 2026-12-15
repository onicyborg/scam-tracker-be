import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Actor } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { intelItems, reports } from '../schema';
import type { Context } from './context';

/** Addresses a reported site must never resolve to: the server's own network, cloud metadata, and other non-public ranges. */
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [['::', 127], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}
export const publicAddress = (address: string) => {
  const family = isIP(address);
  return family !== 0 && !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

export type SitePreview = {
  url: string; finalUrl: string | null; reachable: boolean; status: number | null; secure: boolean | null; certificateValid: boolean | null;
  title: string | null; description: string | null; siteName: string | null; checkedAt: string;
};

const MAX_BYTES = 512 * 1024;
const TIMEOUT = 6000;
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (value: string) => value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, code: string) => {
  if (code[0] !== '#') return entities[code.toLowerCase()] ?? match;
  const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
  return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
});
const clean = (value: string | undefined, max: number) => {
  const text = value && decode(value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
};

/** Reads title and description from the head; attributes may come in any order. */
export function readMeta(html: string) {
  const head = html.slice(0, 200_000);
  const meta = (name: string) => {
    for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
      const key = /\b(?:property|name)\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase();
      if (key === name) return /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)?.slice(1).find(v => v !== undefined);
    }
  };
  return {
    title: clean(meta('og:title') ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1], 160),
    description: clean(meta('og:description') ?? meta('description'), 300),
    siteName: clean(meta('og:site_name'), 80),
  };
}

type Hop = { status: number; location?: string; body?: string; certificateValid: boolean };

/** One request to a checked public address; the socket connects to that exact address so DNS cannot switch it afterwards. */
function request(url: URL, address: string, family: number, strictTls: boolean): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, {
      method: 'GET', timeout: TIMEOUT, rejectUnauthorized: strictTls, servername: isIP(url.hostname) ? undefined : url.hostname,
      lookup: (_host, options, done) => (options as { all?: boolean }).all
        ? (done as unknown as (e: null, list: { address: string; family: number }[]) => void)(null, [{ address, family }])
        : done(null, address, family),
      headers: { 'User-Agent': 'ScamTrackerPreview/1.0 (+pratinjau situs yang dilaporkan)', Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'Accept-Language': 'id,en;q=0.8' },
    }, res => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400) { res.resume(); resolve({ status, location, certificateValid: strictTls }); return; }
      if (!/html/i.test(res.headers['content-type'] ?? '')) { res.resume(); resolve({ status, certificateValid: strictTls }); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        chunks.push(chunk);
        if (size >= MAX_BYTES) res.destroy();
      });
      const finish = () => resolve({ status, body: Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8'), certificateValid: strictTls });
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', finish);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const tlsError = (error: unknown) => /certificate|self[- ]signed|unable to verify|ERR_TLS|CERT_/i.test(String((error as { code?: string }).code ?? '') + String((error as Error).message ?? ''));

/** Fetches a reported page and keeps only what helps a reader judge it: whether it answers, its title and description. No images or scripts. */
export async function fetchPreview(start: string): Promise<SitePreview> {
  const result: SitePreview = { url: start, finalUrl: null, reachable: false, status: null, secure: null, certificateValid: null,
    title: null, description: null, siteName: null, checkedAt: new Date().toISOString() };
  let url = new URL(start);
  for (let hop = 0; hop < 4; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || (url.port && !['80', '443'].includes(url.port))) return result;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true }).catch(() => []);
    const target = addresses.find(a => publicAddress(a.address));
    if (!target || addresses.some(a => !publicAddress(a.address))) return result;
    let response: Hop;
    try {
      response = await request(url, target.address, target.family, true).catch(error => {
        if (url.protocol === 'https:' && tlsError(error)) return request(url, target.address, target.family, false);
        throw error;
      });
    } catch {
      if (hop === 0 && url.protocol === 'https:') { url = new URL(url.href.replace(/^https:/, 'http:')); continue; }
      return result;
    }
    Object.assign(result, { reachable: true, status: response.status, finalUrl: url.href, secure: url.protocol === 'https:',
      certificateValid: url.protocol === 'https:' ? response.certificateValid : null });
    if (response.location && response.status >= 300 && response.status < 400) {
      if (!URL.canParse(response.location, url)) return result;
      url = new URL(response.location, url);
      continue;
    }
    if (response.body) Object.assign(result, readMeta(response.body));
    return result;
  }
  return result;
}

/** Previews of reported sites, cached in memory for a few hours so repeated views do not hit the site again. */
export function createSitePreview(ctx: Context, fetcher = fetchPreview) {
  const cache = new Map<string, { at: number; value: Promise<SitePreview> }>();
  const TTL = 6 * 3600_000;
  return {
    async preview(actor: Actor | null, id: string, ip: string) {
      const [item] = await ctx.db.select({ kind: intelItems.kind, identifier: intelItems.identifier, status: intelItems.status, reportStatus: reports.status, authorId: reports.authorId })
        .from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId)).where(and(eq(intelItems.id, parse(z.uuid(), id)), isNull(intelItems.hiddenAt)));
      const visible = item && (item.reportStatus === 'PUBLISHED' || actor?.staffRole || actor?.id === item.authorId);
      if (!item || !visible || item.kind !== 'WEBSITE' || !item.identifier || item.status === 'REJECTED') throw new AppError(404, 'INTEL_NOT_FOUND');
      const key = item.identifier;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < TTL) return hit.value;
      await ctx.limit('preview', actor?.id ?? ip, 20, 600);
      const value = fetcher('https://' + key).catch(() => ({ url: 'https://' + key, finalUrl: null, reachable: false, status: null, secure: null,
        certificateValid: null, title: null, description: null, siteName: null, checkedAt: new Date().toISOString() }));
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
      cache.set(key, { at: Date.now(), value });
      return value;
    },
  };
}
