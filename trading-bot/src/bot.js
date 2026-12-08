#!/usr/bin/env node
// Command line:
//   node src/bot.js                 run all day in the mode from config.json (alerts by default)
//   node src/bot.js --mode=paper    place orders in the Alpaca paper account
//   node src/bot.js --once          one look now (or, when the market is closed, a replay of the last session)
//   node src/bot.js --screen        which candidates pass the options screen, and why the others don't
//   node src/bot.js --mode=live --confirm-live    real money; also needs ALPACA_LIVE=yes in .env
import { loadConfig, loadEnv } from './config.js';
import { Alpaca } from './alpaca.js';
import { createBot } from './runner.js';
import { makeLog, makeNotifier } from './notify.js';

loadEnv();
const args = process.argv.slice(2);
const opt = (k) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const cfg = loadConfig(opt('config'));
const once = args.includes('--once'), screenOnly = args.includes('--screen');
const mode = once || screenOnly ? 'alerts' : opt('mode') || cfg.mode || 'alerts';

if (!['alerts', 'paper', 'live'].includes(mode)) { console.error(`Unknown mode "${mode}". Use alerts, paper or live.`); process.exit(1); }
if (mode === 'live' && !(process.env.ALPACA_LIVE === 'yes' && args.includes('--confirm-live'))) {
  console.error('Live trading is off. It needs ALPACA_LIVE=yes in .env, live-account keys, and --confirm-live on the command line.\nRun paper mode first: npm run paper');
  process.exit(1);
}

const log = makeLog();
let api;
try {
  api = new Alpaca({ key: process.env.ALPACA_KEY_ID, secret: process.env.ALPACA_SECRET_KEY, live: mode === 'live', dataUrl: process.env.ALPACA_DATA_URL, tradeUrl: process.env.ALPACA_TRADE_URL });
} catch (e) { console.error(e.message); process.exit(1); }

const bot = createBot({ api, cfg, mode, log, notify: once || screenOnly ? async () => {} : makeNotifier(process.env.ALERT_WEBHOOK_URL, log) });
process.on('SIGINT', () => { log('Stopped. Any open position stays open at Alpaca; restart the bot to keep managing it.'); process.exit(0); });
(screenOnly ? bot.previewScreen() : bot.run({ once })).catch((e) => {
  log(`Fatal: ${e.message}`);
  if (e.status === 401 || e.status === 403) log('Alpaca refused the keys. Check ALPACA_KEY_ID / ALPACA_SECRET_KEY in .env, and that they belong to the paper account unless running live.');
  process.exit(1);
});
