import { randomBytes } from 'node:crypto';
import type { Cfg } from './config.ts';
import { isValidCkbAddress } from './ckbAddress.ts';

export interface Payout {
  validateAddress(address: string): boolean;
  send(address: string, shannons: number): Promise<{ txHash: string }>;
  /** Optional status for the admin endpoint (hot wallet address and balance). */
  info?(): Promise<Record<string, unknown>>;
}

const hrpFor = (network: string): 'ckt' | 'ckb' => (network === 'mainnet' ? 'ckb' : 'ckt');

export class MockPayout implements Payout {
  network: string;
  sent: { address: string; shannons: number; txHash: string }[] = [];
  failNext = false;
  constructor(network: string) {
    this.network = network;
  }
  validateAddress(address: string): boolean {
    return isValidCkbAddress(address, hrpFor(this.network));
  }
  async send(address: string, shannons: number) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('mock payout failure');
    }
    const txHash = '0x' + randomBytes(32).toString('hex');
    this.sent.push({ address, shannons, txHash });
    return { txHash };
  }
}

/**
 * On-chain payout from a hot wallet, using CCC (https://github.com/ckb-devrel/ccc).
 * The hot wallet is a normal CKB key. Fund its address with CKB; each claim spends from it
 * and returns change to it. Settled Fiber funds stay in the receiver channel, so this wallet
 * must be topped up separately.
 */
export class CkbPayout implements Payout {
  cfg: Cfg;
  ccc: any = null;
  client: any = null;
  signer: any = null;
  constructor(cfg: Cfg) {
    this.cfg = cfg;
  }

  validateAddress(address: string): boolean {
    return isValidCkbAddress(address, hrpFor(this.cfg.ckbNetwork));
  }

  async init() {
    if (this.signer) return;
    this.ccc = await import('@ckb-ccc/core');
    const { ccc } = this.ccc;
    this.client = this.cfg.ckbNetwork === 'mainnet' ? new ccc.ClientPublicMainnet() : new ccc.ClientPublicTestnet();
    const key = this.cfg.hotWalletKey.startsWith('0x') ? this.cfg.hotWalletKey : '0x' + this.cfg.hotWalletKey;
    this.signer = new ccc.SignerCkbPrivateKey(this.client, key);
  }

  async address(): Promise<string> {
    await this.init();
    return this.signer.getRecommendedAddress();
  }

  async balanceShannons(): Promise<bigint> {
    await this.init();
    return BigInt(await this.signer.getBalance());
  }

  async info() {
    const bal = await this.balanceShannons();
    return { network: this.cfg.ckbNetwork, address: await this.address(), balanceCkb: Number(bal) / 1e8 };
  }

  /** Build, fee-complete and (unless dryRun) broadcast a plain CKB transfer. */
  async send(address: string, shannons: number, opts: { dryRun?: boolean } = {}) {
    await this.init();
    const { ccc } = this.ccc;
    const to = await ccc.Address.fromString(address, this.client);
    const tx = ccc.Transaction.from({
      outputs: [{ lock: to.script, capacity: BigInt(shannons) }],
      outputsData: ['0x'],
    });
    await tx.completeInputsByCapacity(this.signer);
    await tx.completeFeeBy(this.signer);
    if (opts.dryRun) {
      const fee = BigInt(await tx.getFee(this.client));
      return { txHash: '', feeShannons: Number(fee) };
    }
    const txHash: string = await this.signer.sendTransaction(tx);
    return { txHash };
  }

  async waitCommitted(txHash: string, timeoutMs = 120_000): Promise<boolean> {
    await this.init();
    const r = await this.client.waitTransaction(txHash, 0, timeoutMs, 3000);
    return !!r && (r.status === 'committed' || r.status === 'Committed');
  }
}

export function makePayout(cfg: Cfg): Payout {
  return cfg.payoutMode === 'ckb' ? new CkbPayout(cfg) : new MockPayout(cfg.ckbNetwork);
}
