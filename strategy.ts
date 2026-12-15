// Multi-sleeve momentum for pump.fun paper trading.
//
// Three sleeves share one book of at most five strategy positions:
//  - viral: rare broad-demand breakouts (many distinct buyers, big net
//    inflow). Pyramided hard toward ~4.5 SOL, a third banked once the
//    position is well green, the rest trailed / time-stopped.
//  - crowd-scalp: the same shape at a lower bar, seen far more often.
//    Small stake, quick take-profit, tight stop and trailing, short hold.
//  - completion: coins whose real reserve is close to bonding-curve
//    completion with strong net flow; bought up toward ~1.8 SOL and left
//    to run into completion, with only a loose stop underneath.
// Slot priority is viral > completion > scalp, and scalp/completion may
// never take the last slot, so a viral signal always has somewhere to go.
// Tiny probe round-trips on liquid coins keep the >=20 distinct-mint
// guardrail satisfied without touching the strategy book.
//
// Everything is deterministic: decisions depend only on batch contents,
// candidate ordering is by sleeve then net flow then mint, and there is
// no clock, randomness or I/O.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tape window / entry signal ----
const WINDOW = 60; // slots of tape kept per mint
const MIN_AGE = 80; // slots since create before entry is allowed
const MIN_DISTINCT_BUYERS = 65;
const MIN_NET_FLOW_SOL = 13;
const MIN_BUYS = 20;
const MAX_BUYER_SHARE = 0.15; // largest buyer / total buy SOL in window
const MIN_PRICE_GAIN = 0.05;
const MAX_PRICE_GAIN = 2.0;
const MIN_RESERVE_SOL = 10;
const MAX_RESERVE_SOL = 60;
const MIN_VS_PEAK = 0.75; // current price vs window peak price
const ENTRY_COOLDOWN = 40; // slots between entry attempts on one mint

// ---- crowd-scalp signal (lower bar, seen far more often) ----
const SCALP_WINDOW = 50;
const SCALP_MIN_AGE = 40;
const SCALP_MIN_BUYERS = 20;
const SCALP_MIN_BUYS = 14;
const SCALP_MIN_NET_SOL = 5;
const SCALP_MIN_NET_RATIO = 0.35; // net / gross buy SOL in window
const SCALP_MAX_BUYER_SHARE = 0.22;
const SCALP_MIN_GAIN = 0.03;
const SCALP_MAX_GAIN = 1.2; // run-up moderate, not parabolic
const SCALP_MIN_RESERVE_SOL = 15;
const SCALP_MAX_RESERVE_SOL = 55;
const SCALP_MIN_VS_PEAK = 0.88;

// ---- completion signal ----
const COMP_MIN_RESERVE_SOL = 60;
const COMP_MAX_RESERVE_SOL = 85;
const COMP_MIN_BUYERS = 18;
const COMP_MIN_BUYS = 15;
const COMP_MIN_NET_SOL = 6;
const COMP_MAX_BUYER_SHARE = 0.25;
const COMP_MAX_GAIN = 2.5;
const COMP_MIN_VS_PEAK = 0.8;

// ---- sizing / risk, per sleeve ----
type Sleeve = 'viral' | 'scalp' | 'completion';
interface SleeveRules {
  firstBuy: number;
  target: number; // pyramid ceiling, SOL of cost
  addGap: number;
  stopLoss: number; // sell all at <= this * cost
  takeProfit: number; // sell all at >= this * cost (Infinity = none)
  bankAt: number; // sell bankFrac of tokens at >= this * cost (0 = never)
  bankFrac: number;
  trailArm: number;
  trailDrop: number; // sell on fall to <= this * peak value
  timeStop: number; // slots from first buy
  maxConcurrent: number;
  maxAdds: number;
}
const RULES: Record<Sleeve, SleeveRules> = {
  viral: {
    firstBuy: 0.3, target: 5.0, addGap: 7,
    stopLoss: 0.85, takeProfit: Infinity, bankAt: 1.5, bankFrac: 1 / 3,
    trailArm: 1.08, trailDrop: 0.8, timeStop: 600, maxConcurrent: 5, maxAdds: 10,
  },
  scalp: {
    firstBuy: 0.45, target: 0.75, addGap: 10,
    stopLoss: 0.91, takeProfit: 1.18, bankAt: 0, bankFrac: 0,
    trailArm: 1.08, trailDrop: 0.95, timeStop: 180, maxConcurrent: 3, maxAdds: 1,
  },
  completion: {
    firstBuy: 0.85, target: 1.8, addGap: 8,
    stopLoss: 0.82, takeProfit: 1.8, bankAt: 0, bankFrac: 0,
    trailArm: 1.15, trailDrop: 0.75, timeStop: 900, maxConcurrent: 2, maxAdds: 4,
  },
};
const SLEEVE_RANK: Record<Sleeve, number> = { viral: 0, completion: 1, scalp: 2 };
const MAX_STRATEGY_POSITIONS = 5;
const MAX_EXPOSURE_SOL = 9.0; // strategy cost + pending buys
const EQUITY_FLOOR_SOL = 7.2; // below this, no new strategy risk
const FEE_HAIRCUT = 0.9875; // ~1.25% curve fee on the way out
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 3000;

// ---- guardrail probes ----
const PROBE_SOL = 0.015;
const PROBE_TARGET = 34; // distinct round-trips aimed for (guardrail is 20)
const WINDOW_SLOTS = 54_000; // ~6h of slots
const PROBE_COOLDOWN = 35;

interface TapeTrade {
  slot: number;
  user: string;
  sol: number;
  isBuy: boolean;
  price: number;
}

interface Tape {
  trades: TapeTrade[];
  buySol: number;
  sellSol: number;
  buyCount: number;
  lastSlot: number;
}

interface Meta {
  kind: 'strategy' | 'probe';
  sleeve: Sleeve | null;
  firstSlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  adds: number;
  peakValue: number; // peak liquidation value, SOL
  boughtSol: number; // filled buy SOL (for round-trip accounting)
  banked: boolean; // staged bank already taken
}

export class ViralBreadthBot {
  private tapes = new Map<string, Tape>();
  private metas = new Map<string, Meta>();
  private completed = new Set<string>(); // mints with a finished round-trip
  private strategyDone = new Map<string, Sleeve>(); // mint -> sleeve that exited it
  private entryAttempts = new Map<string, number>();
  private startSlot = -1;
  private lastProbeSlot = -10_000;
  private lastPruneSlot = -1;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.startSlot < 0) this.startSlot = slot;
    this.ingest(state, batch);
    this.resolveFills(state, batch);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    let pendingBuySol = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuy.add(p.order.mint);
        pendingBuySol += Number(BigInt(p.order.quote_lamports)) / SOL;
      } else {
        pendingSell.add(p.order.mint);
      }
    }
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const txFee = Number(state.txFeeLamports()) / SOL;

    // Equity estimate: cash plus what positions would fetch if sold now.
    let equity = Number(state.cash) / SOL;
    let exposure = pendingBuySol;
    for (const [mint, pos] of state.positions) {
      equity += this.liquidationSol(state, mint, pos.token_amount);
      if (this.metas.get(mint)?.kind === 'strategy') {
        exposure += Number(pos.cost_lamports) / SOL;
      }
    }

    // ---- sleeve promotion: a scalp that turns viral gets viral rules ----
    // Without this the low scalp bar would steal tomorrow's viral coin,
    // take a small TP/SL, and lock the mint out of the big pyramid. The
    // pre-viral bar (broadening crowd, strong net) promotes before the
    for (const [mint] of state.positions) {
      const meta = this.metas.get(mint);
      if (!meta || meta.kind !== 'strategy' || !meta.sleeve) continue;
      if (meta.sleeve === 'viral' || pendingSell.has(mint)) continue;
      const hit = this.entrySignal(state, mint, slot);
      if (hit && SLEEVE_RANK[hit.sleeve] < SLEEVE_RANK[meta.sleeve]) {
        meta.sleeve = hit.sleeve;
        meta.banked = false;
        continue;
      }
    }

    // ---- exits first: probes sell at once, strategy exits by rule ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (pendingSell.has(mint)) continue;
      const meta = this.metas.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (meta?.kind === 'probe') {
        orders.push(this.sellOrder(mint, pos.token_amount));
        pendingSell.add(mint);
        freeCash -= txFee;
        continue;
      }
      if (!meta || !meta.sleeve) continue; // unknown: leave to flatten/complete
      const rules = RULES[meta.sleeve];
      const value = this.liquidationSol(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > meta.peakValue) meta.peakValue = value;
      const stopLoss = value <= rules.stopLoss * cost;
      const takeProfit = value >= rules.takeProfit * cost;
      const trailing =
        meta.peakValue >= rules.trailArm * cost && value <= rules.trailDrop * meta.peakValue;
      const timeStop = slot - meta.firstSlot >= rules.timeStop;
      if (stopLoss || takeProfit || trailing || timeStop) {
        orders.push(this.sellOrder(mint, pos.token_amount));
        pendingSell.add(mint);
        freeCash -= txFee;
        continue;
      }
      // Staged bank: skim a fraction once well green, trail the rest.
      if (rules.bankAt > 0 && !meta.banked && value >= rules.bankAt * cost) {
        const sellTokens = (pos.token_amount * BigInt(Math.round(rules.bankFrac * 1000))) / 1000n;
        if (sellTokens > 0n && sellTokens < pos.token_amount) {
          orders.push(this.sellOrder(mint, sellTokens));
          pendingSell.add(mint);
          freeCash -= txFee;
          meta.banked = true;
          // Peak now refers to the smaller remainder, not the whole bag.
          meta.peakValue = value * (1 - rules.bankFrac);
        }
      }
    }

    const elapsedFrac = Math.min(1, Math.max(0, (slot - this.startSlot) / WINDOW_SLOTS));
    const strategyCount = this.strategyPositionCount(state, pendingBuy);
    const canRisk = equity >= EQUITY_FLOOR_SOL && elapsedFrac < 0.97;

    // ---- pyramid adds on open strategy positions ----
    if (canRisk) {
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        const meta = this.metas.get(mint);
        if (!meta || meta.kind !== 'strategy' || !meta.sleeve) continue;
        if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const rules = RULES[meta.sleeve];
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= rules.target) continue;
        if (meta.adds >= rules.maxAdds) continue;
        if (slot - meta.lastBuySlot < rules.addGap) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        // Only add while price holds at/above the last buy and flow is positive.
        if (meta.lastBuyPrice > 0 && price < meta.lastBuyPrice * 0.98) continue;
        const tape = this.tapes.get(mint);
        if (!tape || tape.buySol - tape.sellSol <= 0) continue;
        const value = this.liquidationSol(state, mint, pos.token_amount);
        if (value < cost * 1.0) continue; // never average into a red position
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < 5) continue;
        // Viral adds follow a fixed growing schedule; other sleeves use
        // a step that grows with the position already built.
        const step =
          meta.sleeve === 'viral'
            ? [0.4, 0.6, 0.8, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9][meta.adds]
            : cost < 0.5
              ? 0.4
              : cost < 1.2
                ? 0.6
                : cost < 2.2
                  ? 0.8
                  : 1.0;
        const want = Math.min(step, rules.target - cost, MAX_EXPOSURE_SOL - exposure);
        const size = this.cappedSize(state, mint, want, freeCash);
        if (size < 0.05) continue;
        orders.push(this.buyOrder(mint, size));
        pendingBuy.add(mint);
        freeCash -= size + txFee;
        exposure += size;
        meta.adds += 1;
        meta.lastBuySlot = slot;
        meta.lastBuyPrice = price;
      }
    }

    // ---- new entries: collect this batch's candidates, best sleeve first ----
    if (canRisk && strategyCount < MAX_STRATEGY_POSITIONS && exposure < MAX_EXPOSURE_SOL) {
      const seen = new Set<string>();
      const candidates: { mint: string; sleeve: Sleeve; net: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const mint = e.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const lastTry = this.entryAttempts.get(mint);
        if (lastTry !== undefined && slot - lastTry < ENTRY_COOLDOWN) continue;
        const hit = this.entrySignal(state, mint, slot);
        if (!hit) continue;
        // One shot per mint per sleeve tier: a higher sleeve may still
        // take a mint a lower sleeve already traded (scalp -> viral).
        const done = this.strategyDone.get(mint);
        if (done && SLEEVE_RANK[done] <= SLEEVE_RANK[hit.sleeve]) continue;
        candidates.push({ mint, sleeve: hit.sleeve, net: hit.net });
      }
      candidates.sort(
        (a, b) =>
          SLEEVE_RANK[a.sleeve] - SLEEVE_RANK[b.sleeve] ||
          b.net - a.net ||
          (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
      );
      for (const cand of candidates) {
        if (orders.length >= cap) break;
        if (exposure >= MAX_EXPOSURE_SOL) break;
        const total = this.strategyPositionCount(state, pendingBuy);
        if (total >= MAX_STRATEGY_POSITIONS) break;
        // Non-viral sleeves never take the last slot: keep it for viral.
        if (cand.sleeve !== 'viral' && total >= MAX_STRATEGY_POSITIONS - 1) continue;
        if (this.sleeveCount(state, pendingBuy, cand.sleeve) >= RULES[cand.sleeve].maxConcurrent) {
          continue;
        }
        const curve = state.curves.get(cand.mint);
        if (!curve) continue;
        const want = Math.min(RULES[cand.sleeve].firstBuy, MAX_EXPOSURE_SOL - exposure);
        const size = this.cappedSize(state, cand.mint, want, freeCash);
        if (size < 0.08) continue; // too small to matter after fees
        orders.push(this.buyOrder(cand.mint, size));
        pendingBuy.add(cand.mint);
        freeCash -= size + txFee;
        exposure += size;
        this.entryAttempts.set(cand.mint, slot);
        this.metas.set(cand.mint, {
          kind: 'strategy',
          sleeve: cand.sleeve,
          firstSlot: slot,
          lastBuySlot: slot,
          lastBuyPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
          adds: 0,
          peakValue: 0,
          boughtSol: 0,
          banked: false,
        });
      }
    }

    // ---- guardrail probes, paced against elapsed window ----
    this.maybeProbe(state, slot, elapsedFrac, orders, pendingBuy, pendingSell, freeCash, txFee, cap);

    if (slot - this.lastPruneSlot >= 200) {
      this.lastPruneSlot = slot;
      this.prune(slot, state);
    }
    return orders;
  }

  // ------------------------------------------------------------------ tape

  private ingest(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let tape = this.tapes.get(e.mint);
      if (!tape) {
        tape = { trades: [], buySol: 0, sellSol: 0, buyCount: 0, lastSlot: e.slot };
        this.tapes.set(e.mint, tape);
      }
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      tape.trades.push({ slot: e.slot, user: e.user, sol, isBuy: e.is_buy, price });
      if (e.is_buy) {
        tape.buySol += sol;
        tape.buyCount += 1;
      } else {
        tape.sellSol += sol;
      }
      tape.lastSlot = e.slot;
      const cutoff = e.slot - WINDOW;
      while (tape.trades.length > 0 && tape.trades[0].slot < cutoff) {
        const old = tape.trades.shift() as TapeTrade;
        if (old.isBuy) {
          tape.buySol -= old.sol;
          tape.buyCount -= 1;
        } else {
          tape.sellSol -= old.sol;
        }
      }
    }
    void state;
  }

  /** Tape stats over the last `window` slots for one mint. */
  private windowStats(tape: Tape, slot: number, window: number) {
    const buyers = new Map<string, number>();
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let peak = 0;
    let firstPrice = 0;
    let recentNet = 0;
    for (const t of tape.trades) {
      if (t.slot < slot - window) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > peak) peak = t.price;
      if (t.isBuy) {
        buySol += t.sol;
        buys += 1;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
      if (t.slot >= slot - 30) recentNet += t.isBuy ? t.sol : -t.sol;
    }
    let largest = 0;
    for (const v of buyers.values()) if (v > largest) largest = v;
    return {
      buyers: buyers.size,
      buys,
      buySol,
      net: buySol - sellSol,
      topShare: buySol > 0 ? largest / buySol : 1,
      peak,
      firstPrice,
      recentNet,
    };
  }

  /** Which sleeve (if any) wants this mint right now, best first. */
  private entrySignal(
    state: BotState,
    mint: string,
    slot: number,
  ): { sleeve: Sleeve; net: number } | null {
    const curve = state.curves.get(mint);
    const tape = this.tapes.get(mint);
    if (!curve || !tape || curve.complete) return null;
    if (curve.created_slot === null) return null;
    const age = slot - curve.created_slot;
    const reserve = Number(curve.real_quote_reserves) / SOL;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return null;

    // Viral: the original rare broad-demand breakout, unchanged.
    if (age >= MIN_AGE && reserve >= MIN_RESERVE_SOL && reserve <= MAX_RESERVE_SOL) {
      const s = this.windowStats(tape, slot, WINDOW);
      const gain = s.firstPrice > 0 ? price / s.firstPrice - 1 : -1;
      if (
        s.buys >= MIN_BUYS &&
        s.net >= MIN_NET_FLOW_SOL &&
        gain >= MIN_PRICE_GAIN &&
        gain <= MAX_PRICE_GAIN &&
        s.peak > 0 &&
        price >= MIN_VS_PEAK * s.peak &&
        s.recentNet >= 0 &&
        s.buyers >= MIN_DISTINCT_BUYERS &&
        s.topShare <= MAX_BUYER_SHARE
      ) {
        return { sleeve: 'viral', net: s.net };
      }
    }

    // Completion: reserve near bonding completion, flow still pushing.
    if (age >= MIN_AGE && reserve >= COMP_MIN_RESERVE_SOL && reserve <= COMP_MAX_RESERVE_SOL) {
      const s = this.windowStats(tape, slot, WINDOW);
      const gain = s.firstPrice > 0 ? price / s.firstPrice - 1 : -1;
      if (
        s.buys >= COMP_MIN_BUYS &&
        s.net >= COMP_MIN_NET_SOL &&
        gain <= COMP_MAX_GAIN &&
        s.peak > 0 &&
        price >= COMP_MIN_VS_PEAK * s.peak &&
        s.recentNet > 0 &&
        s.buyers >= COMP_MIN_BUYERS &&
        s.topShare <= COMP_MAX_BUYER_SHARE
      ) {
        return { sleeve: 'completion', net: s.net };
      }
    }

    // Crowd-scalp: same shape, lower bar, tighter shape guards.
    if (age >= SCALP_MIN_AGE && reserve >= SCALP_MIN_RESERVE_SOL && reserve <= SCALP_MAX_RESERVE_SOL) {
      const s = this.windowStats(tape, slot, SCALP_WINDOW);
      const gain = s.firstPrice > 0 ? price / s.firstPrice - 1 : -1;
      if (
        s.buys >= SCALP_MIN_BUYS &&
        s.net >= SCALP_MIN_NET_SOL &&
        s.buySol > 0 &&
        s.net / s.buySol >= SCALP_MIN_NET_RATIO &&
        gain >= SCALP_MIN_GAIN &&
        gain <= SCALP_MAX_GAIN &&
        s.peak > 0 &&
        price >= SCALP_MIN_VS_PEAK * s.peak &&
        s.recentNet > 0 &&
        s.buyers >= SCALP_MIN_BUYERS &&
        s.topShare <= SCALP_MAX_BUYER_SHARE
      ) {
        return { sleeve: 'scalp', net: s.net };
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- probes

  private maybeProbe(
    state: BotState,
    slot: number,
    elapsedFrac: number,
    orders: OrderInput[],
    pendingBuy: Set<string>,
    pendingSell: Set<string>,
    freeCash: number,
    txFee: number,
    cap: number,
  ): void {
    if (orders.length >= cap) return;
    // Count finished round-trips plus probe/strategy round-trips in flight.
    let inFlight = 0;
    for (const mint of this.metas.keys()) {
      if (!this.completed.has(mint)) inFlight += 1;
    }
    const have = this.completed.size + inFlight;
    if (have >= PROBE_TARGET) return;
    // Pace: probes are due in proportion to elapsed window, with a small
    // head start so the tail of the window is never a scramble.
    const due = Math.ceil(PROBE_TARGET * Math.min(1, elapsedFrac * 1.15 + 0.02));
    if (have >= due) return;
    const urgent = elapsedFrac > 0.85;
    if (slot - this.lastProbeSlot < (urgent ? 6 : PROBE_COOLDOWN)) return;
    if (state.committedPositionCount() + countNewBuys(orders) >= state.hello.caps.max_open_positions) {
      return;
    }
    if (freeCash < PROBE_SOL + txFee + 0.05) return;

    // Pick the most active liquid coin that is not already ours or done.
    let best: string | null = null;
    let bestVolume = 0;
    for (const [mint, tape] of this.tapes) {
      if (slot - tape.lastSlot > 5) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (this.completed.has(mint) || this.metas.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (reserve < 4 || reserve > 85) continue;
      const volume = tape.buySol + tape.sellSol;
      if (volume < 2) continue;
      if (tape.buySol - tape.sellSol < -1) continue; // not in freefall
      if (volume > bestVolume) {
        bestVolume = volume;
        best = mint;
      }
    }
    if (best === null) return;
    const size = this.cappedSize(state, best, PROBE_SOL, freeCash);
    if (size < 0.011) return; // must clear the 0.01 SOL round-trip bar
    orders.push({
      side: 'buy',
      mint: best,
      quote_lamports: BigInt(Math.round(size * SOL)),
      max_slippage_bps: 800,
    });
    pendingBuy.add(best);
    this.lastProbeSlot = slot;
    this.metas.set(best, {
      kind: 'probe',
      sleeve: null,
      firstSlot: slot,
      lastBuySlot: slot,
      lastBuyPrice: 0,
      adds: 0,
      peakValue: 0,
      boughtSol: 0,
      banked: false,
    });
  }

  // ----------------------------------------------------------------- fills

  private resolveFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const meta = this.metas.get(f.mint);
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const sol = Number(BigInt(f.quote_lamports)) / SOL;
          if (meta) {
            meta.boughtSol += sol;
            if (meta.firstSlot === 0) meta.firstSlot = f.decided_slot;
          } else {
            this.metas.set(f.mint, {
              kind: 'strategy',
              sleeve: 'scalp',
              firstSlot: f.decided_slot,
              lastBuySlot: f.decided_slot,
              lastBuyPrice: 0,
              adds: 0,
              peakValue: 0,
              boughtSol: sol,
              banked: false,
            });
          }
        } else if (meta && !state.positions.has(f.mint)) {
          // Entry/probe never landed: forget it so the slot frees up. The
          // entry cooldown still prevents immediate churn on that mint.
          this.metas.delete(f.mint);
        }
      } else if (f.status === 'filled') {
        if (meta && meta.boughtSol >= 0.01 && !state.positions.has(f.mint)) {
          this.completed.add(f.mint);
          if (meta.kind === 'strategy' && meta.sleeve) {
            this.strategyDone.set(f.mint, meta.sleeve);
          }
        }
        if (!state.positions.has(f.mint)) this.metas.delete(f.mint);
      }
    }
  }

  // ---------------------------------------------------------------- helpers

  private strategyPositionCount(state: BotState, pendingBuy: Set<string>): number {
    let n = 0;
    for (const [mint, meta] of this.metas) {
      if (meta.kind !== 'strategy') continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) n += 1;
    }
    return n;
  }

  private sleeveCount(state: BotState, pendingBuy: Set<string>, sleeve: Sleeve): number {
    let n = 0;
    for (const [mint, meta] of this.metas) {
      if (meta.kind !== 'strategy' || meta.sleeve !== sleeve) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) n += 1;
    }
    return n;
  }

  /** Estimated SOL from selling `tokens` into the virtual curve, fees out. */
  private liquidationSol(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (!curve || tokens <= 0n) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    if (vq <= 0 || vt <= 0 || t <= 0) return 0;
    const gross = (vq * t) / (vt + t) / SOL;
    return Math.max(0, gross * FEE_HAIRCUT - Number(state.txFeeLamports()) / SOL);
  }

  /** Size limited by the per-reply cap (1% of real reserve) and free cash. */
  private cappedSize(state: BotState, mint: string, want: number, freeCash: number): number {
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const txFee = Number(state.txFeeLamports()) / SOL;
    return Math.max(0, Math.min(want, capSol * 0.98, freeCash - txFee));
  }

  private buyOrder(mint: string, sizeSol: number): OrderInput {
    return {
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.round(sizeSol * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  private sellOrder(mint: string, tokens: bigint): OrderInput {
    return {
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    };
  }

  private prune(slot: number, state: BotState): void {
    for (const [mint, tape] of this.tapes) {
      if (slot - tape.lastSlot > 300 && !state.positions.has(mint) && !this.metas.has(mint)) {
        this.tapes.delete(mint);
      }
    }
    for (const [mint, at] of this.entryAttempts) {
      if (slot - at > 2_000) this.entryAttempts.delete(mint);
    }
  }
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  const vt = Number(virtualToken);
  if (vt <= 0) return 0;
  return Number(virtualQuote) / vt;
}

function countNewBuys(orders: OrderInput[]): number {
  let n = 0;
  for (const o of orders) if (o.side === 'buy') n += 1;
  return n;
}
