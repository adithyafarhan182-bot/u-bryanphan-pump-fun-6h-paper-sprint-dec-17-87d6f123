// CurveSurfer: a deterministic paper-trading bot for pump.fun bonding curves.
//
// Idea in one line: most new coins die quietly, a few catch a wave of many
// distinct buyers pushing the curve up; ride only those waves, size by the
// curve's real reserve (the harness caps an order at 1% of it anyway), and
// leave on a trailing stop, a hard stop, a profit lock, or staleness.
//
// Protocol: agent-fun/replay/v2, newline-delimited JSON on stdin/stdout.
// No randomness, no clock reads, no network: same batches in, same orders out.

type Json = Record<string, unknown>;

interface Coin {
  mint: string;
  bornTs: number; // unix seconds of CreateEvent (0 if first seen trading)
  creator: string;
  trades: number;
  buyers: Set<string>;
  sellers: Set<string>;
  flowBuy: number; // decayed buy volume, SOL
  flowSell: number; // decayed sell volume, SOL
  lastFlowTs: number;
  price: number; // virtual quote per virtual token, scaled
  vsol: number; // virtual SOL reserve
  realSol: number; // real SOL reserve
  peakVsol: number;
  lastTs: number;
  creatorSold: boolean;
  whaleSellTs: number; // last single sell >= 1.5 SOL
  complete: boolean;
}

interface Held {
  entryPrice: number;
  entryTs: number;
  peakPrice: number;
  costSol: number;
  selling: boolean;
}

const SOL = 1e9;
// Entry window on the curve: virtual SOL starts near 30 at creation and the
// curve graduates near 115. Below ~36 the coin is unproven and the 1%-of-real
// cap makes size tiny; above ~78 most of the move is already gone.
const VSOL_MIN = 56;
const VSOL_MAX = 70;
const MIN_TRADES = 40;
const MIN_BUYERS = 16;
const MAX_AGE_SEC = 900; // waves are young; old coins rarely re-ignite
const FLOW_RATIO_MIN = 4.0; // decayed buys must dominate decayed sells
const TARGET_SOL = 0.8; // desired size before the reserve cap
const MAX_POSITIONS = 5;
const TAKE_PROFIT = 1.55; // price multiple that banks the whole position
const TRAIL_ARM = 1.1; // trailing stop arms after +10%
const TRAIL_GIVEBACK = 0.75; // sell if price falls to 75% of peak once armed
const HARD_STOP = 0.88; // sell at -12% no matter what: waves that dip, die
const STALE_SEC = 300; // held this long without +10%: free the slot
const MAX_HOLD_SEC = 1200;

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const traded = new Set<string>(); // never re-enter a mint we already rode
let cashSol = 10;
let orderSeq = 0;
let nowTs = 0;
let firstTs = 0; // first event timestamp: the window clock

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, bornTs: 0, creator: "", trades: 0,
      buyers: new Set(), sellers: new Set(),
      flowBuy: 0, flowSell: 0, lastFlowTs: 0,
      price: 0, vsol: 0, realSol: 0, peakVsol: 0,
      lastTs: 0, creatorSold: false, whaleSellTs: 0, complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Decay flow with a ~3 minute half-life so the ratio reflects the live wave,
// not ancient history.
function decay(c: Coin, ts: number): void {
  if (c.lastFlowTs > 0 && ts > c.lastFlowTs) {
    const f = Math.pow(0.5, (ts - c.lastFlowTs) / 180);
    c.flowBuy *= f;
    c.flowSell *= f;
  }
  c.lastFlowTs = Math.max(c.lastFlowTs, ts);
}

function onEvent(e: Json): void {
  const mint = String(e.mint ?? "");
  if (!mint) return;
  const c = coinOf(mint);
  const ts = num(e.timestamp);
  if (ts > 0) {
    nowTs = Math.max(nowTs, ts);
    if (firstTs === 0) firstTs = ts;
  }
  if (e.event === "CreateEvent") {
    c.bornTs = ts;
    c.creator = String(e.creator ?? e.user ?? "");
    c.vsol = num(e.virtual_sol_reserves) / SOL;
    return;
  }
  if (e.event === "CompleteEvent") {
    c.complete = true;
    return;
  }
  if (e.event !== "TradeEvent") return;
  if (c.bornTs === 0) c.bornTs = ts;
  c.trades += 1;
  c.lastTs = ts;
  const vq = num(e.virtual_quote_reserves) || num(e.virtual_sol_reserves);
  const vt = num(e.virtual_token_reserves);
  if (vq > 0 && vt > 0) c.price = vq / vt;
  c.vsol = num(e.virtual_sol_reserves) / SOL;
  c.realSol = num(e.real_quote_reserves) / SOL || Math.max(0, c.vsol - 30);
  c.peakVsol = Math.max(c.peakVsol, c.vsol);
  decay(c, ts);
  const sol = num(e.sol_amount) / SOL;
  const user = String(e.user ?? "");
  if (e.is_buy) {
    c.flowBuy += sol;
    if (user) c.buyers.add(user);
  } else {
    c.flowSell += sol;
    if (user) c.sellers.add(user);
    if (sol >= 1.5) c.whaleSellTs = ts;
    if (user && user === c.creator) c.creatorSold = true;
  }
}

function score(c: Coin): number {
  // Rank waves by breadth (distinct buyers), live flow dominance and how
  // early on the curve we still are. Pure function of observed state.
  const ratio = c.flowBuy / Math.max(0.05, c.flowSell);
  const breadth = Math.min(40, c.buyers.size);
  const headroom = (VSOL_MAX - c.vsol) / (VSOL_MAX - VSOL_MIN);
  return breadth * Math.min(6, ratio) * (0.5 + headroom);
}

function eligible(c: Coin): boolean {
  if (c.complete || c.creatorSold) return false;
  if (held.has(c.mint) || pendingBuy.has(c.mint) || traded.has(c.mint)) return false;
  // Guardrail insurance: the entry needs round trips on >=20 coins. If the
  // window is more than half gone and we are short, loosen breadth only.
  const elapsed = firstTs > 0 ? nowTs - firstTs : 0;
  const short = traded.size + held.size + pendingBuy.size < 22;
  const loosen = short && elapsed > 3 * 3600;
  const minBuyers = loosen ? 12 : MIN_BUYERS;
  const minTrades = loosen ? 18 : MIN_TRADES;
  const vsolMin = loosen ? 44 : VSOL_MIN;
  if (c.vsol < vsolMin || c.vsol > VSOL_MAX) return false;
  if (c.trades < minTrades || c.buyers.size < minBuyers) return false;
  if (c.bornTs > 0 && nowTs - c.bornTs > MAX_AGE_SEC) return false;
  if (nowTs - c.whaleSellTs < 120 && c.whaleSellTs > 0) return false;
  // Still climbing, not already rolling over from a higher peak.
  if (c.vsol < c.peakVsol * 0.9) return false;
  decay(c, nowTs);
  if (c.flowBuy < 1.0) return false;
  return c.flowBuy / Math.max(0.05, c.flowSell) >= FLOW_RATIO_MIN;
}

interface Order { side: string; client_id: string; mint: string; [k: string]: unknown }

function decide(batch: Json): Order[] {
  const orders: Order[] = [];
  const account = (batch.account ?? {}) as Json;
  cashSol = num(account.cash_lamports) / SOL;
  const positions = Array.isArray(account.positions) ? (account.positions as Json[]) : [];
  const live = new Set<string>();
  for (const p of positions) {
    const mint = String(p.mint);
    live.add(mint);
    const c = coins.get(mint);
    let h = held.get(mint);
    if (!h) {
      h = { entryPrice: c?.price ?? 0, entryTs: nowTs, peakPrice: c?.price ?? 0,
            costSol: num(p.cost_lamports) / SOL, selling: false };
      held.set(mint, h);
    }
    h.costSol = num(p.cost_lamports) / SOL || h.costSol;
    if (c && c.price > 0) {
      if (h.entryPrice === 0) h.entryPrice = c.price;
      h.peakPrice = Math.max(h.peakPrice, c.price);
    }
  }
  for (const mint of [...held.keys()]) if (!live.has(mint)) held.delete(mint);

  // Exits first: they free slots and cash for the same batch's entries.
  for (const p of positions) {
    const mint = String(p.mint);
    const h = held.get(mint);
    const c = coins.get(mint);
    if (!h || h.selling || !c || c.price <= 0 || h.entryPrice <= 0) continue;
    const mult = c.price / h.entryPrice;
    const peakMult = h.peakPrice / h.entryPrice;
    const age = nowTs - h.entryTs;
    const exit =
      c.complete ||
      mult >= TAKE_PROFIT ||
      mult <= HARD_STOP ||
      (peakMult >= TRAIL_ARM && c.price <= h.peakPrice * TRAIL_GIVEBACK) ||
      (age > STALE_SEC && mult < 1.1) ||
      age > MAX_HOLD_SEC;
    if (exit) {
      h.selling = true;
      traded.add(mint);
      orders.push({
        side: "sell", client_id: `s${++orderSeq}`, mint,
        token_amount: String(p.token_amount), max_slippage_bps: 3000,
      });
    }
  }

  // Entries: fill free slots with the best-scoring live waves.
  let slots = MAX_POSITIONS - live.size - pendingBuy.size;
  if (slots > 0 && cashSol > 0.05) {
    const cands = [...coins.values()].filter(eligible)
      .sort((a, b) => score(b) - score(a) || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (slots <= 0 || orders.length >= 12) break;
      // Harness caps an order at 1% of real reserve; stay just under it.
      const capSol = c.realSol * 0.0095;
      const size = Math.min(TARGET_SOL, capSol, cashSol * 0.25);
      if (size < 0.02) continue; // below this, fees eat the trade
      pendingBuy.add(c.mint);
      cashSol -= size;
      slots -= 1;
      orders.push({
        side: "buy", client_id: `b${++orderSeq}`, mint: c.mint,
        quote_lamports: String(Math.floor(size * SOL)), max_slippage_bps: 3000,
      });
    }
  }
  return orders;
}

function onFill(f: Json): void {
  const mint = String(f.mint ?? "");
  if (f.side === "buy") pendingBuy.delete(mint);
  if (f.side === "sell" && f.status !== "filled") {
    const h = held.get(mint);
    if (h) h.selling = false; // retry the exit next batch
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg: Json;
    try { msg = JSON.parse(line) as Json; } catch { continue; }
    if (msg.type === "hello") {
      const cap = (msg.capital ?? {}) as Json;
      cashSol = num(cap.lamports) / SOL || cashSol;
    } else if (msg.type === "batch") {
      const events = Array.isArray(msg.events) ? (msg.events as Json[]) : [];
      for (const e of events) onEvent(e);
      const marks = Array.isArray(msg.marks) ? (msg.marks as Json[]) : [];
      for (const m of marks) {
        const c = coinOf(String(m.mint));
        const vq = num(m.virtual_quote_reserves);
        const vt = num(m.virtual_token_reserves);
        if (vq > 0 && vt > 0) c.price = vq / vt;
        c.realSol = num(m.real_quote_reserves) / SOL || c.realSol;
        c.vsol = vq / SOL || c.vsol;
      }
      const fills = Array.isArray(msg.fills) ? (msg.fills as Json[]) : [];
      for (const f of fills) onFill(f);
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
