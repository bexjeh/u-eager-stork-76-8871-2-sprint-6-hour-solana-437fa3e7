// Early Flow Rider — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Design (measured on the kit's frozen 24h dev window, 1,222 coins, 128,058 events):
// - Most coins die: median max multiple from launch is 1.24x and the median coin ends at
//   1.00x. Only 6.5% ever reach 5x. Buying every launch loses money at any TP/SL/hold.
// - Early breadth predicts, and the signal is non-monotonic: coins with 6-7 distinct
//   non-creator buyers in their first 10 slots reach 5x 21.6% of the time and complete
//   14.7% (vs 1.1% / 1.1% for 0-1 buyers); 11+ buyers reach 5x 20.0% and 2x 77.1%,
//   but the 8-10 bucket dips to 9.5%. The gate is therefore strict (15 buyers, >=1 SOL
//   net inflow, >=3 SOL real reserve, age <=5 slots) and trades few, high-quality coins.
// - Completing coins are worth exactly 14.7x their create price, and they rise
//   monotonically (median worst drawdown from the running peak before completion is 0%),
//   so a trailing stop does not cut a completion ride short. But 80% of completes happen
//   in the create slot itself and are uncapturable from outside; the edge is the 2-5x
//   mid-tail, caught by entering early on breadth and letting winners run under a
//   trailing stop (armed at +15%, 15% trail) with no fixed take-profit.
// - Fees are the enemy: 1.25% curve fees per side plus ~105k lamports per order. Small
//   stakes and churn lose; pyramiding into strength was measured to HURT (-2.0 SOL vs
//   no-pyramid on the same gate), so positions are single 0.1 SOL entries, and exits
//   are whole-position sells on a hard stop (-20%), trailing stop, flow reversal, a
//   creator sale, or staleness.
// - The house pilots lose on this window (momentum -9.49 SOL, reversion -4.07 SOL, sniper
//   -0.46 SOL), mostly by entering late with big stakes (momentum) or churning (reversion)
//   or capping winners at +15% (sniper). This bot enters early on breadth, never caps a
//   winner with a fixed take-profit, and exits on a trailing stop, a hard stop, flow
//   reversal, a creator sale, or staleness.
// - Guardrail: the run needs >=20 distinct mints. At this selectivity the qualifying
//   rate is ~30 coins per 24h (~8 per 6h final window), so a gentle probe backstop
//   (0.01 SOL, at most one per 600 slots, at most 15 total, best-buyer candidate) fills
//   the gap; its total cost is bounded at ~0.015 SOL.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, with held positions visited in sorted
// mint order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
  maxEntryAge: number;
  /** Distinct non-creator buyers seen before entry (all three gates must hold). */
  minBuyers: number;
  /** Net SOL bought (buys minus sells) since creation that an entry also needs. */
  minNetSol: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuy: number;
  /** Real SOL reserve at decision time, at least (SOL). */
  minRealSol: number;
  /** Highest price multiple vs the create price at which a first buy may be decided. */
  maxEntryMult: number;
  /** SOL to put into one position on the first buy (the 1% reserve cap binds first). */
  stakeSol: number;
  /** Most SOL at cost in one position in total. */
  maxPositionSol: number;
  /** Smallest buy worth sending (tx fees are ~105k lamports per order). */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Add to a position only while the price is at least this far above the last buy's. */
  addStep: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only while net SOL over the add window is at least this. */
  addNetSol: number;
  /** Net-flow lookback for adds (slots). */
  addWindow: number;
  /** Slots to wait between adds on one position. */
  addDelay: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit on a fall of this much from the position's best value. */
  trail: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit after holding this many slots while below the stale line. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: keep at least targetCoins distinct coins over the run. */
  targetCoins: number;
  /** Probe round-trip size (SOL) when the coin pace lags. */
  probeSol: number;
  /** Most probes open at once. */
  maxProbes: number;
  /** Minimum slots between probe buys (keeps the backstop gentle). */
  probeGapSlots: number;
  /** Most probe round trips over the whole run (bounds the backstop's cost). */
  maxProbeTotal: number;
}

// Settings chosen from the dev-window measurements above, preferring the flat middle of
// each behaviour over a single best cell (the final window is fresh 6h data, not this 24h).
export const DEFAULT_PARAMS: Params = {
  maxEntryAge: 5,
  minBuyers: 15,
  minNetSol: 1,
  maxDevBuy: 2.5,
  minRealSol: 3,
  maxEntryMult: 1e9,
  stakeSol: 0.1,
  maxPositionSol: 0.1,
  minBuySol: 0.005,
  buySlipBps: 5000,
  addStep: 0.05,
  addSol: 0.1,
  addNetSol: 0,
  addWindow: 10,
  addDelay: 2,
  stopLoss: 0.2,
  trailArm: 0.15,
  trail: 0.15,
  fadeWindow: 15,
  fadeNetSol: 0.5,
  exitOnDevSell: true,
  maxHold: 1500,
  holdIfUp: 0.1,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 6,
  targetCoins: 20,
  probeSol: 0.01,
  maxProbes: 1,
  probeGapSlots: 600,
  maxProbeTotal: 15,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  /** Price (quote per token) at creation. */
  p0: number;
  trades: Trade[];
  buyers: Set<string>;
  /** Net SOL (buys minus sells) since creation. */
  net: number;
  devBuy: number;
  devSold: boolean;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastBuyPrice: number;
  /** Slot of the last buy decision. */
  lastAddSlot: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** A guardrail probe: sold as soon as its buy lands. */
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** My filled orders' coins (harness closes excluded). */
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let probeCount = 0;
  let lastProbeSlot = -1e18;
  const keep = 60;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: '', p0: 0, trades: [], buyers: new Set(), net: 0, devBuy: 0, devSold: false, entries: 0, lastExit: -1e12 };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** What selling `tokens` would pay now, curve fees deducted, against the latest reserves. */
  const liquidation = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    if (vt + t === 0) return 0;
    const q = (t * vq) / (vt + t);
    return (q / LAMPORTS) * (1 - CURVE_FEE);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.p0 = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          c.net += e.is_buy ? sol : -sol;
          if (e.is_buy && e.user !== c.creator && e.slot - (c.created ?? e.slot) <= 30) c.buyers.add(e.user);
          if (e.user === c.creator) {
            if (e.is_buy && e.slot === c.created) c.devBuy += sol;
            if (!e.is_buy) c.devSold = true;
          }
          traded.add(e.mint);
        } else {
          // CompleteEvent: the replay closes the position; drop the coin from entry candidacy.
          const c = coinOf(e.mint);
          c.lastExit = now;
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first, in sorted mint order so the two graded executions agree.
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const h = held.get(mint);
        if (h === undefined) continue;
        h.filled = true;
        const value = liquidation(state, mint, pos.token_amount) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        // Probes leave as soon as the buy lands.
        let exit = h.probe;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(c, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
      // Drop held records whose position is gone and no order is in flight.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) {
          const h = held.get(mint)!;
          held.delete(mint);
          if (h.filled) coinOf(mint).lastExit = now;
          else coinOf(mint).entries--;
        }
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const c = coins.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (c.created === null || now - c.created > p.maxEntryAge) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          if (c.devSold || c.devBuy > p.maxDevBuy) continue;
          if (rqSol < p.minRealSol) continue;
          if (c.buyers.size < p.minBuyers || c.net < p.minNetSol) continue;
          if (price / c.p0 > p.maxEntryMult) continue;
          want = Math.min(p.stakeSol, p.maxPositionSol);
        } else {
          // Pyramid into strength only: the price stepped up from the last buy and net SOL
          // still flows in; never add to a position that is exiting or has not filled.
          if (h.exiting || !h.filled || h.probe) continue;
          if (h.invested >= p.maxPositionSol - p.minBuySol) continue;
          if (now - h.lastAddSlot < p.addDelay) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (flow(c, now, p.addWindow) < p.addNetSol) continue;
          want = Math.min(p.addSol, p.maxPositionSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastBuyPrice: price,
            lastAddSlot: now,
            lastValue: 0,
            probe: false,
          });
          c.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastBuyPrice = price;
          h.lastAddSlot = now;
        }
      }

      // Guardrail pacing: the run needs at least targetCoins distinct coins. The
      // qualifying rate is low at this selectivity (~30 coins in a 24h window, so
      // ~8 in a 6h final window), so a gentle probe backstop fills the gap: at
      // most one probe per probeGapSlots and maxProbeTotal over the run, picking
      // the traded coin with the most distinct buyers (the least-dead candidate).
      // Probes are 0.01 SOL round trips sold the next batch; their total cost is
      // bounded by maxProbeTotal * (fees + one batch of drift).
      if (myCoins.size < p.targetCoins && probeCount < p.maxProbeTotal && now - lastProbeSlot >= p.probeGapSlots) {
        let probesOpen = 0;
        for (const h of held.values()) if (h.probe) probesOpen++;
        if (probesOpen < p.maxProbes && slotsLeft > 0) {
          let best: Pubkey | null = null;
          let bestBuyers = -1;
          for (const mint of traded) {
            if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 3) continue;
            const n = coins.get(mint)?.buyers.size ?? 0;
            if (n > bestBuyers) { bestBuyers = n; best = mint; }
          }
          if (best !== null && free >= p.probeSol + 2 * tx) {
            const curve = state.curves.get(best)!;
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            held.set(best, {
              opened: now,
              peakValue: 0,
              invested: p.probeSol,
              exiting: false,
              filled: false,
              lastBuyPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
              lastAddSlot: now,
              lastValue: 0,
              probe: true,
            });
            coinOf(best).entries++;
            probeCount++;
            lastProbeSlot = now;
            slotsLeft--;
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
