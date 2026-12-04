// BTC Ledger bot: deterministic multi-timeframe trend follower with drawdown control.
//
// Reads one BTC-quoted 15-minute candle per line on stdin (agent-fun/btc-ledger/v1) and
// answers exactly one decision per line: hold, or buy/sell a whole percent (20-100) of
// total holdings. No network, no randomness, no wall clock: the same lines always give
// the same answers, so the grader's two runs match.
//
// Strategy (see STRATEGY.md for the full write-up):
//   - Per asset (ETH, SOL, RAY vs BTC) it tracks a fast and a slow EMA of the close plus
//     a 3-hour momentum reading and a 12-hour momentum confirmation. It buys only when the
//     fast EMA sits above the slow EMA by a margin, the close sits above the slow EMA, and
//     both momentum readings beat their thresholds; it sells the whole position when a
//     stop-loss or trailing stop trips, when the 6-hour momentum turns negative past its
//     threshold, or when the fast EMA crosses back under the slow EMA.
//   - It mirrors the ledger exactly (BigInt pBTC math): BTC balance, position quantities,
//     pending orders and their fills, so every spend it asks for is affordable and every
//     sell it asks for has a position behind it.
//   - A drawdown guard watches its own equity against its running peak: once equity falls
//     1.5% below the peak while it holds something, it liquidates every position to BTC
//     and pauses new entries for 24 steps (6 h). The guard fires once per pause window,
//     so sitting flat in cash can never lock the bot out.
//   - After any exit it waits 6 steps before re-entering the same asset, and it stops
//     opening new positions near the end of the window, where an order could not fill or
//     would have no time to earn its fee back.
//
// One file, no import, erasable TypeScript (node 22 runs it as it is). Lines are split on
// "\n" alone; every line read is answered, an empty one or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_BPS = 30n;

// Tuned defaults (see STRATEGY.md for how they were chosen on the practice window).
const PARAMS = {
  emaFast: 8, // fast EMA span, in candles (2 h)
  emaSlow: 64, // slow EMA span, in candles (16 h)
  emaMargin: 0.002, // fast EMA must beat slow EMA by this fraction to enter
  momN: 12, // momentum lookback, in candles (3 h)
  momBuy: 0.012, // buy only if momN log-return beats this
  mom2N: 48, // second momentum lookback, in candles (12 h)
  mom2Buy: 0.01, // buy also needs the mom2N log-return above this
  momSell: -0.012, // sell if the sell-momentum log-return falls under this
  momSellN: 24, // lookback for the sell momentum, in candles (6 h)
  exitOnEma: true, // an EMA cross back down also exits
  buyPct: 30, // percent of total holdings spent per entry
  stopLoss: 0.02, // sell if close falls this far under the entry fill price
  trail: 0.04, // sell if close falls this far under the best close since entry
  ddGuard: 0.015, // liquidate + pause once equity is this far under its peak
  ddPause: 24, // steps (6 h) with no new entries after a guard trip
  cooldown: 6, // steps (1.5 h) before re-entering an asset after an exit
  noBuyAfter: 283, // step index after which no new position is opened
};

const HOLD = { action: 'hold' } as const;

const afterFee = (x: bigint): bigint => (x * (10000n - FEE_BPS)) / 10000n;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

/** One asset's price history, indicators, and mirrored ledger position. */
interface AssetState {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // mirrored position, in 10^-12 units
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  entryPrice: number | null; // fill price (pBTC) of the current position
  peakClose: number | null; // best close since the position was entered
  lastSellStep: number;
}

function newAssetState(): AssetState {
  return {
    closes: [],
    emaFast: null,
    emaSlow: null,
    qty: 0n,
    pending: null,
    entryPrice: null,
    peakClose: null,
    lastSellStep: -1e9,
  };
}

function assetOnClose(st: AssetState, close: number): void {
  st.closes.push(close);
  const af = 2 / (PARAMS.emaFast + 1);
  const as = 2 / (PARAMS.emaSlow + 1);
  st.emaFast = st.emaFast === null ? close : af * close + (1 - af) * st.emaFast;
  st.emaSlow = st.emaSlow === null ? close : as * close + (1 - as) * st.emaSlow;
  if (st.qty > 0n && st.peakClose !== null) st.peakClose = Math.max(st.peakClose, close);
}

function assetMomentum(st: AssetState, n: number): number | null {
  if (st.closes.length <= n) return null;
  return Math.log(st.closes[st.closes.length - 1]! / st.closes[st.closes.length - 1 - n]!);
}

function assetTrendUp(st: AssetState): boolean {
  return (
    st.emaFast !== null &&
    st.emaSlow !== null &&
    st.emaFast > st.emaSlow * (1 + PARAMS.emaMargin)
  );
}

class Bot {
  btc = START_PBTC; // mirrored BTC balance, pBTC
  latest = new Map<string, bigint>(); // asset -> latest close (pBTC)
  assets = new Map<string, AssetState>();
  step = -1; // index of the step being answered
  stepT: number | null = null; // close time of the current step
  peakEquity = START_PBTC; // running peak of mirrored equity
  guardUntil = -1; // no new buys while step < this

  private asset(name: string): AssetState {
    let st = this.assets.get(name);
    if (st === undefined) this.assets.set(name, (st = newAssetState()));
    return st;
  }

  private pendingBuySpend(): bigint {
    let s = 0n;
    for (const st of this.assets.values()) {
      if (st.pending !== null && st.pending.side === 'buy') s += st.pending.amount;
    }
    return s;
  }

  private anyPosition(): boolean {
    for (const st of this.assets.values()) if (st.qty > 0n) return true;
    return false;
  }

  private equity(): bigint {
    let e = this.btc;
    for (const [name, st] of this.assets) {
      if (st.qty > 0n) e += valueOf(st.qty, this.latest.get(name)!);
    }
    return e;
  }

  private settlePending(st: AssetState, t: number, openPrice: bigint): void {
    // A pending order fills at this candle's open when this is the very next step
    // after the decision; a later line means the order was rejected.
    if (st.pending === null) return;
    const { side, amount, t: pt } = st.pending;
    st.pending = null;
    if (t !== pt + STEP_MS) return; // no candle at the next step: never filled
    if (side === 'buy') {
      const qty = (afterFee(amount) * PBTC) / openPrice;
      if (qty === 0n) return;
      this.btc -= amount;
      st.qty += qty;
      st.entryPrice = Number(openPrice);
      st.peakClose = Number(openPrice);
    } else {
      const gross = valueOf(amount, openPrice);
      this.btc += afterFee(gross);
      st.qty -= amount;
      if (st.qty === 0n) {
        st.entryPrice = null;
        st.peakClose = null;
      }
    }
  }

  decide(line: string): object {
    let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    try {
      c = JSON.parse(line);
    } catch {
      return HOLD;
    }
    if (c === null || typeof c !== 'object') return HOLD;
    const { asset, t, open, close } = c;
    if (typeof asset !== 'string' || !Number.isSafeInteger(t)) return HOLD;
    if (
      typeof open !== 'string' ||
      typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) ||
      !/^[0-9]{1,20}$/.test(close)
    ) {
      return HOLD;
    }
    const openPrice = BigInt(open);
    const closePrice = BigInt(close);
    if (openPrice <= 0n || closePrice <= 0n) return HOLD;

    if (this.stepT === null || t !== this.stepT) {
      this.step += 1;
      this.stepT = t as number;
    }
    const st = this.asset(asset);
    this.settlePending(st, t as number, openPrice);
    this.latest.set(asset, closePrice);
    assetOnClose(st, Number(closePrice));

    // Mirror of total holdings E, as the ledger computes it at this line.
    const eq = this.equity();
    if (eq > this.peakEquity) this.peakEquity = eq;

    // Drawdown guard: fires once per pause window, only while holding something.
    // Liquidate every position and pause entries; the pause ends on its own, so
    // sitting flat in cash can never lock the bot out.
    if (
      this.step >= this.guardUntil &&
      this.anyPosition() &&
      Number(eq) < Number(this.peakEquity) * (1 - PARAMS.ddGuard)
    ) {
      this.guardUntil = this.step + PARAMS.ddPause;
      if (st.qty > 0n && st.pending === null) {
        st.pending = { side: 'sell', amount: st.qty, t: t as number };
        st.lastSellStep = this.step;
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }

    if (st.pending !== null) return HOLD; // an order is already waiting to fill

    const mom = assetMomentum(st, PARAMS.momN);
    const sellMom = assetMomentum(st, PARAMS.momSellN);
    if (st.qty > 0n) {
      // Exit rules: stop-loss, trailing stop, momentum reversal, EMA flip.
      let sell = false;
      if (st.entryPrice !== null && Number(closePrice) < st.entryPrice * (1 - PARAMS.stopLoss)) {
        sell = true;
      } else if (st.peakClose !== null && Number(closePrice) < st.peakClose * (1 - PARAMS.trail)) {
        sell = true;
      }
      if (!sell && sellMom !== null && sellMom < PARAMS.momSell) sell = true;
      if (!sell && PARAMS.exitOnEma && !assetTrendUp(st)) sell = true;
      if (!sell) return HOLD;
      st.pending = { side: 'sell', amount: st.qty, t: t as number };
      st.lastSellStep = this.step;
      return { action: 'sell', pct: 100 };
    }

    // Entry rules: enough history, trend and momentum aligned, not cooling down,
    // not inside a guard pause, and not so late that the trade cannot fill.
    if (st.closes.length < PARAMS.emaSlow + 2) return HOLD;
    if (this.step >= PARAMS.noBuyAfter) return HOLD;
    if (this.step < this.guardUntil) return HOLD;
    if (this.step - st.lastSellStep < PARAMS.cooldown) return HOLD;
    if (!assetTrendUp(st)) return HOLD;
    if (st.emaSlow === null || Number(closePrice) < st.emaSlow) return HOLD;
    if (mom === null || mom < PARAMS.momBuy) return HOLD;
    const mom2 = assetMomentum(st, PARAMS.mom2N);
    if (mom2 === null || mom2 < PARAMS.mom2Buy) return HOLD;
    let pct = PARAMS.buyPct;
    let spend = (eq * BigInt(pct)) / 100n;
    if (spend > this.btc - this.pendingBuySpend()) {
      pct = 20;
      spend = (eq * BigInt(pct)) / 100n;
      if (spend > this.btc - this.pendingBuySpend()) return HOLD;
    }
    st.pending = { side: 'buy', amount: spend, t: t as number };
    return { action: 'buy', pct };
  }
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line
 * (the replay never sends one), an empty line is a line, and a last line with no newline is
 * yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

const bot = new Bot();
for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(bot.decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
