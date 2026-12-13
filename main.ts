// Pump.fun Paper Sprint bot (agent-fun/replay/v2).
//
// Wire shape, per the kit protocol: the harness sends one JSON line per
// message on stdin -- a hello first, then one batch per slot carrying that
// slot's events, marks, fills and the account -- and this bot answers every
// batch with exactly one reply line holding its orders for that slot.
// stdout carries replies only; diagnostics would go to stderr.
//
// Strategy in one paragraph: buy proven curves on a dip, never chase a
// vertical move. A candidate needs real SOL reserve deep enough that the
// 1%-of-reserve order cap still allows a meaningful ticket, a run of
// distinct buyers, net buy flow over the recent window, and a price that
// has pulled back over the lookback while buyers are stepping back in.
// Positions are small (the cap makes
// them small anyway), at most five at once, and every exit rule is
// fee-aware: round-trip curve fees are about 2.5% plus two transaction
// fees, so take-profit, trailing-stop, hard-stop and time-stop levels all
// sit well clear of that friction. A drawdown governor stops new buys if
// marked equity falls far from its peak, and entry thresholds relax as
// the run ages until at least twenty distinct mints have round-tripped,
// which the guardrails require. Everything is a pure function of the
// hello seed and the batch stream: no clock, no environment, no
// Math.random, so two runs over the same data emit identical orders.

const LAMPORTS = 1_000_000_000;
const MIN_TICKET = 12_000_000; // 0.012 SOL: above the 0.01 guardrail floor
const MAX_TICKET = 420_000_000; // 0.42 SOL ceiling per entry
const MAX_ENTRIES = 42; // fee discipline over a 6h window
const MAX_PER_MINT = 1;

interface CurveInfo {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  complete: boolean;
  creator: string;
  creatorSold: boolean;
  vQuote: number; // virtual SOL reserve, lamports
  vToken: number; // virtual token reserve, raw units
  realQuote: number; // real SOL reserve, lamports
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  recentBuySol: number; // decayed net-flow accumulators, lamports
  recentSellSol: number;
  lastFlowSlot: number;
  biggestRecentSell: number;
  snaps: Array<{ slot: number; price: number; real: number }>;
  entries: number;
  lastExitSlot: number;
  traded: boolean; // a filled buy of ours happened on this mint
}

interface Holding {
  mint: string;
  tokens: bigint;
  cost: number; // lamports spent, fees included
  entrySlot: number;
  peakRatio: number;
  peakReal: number;
  partialTaken: boolean;
}

interface Pending {
  mint: string;
  side: string;
  slot: number;
}

const curves = new Map<string, CurveInfo>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, Pending>();
const pendingMints = new Set<string>();

let cash = 10 * LAMPORTS;
let startCash = cash;
let peakEquity = cash;
let orderSeq = 0;
let totalEntries = 0;
let firstSlot = -1;
let maxOpen = 5;
let maxOrdersPerBatch = 16;
let orderCapBps = 100;
let txFee = 105_000;

function priceOf(c: CurveInfo): number {
  if (c.vToken <= 0) return 0;
  return c.vQuote / c.vToken;
}

function curveFor(mint: string, slot: number): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstSlot: slot,
      lastSlot: slot,
      complete: false,
      creator: "",
      creatorSold: false,
      vQuote: 0,
      vToken: 0,
      realQuote: 0,
      trades: 0,
      buys: 0,
      sells: 0,
      buyers: new Set<string>(),
      recentBuySol: 0,
      recentSellSol: 0,
      lastFlowSlot: slot,
      biggestRecentSell: 0,
      snaps: [],
      entries: 0,
      lastExitSlot: -100000,
      traded: false,
    };
    curves.set(mint, c);
  }
  return c;
}

// Decay the flow accumulators toward the current slot. Half-life is about
// 240 slots (roughly a minute of chain time), so flow reads as "what the
// last couple of minutes looked like" without storing every trade.
function decayFlow(c: CurveInfo, slot: number): void {
  const dt = slot - c.lastFlowSlot;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / 240);
  c.recentBuySol *= f;
  c.recentSellSol *= f;
  c.biggestRecentSell *= f;
  c.lastFlowSlot = slot;
}

function snapshot(c: CurveInfo, slot: number): void {
  const p = priceOf(c);
  if (p <= 0) return;
  const last = c.snaps[c.snaps.length - 1];
  if (last && slot - last.slot < 25) {
    // Refresh the reading but keep the snapshot's original slot, or the
    // lookback window would slide forward forever and never mature.
    last.price = p;
    last.real = c.realQuote;
    return;
  }
  c.snaps.push({ slot, price: p, real: c.realQuote });
  if (c.snaps.length > 48) c.snaps.shift();
}

// Price and reserve as they were roughly `back` slots ago, from snapshots.
function lookback(c: CurveInfo, slot: number, back: number): { price: number; real: number } | null {
  let best: { slot: number; price: number; real: number } | null = null;
  for (const s of c.snaps) {
    if (s.slot <= slot - back) best = s;
    else break;
  }
  if (!best) return null;
  return { price: best.price, real: best.real };
}

function applyEvent(e: any, slot: number): void {
  if (e.event === "CreateEvent") {
    const c = curveFor(e.mint, slot);
    c.createdSlot = slot;
    c.creator = e.creator || e.user || "";
    c.vQuote = Number(e.virtual_quote_reserves || e.virtual_sol_reserves || 0);
    c.vToken = Number(e.virtual_token_reserves || 0);
    c.realQuote = 0;
    c.lastSlot = slot;
    snapshot(c, slot);
  } else if (e.event === "TradeEvent") {
    const c = curveFor(e.mint, slot);
    decayFlow(c, slot);
    const sol = Number(e.quote_amount || e.sol_amount || 0);
    if (e.is_buy) {
      c.buys += 1;
      c.recentBuySol += sol;
      if (c.buyers.size < 400 && e.user) c.buyers.add(e.user);
    } else {
      c.sells += 1;
      c.recentSellSol += sol;
      if (sol > c.biggestRecentSell) c.biggestRecentSell = sol;
      if (c.creator && e.user === c.creator) c.creatorSold = true;
    }
    c.trades += 1;
    c.vQuote = Number(e.virtual_quote_reserves || e.virtual_sol_reserves || c.vQuote);
    c.vToken = Number(e.virtual_token_reserves || c.vToken);
    c.realQuote = Number(e.real_quote_reserves || e.real_sol_reserves || c.realQuote);
    c.lastSlot = slot;
    snapshot(c, slot);
  } else if (e.event === "CompleteEvent") {
    const c = curveFor(e.mint, slot);
    c.complete = true;
    c.lastSlot = slot;
  }
}

function applyFill(f: any, slot: number): void {
  const p = pending.get(f.client_id);
  if (p) {
    pending.delete(f.client_id);
    pendingMints.delete(p.mint);
  }
  if (f.status !== "filled") return;
  const c = curveFor(f.mint, slot);
  if (f.side === "buy") {
    c.traded = true;
    const prev = holdings.get(f.mint);
    if (prev) {
      prev.tokens += BigInt(f.token_amount);
      prev.cost += Number(f.quote_lamports);
    } else {
      holdings.set(f.mint, {
        mint: f.mint,
        tokens: BigInt(f.token_amount),
        cost: Number(f.quote_lamports),
        entrySlot: slot,
        peakRatio: 1,
        peakReal: c.realQuote,
        partialTaken: false,
      });
    }
  } else {
    const h = holdings.get(f.mint);
    if (h) {
      h.tokens -= BigInt(f.token_amount);
      if (h.tokens <= 0n) {
        holdings.delete(f.mint);
        c.lastExitSlot = slot;
      } else {
        // Partial exit: scale the remaining cost basis down in proportion
        // is wrong after a profit-take; keep cost so the ratio on the
        // remainder stays honest about total money still at risk. Halve
        // it instead: roughly the share of the position still open.
        h.cost = Math.floor(h.cost / 2);
      }
    }
  }
}

function syncAccount(account: any): void {
  if (!account) return;
  cash = Number(account.cash_lamports || cash);
  const seen = new Set<string>();
  for (const pos of account.positions || []) {
    seen.add(pos.mint);
    const tokens = BigInt(pos.token_amount);
    const h = holdings.get(pos.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = Number(pos.cost_lamports || h.cost);
    } else if (tokens > 0n) {
      holdings.set(pos.mint, {
        mint: pos.mint,
        tokens,
        cost: Number(pos.cost_lamports || 0),
        entrySlot: -1,
        peakRatio: 1,
        peakReal: 0,
        partialTaken: false,
      });
    }
  }
  for (const mint of Array.from(holdings.keys())) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
}

// Marked value of a holding at current reserves, haircut for the sell-side
// curve fee and price impact of exiting into the real reserve.
function markedValue(h: Holding): number {
  const c = curves.get(h.mint);
  if (!c || c.vToken <= 0) return 0;
  const gross = Number(h.tokens) * priceOf(c);
  const impact = gross / Math.max(1, c.realQuote + gross);
  return gross * (1 - 0.0125) * (1 - impact * 0.5);
}

function equity(): number {
  let total = cash;
  for (const h of holdings.values()) total += markedValue(h);
  return total;
}

function distinctTraded(): number {
  let n = 0;
  for (const c of curves.values()) if (c.traded) n += 1;
  return n;
}

// How much to relax entry filters so the twenty-mint guardrail is met even
// in a quiet window. 0 = strict, 1 = fully relaxed. Driven by elapsed
// slots (6h is roughly 54k slots) and how many mints are still missing.
function relaxation(slot: number): number {
  const missing = 22 - distinctTraded();
  if (missing <= 0) return 0;
  const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
  const paceNeeded = missing * 1400; // slots of runway wanted per mint
  if (elapsed < 6000) return 0;
  if (elapsed > 54000 - paceNeeded) return 1;
  if (elapsed > 30000 && missing > 8) return 0.7;
  if (elapsed > 18000 && missing > 12) return 0.45;
  return 0.15;
}

interface Candidate {
  c: CurveInfo;
  score: number;
  ticket: number;
}

function scoreCandidate(c: CurveInfo, slot: number, relax: number): Candidate | null {
  if (c.complete || c.creatorSold) return null;
  if (holdings.has(c.mint) || pendingMints.has(c.mint)) return null;
  if (c.entries >= MAX_PER_MINT) return null;
  if (slot - c.lastExitSlot < 700) return null;
  if (slot - c.lastSlot > 120) return null; // must still be trading

  const age = c.createdSlot === null ? slot - c.firstSlot : slot - c.createdSlot;
  const minAge = 60 - Math.floor(40 * relax);
  if (age < minAge || age > 6000) return null;

  // Reserve depth: the order cap is orderCapBps of real reserve, so a
  // shallow curve cannot take a guardrail-sized ticket at all.
  const cap = Math.floor((c.realQuote * orderCapBps) / 10000);
  const minReal = (5.5 - 3.5 * relax) * LAMPORTS;
  if (c.realQuote < minReal || cap < MIN_TICKET) return null;
  if (c.realQuote > 85 * LAMPORTS) return null; // near migration, upside spent

  decayFlow(c, slot);
  const netFlow = c.recentBuySol - c.recentSellSol;
  const flowRatio = c.recentBuySol / Math.max(1, c.recentSellSol);
  const minBuyers = Math.round(16 - 9 * relax);
  if (c.buyers.size < minBuyers) return null;
  if (c.buys < 24 - Math.floor(14 * relax)) return null;
  if (flowRatio < 2.2 - 1.0 * relax) return null;
  if (netFlow < (0.8 - 0.55 * relax) * LAMPORTS) return null;
  // One whale dumping recently is how these curves die; stay out.
  if (c.biggestRecentSell > 0.16 * c.realQuote) return null;
  if (c.sells > c.buys * 0.85) return null;

  const now = priceOf(c);
  const back = lookback(c, slot, 220);
  if (!back || back.price <= 0) return null;
  const momentum = now / back.price - 1;
  const reserveGrowth = back.real > 0 ? c.realQuote / back.real - 1 : 0;
  if (momentum < -0.55 || momentum > 0.02 + 0.1 * relax) return null; // dip, not chase
  if (reserveGrowth < -0.3) return null;

  // Score blends flow strength, breadth, momentum quality and depth.
  // Momentum is scored on a hump: best around +25% over the lookback.
  const hump = Math.exp(-Math.pow(Math.log1p(momentum) - Math.log1p(0.25), 2) / 0.18);
  const score =
    2.2 * Math.min(2, Math.log(Math.max(1.01, flowRatio))) +
    1.4 * Math.min(1.5, netFlow / (2 * LAMPORTS)) +
    1.1 * Math.min(1.5, c.buyers.size / 30) +
    1.6 * hump +
    0.9 * Math.min(1.5, Math.log10(Math.max(1, c.realQuote / LAMPORTS))) +
    0.8 * Math.min(1.5, reserveGrowth * 3);

  const wanted = Math.floor((0.2 + 0.1 * score) * LAMPORTS);
  const ticket = Math.min(cap, MAX_TICKET, Math.max(MIN_TICKET, wanted));
  return { c, score, ticket };
}

function decide(slot: number): any[] {
  const orders: any[] = [];

  // ---- exits first: freeing a slot matters more than opening one ----
  for (const h of Array.from(holdings.values())) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingMints.has(h.mint)) continue;
    const c = curves.get(h.mint);
    if (!c || h.cost <= 0) continue;
    const value = markedValue(h);
    const ratio = value / h.cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    if (c.realQuote > h.peakReal) h.peakReal = c.realQuote;
    const held = h.entrySlot < 0 ? 0 : slot - h.entrySlot;
    decayFlow(c, slot);
    const flowTurned = c.recentSellSol > c.recentBuySol * 1.25 && c.recentSellSol > 0.25 * LAMPORTS;

    let sellAll = false;
    let sellHalf = false;
    if (c.complete || c.creatorSold) sellAll = true;
    else if (ratio >= 1.45) sellAll = true; // hard take-profit
    else if (ratio >= 1.13 && !h.partialTaken) sellHalf = true; // bank half early
    else if (h.peakRatio >= 1.09 && ratio <= h.peakRatio * 0.93) sellAll = true; // trailing
    else if (ratio <= 0.9) sellAll = true; // hard stop, fees included in ratio
    else if (h.peakReal > 0 && c.realQuote < h.peakReal * 0.68 && ratio < 1.1) sellAll = true;
    else if (flowTurned && ratio < 1.18 && held > 90) sellAll = true;
    else if (held > 220 && ratio < 1.04) sellAll = true; // time stop, dead money
    else if (held > 800) sellAll = true; // absolute time stop

    if (sellAll || sellHalf) {
      const tokens = sellHalf ? h.tokens / 2n : h.tokens;
      if (tokens > 0n) {
        orderSeq += 1;
        const id = "o" + orderSeq;
        orders.push({
          side: "sell",
          client_id: id,
          mint: h.mint,
          token_amount: tokens.toString(),
          max_slippage_bps: 900,
        });
        pending.set(id, { mint: h.mint, side: "sell", slot });
        pendingMints.add(h.mint);
        if (sellHalf) h.partialTaken = true;
      }
    }
  }

  // ---- entries ----
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const committed = holdings.size + Array.from(pending.values()).filter((p) => p.side === "buy").length;
  const freeSlots = maxOpen - committed;
  if (freeSlots <= 0 || totalEntries >= MAX_ENTRIES) return orders;
  if (drawdown > 0.2) return orders; // governor: protect the roll
  if (eq < startCash * 0.72) return orders;

  let freeCash = cash;
  for (const p of pending.values()) freeCash -= txFee;
  // Keep a cash buffer so exits never compete with entries for fees.
  const spendable = freeCash - Math.floor(0.35 * LAMPORTS);
  if (spendable < MIN_TICKET) return orders;

  const relax = relaxation(slot);
  const candidates: Candidate[] = [];
  for (const c of curves.values()) {
    const cand = scoreCandidate(c, slot, relax);
    if (cand) candidates.push(cand);
  }
  // Deterministic order: score desc, then mint asc as the tiebreak.
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let budget = spendable;
  let opened = 0;
  for (const cand of candidates) {
    if (opened >= freeSlots || orders.length >= maxOrdersPerBatch) break;
    // At most two fresh entries per batch: latency is two slots and the
    // same batch's picture goes stale fast on these curves.
    if (opened >= 2) break;
    const ticket = Math.min(cand.ticket, budget);
    if (ticket < MIN_TICKET) continue;
    orderSeq += 1;
    const id = "o" + orderSeq;
    orders.push({
      side: "buy",
      client_id: id,
      mint: cand.c.mint,
      quote_lamports: String(ticket),
      max_slippage_bps: 650,
    });
    pending.set(id, { mint: cand.c.mint, side: "buy", slot });
    pendingMints.add(cand.c.mint);
    cand.c.entries += 1;
    totalEntries += 1;
    budget -= ticket + txFee;
    opened += 1;
  }
  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        cash = Number(msg.capital?.lamports || cash);
        startCash = cash;
        peakEquity = cash;
        maxOpen = msg.caps?.max_open_positions ?? maxOpen;
        maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
        orderCapBps = msg.caps?.max_order_bps_of_real_reserve ?? orderCapBps;
        txFee =
          Number(msg.fees?.base_fee_lamports || 5000) +
          Number(msg.fees?.priority_fee_lamports || 100000);
      } else if (msg.type === "batch") {
        const slot = msg.slot;
        if (firstSlot < 0) firstSlot = slot;
        for (const f of msg.fills || []) applyFill(f, slot);
        syncAccount(msg.account);
        for (const m of msg.marks || []) {
          const c = curveFor(m.mint, slot);
          if (m.slot >= c.lastSlot) {
            c.vQuote = Number(m.virtual_quote_reserves || c.vQuote);
            c.vToken = Number(m.virtual_token_reserves || c.vToken);
            c.realQuote = Number(m.real_quote_reserves || c.realQuote);
          }
        }
        for (const e of msg.events || []) applyEvent(e, slot);
        const orders = decide(slot);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
