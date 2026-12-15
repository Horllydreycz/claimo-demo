import type { Cfg } from './config.ts';

export interface PriceInfo { price: number; at: number; source: string }
export type PriceProvider = () => Promise<PriceInfo>;

export function makePriceProvider(cfg: Cfg): PriceProvider {
  let cache: PriceInfo | null = null;
  return async () => {
    if (cfg.priceSource === 'fixed') return { price: cfg.fixedPrice, at: Date.now(), source: 'fixed' };
    if (cache && Date.now() - cache.at < 60_000) return cache;
    try {
      const res = await fetch(cfg.priceApiUrl, { signal: AbortSignal.timeout(5000) });
      const json = (await res.json()) as Record<string, { usd?: number }>;
      const price = json?.['nervos-network']?.usd;
      if (!(typeof price === 'number' && price > 0)) throw new Error('bad price response');
      cache = { price, at: Date.now(), source: 'live' };
      return cache;
    } catch {
      if (cache) return cache;
      return { price: cfg.fixedPrice, at: Date.now(), source: 'fallback' };
    }
  };
}
