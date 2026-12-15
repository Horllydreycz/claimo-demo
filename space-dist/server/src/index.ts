import { config, assertConfig } from './config.ts';
import { openDb } from './db.ts';
import { RealFiber, MockNetwork } from './fiber.ts';
import type { FiberClient } from './fiber.ts';
import { makePayout } from './payout.ts';
import { makePriceProvider } from './price.ts';
import { createApp } from './app.ts';
import { Upstream } from './upstream.ts';
import { refreshAwaiting, expireDue } from './service.ts';
import type { Ctx } from './service.ts';

assertConfig(config);

let receiver: FiberClient;
let sender: FiberClient;
if (config.fiberMode === 'real') {
  receiver = new RealFiber(config.fiberRpcUrl, config.fiberRpcAuth, config.fiberCurrency);
  sender = new RealFiber(config.fiberSenderRpcUrl, config.fiberSenderRpcAuth || config.fiberRpcAuth, config.fiberCurrency);
} else {
  const net = new MockNetwork();
  receiver = net.receiver();
  sender = net.sender();
}

const ctx: Ctx = {
  cfg: config,
  db: openDb(config.dbPath),
  receiver,
  sender,
  payout: makePayout(config),
  price: makePriceProvider(config),
  now: () => Date.now(),
};

// A hosted mock copy can forward to a live copy (e.g. on the team's PC) while that one is online.
const upstream = config.fiberMode === 'mock'
  ? new Upstream({ allow: config.upstreamAllow, insecure: config.upstreamInsecure, initial: config.upstreamUrl || undefined })
  : undefined;
upstream?.start();

const server = createApp(ctx, upstream);
server.listen(config.port, config.host, () => {
  console.log(`Claimo listening on http://${config.host}:${config.port}`);
  console.log(`  Fiber: ${config.fiberMode}   Payout: ${config.payoutMode}   Price: ${config.priceSource}   DB: ${config.dbPath}`);
  if (config.fiberMode === 'mock') console.log('  MOCK MODE: payments and payouts are simulated. Nothing touches a real node.');
});

const guard = (name: string, fn: () => Promise<unknown>) => () => fn().catch((e) => console.error(`[${name}]`, e));
setInterval(guard('payments', () => refreshAwaiting(ctx)), 3_000).unref();
setInterval(guard('expiry', () => expireDue(ctx)), 30_000).unref();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
}
