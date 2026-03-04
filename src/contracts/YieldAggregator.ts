import {
    Address,
    Blockchain,
    BytesWriter,
    Calldata,
    NetEvent,
    OP_NET,
    Revert,
} from '@btc-vision/btc-runtime/runtime';
import { StoredMapU256 } from '@btc-vision/btc-runtime/runtime/storage/maps/StoredMapU256';
import { u256 } from '@btc-vision/as-bignum/assembly';

// ─── CONSTANTS ───────────────────────────────────────────────────
const PRECISION:          u64 = 1_000_000;
const SHARES_BASE:        u64 = 1_000_000_000; // 1e9

// Strategy allocations (basis points, total 10000)
const ALLOC_PERPFORGE:    u64 = 4000; // 40%
const ALLOC_YIELDBONDS:   u64 = 3500; // 35%
const ALLOC_FLASHLOAN:    u64 = 2500; // 25%
const BPS_BASE:           u64 = 10_000;

// APY estimates per strategy (scaled x1000, e.g. 5420 = 5.42%)
const APY_PERPFORGE:      u64 = 8200;  // 8.2%
const APY_YIELDBONDS:     u64 = 5400;  // 5.4%
const APY_FLASHLOAN:      u64 = 3800;  // 3.8%

// Performance fee: 10%
const PERF_FEE_BPS:       u64 = 1000;

// ─── STORAGE POINTERS ────────────────────────────────────────────
const pShares:            u16 = Blockchain.nextPointer;
const pTotalShares:       u16 = Blockchain.nextPointer;
const pTotalAssets:       u16 = Blockchain.nextPointer;
const pAllocPerpForge:    u16 = Blockchain.nextPointer;
const pAllocYieldBonds:   u16 = Blockchain.nextPointer;
const pAllocFlashLoan:    u16 = Blockchain.nextPointer;
const pHarvestedTotal:    u16 = Blockchain.nextPointer;
const pPerfFees:          u16 = Blockchain.nextPointer;
const pLastHarvestBlock:  u16 = Blockchain.nextPointer;
const pTotalDeposits:     u16 = Blockchain.nextPointer;
const pTotalWithdraws:    u16 = Blockchain.nextPointer;
const pOwner:             u16 = Blockchain.nextPointer;
const pPaused:            u16 = Blockchain.nextPointer;

// ─── HELPERS ─────────────────────────────────────────────────────
function addrToU256(addr: Address): u256 {
    return u256.fromBytes(changetype<Uint8Array>(addr), true);
}
function u256ToAddr(val: u256): Address {
    const bytes = val.toBytes();
    const addr = new Uint8Array(32);
    for (let i = 0; i < 32; i++) addr[i] = bytes[i];
    return changetype<Address>(addr);
}

// ─── EVENTS ──────────────────────────────────────────────────────
class DepositEvent extends NetEvent {
    constructor(user: Address, amount: u256, shares: u256) {
        const w = new BytesWriter(32 + 32 + 32);
        w.writeAddress(user);
        w.writeU256(amount);
        w.writeU256(shares);
        super('Deposit', w);
    }
}

class WithdrawEvent extends NetEvent {
    constructor(user: Address, amount: u256, shares: u256) {
        const w = new BytesWriter(32 + 32 + 32);
        w.writeAddress(user);
        w.writeU256(amount);
        w.writeU256(shares);
        super('Withdraw', w);
    }
}

class HarvestEvent extends NetEvent {
    constructor(harvester: Address, yield_: u256, fee: u256) {
        const w = new BytesWriter(32 + 32 + 32);
        w.writeAddress(harvester);
        w.writeU256(yield_);
        w.writeU256(fee);
        super('Harvest', w);
    }
}

class RebalanceEvent extends NetEvent {
    constructor(perpforge: u256, yieldbonds: u256, flashloan: u256) {
        const w = new BytesWriter(32 + 32 + 32);
        w.writeU256(perpforge);
        w.writeU256(yieldbonds);
        w.writeU256(flashloan);
        super('Rebalance', w);
    }
}

// ─── CONTRACT ────────────────────────────────────────────────────
@final
export class YieldAggregator extends OP_NET {

    private readonly KEY: u256 = u256.fromU32(1);

    // Per-user
    private sharesMap:      StoredMapU256 = new StoredMapU256(pShares);

    // Global
    private totalShares:    StoredMapU256 = new StoredMapU256(pTotalShares);
    private totalAssets:    StoredMapU256 = new StoredMapU256(pTotalAssets);
    private allocPerpForge: StoredMapU256 = new StoredMapU256(pAllocPerpForge);
    private allocYieldBonds:StoredMapU256 = new StoredMapU256(pAllocYieldBonds);
    private allocFlashLoan: StoredMapU256 = new StoredMapU256(pAllocFlashLoan);
    private harvestedTotal: StoredMapU256 = new StoredMapU256(pHarvestedTotal);
    private perfFees:       StoredMapU256 = new StoredMapU256(pPerfFees);
    private lastHarvest:    StoredMapU256 = new StoredMapU256(pLastHarvestBlock);
    private totalDeps:      StoredMapU256 = new StoredMapU256(pTotalDeposits);
    private totalWiths:     StoredMapU256 = new StoredMapU256(pTotalWithdraws);
    private ownerStore:     StoredMapU256 = new StoredMapU256(pOwner);
    private pausedStore:    StoredMapU256 = new StoredMapU256(pPaused);

    // ── helpers ──────────────────────────────────────────────────

    private isPaused(): bool {
        return !u256.eq(this.pausedStore.get(this.KEY), u256.Zero);
    }

    private assertNotPaused(): void {
        if (this.isPaused()) throw new Revert('Vault paused');
    }

    // Convert assets to shares
    private assetsToShares(assets: u256): u256 {
        const ts = this.totalShares.get(this.KEY);
        const ta = this.totalAssets.get(this.KEY);
        if (u256.eq(ts, u256.Zero) || u256.eq(ta, u256.Zero)) {
            // First deposit: 1:1 scaled by SHARES_BASE
            return u256.mul(assets, u256.fromU64(SHARES_BASE));
        }
        // shares = assets * totalShares / totalAssets
        return u256.div(u256.mul(assets, ts), ta);
    }

    // Convert shares to assets
    private sharesToAssets(shares: u256): u256 {
        const ts = this.totalShares.get(this.KEY);
        const ta = this.totalAssets.get(this.KEY);
        if (u256.eq(ts, u256.Zero)) return u256.Zero;
        // assets = shares * totalAssets / totalShares
        return u256.div(u256.mul(shares, ta), ts);
    }

    // Simulate yield accrual since last harvest
    private pendingYield(): u256 {
        const ta = this.totalAssets.get(this.KEY);
        if (u256.eq(ta, u256.Zero)) return u256.Zero;

        const lastBlock = this.lastHarvest.get(this.KEY);
        const currentBlock = u256.fromU64(Blockchain.block.number);
        if (u256.ge(lastBlock, currentBlock)) return u256.Zero;

        const elapsed = u256.sub(currentBlock, lastBlock);

        // Blended APY = 40%*8.2 + 35%*5.4 + 25%*3.8 = 3.28+1.89+0.95 = 6.12%
        // Per block: 6.12% / 52560 = ~0.0001164% → 1164 / 1_000_000_000
        const BLENDED_RATE: u256 = u256.fromU64(1164);
        const RATE_SCALE:   u256 = u256.fromU64(1_000_000_000);

        return u256.div(
            u256.mul(u256.mul(ta, BLENDED_RATE), elapsed),
            RATE_SCALE
        );
    }

    // ── deployment ───────────────────────────────────────────────

    public override onDeployment(_calldata: Calldata): void {
        this.ownerStore.set(this.KEY, addrToU256(Blockchain.tx.sender));
        this.pausedStore.set(this.KEY, u256.Zero);
        this.totalShares.set(this.KEY, u256.Zero);
        this.totalAssets.set(this.KEY, u256.Zero);
        this.harvestedTotal.set(this.KEY, u256.Zero);
        this.perfFees.set(this.KEY, u256.Zero);
        this.totalDeps.set(this.KEY, u256.Zero);
        this.totalWiths.set(this.KEY, u256.Zero);
        this.lastHarvest.set(this.KEY, u256.fromU64(Blockchain.block.number));
        // Set default allocations
        this.allocPerpForge.set(this.KEY, u256.fromU64(ALLOC_PERPFORGE));
        this.allocYieldBonds.set(this.KEY, u256.fromU64(ALLOC_YIELDBONDS));
        this.allocFlashLoan.set(this.KEY, u256.fromU64(ALLOC_FLASHLOAN));
    }

    // ── deposit ──────────────────────────────────────────────────

    private deposit(calldata: Calldata): BytesWriter {
        this.assertNotPaused();
        const amount = calldata.readU256();
        if (u256.eq(amount, u256.Zero)) throw new Revert('Amount must be > 0');

        const user = Blockchain.tx.sender;
        const uk = addrToU256(user);

        const shares = this.assetsToShares(amount);

        // Update user shares
        this.sharesMap.set(uk, u256.add(this.sharesMap.get(uk), shares));

        // Update totals
        this.totalShares.set(this.KEY, u256.add(this.totalShares.get(this.KEY), shares));
        this.totalAssets.set(this.KEY, u256.add(this.totalAssets.get(this.KEY), amount));
        this.totalDeps.set(this.KEY, u256.add(this.totalDeps.get(this.KEY), amount));

        this.emitEvent(new DepositEvent(user, amount, shares));

        const w = new BytesWriter(64);
        w.writeU256(shares);
        w.writeU256(this.sharesMap.get(uk));
        return w;
    }

    // ── withdraw ─────────────────────────────────────────────────

    private withdraw(calldata: Calldata): BytesWriter {
        this.assertNotPaused();
        const shares = calldata.readU256();
        if (u256.eq(shares, u256.Zero)) throw new Revert('Shares must be > 0');

        const user = Blockchain.tx.sender;
        const uk = addrToU256(user);

        const userShares = this.sharesMap.get(uk);
        if (u256.lt(userShares, shares)) throw new Revert('Insufficient shares');

        const assets = this.sharesToAssets(shares);

        // Update user shares
        this.sharesMap.set(uk, u256.sub(userShares, shares));

        // Update totals
        const ts = this.totalShares.get(this.KEY);
        const ta = this.totalAssets.get(this.KEY);
        this.totalShares.set(this.KEY, u256.gt(ts, shares) ? u256.sub(ts, shares) : u256.Zero);
        this.totalAssets.set(this.KEY, u256.gt(ta, assets) ? u256.sub(ta, assets) : u256.Zero);
        this.totalWiths.set(this.KEY, u256.add(this.totalWiths.get(this.KEY), assets));

        this.emitEvent(new WithdrawEvent(user, assets, shares));

        const w = new BytesWriter(64);
        w.writeU256(assets);
        w.writeU256(this.sharesMap.get(uk));
        return w;
    }

    // ── harvest ──────────────────────────────────────────────────

    private harvest(): BytesWriter {
        const yield_ = this.pendingYield();
        const harvester = Blockchain.tx.sender;

        if (u256.eq(yield_, u256.Zero)) {
            const w = new BytesWriter(32);
            w.writeU256(u256.Zero);
            return w;
        }

        // Performance fee
        const fee = u256.div(
            u256.mul(yield_, u256.fromU64(PERF_FEE_BPS)),
            u256.fromU64(BPS_BASE)
        );
        const netYield = u256.gt(yield_, fee) ? u256.sub(yield_, fee) : u256.Zero;

        // Add net yield to assets (increases share price)
        this.totalAssets.set(this.KEY, u256.add(this.totalAssets.get(this.KEY), netYield));
        this.harvestedTotal.set(this.KEY, u256.add(this.harvestedTotal.get(this.KEY), yield_));
        this.perfFees.set(this.KEY, u256.add(this.perfFees.get(this.KEY), fee));
        this.lastHarvest.set(this.KEY, u256.fromU64(Blockchain.block.number));

        this.emitEvent(new HarvestEvent(harvester, yield_, fee));

        const w = new BytesWriter(64);
        w.writeU256(netYield);
        w.writeU256(fee);
        return w;
    }

    // ── rebalance ────────────────────────────────────────────────

    private rebalance(calldata: Calldata): BytesWriter {
        const newPerpForge  = calldata.readU256();
        const newYieldBonds = calldata.readU256();
        const newFlashLoan  = calldata.readU256();

        // Validate: must sum to 10000 bps
        const total = u256.add(u256.add(newPerpForge, newYieldBonds), newFlashLoan);
        if (!u256.eq(total, u256.fromU64(BPS_BASE))) throw new Revert('Allocations must sum to 10000');

        this.allocPerpForge.set(this.KEY, newPerpForge);
        this.allocYieldBonds.set(this.KEY, newYieldBonds);
        this.allocFlashLoan.set(this.KEY, newFlashLoan);

        this.emitEvent(new RebalanceEvent(newPerpForge, newYieldBonds, newFlashLoan));

        const w = new BytesWriter(32);
        w.writeU256(total);
        return w;
    }

    // ── getVaultInfo ─────────────────────────────────────────────

    private getVaultInfo(): BytesWriter {
        const ta   = this.totalAssets.get(this.KEY);
        const ts   = this.totalShares.get(this.KEY);
        const harv = this.harvestedTotal.get(this.KEY);
        const fees = this.perfFees.get(this.KEY);
        const pf   = this.allocPerpForge.get(this.KEY);
        const yb   = this.allocYieldBonds.get(this.KEY);
        const fl   = this.allocFlashLoan.get(this.KEY);
        const pend = this.pendingYield();
        const td   = this.totalDeps.get(this.KEY);
        const tw   = this.totalWiths.get(this.KEY);

        const w = new BytesWriter(320);
        w.writeU256(ta);
        w.writeU256(ts);
        w.writeU256(harv);
        w.writeU256(fees);
        w.writeU256(pf);
        w.writeU256(yb);
        w.writeU256(fl);
        w.writeU256(pend);
        w.writeU256(td);
        w.writeU256(tw);
        return w;
    }

    // ── getUserInfo ──────────────────────────────────────────────

    private getUserInfo(calldata: Calldata): BytesWriter {
        const addrVal = calldata.readU256();
        const user: Address = u256ToAddr(addrVal);
        const uk = addrToU256(user);

        const shares = this.sharesMap.get(uk);
        const assets = this.sharesToAssets(shares);

        // Share price = totalAssets / totalShares * SHARES_BASE
        const ts = this.totalShares.get(this.KEY);
        const ta = this.totalAssets.get(this.KEY);
        const sharePrice = u256.eq(ts, u256.Zero)
            ? u256.fromU64(SHARES_BASE)
            : u256.div(u256.mul(ta, u256.fromU64(SHARES_BASE)), ts);

        const w = new BytesWriter(96);
        w.writeU256(shares);
        w.writeU256(assets);
        w.writeU256(sharePrice);
        return w;
    }

    // ── previewDeposit ───────────────────────────────────────────

    private previewDeposit(calldata: Calldata): BytesWriter {
        const amount = calldata.readU256();
        const shares = this.assetsToShares(amount);
        const w = new BytesWriter(32);
        w.writeU256(shares);
        return w;
    }

    // ── previewWithdraw ──────────────────────────────────────────

    private previewWithdraw(calldata: Calldata): BytesWriter {
        const shares = calldata.readU256();
        const assets = this.sharesToAssets(shares);
        const w = new BytesWriter(32);
        w.writeU256(assets);
        return w;
    }

    // ── setPaused ────────────────────────────────────────────────

    private setPaused(val: u256): BytesWriter {
        this.pausedStore.set(this.KEY, val);
        const w = new BytesWriter(32);
        w.writeU256(val);
        return w;
    }

    // ── collectFees ──────────────────────────────────────────────

    private collectFees(): BytesWriter {
        const fees = this.perfFees.get(this.KEY);
        this.perfFees.set(this.KEY, u256.Zero);
        const w = new BytesWriter(32);
        w.writeU256(fees);
        return w;
    }

    // ── ROUTER ───────────────────────────────────────────────────
    public override execute(method: u32, calldata: Calldata): BytesWriter {
        switch (method) {
            case 0x59414731: return this.deposit(calldata);          // YAG1
            case 0x59414732: return this.withdraw(calldata);         // YAG2
            case 0x59414733: return this.harvest();                  // YAG3
            case 0x59414734: return this.rebalance(calldata);        // YAG4
            case 0x59414735: return this.getVaultInfo();             // YAG5
            case 0x59414736: return this.getUserInfo(calldata);      // YAG6
            case 0x59414737: return this.previewDeposit(calldata);   // YAG7
            case 0x59414738: return this.previewWithdraw(calldata);  // YAG8
            case 0x59414739: return this.setPaused(u256.fromU32(1)); // YAG9
            case 0x59414740: return this.setPaused(u256.Zero);       // YAGA
            case 0x59414741: return this.collectFees();              // YAGB
            default: throw new Revert('Unknown method');
        }
    }
}
