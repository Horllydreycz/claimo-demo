import { AppError } from './errors.ts';

export interface UpstreamReply { status: number; contentType: string; body: string }

// Lets a hosted copy forward API calls to a live copy running elsewhere (for example on the
// team's own PC behind a tunnel). Only Claimo's web address is ever used, never a node's RPC.
export class Upstream {
  url: string | null = null;
  healthy = false;
  checkedAt = 0;
  registeredAt = 0;
  private allow: string[];
  private insecure: boolean;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: { allow: string[]; insecure?: boolean; initial?: string }) {
    this.allow = opts.allow;
    this.insecure = !!opts.insecure;
    if (opts.initial) { try { this.set(opts.initial); } catch { /* ignore a bad initial value */ } }
  }

  get active(): boolean { return !!this.url && this.healthy; }

  validate(raw: string): string {
    let u: URL;
    try { u = new URL(raw); } catch { throw new AppError(400, 'bad_url', 'That is not a valid address.'); }
    if (u.username || u.password) throw new AppError(400, 'bad_url', 'No credentials in the address.');
    if (!this.insecure) {
      if (u.protocol !== 'https:') throw new AppError(400, 'bad_url', 'The address must start with https://');
      const h = u.hostname.toLowerCase();
      if (!this.allow.some((s) => h.endsWith(s))) {
        throw new AppError(400, 'bad_url', `Only these hosts are allowed: ${this.allow.join(', ')}`);
      }
    } else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      throw new AppError(400, 'bad_url', 'Unsupported address.');
    }
    return u.origin;
  }

  set(raw: string | null): void {
    if (raw === null) { this.url = null; this.healthy = false; return; }
    const origin = this.validate(raw);
    if (origin !== this.url) this.healthy = false;
    this.url = origin;
    this.registeredAt = Date.now();
    void this.check();
  }

  async check(): Promise<void> {
    if (!this.url) return;
    try {
      const r = await fetch(this.url + '/api/config', { signal: AbortSignal.timeout(5000) });
      const j: any = r.ok ? await r.json() : null;
      this.healthy = !!j && (j.fiberMode === 'real' || j.fiberMode === 'mock');
    } catch { this.healthy = false; }
    this.checkedAt = Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.check(); }, 15_000);
    this.timer.unref();
  }

  async forward(method: string, pathAndQuery: string, headers: Record<string, string | undefined>, body: unknown): Promise<UpstreamReply> {
    if (!this.url) throw new AppError(502, 'upstream_down', 'The live node is not connected.');
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) if (v) h[k] = v;
    if (body !== undefined) h['content-type'] = 'application/json';
    try {
      const r = await fetch(this.url + pathAndQuery, {
        method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(110_000),
      });
      return { status: r.status, contentType: r.headers.get('content-type') ?? 'application/json', body: await r.text() };
    } catch {
      this.healthy = false;
      throw new AppError(502, 'upstream_down', 'The live node is offline right now. Please try again in a moment.');
    }
  }
}
