// Pyramid Dip Door (aggressive) — pump.fun paper replay bot, agent-fun/replay/v2.
//
// Idea: only coins with broad, proven demand get through the door (many distinct
// buyers, real SOL inflow, no single wallet dominating, creator not dumping).
// Entry is on a dip below the recent high, never at the high itself. Size is
// laddered: a first tranche, then adds either deeper into the dip or pyramided
// into strength while demand still flows in, up to a full stake. Four main
// positions at ~2.3 SOL put most of the 10 SOL to work; the fifth slot is kept
// for tiny guardrail probes so the 20-coin round-trip bar is met by rotation.
// Exits: hard stop, two take-profit rungs, trailing stop, demand-fade exit,
// time exit, and a portfolio drawdown cap that halts entries well before the
// 50% guardrail. Veto list: thin reserve, few buyers, one-buyer dominance,
// sell-heavy tape, creator selling, one huge sell, price collapsed off its
// high (a rug, not a dip), and coins too young to have proven anything.
//
// Deterministic: no clock, no randomness, no environment; iteration order is
// insertion order plus an explicit score sort with a mint tie-break.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  window: 120, // demand window, slots
  lookback: 1500, // high/dip lookback, slots
  minAge: 150, // slots since create before entry
  minBuyers: 6,
  minBuys: 8,
  minBuySol: 1.6,
  minNetSol: 0.5,
  maxSellRatio: 0.75, // sell SOL / buy SOL in window
  maxTopShare: 0.4, // largest buyer share of buy SOL
  creatorSellMax: 0.6, // SOL the creator may sell in window
  bigSellMax: 2.5, // largest single sell in window, SOL
  minReserve: 2.5, // real SOL reserve bounds at entry
  maxReserve: 75,
  dipMin: 0.05, // price this far below lookback high, at least
  dipMax: 0.42, // ...and at most (deeper is a collapse, vetoed)
  rebound: 1.015, // price must be off the 45-slot low by this much
  initial: 0.35, // first tranche, SOL (still capped at 1% of reserve)
  addBase: 0.45, // ladder add, grows 35% per rung
  stake: 2.3, // max SOL per position
  maxMain: 4,
  maxExposure: 9.3, // max SOL at cost across positions
  maxAdds: 8,
  addGap: 3, // slots between adds
  dipStep: 0.04, // add when price falls this far below last add
  strengthStep: 0.06, // or pyramided when it rises this far above it
  addNetMin: -0.4, // window net flow floor for adds
  stopLoss: 0.2,
  tp1: 0.4, // sell half here...
  tp2: 1.0, // ...half the rest here
  trailArm: 0.25,
  trail: 0.28,
  fadeNet: -1.8, // window net flow that forces an exit when underwater
  maxHold: 1600, // slots; runners may stay to twice this
  cooldown: 250,
  maxEntries: 3,
  buySlipBps: 3000,
  ddSoft: 0.18, // drawdown: stop new entries
  ddHalt: 0.3, // drawdown: exit everything, probes only
  targetCoins: 32, // guardrail pacing target (bar is 20)
  probeSol: 0.02,
  minBuy: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number;
  creator: string;
  trades: Trade[];
  entries: number;
  cooldownUntil: number;
  lastSeen: number;
}

interface Held {
  opened: number;
  invested: number;
  adds: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peak: number;
  tpStage: number;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const probes = new Map<string, number>(); // mint -> slot the probe buy was decided
const boughtCoins = new Set<string>();
let firstSlot = -1;
let firstTime: number | null = null;
let lastTime: number | null = null;
let peakEquity = 10;
let lastProbeSlot = -1000;

function tapeOf(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: slot, creator: '', trades: [], entries: 0, cooldownUntil: -1, lastSeen: slot };
    tapes.set(mint, t);
  }
  return t;
}

/** Demand + dip score for a fresh entry, or -1 when any veto fires. */
function entryScore(t: Tape, now: number, price: number, reserve: number): number {
  if (now - t.created < P.minAge) return -1;
  if (reserve < P.minReserve || reserve > P.maxReserve) return -1;
  if (t.entries >= P.maxEntries || now < t.cooldownUntil) return -1;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let low45 = Infinity;
  let recentNet = 0;
  let creatorSold = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot > now - P.lookback && tr.price > high) high = tr.price;
    if (tr.slot <= now - P.window) continue;
    if (tr.slot > now - 45 && tr.price < low45) low45 = tr.price;
    if (tr.slot > now - 30) recentNet += tr.buy ? tr.sol : -tr.sol;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
      if (tr.sol > P.bigSellMax) return -1;
      if (t.creator !== '' && tr.user === t.creator) creatorSold += tr.sol;
    }
  }
  if (buys < P.minBuys || byUser.size < P.minBuyers) return -1;
  if (buySol < P.minBuySol || buySol - sellSol < P.minNetSol) return -1;
  if (sellSol > P.maxSellRatio * buySol) return -1;
  if (creatorSold > P.creatorSellMax) return -1;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > P.maxTopShare * buySol) return -1;
  if (high <= 0) return -1;
  const dip = 1 - price / high;
  if (dip < P.dipMin || dip > P.dipMax) return -1;
  if (low45 !== Infinity && price < low45 * P.rebound && recentNet <= 0) return -1;
  // Broad demand first, then inflow, then a mid-band dip.
  return byUser.size * 0.15 + (buySol - sellSol) + dip * 2;
}

/** Net recorded SOL flow over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Close value of a position in SOL, curve and tx fees deducted. */
function closeValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
        boughtCoins.add(f.mint);
      }
    }
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint, e.slot);
        t.created = e.slot;
        t.creator = e.creator;
        t.lastSeen = now;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint, e.slot);
        t.lastSeen = now;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - P.lookback - 100) cut++;
      if (cut > 0) t.trades.splice(0, cut);
      if (t.trades.length > 2000) t.trades.splice(0, t.trades.length - 1200);
    }
    if (batch.seq % 1000 === 999) {
      for (const [mint, t] of tapes) {
        if (t.lastSeen < now - 8000 && !held.has(mint) && !probes.has(mint)) tapes.delete(mint);
      }
    }

    const pendingByMint = new Map<string, string[]>();
    for (const po of state.pending.values()) {
      const list = pendingByMint.get(po.order.mint) ?? [];
      list.push(po.order.side);
      pendingByMint.set(po.order.mint, list);
    }
    const hasPending = (mint: string, side?: string): boolean => {
      const list = pendingByMint.get(mint);
      return list !== undefined && (side === undefined || list.includes(side));
    };

    // Portfolio drawdown cap, marked on close values.
    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(state, mint));
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let exposure = 0;
    for (const h of held.values()) exposure += h.invested;
    exposure += probes.size * P.probeSol;

    // Exits and take-profit rungs first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!hasPending(mint)) {
          held.delete(mint);
          const t = tapeOf(mint, now);
          if (h.filled) t.cooldownUntil = now + P.cooldown;
          else t.entries = Math.max(0, t.entries - 1);
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete || hasPending(mint, 'sell')) continue;
      const value = closeValue(state, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peak) h.peak = value;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const t = tapeOf(mint, now);
      let exit = h.exiting || drawdown > P.ddHalt;
      if (!exit && value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && h.peak >= cost * (1 + P.trailArm) && value < h.peak * (1 - P.trail)) exit = true;
      if (!exit && gain < 0 && flow(t, now, P.window) < P.fadeNet) exit = true;
      if (!exit && now - h.opened > P.maxHold && gain < 0.6) exit = true;
      if (!exit && now - h.opened > P.maxHold * 2) exit = true;
      if (orders.length >= cap) break;
      if (exit) {
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      } else if (h.tpStage === 0 && gain >= P.tp1) {
        h.tpStage = 1;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      } else if (h.tpStage === 1 && gain >= P.tp2) {
        h.tpStage = 2;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      }
    }

    // Probes: sell as soon as the buy has landed.
    for (const [mint, decided] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!hasPending(mint) && now - decided > 10) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || hasPending(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    const tryBuy = (mint: string, want: number): number => {
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(want, capSol, P.maxExposure - exposure, free - tx);
      amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
      if (amount < P.minBuy || orders.length >= cap) return 0;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: P.buySlipBps,
      });
      free -= amount + tx;
      exposure += amount;
      return amount;
    };

    // Ladder adds: deeper into the dip, or pyramided into strength.
    if (drawdown <= P.ddSoft) {
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        if (h.exiting || !h.filled || hasPending(mint)) continue;
        if (h.invested >= P.stake - P.minBuy || h.adds >= P.maxAdds) continue;
        if (now - h.lastAddSlot < P.addGap) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve > P.maxReserve * 1.3) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const dipAdd = price <= h.lastAddPrice * (1 - P.dipStep);
        const strengthAdd = price >= h.lastAddPrice * (1 + P.strengthStep);
        const topUp = h.invested < P.initial * 1.2; // first tranche was cap-limited
        if (!dipAdd && !strengthAdd && !topUp) continue;
        if (flow(tapeOf(mint, now), now, P.window) < P.addNetMin) continue;
        const want = Math.min(P.stake - h.invested, P.addBase * (1 + h.adds * 0.35));
        const amount = tryBuy(mint, want);
        if (amount > 0) {
          h.invested += amount;
          h.adds++;
          h.lastAddSlot = now;
          h.lastAddPrice = price;
        }
      }
    }

    // Fresh entries, best score first.
    if (drawdown <= P.ddSoft && held.size < P.maxMain) {
      const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const candidates: { mint: string; score: number; price: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || hasPending(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = entryScore(tapeOf(mint, now), now, price, reserve);
        if (score >= 0) candidates.push({ mint, score, price });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let room = Math.min(slotsLeft - probes.size, P.maxMain - held.size);
      // Keep one slot free for probes unless main positions already cover the coin bar.
      if (boughtCoins.size < P.targetCoins) room = Math.min(room, state.hello.caps.max_open_positions - 1 - held.size);
      for (const c of candidates) {
        if (room <= 0 || orders.length >= cap) break;
        const amount = tryBuy(c.mint, Math.min(P.initial, P.stake));
        if (amount <= 0) continue;
        held.set(c.mint, {
          opened: now,
          invested: amount,
          adds: 0,
          lastAddSlot: now,
          lastAddPrice: c.price,
          peak: 0,
          tpStage: 0,
          exiting: false,
          filled: false,
        });
        tapeOf(c.mint, now).entries++;
        room--;
      }
    }

    // Guardrail pacing: tiny probe round trips on fresh liquid coins when the
    // distinct-coin count lags the pace of the 6h window.
    const slotPace = Math.min(1, (now - firstSlot) / 40_000);
    const timePace =
      firstTime !== null && lastTime !== null ? Math.min(1, (lastTime - firstTime) / 14_400) : 0;
    const pace = Math.max(slotPace, timePace);
    // No ceil: probes must not fire in the first minutes and block a main
    // entry on the same mint; they only top up a genuinely lagging count.
    const needCoins =
      (pace > 0.04 && boughtCoins.size < P.targetCoins * pace) ||
      (pace > 0.8 && boughtCoins.size < 24);
    const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (needCoins && probes.size === 0 && slotsLeft > 0 && now - lastProbeSlot >= 15 && orders.length < cap) {
      let best: string | null = null;
      let bestReserve = 0;
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || hasPending(mint) || state.positions.has(mint)) continue;
        if (boughtCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        // Liquid enough for the 1% cap, but not so close to completion that
        // the curve migrates before the probe sell can land.
        if (reserve >= 3 && reserve <= 80 && reserve > bestReserve) {
          best = mint;
          bestReserve = reserve;
        }
      }
      if (best !== null && free >= P.probeSol + 2 * tx) {
        const amount = tryBuy(best, P.probeSol);
        if (amount > 0) {
          probes.set(best, now);
          lastProbeSlot = now;
        }
      }
    }
    return orders;
  },
});
