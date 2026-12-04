# STRATEGY.md — BTC Ledger bot

## What the bot does

A deterministic trend-following paper-trading bot for the BTC Ledger bounty. It starts
with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles,
answering one JSON decision per candle line (`hold`, or `buy`/`sell` with a whole percent
of total holdings, 20–100). It never trades for real, never touches the network, and
carries no randomness: the same candle lines always produce the same decisions, so the
grader's two runs match byte for byte.

## The core idea

Crypto quoted in BTC spends most of a 3-day window chopping sideways and occasionally
breaks into a sustained directional move. The naive momentum baseline buys every up
candle and sells every down candle: on the practice window it made 440 trades, paid
0.23 BTC in fees, finished at 0.788 BTC with a 21.2% worst drawdown, and scored 0.621
BTC. This bot does the opposite of that: it waits for a trend to prove itself on three
independent readings, takes a small number of large, patient positions, and gets out
when the trend breaks — so it pays the 0.3% fee only a handful of times per window.

## How it decides

Every asset is tracked independently. For each asset the bot keeps the full close
history and two exponential moving averages plus momentum readings:

- **Trend filter (EMA 8 / EMA 64).** The fast EMA (2 h) must sit above the slow EMA
  (16 h) by at least a 0.2% margin, and the latest close must sit above the slow EMA.
  The slow EMA is deliberately long: on the practice window the faster pairs crossed
  11–13 times in 288 steps, and every crossing in chop is a fee paid for nothing.
- **Momentum confirmation, two horizons.** The 3-hour log-return must beat +1.2%, and
  the 12-hour log-return must beat +1.0%. A bounce that is only visible on one horizon
  does not qualify. Both thresholds sit well above the 15-minute noise (about 0.3–0.5%
  standard deviation per candle), so chop rarely arms an entry.
- **Entry size.** One position per asset at a time, 30% of total holdings. With three
  assets the bot can be at most 90% invested, keeping a cash buffer so a buy is never
  rejected for insufficient BTC.
- **Exits.** The whole position is sold when any one of these fires: the close falls
  2% under the entry fill price (stop-loss), the close falls 4% under the best close
  since entry (trailing stop), the 6-hour log-return falls under −1.2% (momentum
  reversal), or the fast EMA crosses back under the slow EMA (trend flip). Exits are
  all-or-nothing on purpose: a half-exit would pay the fee twice for the same idea.

## Drawdown control

The score is final BTC × (1 − worst drawdown), so a 2% drawdown costs exactly as much
as losing 2% of final BTC — protecting the downside is worth as much as chasing upside.
The bot therefore mirrors the ledger exactly (integer pBTC arithmetic: BTC balance,
position quantities, pending orders and their fills at the next candle's open), tracks
its own equity against its running peak, and runs a guard on top of the exits:

- **Drawdown guard.** If equity falls 1.5% below its peak while the bot holds anything,
  it liquidates every position to BTC at once and pauses new entries for 24 steps
  (6 h). The guard fires once per pause window: after it trips, sitting flat in cash
  can never re-trigger it, so the bot can never lock itself out.
- **Cooldown.** After any exit, the same asset cannot be re-entered for 6 steps (1.5 h),
  which stops the bot from buying straight back into the move that just stopped it out.
- **End of window.** No new position is opened from step 283 onward: an order decided
  on the last step never fills, and a late entry has no time to earn its fee back.

## The ledger mirror

Because every spend and every sell is computed from the bot's own exact replica of the
ledger, no order is ever rejected: buy spends are checked against the BTC balance less
the spends of buys still waiting to fill, sells are checked against the position less
the quantities of sells still waiting to fill, and a pending order for an asset blocks
any further order for that asset until its fill (or its rejection) is observed on the
next candle. The mirror settles a pending order when the asset's next line arrives:
if that line closes exactly one step after the decision, the order filled at the new
candle's open; if the line is later, the asset had no candle at the next step and the
order was rejected.

## Parameters

| Parameter | Value | Meaning |
|---|---|---|
| `emaFast` / `emaSlow` | 8 / 64 | EMA spans in candles (2 h / 16 h) |
| `emaMargin` | 0.002 | fast EMA must beat slow EMA by this much |
| `momN` / `momBuy` | 12 / 0.012 | 3 h log-return must beat +1.2% |
| `mom2N` / `mom2Buy` | 48 / 0.01 | 12 h log-return must beat +1.0% |
| `momSell` / `momSellN` | −0.012 / 24 | sell if 6 h log-return falls under −1.2% |
| `exitOnEma` | true | an EMA cross back down also exits |
| `buyPct` | 30 | percent of total holdings spent per entry |
| `stopLoss` / `trail` | 0.02 / 0.04 | stop-loss and trailing stop |
| `ddGuard` / `ddPause` | 0.015 / 24 | guard trip and pause length in steps |
| `cooldown` | 6 | steps before re-entering an asset after an exit |
| `noBuyAfter` | 283 | no new positions from this step on |

## How the parameters were chosen

The parameters were tuned against the practice window (2026-12-01T00:15Z–2026-12-04T00:00Z,
288 steps) with a local simulator that replays the kit's ledger rules exactly — it
reproduces the official grader's numbers to the pBTC for the baselines — and every
candidate was also scored on three stress windows: the practice window played backwards
(a synthetic downtrend), the choppy first half alone, and the rally second half alone.
The chosen set is not the best on any single window; it is the best on the average of
the full window and the reversed window, which is what keeps it from being fitted to
one lucky rally. Findings that held across every sweep: a slow EMA of 64 beats 32 and
48; a 1.2% momentum threshold beats 0.5% and 0.8%; a 12-hour confirmation filters
false entries in downtrends; a 24-step guard pause beats 6 and 12; tighter trailing
stops (1–2%) only add whipsaw trades.

## Practice results

Graded with the kit's own CLI (`node cli/makefun.mjs grade-local --kit . --bot <repo>
--driver process`), two executions, reproduced byte for byte:

| Entry | Score (BTC) | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| This bot | **1.031078** | 1.048629 | 16,737 ppm (1.67%) | 9 |
| Momentum baseline | 0.620892 | 0.787967 | 212,032 ppm (21.20%) | 440 |
| Hold baseline | 1.000000 | 1.000000 | 0 ppm | 0 (not prize-eligible) |

Stress windows for this bot: reversed (downtrend) practice window 0.981883 BTC with
4 trades and 10,218 ppm drawdown; choppy first half 0.985767 BTC with 3 trades;
rally second half 1.035300 BTC with 5 trades. The bot loses little in chop and in a
falling market and captures most of a sustained rally.

On the practice window the bot's 9 trades split 1 ETH / 1 SOL / 7 RAY. That is not a
preference for RAY: RAY is simply the most volatile of the three (about 0.46% per
15-minute candle against 0.31% for ETH and 0.37% for SOL), so its momentum readings
cross the entry thresholds first and most often. In a window where ETH or SOL trends
hardest, the same rules would favour them instead — nothing in the bot is tuned to a
single asset.

## Limits the bot respects

- One decision per input line, answered before the next line is read; it reads until
  end of input and then exits. Nothing is written to stderr.
- No network, no files, no environment, no clock, no randomness. The only input is
  stdin; the only output is one JSON line per input line.
- A malformed line (not JSON, a bad price, a missing key) is answered with a hold, so
  the bot stays in lockstep whatever arrives.
- Runtime is Node 22 (`node main.ts`, erasable TypeScript, no imports). The whole run
  is a few thousand trivial operations — far inside the 300 s wall budget and the
  512 MB memory limit.
