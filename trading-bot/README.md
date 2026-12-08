# Trading bot: intraday options on SPY, QQQ, NVDA and big tech

A systematic day-trading bot. During market hours it checks once a minute:

- **Watches**: SPY, QQQ, NVDA, AAPL, MSFT, AMZN, META, GOOGL, TSLA, AMD, AVGO (edit `watchlist` in `config.json`).
- **Reads**: live minute bars, the news feed (Benzinga headlines through Alpaca), and SPY/QQQ as the market's direction.
- **Looks for** three rule-based setups (below). When one lines up, it picks one affordable, liquid call or put.
- **Sends** the full trade plan: why, entry, stop, target, contract, cost, and what the option might be worth at the target and at the stop.
- **Exits**: the same day at the stop, the target, or 3:45 pm ET at the latest. Average holding time is well under a day.

It is separate from the sports apps in this repository and shares no code with them.

> **Read this first.** Nothing here has been shown to make money yet. The rules are standard intraday
> setups, but whether they work on these stocks right now is what the backtest and paper trading are
> for. Buying short-dated options is high risk: a contract can lose most of its value within hours,
> and with a small account each trade risks a large share of it. Run it in alerts or paper mode for
> a few weeks, then judge the results in `state/journal.csv` before risking real money.

## Setup (about 10 minutes)

1. Install [Node.js](https://nodejs.org) 22 or newer.
2. Create a free account at [alpaca.markets](https://alpaca.markets). A paper (practice) account is
   enough: no funding and no ID check. In the dashboard choose **Paper Trading → API Keys → Generate**.
   Paper accounts start with $100,000 of fake money. To practise with realistic numbers, reset the
   paper account to the amount you plan to trade with (Paper account → Reset).
3. In this folder:
   ```
   cp .env.example .env      # then paste your key ID and secret into .env
   npm test                  # checks the rules on made-up data (no keys needed)
   npm run scan              # one look now; when the market is closed it replays the last session
   ```

## Running it

| Command | What it does |
| --- | --- |
| `npm run scan` | One look at the watchlist now, with any live setups and the contract it would buy. When the market is closed it replays the last session and lists every signal. |
| `npm start` | Runs all day in **alerts** mode: no orders. It sends each trade plan and follows it on live option quotes, so every signal gets a result in `state/journal.csv`. |
| `npm run paper` | Same, but places the orders in your Alpaca **paper** account (real quotes, fake money). |
| `npm run backtest` | Replays the last 60 sessions minute by minute (`-- --days=120` for more). See below. |
| `node src/bot.js --mode=live --confirm-live` | Real money. Also needs `ALPACA_LIVE=yes` in `.env` and keys from your live account. |

Leave it running in a terminal from before the open (it waits for 9:30 by itself) until after the
close. Everything it does is printed and saved in `state/bot.log`.

**Phone alerts:** set `ALERT_WEBHOOK_URL` in `.env` to an [ntfy.sh](https://ntfy.sh) topic URL (install the
ntfy app and subscribe to the same long, random topic name) or to a Discord channel webhook.

**Emergency stop:** create an empty file named `STOP` in this folder and the bot opens no new
trades, while still managing anything open. Delete it to resume. Ctrl-C stops the bot entirely: an
open position stays open at Alpaca, and the bot picks it back up when restarted.

## How it decides

**Setups**, in `src/strategy.js`. Each one is "buy calls" when it points up and "buy puts" when it points down.

1. **Opening-range breakout** (9:45–11:30): the first close beyond the high or low of the first 15
   minutes. It has to be on the right side of VWAP, on at least 1.2× normal volume for that time of
   day, and not against SPY and QQQ.
2. **VWAP pullback** (10:00–2:30): a stock trending all morning (VWAP rising, price above it most of
   the last 30 minutes) dips back to VWAP and turns back up. Mirror image for downtrends.
3. **News momentum** (any time in the entry window): a strong, company-specific headline in the last
   30 minutes (an upgrade, a beat, raised guidance, a probe or a downgrade). The price must already
   have moved 0.25–1 ATR in that direction on at least twice normal volume. It never trades against a
   strong headline, whatever the setup.

Each signal gets a **stop** sized from the stock's daily ATR (0.10–0.35 ATR away), a **target** at
2× that distance, and a **score** out of 100. The score adds points when SPY and QQQ agree, volume is
heavy, the news agrees, or the stock is stronger than SPY. It only acts at 60 or more (`minScore`).
The score ranks signals; it is not a win probability.

**Contract**, in `src/options.js`: a call or put with the nearest allowed expiry. For SPY and QQQ that is
**the same day (0DTE)** until 1:30 pm (see below); for everything else, and for SPY and QQQ after 1:30,
it is at least 1 day out (`minDte`). It then picks a delta between 0.20 and 0.60 (closest to 0.40),
a bid-ask spread under 10%, and at least 100 open interest. One contract at the mid price has to cost no more than
`maxPremiumPerTrade` ($100 by default). Buys are limit orders at the mid. Unfilled orders are
cancelled after 45 seconds, never chased.

**Exits**, in `src/exits.js`:

- **Stop:** the stock crosses back through the stop.
- **Breakeven:** once the trade is 1R ahead, the stop moves to the entry price.
- **Target:** the stock reaches the target.
- **Option stop:** the option has lost 35%.
- **No follow-through:** after 2 hours (1 hour for a same-day contract) the trade still isn't half a
  stop's distance ahead.
- **Same-day cutoff:** a contract expiring today is sold by 3:00 pm.
- **Close:** at 3:45 pm (15 minutes before an early close) everything is closed.

Sells are limit orders at the bid, re-tried, with a market order as the last resort.

**Same-day (0DTE) options**, in `config.json` → `options.sameDay`. SPY and QQQ list contracts that
expire every weekday, so the bot buys today's expiry for their signals:

| Setting | Default | Why |
| --- | --- | --- |
| `symbols` | SPY, QQQ | Only names with an expiry every weekday and very tight spreads |
| `lastEntry` | 13:30 | After this, SPY and QQQ use next-day contracts; same-day ones lose value fastest in the afternoon |
| `exitBy` | 15:00 | Sold well before the close, and before brokers start closing expiring positions themselves |
| `maxHoldMin` | 60 | A same-day contract that isn't working is cut after an hour |

A same-day contract costs much less than one expiring tomorrow, which is what lets a $100 trade
buy a near-the-money SPY or QQQ contract. It also moves much more for each dollar the stock moves,
both ways. It can lose half its value in minutes and be worth nothing at the close, and the 35%
option stop will trigger more often. To turn same-day contracts off, set `"symbols": []`.

**Limits**, in `config.json` → `budget`, checked before every trade:

| Setting | Default |
| --- | --- |
| Most paid for one trade | $100 |
| Positions open at once | 1 |
| Trades per day | 2 |
| Stop for the day after losing | $40 |
| Stop for the day after losses in a row | 2 |
| Pattern-day-trader guard | on |

The pattern-day-trader guard applies if your broker still enforces the rule: under $25,000 in a
margin account, no more than 3 day trades in 5 sessions. With the guard on, the bot opens no new
trade once 3 are used.

## The backtest

`npm run backtest` loads Alpaca's historical minute bars and headlines (cached in `cache/`) and replays
each session through the same strategy, limits and exit rules. At each minute it uses only what was
known then. It prints results per setup and per symbol and writes every trade to `state/backtest.json`.

- **Measured:** the stock side. Entries fill at the next minute's open. When one minute touches both
  the stop and the target, it assumes the stop was hit first. `Stock+` and `Avg R` are real results
  from real prices.
- **Modeled:** the option side. The free plan has no historical option quotes, so each contract is
  priced with Black-Scholes, same-day contracts included (each trade is marked `sameDay` in the output). The stock's recent volatility × 1.15 stands in for implied volatility,
  and every trade pays a 6% spread. Treat the dollar columns as a rough guide only.

If a setup does not show a positive average R over a few months, turn it off in `config.json`
(`strategy.setups`). Do the same if its modeled option results stay negative.

## Data notes

- The free Alpaca plan gives real-time prices from the IEX exchange only, a few percent of all
  volume. Prices are reliable for these heavily traded names. Volume is compared with IEX's own normal
  levels, so the ratios still mean something. With a paid data plan, set `"feed": "sip"`.
- Free option quotes are Alpaca's "indicative" feed, which approximates the real market. That is
  why buys are limit orders at the mid and never market orders.
- Headline scoring (`src/news.js`) is a transparent keyword read: direction, how specific the story
  is to one company, and how fresh it is. News alone never triggers a trade unless the price and
  volume confirm it.

## Files

- `config.json`: watchlist, limits and every strategy setting.
- `src/bot.js`: the command line.
- `src/runner.js`: the minute-by-minute loop, orders and alerts.
- `src/strategy.js`, `src/news.js`, `src/options.js`, `src/exits.js`, `src/risk.js`: the rules.
- `src/alpaca.js`: the Alpaca API client.
- `scripts/backtest.js`: the backtest.
- `test/`: unit tests and a full simulated session against a fake Alpaca.
- `state/` (not committed): `journal.csv` with one row per closed trade, `bot.log`, and saved state.

Not financial advice. Options involve substantial risk of loss.
