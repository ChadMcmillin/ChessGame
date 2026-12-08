#!/usr/bin/env node
// Command line:
//   node src/bot.js                 run all day in the mode from config.json (alerts by default)
//   node src/bot.js --mode=paper    place orders in the Alpaca paper account
//   node src/bot.js --once          one look now (or, when the market is closed, a replay of the last session)
//   node src/bot.js --screen        which candidates pass the options screen, and why the others don't
//                                   (also sends one test alert when ALERT_WEBHOOK_URL is set)
//   node src/bot.js --today         only today's session: wait for the open if needed, exit after the close
//   node src/bot.js --today --until=12:30   stop at 12:30 ET, leaving positions and state for the next run
//   node src/bot.js --mode=live --confirm-live    real money; also needs ALPACA_LIVE=yes in .env
import { loadConfig, loadEnv } from './config.js';
import { Alpaca } from './alpaca.js';
import { createBot } from './runner.js';
import { makeLog, makeNotifier } from './notify.js';

loadEnv();
const args = process.argv.slice(2);
const opt = (k) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const cfg = loadConfig(opt('config'));
const once = args.includes('--once'), screenOnly = args.includes('--screen'), today = args.includes('--today'), until = opt('until') ?? null;
const mode = once || screenOnly ? 'alerts' : opt('mode') || cfg.mode || 'alerts';

if (!['alerts', 'paper', 'live'].includes(mode)) { console.error(`Unknown mode "${mode}". Use alerts, paper or live.`); process.exit(1); }
if (until != null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(until)) { console.error(`--until needs a time like 12:30 (ET, 24-hour), not "${until}".`); process.exit(1); }
if (mode === 'live' && !(process.env.ALPACA_LIVE === 'yes' && args.includes('--confirm-live'))) {
  console.error('Live trading is off. It needs ALPACA_LIVE=yes in .env, live-account keys, and --confirm-live on the command line.\nRun paper mode first: npm run paper');
  process.exit(1);
}

const log = makeLog();
let api;
try {
  api = new Alpaca({ key: process.env.ALPACA_KEY_ID, secret: process.env.ALPACA_SECRET_KEY, live: mode === 'live', dataUrl: process.env.ALPACA_DATA_URL, tradeUrl: process.env.ALPACA_TRADE_URL });
} catch (e) { console.error(e.message); process.exit(1); }

const quiet = async () => {}, notify = once ? quiet : makeNotifier(process.env.ALERT_WEBHOOK_URL, log);
const bot = createBot({ api, cfg, mode, log, notify: once || screenOnly ? quiet : notify });

// Stopped from outside (Ctrl-C, or a cancelled or timed-out GitHub run): say so on the phone, since an
// open position is no longer being watched.
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    const msg = 'Any open position stays open at Alpaca and is not being watched; restart the bot (or run the workflow again) to keep managing it.';
    log(`Stopped (${sig}). ${msg}`);
    if (!once && !screenOnly) await Promise.race([notify('Bot stopped', msg), new Promise((r) => setTimeout(r, 4000))]);
    process.exit(0);
  });
}

async function main() {
  if (!screenOnly) return bot.run({ once, today, until });
  const keep = await bot.previewScreen();
  const sent = await notify(`Screen test: ${keep.length ? 'would track ' + keep.join(', ') : 'nothing passes right now'}`, 'Alpaca keys and phone alerts both work. The full table is in the output.');
  if (sent === false) { log('The test alert did not go through: check ALERT_WEBHOOK_URL (for ntfy, https://ntfy.sh/ followed by your topic name).'); process.exitCode = 1; }
  if (sent === null) log('No ALERT_WEBHOOK_URL set, so no test alert was sent.');
}

main().catch(async (e) => {
  log(`Fatal: ${e.message}`);
  const keys = e.status === 401 || e.status === 403;
  if (keys) log('Alpaca refused the keys. Check ALPACA_KEY_ID / ALPACA_SECRET_KEY, and that they belong to the paper account unless running live.');
  if (!once) await notify('Bot stopped with an error', `${e.message}${keys ? '. Alpaca refused the keys.' : ''} Any open position is not being watched.`);
  process.exit(1);
});
