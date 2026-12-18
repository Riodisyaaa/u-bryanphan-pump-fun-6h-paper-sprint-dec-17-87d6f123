// Pump.fun 6H paper sprint bot — agent-fun/replay/v2, written from scratch.
// Wire: harness sends hello, then batch messages (each with a slot, events,
// fills, marks and the account); we answer every batch with one reply line
// holding our orders. No clock, no randomness: decisions use slot numbers
// and event data only, so two runs produce byte-identical orders.
//
// Idea in one paragraph: most pump.fun curves bleed out, so we only ride
// young curves where strangers are already buying broadly and dominantly
// (real reserve 12-35 SOL, buy share of recent flow at least 72%, several
// distinct buyers, short tape still rising), we keep each ticket small
// next to the curve's real SOL reserve, and we leave on a banked pop, a
// trailing exit, a hard stop, a time stop, or a dead tape. A relaxed
// fallback lane with tiny tickets exists only to make sure enough
// distinct mints complete a >= 0.01 SOL round trip for the guardrail.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const MIN_ROUND_TRIP = 10_000_000; // 0.01 SOL in lamports

interface CurveInfo {
  mint: string;
  bornSlot: number; // create slot, or first slot we saw it trade
  lastTradeSlot: number;
  price: number; // virtual quote / virtual token, relative units only
  realSol: number; // real quote reserve, in SOL
  virtQuote: number; // lamports, as float (precision is plenty here)
  virtToken: number; // raw token units, as float
  complete: boolean;
  trades: number;
  // Sparse price trail: one point at most every 12 slots.
  trail: { slot: number; price: number }[];
  // Recent tape for flow features, pruned to the last ~700 slots.
  tape: { slot: number; buy: boolean; sol: number; user: string }[];
}

interface HoldingInfo {
  tokens: number;
  costLamports: number;
  firstSeenSlot: number;
  peakRatio: number; // best exit-value / cost seen so far
}

const curves = new Map<string, CurveInfo>();
const holdings = new Map<string, HoldingInfo>();
const pending = new Map<string, { mint: string; side: string; slot: number; lamports: number }>();
const boughtQualifying = new Set<string>(); // filled buys >= 0.01 SOL
const soldMints = new Set<string>(); // filled sells (any size)
const lastExitSlot = new Map<string, number>();
const lastBuySlot = new Map<string, number>();

let maxOpen = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let cashLamports = 10 * LAMPORTS;
let firstSlot = -1;
let orderCounter = 0;
let lastAnyBuySlot = -1_000_000;

function curveFor(mint: string, slot: number): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, bornSlot: slot, lastTradeSlot: slot, price: 0, realSol: 0,
      virtQuote: 0, virtToken: 0, complete: false, trades: 0, trail: [], tape: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function noteReserves(c: CurveInfo, slot: number, vq: string, vt: string, rq: string): void {
  c.virtQuote = Number(vq);
  c.virtToken = Number(vt);
  c.realSol = Number(rq) / LAMPORTS;
  if (c.virtToken > 0) c.price = c.virtQuote / c.virtToken;
  const tail = c.trail[c.trail.length - 1];
  if (c.price > 0 && (!tail || slot - tail.slot >= 12)) {
    c.trail.push({ slot, price: c.price });
    while (c.trail.length > 2 && c.trail[0].slot < slot - 1500) c.trail.shift();
  }
}

// What selling `tokens` right now would roughly return, in lamports:
// constant-product out of the virtual reserves, less ~1.25% curve fees.
function exitValueLamports(c: CurveInfo, tokens: number): number {
  if (c.virtToken <= 0 || tokens <= 0) return 0;
  const gross = (c.virtQuote * tokens) / (c.virtToken + tokens);
  return gross * 0.9875;
}

interface Flow {
  buySol: number;
  sellSol: number;
  trades: number;
  buyers: number;
  biggestBuyShare: number;
}

function flowSince(c: CurveInfo, slot: number, windowSlots: number): Flow {
  let buySol = 0, sellSol = 0, trades = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const t of c.tape) {
    if (t.slot < slot - windowSlots) continue;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggest) biggest = t.sol;
    } else {
      sellSol += t.sol;
    }
  }
  return {
    buySol, sellSol, trades, buyers: buyers.size,
    biggestBuyShare: buySol > 0 ? biggest / buySol : 1,
  };
}

// Price change versus the trail point nearest to `lookback` slots ago.
function momentum(c: CurveInfo, slot: number, lookback: number): number | null {
  if (c.price <= 0 || c.trail.length < 2) return null;
  const target = slot - lookback;
  let ref = c.trail[0];
  for (const p of c.trail) {
    if (p.slot <= target) ref = p;
    else break;
  }
  if (slot - ref.slot < lookback * 0.45) return null; // not enough history yet
  return c.price / ref.price - 1;
}

function roundTripsDone(): number {
  let n = 0;
  for (const m of boughtQualifying) if (soldMints.has(m)) n++;
  return n;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCash(): number {
  let free = cashLamports;
  for (const p of pending.values()) {
    free -= 105_000; // base + priority fee per order
    if (p.side === 'buy') free -= p.lamports;
  }
  return free;
}

interface Candidate { mint: string; score: number; sizeSol: number }

function judge(c: CurveInfo, slot: number, relaxed: number): Candidate | null {
  if (c.complete || c.price <= 0) return null;
  if (holdings.has(c.mint)) return null;
  for (const p of pending.values()) if (p.mint === c.mint) return null;
  const sinceExit = slot - (lastExitSlot.get(c.mint) ?? -1_000_000);
  if (sinceExit < 1200) return null; // let a coin we just left cool off
  if (relaxed === 0 && boughtQualifying.has(c.mint)) return null; // one shot per coin
  const age = slot - c.bornSlot;
  if (age < 60) return null; // first seconds are pure sniper noise

  const flow = flowSince(c, slot, 260);
  const mom = momentum(c, slot, 200);
  if (mom === null) return null;

  // Main lane rides young curves only: a coin in its first minutes whose
  // real reserve is already meaningful, with broad buying still coming in
  // and the short tape still rising. Older curves mostly bleed, and deep
  // dips on survivors kept falling in testing, so both are avoided.
  // Relaxed lanes keep the guardrail count alive.
  let peak = 0;
  for (const p of c.trail) if (p.price > peak) peak = p.price;
  const drawdown = peak > 0 ? 1 - c.price / peak : 0;

  const minReal = relaxed === 0 ? 12 : relaxed === 1 ? 3 : 1.8;
  const maxReal = relaxed === 0 ? 35 : 78;
  const minBuySol = relaxed === 0 ? 1.5 : relaxed === 1 ? 0.6 : 0.3;
  const minBuyShare = relaxed === 0 ? 0.72 : relaxed === 1 ? 0.56 : 0.54;
  const minBuyers = relaxed === 0 ? 5 : relaxed === 1 ? 4 : 3;
  const minTrades = relaxed === 0 ? 10 : 6;
  const minMom = relaxed === 0 ? -0.1 : relaxed === 1 ? 0.02 : -0.02;
  const maxMom = relaxed === 0 ? 0.6 : 0.8;

  if (c.realSol < minReal || c.realSol > maxReal) return null;
  if (relaxed === 0 && age > 2000) return null; // young curves only
  if (relaxed === 0 && drawdown > 0.45) return null; // not a falling knife
  if (flow.trades < minTrades || flow.buyers < minBuyers) return null;
  if (flow.buySol < minBuySol) return null;
  const share = flow.buySol / Math.max(0.0001, flow.buySol + flow.sellSol);
  if (share < minBuyShare) return null;
  if (flow.biggestBuyShare > 0.55) return null; // one wallet is the whole bid
  if (mom < minMom || mom > maxMom) return null;
  if (relaxed === 0) {
    // Short tape must still be rising, not rolling over after the push.
    const momShort = momentum(c, slot, 75);
    if (momShort === null || momShort < 0.0) return null;
  }

  // Prefer broad, liquid, mid-strength moves; a fresh mint also helps the
  // distinct-mint guardrail, so it earns a small bonus.
  const fresh = boughtQualifying.has(c.mint) ? 0 : 0.35;
  const score =
    Math.log1p(flow.buySol) * 1.2 +
    Math.min(Math.max(mom, 0), 0.5) * 1.8 +
    Math.min(flow.buyers, 14) * 0.06 +
    share * 0.8 +
    fresh;

  // Ticket size: conviction-scaled, but never near the per-order reserve cap
  // (maxOrderBps of real reserve) and never large next to the 10 SOL bank.
  const capSol = (c.realSol * maxOrderBps) / 10_000;
  let sizeSol = relaxed === 0 ? 0.18 + Math.min(0.17, Math.max(0, score - 2.0) * 0.07) : 0.028;
  sizeSol = Math.min(sizeSol, capSol * 0.88, 0.35);
  if (sizeSol < 0.021) return null; // keep round trips safely over 0.01 SOL
  return { mint: c.mint, score, sizeSol };
}

function decideOrders(slot: number, touched: Set<string>): object[] {
  const orders: object[] = [];
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrdersPerBatch) break;
    let sellPending = false;
    for (const p of pending.values()) if (p.mint === mint && p.side === 'sell') sellPending = true;
    if (sellPending) continue;
    const c = curves.get(mint);
    if (!c || c.complete || h.costLamports <= 0) continue;
    const ratio = exitValueLamports(c, h.tokens) / h.costLamports;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const held = slot - h.firstSeenSlot;
    const quietFor = slot - c.lastTradeSlot;
    const flow = flowSince(c, slot, 110);

    let leave = false;
    // Young-curve rides are short: bank a solid pop, trail a strong one,
    // and cut anything that stalls or rolls over.
    if (ratio >= 1.5) leave = true; // bank the pop
    else if (h.peakRatio >= 1.18 && ratio <= h.peakRatio * 0.9) leave = true; // trailing
    else if (ratio <= 0.88) leave = true; // hard stop
    else if (held > 1200 && ratio < 1.0) leave = true; // time stop, no progress
    else if (held > 4500) leave = true; // absolute time cap (~30 min)
    else if (held > 400 && quietFor > 700) leave = true; // tape went dead
    else if (held > 120 && ratio < 1.0 && flow.sellSol > flow.buySol * 2.2 && flow.sellSol > 0.6) leave = true;

    if (leave) {
      orderCounter++;
      const id = `s${orderCounter}`;
      orders.push({
        side: 'sell', client_id: id, mint,
        token_amount: String(Math.floor(h.tokens)), max_slippage_bps: 1600,
      });
      pending.set(id, { mint, side: 'sell', slot, lamports: 0 });
      lastExitSlot.set(mint, slot);
    }
  }

  // ---- entries ----
  const slotsFree = maxOpen - committedCount();
  if (slotsFree <= 0) return orders;

  // Exposure guard: total open cost stays a small slice of the bank, which
  // keeps any plausible drawdown far under the 50% guardrail.
  let openCost = 0;
  for (const h of holdings.values()) openCost += h.costLamports;
  for (const p of pending.values()) if (p.side === 'buy') openCost += p.lamports;
  if (openCost > 2.2 * LAMPORTS) return orders;

  // Which lane? Main lane normally; relaxed lanes only when the distinct
  // round-trip count is behind schedule for the elapsed window, or when
  // nothing has been bought for a long stretch.
  const done = roundTripsDone();
  const inFlight = committedCount();
  let relaxed = 0;
  if (elapsed > 45_000 && done + inFlight < 20) relaxed = 2;
  else if (elapsed > 25_000 && done + inFlight < 8) relaxed = 1;
  else if (slot - lastAnyBuySlot > 18_000 && done + inFlight < 22 && elapsed > 25_000) relaxed = 1;

  // Pace entries: signals cluster at local tops, so main-lane buys are
  // spaced out instead of firing on every qualifying batch.
  if (relaxed === 0 && slot - lastAnyBuySlot < 1200) return orders;

  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c) continue;
    const cand = judge(c, slot, relaxed);
    if (cand) candidates.push(cand);
  }
  // Deterministic order: score desc, then mint asc as the tiebreak.
  candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));

  let buysThisBatch = 0;
  for (const cand of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (buysThisBatch >= 2) break;
    if (committedCount() >= maxOpen) break;
    const lamports = Math.floor(cand.sizeSol * LAMPORTS);
    if (lamports > freeCash() - 200_000) continue;
    if (openCost + lamports > 2.5 * LAMPORTS) continue;
    orderCounter++;
    const id = `b${orderCounter}`;
    orders.push({
      side: 'buy', client_id: id, mint: cand.mint,
      quote_lamports: String(lamports), max_slippage_bps: 1100,
    });
    pending.set(id, { mint: cand.mint, side: 'buy', slot, lamports });
    lastBuySlot.set(cand.mint, slot);
    lastAnyBuySlot = slot;
    openCost += lamports;
    buysThisBatch++;
  }
  return orders;
}

function handleBatch(msg: any): void {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = new Set<string>();

  for (const f of msg.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= MIN_ROUND_TRIP) {
      boughtQualifying.add(f.mint);
    }
    if (f.status === 'filled' && f.side === 'sell') soldMints.add(f.mint);
    if (f.status !== 'filled' && f.side === 'buy') {
      // A refused/failed buy should not lock the mint out for long.
      lastExitSlot.set(f.mint, slot - 900);
    }
  }

  cashLamports = Number(msg.account?.cash_lamports ?? cashLamports);
  const seen = new Set<string>();
  for (const p of msg.account?.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens <= 0) continue;
    seen.add(p.mint);
    const prev = holdings.get(p.mint);
    holdings.set(p.mint, {
      tokens,
      costLamports: Number(p.cost_lamports),
      firstSeenSlot: prev ? prev.firstSeenSlot : slot,
      peakRatio: prev ? prev.peakRatio : 0,
    });
  }
  for (const mint of [...holdings.keys()]) if (!seen.has(mint)) holdings.delete(mint);

  for (const m of msg.marks ?? []) {
    const c = curveFor(m.mint, slot);
    noteReserves(c, m.slot ?? slot, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }

  for (const e of msg.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = curveFor(e.mint, e.slot ?? slot);
      c.bornSlot = e.slot ?? slot;
      noteReserves(c, slot, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'TradeEvent') {
      const c = curveFor(e.mint, e.slot ?? slot);
      c.lastTradeSlot = e.slot ?? slot;
      c.trades++;
      noteReserves(c, slot, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      c.tape.push({
        slot: e.slot ?? slot, buy: !!e.is_buy,
        sol: Number(e.quote_amount ?? e.sol_amount ?? 0) / LAMPORTS,
        user: String(e.user ?? ''),
      });
      while (c.tape.length > 0 && c.tape[0].slot < slot - 700) c.tape.shift();
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      curveFor(e.mint, slot).complete = true;
    }
  }

  // Occasional housekeeping so a 6h window cannot grow memory without bound.
  if (msg.seq % 4000 === 3999 && curves.size > 6000) {
    for (const [mint, c] of curves) {
      if (!holdings.has(mint) && slot - c.lastTradeSlot > 6000) curves.delete(mint);
    }
  }

  const orders = decideOrders(slot, touched);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'hello') {
    maxOpen = msg.caps?.max_open_positions ?? maxOpen;
    maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
    maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
    cashLamports = Number(msg.capital?.lamports ?? cashLamports);
  } else if (msg.type === 'batch') {
    handleBatch(msg);
  }
  // 'done': nothing to answer; stdin closing ends the process.
});
