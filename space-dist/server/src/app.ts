import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import type { Ctx } from './service.ts';
import * as svc from './service.ts';
import { AppError } from './errors.ts';
import { safeEqual } from './crypto.ts';
import type { Upstream } from './upstream.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

class RateLimiter {
  hits = new Map<string, number[]>();
  allow(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { this.hits.set(key, arr); return false; }
    arr.push(now);
    this.hits.set(key, arr);
    return true;
  }
  sweep(): void {
    const now = Date.now();
    for (const [k, v] of this.hits) if (v.every((t) => now - t > 3600_000)) this.hits.delete(k);
  }
}

type Handler = (req: IncomingMessage, params: Record<string, string>, body: any, ip: string, url: URL) => Promise<unknown>;

export function createApp(ctx: Ctx, upstream?: Upstream): Server {
  const limiter = new RateLimiter();
  setInterval(() => limiter.sweep(), 600_000).unref();
  const routes: { method: string; parts: string[]; handler: Handler }[] = [];
  const route = (method: string, path: string, handler: Handler) =>
    routes.push({ method, parts: path.split('/').filter(Boolean), handler });

  const limit = (ip: string, bucket: string, max: number, windowMs: number) => {
    if (!limiter.allow(`${bucket}:${ip}`, max, windowMs)) {
      throw new AppError(429, 'rate_limited', 'Too many requests. Wait a bit and try again.');
    }
  };
  const header = (req: IncomingMessage, name: string): string | undefined => {
    const v = req.headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  const requireAdmin = (req: IncomingMessage) => {
    const t = header(req, 'x-admin-token') ?? '';
    if (!ctx.cfg.adminToken || !safeEqual(t, ctx.cfg.adminToken)) throw new AppError(403, 'forbidden', 'Forbidden.');
  };

  route('GET', '/api/config', async () => ({
    fiberMode: ctx.cfg.fiberMode,
    payoutMode: ctx.cfg.payoutMode,
    priceSource: ctx.cfg.priceSource,
    minUsd: ctx.cfg.minUsd,
    maxUsd: ctx.cfg.maxUsd,
    feeUsd: ctx.cfg.feeUsd,
    expiryHours: ctx.cfg.linkExpiryHours,
    maxAttempts: ctx.cfg.maxAttempts,
    explorerTxUrl: ctx.cfg.payoutMode === 'ckb' ? ctx.cfg.explorerTxUrl : '',
  }));

  route('GET', '/api/quote', async (_r, _p, _b, ip, url) => {
    limit(ip, 'quote', 120, 3600_000);
    return svc.getQuote(ctx, url.searchParams.get('usd'));
  });

  route('POST', '/api/links', async (_r, _p, body, ip) => {
    limit(ip, 'create', 30, 3600_000);
    return svc.createLink(ctx, body ?? {});
  });

  route('GET', '/api/links/:id/public', async (_r, p, _b, ip) => {
    limit(ip, 'public', 240, 3600_000);
    return svc.publicView(ctx, p.id);
  });

  route('GET', '/api/links/:id/status', async (req, p, _b, ip) => {
    limit(ip, 'status', 1200, 3600_000);
    return svc.senderStatus(ctx, p.id, header(req, 'x-sender-token'));
  });

  route('POST', '/api/links/:id/claim', async (_r, p, body, ip) => {
    limit(ip, 'claim', 30, 3600_000);
    return svc.claim(ctx, p.id, body ?? {});
  });

  route('POST', '/api/links/:id/revoke', async (req, p, _b, ip) => {
    limit(ip, 'revoke', 30, 3600_000);
    return svc.revokeLink(ctx, p.id, header(req, 'x-sender-token'));
  });

  route('GET', '/api/admin/status', async (req) => { requireAdmin(req); return svc.adminStatus(ctx); });
  route('POST', '/api/admin/reset', async (req) => {
    requireAdmin(req);
    if (!ctx.cfg.allowReset) throw new AppError(403, 'forbidden', 'Reset is disabled. Set ALLOW_RESET=true.');
    svc.adminReset(ctx);
    return { ok: true };
  });

  route('GET', '/api/admin/upstream', async (req) => {
    requireAdmin(req);
    return upstreamView();
  });
  route('POST', '/api/admin/upstream', async (req, _p, body, ip) => {
    requireAdmin(req);
    limit(ip, 'admin-upstream', 600, 3600_000);
    if (!upstream) throw new AppError(400, 'unavailable', 'This server cannot forward requests.');
    const url = body?.url;
    if (url === null || url === '') upstream.set(null);
    else if (typeof url === 'string') {
      upstream.set(url);
      await upstream.check();
    } else throw new AppError(400, 'bad_url', 'Send {"url": "https://..."} or {"url": null}.');
    return upstreamView();
  });
  function upstreamView() {
    return {
      enabled: !!upstream,
      host: upstream?.url ? new URL(upstream.url).host : null,
      healthy: !!upstream?.healthy,
      active: !!upstream?.active,
      checkedAt: upstream?.checkedAt ?? 0,
    };
  }

  async function readBody(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 16_384) throw new AppError(413, 'too_large', 'Request too large.');
      chunks.push(c as Buffer);
    }
    if (!chunks.length) return undefined;
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new AppError(400, 'bad_json', 'Invalid request.'); }
  }

  const clientIp = (req: IncomingMessage): string => {
    if (ctx.cfg.trustProxy) {
      const xf = header(req, 'x-forwarded-for');
      if (xf) return xf.split(',')[0].trim();
    }
    return req.socket.remoteAddress ?? 'unknown';
  };

  function baseHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (ctx.cfg.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', ctx.cfg.corsOrigin);
      res.setHeader('Access-Control-Allow-Headers', 'content-type, x-sender-token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
  }

  async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const full = normalize(join(ctx.cfg.webDir, rel));
    if (!full.startsWith(ctx.cfg.webDir + sep)) { res.statusCode = 404; res.end('Not found'); return; }
    try {
      const data = await readFile(full);
      res.setHeader('Content-Type', MIME[extname(full)] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(data);
    } catch {
      res.statusCode = 404;
      res.end('Not found');
    }
  }

  return createServer(async (req, res) => {
    baseHeaders(res);
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end(); return; }
        await serveStatic(url.pathname, res);
        return;
      }
      const parts = url.pathname.split('/').filter(Boolean);
      if (upstream?.active && !url.pathname.startsWith('/api/admin/')) {
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        const out = await upstream.forward(req.method ?? 'GET', url.pathname + url.search, {
          'x-sender-token': header(req, 'x-sender-token'),
          'x-forwarded-for': clientIp(req),
        }, body);
        res.statusCode = out.status;
        res.setHeader('Content-Type', out.contentType);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Claimo-Via', 'live-node');
        res.end(out.body);
        return;
      }
      for (const r of routes) {
        if (r.method !== req.method || r.parts.length !== parts.length) continue;
        const params: Record<string, string> = {};
        const match = r.parts.every((p, i) => {
          if (p.startsWith(':')) { params[p.slice(1)] = decodeURIComponent(parts[i]); return true; }
          return p === parts[i];
        });
        if (!match) continue;
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        const out = await r.handler(req, params, body, clientIp(req), url);
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(out));
        return;
      }
      throw new AppError(404, 'not_found', 'Not found.');
    } catch (e) {
      const err = e instanceof AppError ? e : null;
      if (!err) console.error('Unhandled error:', e);
      res.statusCode = err?.status ?? 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { code: err?.code ?? 'server_error', message: err?.message ?? 'Something went wrong on our side.', ...(err?.extra ?? {}) } }));
    }
  });
}
