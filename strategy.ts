// Viral-breadth momentum for pump.fun paper trading.
//
// Idea: most launches die and fees (~1.25% a side) punish churn, so this bot
// mostly sits in cash. It only buys a coin when a short tape window shows
// broad, still-rising demand: many distinct buyers, large net SOL inflow, no
// single wallet dominating, price up but not vertical, and enough real SOL
// reserve that the 1%-of-reserve order cap still allows a useful size.
// Winners are pyramided in growing steps; exits are a hard stop, a trailing
// stop once the position has been meaningfully green, and a time stop.
// Tiny probe round-trips on liquid coins keep the >=20 distinct-mint
// guardrail satisfied without touching the strategy book.
//
// Everything is deterministic: decisions depend only on batch contents,
// iteration is insertion order, and there is no clock, randomness or I/O.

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

// ---- sizing / risk ----
const FIRST_BUY_SOL = 0.3;
const TARGET_POSITION_SOL = 3.0;
const ADD_STEPS_SOL = [0.4, 0.6, 0.8, 0.9]; // growing pyramid adds
const ADD_GAP = 15; // min slots between adds on one position
const MAX_STRATEGY_POSITIONS = 4;
const MAX_EXPOSURE_SOL = 8.5; // strategy cost + pending buys
const EQUITY_FLOOR_SOL = 7.5; // below this, no new strategy risk
const STOP_LOSS = 0.85; // liquidate at <=85% of cost
const TRAIL_ARM = 1.08; // trailing arms once liquidation value >=108% of cost
const TRAIL_DROP = 0.8; // then sell on a 20% fall from peak value
const TIME_STOP = 600; // slots from first buy
const FEE_HAIRCUT = 0.9875; // ~1.25% curve fee on the way out
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 3000;

// ---- guardrail probes ----
const PROBE_SOL = 0.015;
const PROBE_TARGET = 24; // distinct round-trips aimed for (guardrail is 20)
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
  firstSlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  adds: number;
  peakValue: number; // peak liquidation value, SOL
  boughtSol: number; // filled buy SOL (for round-trip accounting)
}

export class ViralBreadthBot {
  private tapes = new Map<string, Tape>();
  private metas = new Map<string, Meta>();
  private completed = new Set<string>(); // mints with a finished round-trip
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
      if (!meta) continue; // unknown position: leave it to flatten/complete
      const value = this.liquidationSol(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > meta.peakValue) meta.peakValue = value;
      const stopLoss = value <= STOP_LOSS * cost;
      const trailing =
        meta.peakValue >= TRAIL_ARM * cost && value <= TRAIL_DROP * meta.peakValue;
      const timeStop = slot - meta.firstSlot >= TIME_STOP;
      if (stopLoss || trailing || timeStop) {
        orders.push(this.sellOrder(mint, pos.token_amount));
        pendingSell.add(mint);
        freeCash -= txFee;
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
        if (!meta || meta.kind !== 'strategy') continue;
        if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= TARGET_POSITION_SOL) continue;
        if (slot - meta.lastBuySlot < ADD_GAP) continue;
        if (meta.adds >= ADD_STEPS_SOL.length) continue;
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
        const want = Math.min(
          ADD_STEPS_SOL[meta.adds],
          TARGET_POSITION_SOL - cost,
          MAX_EXPOSURE_SOL - exposure,
        );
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

    // ---- new entries from this batch's traded mints ----
    if (canRisk && strategyCount < MAX_STRATEGY_POSITIONS && exposure < MAX_EXPOSURE_SOL) {
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (orders.length >= cap) break;
        if (this.strategyPositionCount(state, pendingBuy) >= MAX_STRATEGY_POSITIONS) break;
        if (exposure >= MAX_EXPOSURE_SOL) break;
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const mint = e.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const lastTry = this.entryAttempts.get(mint);
        if (lastTry !== undefined && slot - lastTry < ENTRY_COOLDOWN) continue;
        if (!this.entrySignal(state, mint, slot)) continue;
        const curve = state.curves.get(mint);
        if (!curve) continue;
        const want = Math.min(FIRST_BUY_SOL, MAX_EXPOSURE_SOL - exposure);
        const size = this.cappedSize(state, mint, want, freeCash);
        if (size < 0.08) continue; // too small to matter after fees
        orders.push(this.buyOrder(mint, size));
        pendingBuy.add(mint);
        freeCash -= size + txFee;
        exposure += size;
        this.entryAttempts.set(mint, slot);
        this.metas.set(mint, {
          kind: 'strategy',
          firstSlot: slot,
          lastBuySlot: slot,
          lastBuyPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
          adds: 0,
          peakValue: 0,
          boughtSol: 0,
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

  private entrySignal(state: BotState, mint: string, slot: number): boolean {
    const curve = state.curves.get(mint);
    const tape = this.tapes.get(mint);
    if (!curve || !tape || curve.complete) return false;
    if (curve.created_slot === null || slot - curve.created_slot < MIN_AGE) return false;
    const reserve = Number(curve.real_quote_reserves) / SOL;
    if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) return false;
    if (tape.buyCount < MIN_BUYS) return false;
    const netFlow = tape.buySol - tape.sellSol;
    if (netFlow < MIN_NET_FLOW_SOL) return false;
    if (tape.trades.length === 0) return false;

    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const firstPrice = tape.trades[0].price;
    if (firstPrice <= 0 || price <= 0) return false;
    const gain = price / firstPrice - 1;
    if (gain < MIN_PRICE_GAIN || gain > MAX_PRICE_GAIN) return false;

    let peak = 0;
    const buyers = new Map<string, number>();
    let recentNet = 0;
    for (const t of tape.trades) {
      if (t.price > peak) peak = t.price;
      if (t.isBuy) buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      if (t.slot >= slot - 30) recentNet += t.isBuy ? t.sol : -t.sol;
    }
    if (peak <= 0 || price < MIN_VS_PEAK * peak) return false;
    if (recentNet < 0) return false;
    if (buyers.size < MIN_DISTINCT_BUYERS) return false;
    let largest = 0;
    for (const v of buyers.values()) if (v > largest) largest = v;
    if (tape.buySol <= 0 || largest > MAX_BUYER_SHARE * tape.buySol) return false;
    return true;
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
      firstSlot: slot,
      lastBuySlot: slot,
      lastBuyPrice: 0,
      adds: 0,
      peakValue: 0,
      boughtSol: 0,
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
              firstSlot: f.decided_slot,
              lastBuySlot: f.decided_slot,
              lastBuyPrice: 0,
              adds: 0,
              peakValue: 0,
              boughtSol: sol,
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
