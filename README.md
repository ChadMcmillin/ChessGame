# Gridiron Scout

An NFL research app for phones. Pick any game this week or next and see, for both teams, every
quarterback, running back, wide receiver and tight end with a real role:

- **Per-game usage and production** – targets, target share, catches, yards and touchdowns for
  receivers and tight ends; carries, rushing yards, yards per carry, targets and touchdowns for
  backs; passing yards, TDs, INTs, completion rate and rushing for quarterbacks.
- **Where the targets go** – each offence's split of targets between WRs, TEs and RBs, with team
  passing and rushing yards per game.
- **Player drill-down** – tap a player for the full season line, a yards chart of their last ten
  games against their season average, and their last six box scores.
- **Injury report** – Out, Doubtful, Questionable and IR tags from the game's injury list.
- Players who have missed time are tagged with their games played, since their averages rest on fewer games.
- **Spotlight: breakout duo** – the two players most likely to have a big game compared with their
  own recent games (at least 1.4× their last-4 average), with a chance for each, the reason, and the
  backtested track record. Each game page shows its own pair.
- **Every line, ranked** (under Spotlight) – ranks every player with a DraftKings pregame prop line (passing, rushing and
  receiving yards, catches, carries, completions, attempts, pass TDs) by the chance they go over, or
  flip it to see who is most likely to fall short. Each card plots the player's last ten games
  against the line and the projection. Each game page also lists its own prop lines this way.

### How "Beat the line" estimates a chance

1. **Form** – the player's game log, weighted toward recent games (`projectStat` in `js/model.js`).
2. **Opponent** – how much of that stat this week's defence allows per game compared with the league
   average. Half of the difference is applied, capped at ±15%, because a season of defence is a noisy sample.
3. **Chance over** – from the projection and the player's game-to-game spread (counted out exactly for
   small whole-number lines), blended 60/40 with how often they have actually cleared that exact line,
   recent games counting more. That keeps one or two huge games from carrying the estimate.
4. **Left out of the ranking** – lines far from the player's form (usually an injury, a new starter or a
   trade the stats can't see yet) are listed separately, and yardage lines under 15 (fringe roles) are skipped.

### How the breakout duo is picked

`scripts/backtest.mjs` (`npm run backtest`) replays past weeks on DraftKings' closing lines, using only
what was known before each game, and writes `data/backtest.json`, which the Spotlight shows.

It found that recent form, matchups and game totals barely predict a big game, but one thing does:
DraftKings setting a player's line well above their last-4 average. Books see role changes before box
scores do (a backup promoted, a teammate ruled out). Over weeks 4–12, lines 1.5× or more above recent
form produced a big game 72% of the time against 23% overall, and each week's top two picks had one
16 of 18 times. The chance shown is a logistic curve fitted to those weeks (`bigChance` in `js/scout.js`).

This is about outperforming recent games, not beating the line: only 10 of those 18 picks went over
DraftKings' number, and across all lines no signal tested beat the line reliably.

These are estimates from public stats, not guarantees: the line already reflects information the model
doesn't have.

### NBA (`nba.html`)

Switch with the NFL / NBA toggle at the top. Today's games and the next two days', and for each game:

- DraftKings' spread and total, and each team's expected score from them.
- Both injury reports.
- Both rotations, sorted by minutes (players ruled out drop to the bottom): minutes, points,
  rebounds, assists and threes per game. Tap a player for shooting splits, their share of the
  team's points and shots, a points trend and their last ten box scores.
- DraftKings' player lines (points, rebounds, assists, threes and the combos) next to each player's
  season, last-5 and last-10 averages and how many of their last ten games went over. These are
  plain counts for research, not predictions.

Everything comes from ESPN's public feed, called from the browser: one request covers the whole
league's season stats (cached three hours), plus the game's injury report and, on tap, a player's
game log. No accounts or keys.

```
npm start        # serves on http://localhost:8080
npm test         # unit tests
```

To use it on a phone, host the folder on any static host (for example GitHub Pages: Settings →
Pages → Deploy from a branch → `/ (root)`), open the URL, and choose "Add to Home Screen".

The stat logic lives in `js/scout.js`; the screens are in `index.html`.

## Gridiron Edge (older betting tools)

A mobile web app that continuously scans NFL games — before kickoff and live — and surfaces the
best-value bets against DraftKings lines: spreads, totals, moneylines, team totals and player props.

### What it does

- **Best Bets** – every market is re-evaluated on each refresh (10 s while games are live, 30 s
  otherwise) and ranked by expected value. Each card shows the DraftKings price, the model's win
  chance, the break-even chance the price needs, the edge, and a suggested stake.
- **Games** – live scores, possession, down and distance, and current DraftKings lines.
- **Game tracker** – field position graphic, last play, live win probability and its chart,
  drive-by-drive log, the full prop board, injuries, line movement and team stats.
- **Money movement** – per game, how far the DraftKings line has moved since it opened and every
  change logged while the app is open. DraftKings does not publish dollars wagered, so line
  movement is used as the footprint of where the money went.
- **Parlay builder** – inside any game, choose how many legs (2–8) and Safer or Value; it picks
  the legs from that game only, shows the chance to hit and the fair price, and lets you swap legs.
- **Slate parlay builder** (`parlay.html`, linked from the header) – build a parlay from any games on the
  slate. It shows odds, payout, the no-vig chance it hits and the book's cut. It handles correlated
  moneyline-and-spread legs in the same game, gives a hit distribution and a round-robin breakdown, and
  can auto-build the cheapest route to a target price. Each leg's chance can be adjusted to bet your own read.
  Player props open under each game: DraftKings' exact pregame lines from the free feed, and DraftKings'
  prices too when an Odds API key is saved (the same key as the main app). Lines come from the free feed;
  the odds service is only asked for the stat tab on screen, 1 credit per tab per game, reused for 10 minutes. Without a key, prop legs use -110 until you type DraftKings' price on the slip.
- **My Bets** – track any suggestion; it is followed live and graded when the game ends.

### Run it

It is a static site with no build step and no API keys.

```
npm start        # serves on http://localhost:8080
npm test         # model unit tests
```

To use it on a phone, host the folder anywhere static (for example GitHub Pages: Settings → Pages →
Deploy from a branch → `/ (root)`), open the URL, and choose "Add to Home Screen".

### Data

Everything comes from ESPN's public NFL feed, called directly from the browser. That feed carries
DraftKings as its odds provider:

| Data | Source |
| --- | --- |
| Scores, clock, possession, spread / total / moneyline with DraftKings prices | scoreboard |
| DraftKings in-game spread / total / moneyline (the scoreboard drops odds at kickoff) | core odds, "Live Odds" provider |
| Drives, plays, box score, win probability, injuries | game summary |
| DraftKings prop lines (player and team) | odds `propBets` |
| Player game logs, rosters | athlete and team endpoints |

Known limits of the feed:

- **Prop prices are not in the free feed**, only the lines, and the app never invents one. Without
  live prices turned on (below), a prop shows the model's chance, its fair price and a "bet at X
  or better" threshold; tap it and enter the price DraftKings is showing to get a real edge.
  Spread, total and moneyline prices do come from the feed and are graded automatically.
- Lines can trail the DraftKings app by a short delay. Live suggestions are dropped when the line
  looks stale (far from what the scoreboard implies, or a prop line not refreshed in 10 minutes).

### Live DraftKings prop prices (optional)

DraftKings does not offer a public price feed and blocks automated access to its own site, so
real prop prices come from [The Odds API](https://the-odds-api.com), a licensed odds service that
carries DraftKings' player-prop lines and prices, updated about once a minute before and during
games.

1. Get an API key from the-odds-api.com.
2. In the app, tap the settings icon (top right), paste the key, and tap **Save and connect**.

From then on DraftKings' lines and prices replace the free feed's lines for every covered market
(passing, rushing, receiving, anytime touchdown and more), and props are graded automatically.

The service bills in credits: one credit per market per game per check. Settings lets you choose
which markets, how often, and which games, shows an estimate, and shows credits remaining. Checks
only run while the app is on screen, and stop when credits run out. The service's free key includes
500 credits a month; with **Only when I tap** selected nothing is spent until you press "Get
DraftKings prices" on a game, which makes the free key last about 50 checks. The key is stored only on the
device (`js/odds.js` sends it to the odds service and nowhere else).

### The model (`js/model.js`)

- **Team ratings** – offense and defense rated separately from every final score this season,
  adjusted for opponent and home field, regressed toward average for small samples.
- **Pregame** – the model's number is pulled 70% of the way toward the market before computing
  cover probability, so only real disagreements survive the vig.
- **Live** – projected final margin and total are recomputed from score, clock, possession and
  field position, anchored to the closing pregame line, and blended with ESPN's win probability.
- **Props** – recency-weighted projection from the player's game logs (low whole-number lines such
  as 0.5 receptions are counted out exactly rather than approximated); live, it adds what the
  player already has to a pace-adjusted remainder. Once a real price is entered, the model's
  probability is pulled halfway toward the market's own before the edge is computed. Players
  whose line is far from their season form are flagged "role changed?" and not bet.
- **Grades** – A ≥ 6% expected value, B ≥ 3%, C ≥ 1%. Stakes are quarter-Kelly, capped at 2 units.

These are estimates from a simple public-data model, not guarantees. Bet responsibly; 21+.
Problem gambling help: 1-800-GAMBLER.
