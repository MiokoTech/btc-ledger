# btc-ledger-01-entry

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/MiokoTech/btc-ledger-01-entry/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/MiokoTech/btc-ledger-01-entry/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic trend-following paper-trading bot for the BTC Ledger bounty: it starts with 1 BTC of paper money, trades ETH, SOL and RAY against BTC on 15-minute candles, and is scored on final BTC × (1 − worst drawdown).

## Run it

```sh
node main.ts
```

## Strategy

The bot waits for a trend to prove itself on three independent readings before it spends anything: the fast EMA (8 candles) above the slow EMA (64 candles) by a 0.2% margin with the close above the slow EMA, a 3-hour log-return above +1.2%, and a 12-hour log-return above +1.0%. It enters one position per asset at 30% of total holdings, and sells the whole position when a 2% stop-loss, a 4% trailing stop, a 6-hour momentum reversal below −1.2%, or an EMA cross back down fires. A drawdown guard watches its own equity against its running peak: at 1.5% below the peak it liquidates everything to BTC and pauses new entries for 6 hours. See [STRATEGY.md](STRATEGY.md) for the full write-up, including the exact ledger mirror it uses so no order is ever rejected.

## Practice results

Graded with the kit's own CLI on the practice window (2026-12-01–2026-12-04, 288 steps), two executions, reproduced byte for byte:

| Entry | Score | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| This bot | **1.031078 BTC** | 1.048629 | 1.67% | 9 |
| Momentum baseline | 0.620892 BTC | 0.787967 | 21.20% | 440 |
| Hold baseline | 1.000000 BTC | 1.000000 | 0% | 0 (not prize-eligible) |

On stress windows the same bot scores 0.981883 BTC on the practice window played backwards (a synthetic downtrend, 4 trades) and 1.035300 BTC on the rally second half alone (5 trades).

## How it works

`main.ts` is a single self-contained file, no imports, no network, no randomness, no clock. It reads one BTC-quoted candle per line on stdin (`{"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"}`) and answers exactly one JSON decision per line (`{"action":"hold"}` or `{"action":"buy","pct":N}` / `{"action":"sell","pct":N}`), then exits at end of input. It mirrors the ledger in exact integer pBTC arithmetic — BTC balance, position quantities, pending orders and their fills at the next candle's open — so every order it sends is affordable and backed by a real position. A malformed line is answered with a hold, keeping the bot in lockstep. It runs on Node 22 (`node main.ts`) and finishes the whole 864-line window in well under a second.

## Reproducing the grade

From inside the unpacked competition kit, with this repository on disk:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-ledger-01-entry --driver docker
```

(Use `--driver process` on a machine without Docker.) The expected dev result is score `1031077720045` pBTC, final `1048628649015` pBTC, worst drawdown `16737` millionths, 9 trades, 0 rejected decisions, with the two executions reproducing byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=7v6ngb2n&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
