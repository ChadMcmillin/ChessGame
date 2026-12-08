// Alpaca REST client: market data, news, option chains, account and orders.
// Paper and live accounts use the same calls; only the trading host and keys differ.
import { sleep } from './time.js';

const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';
const LIVE = 'https://api.alpaca.markets';

export const normBar = (b) => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });

export class Alpaca {
  constructor({ key, secret, live = false, dataUrl, tradeUrl, fetchImpl }) {
    if (!key || !secret) throw new Error('Missing ALPACA_KEY_ID / ALPACA_SECRET_KEY (see .env.example)');
    this.h = { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret, accept: 'application/json' };
    this.dataUrl = dataUrl || DATA;
    this.tradeUrl = tradeUrl || (live ? LIVE : PAPER);
    this.live = live;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  async req(base, path, { method = 'GET', query, body } = {}) {
    const u = new URL(path, base);
    for (const [k, v] of Object.entries(query || {})) if (v != null && v !== '') u.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.fetch(u, {
          method, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
          headers: body ? { ...this.h, 'content-type': 'application/json' } : this.h,
        });
      } catch (e) {
        // Retry reads on network trouble. Never blindly retry an order: it may have gone through.
        if (method === 'GET' && attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
        throw e;
      }
      if (res.status === 429 || (res.status >= 500 && method === 'GET')) {
        if (attempt < 4) { await sleep((+res.headers.get('retry-after') || 2 ** attempt) * 1000); continue; }
      }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) {
        const e = new Error(`Alpaca ${method} ${u.pathname} → ${res.status} ${json?.message || text.slice(0, 200)}`);
        e.status = res.status; e.body = json;
        throw e;
      }
      return json;
    }
  }

  // Follow next_page_token, merging the `key` field (an array or a map of arrays/objects).
  async pages(base, path, query, key) {
    let token = null, out = null;
    for (let i = 0; i < 500; i++) {
      const r = await this.req(base, path, { query: { ...query, page_token: token } });
      const part = r?.[key];
      if (Array.isArray(part)) out = (out || []).concat(part);
      else if (part) {
        out ||= {};
        for (const [k, v] of Object.entries(part)) out[k] = Array.isArray(v) ? (out[k] || []).concat(v) : v;
      }
      token = r?.next_page_token;
      if (!token) break;
    }
    return out ?? (key === 'news' || key === 'option_contracts' ? [] : {});
  }

  // ---- trading API ----
  account() { return this.req(this.tradeUrl, '/v2/account'); }
  clock() { return this.req(this.tradeUrl, '/v2/clock'); }
  calendar(start, end) { return this.req(this.tradeUrl, '/v2/calendar', { query: { start, end } }); }
  positions() { return this.req(this.tradeUrl, '/v2/positions'); }
  order(id) { return this.req(this.tradeUrl, `/v2/orders/${id}`); }
  placeOrder(o) { return this.req(this.tradeUrl, '/v2/orders', { method: 'POST', body: o }); }
  cancelOrder(id) { return this.req(this.tradeUrl, `/v2/orders/${id}`, { method: 'DELETE' }); }
  optionContracts(query) { return this.pages(this.tradeUrl, '/v2/options/contracts', { limit: 1000, ...query }, 'option_contracts'); }

  // ---- market data ----
  // { SYM: [bar, ...] } oldest first. timeframe: '1Min', '5Min', '1Day'.
  async bars(symbols, timeframe, start, end, feed = 'iex') {
    const raw = await this.pages(this.dataUrl, '/v2/stocks/bars', {
      symbols, timeframe, start: new Date(start).toISOString(), end: end ? new Date(end).toISOString() : undefined,
      limit: 10000, adjustment: 'split', feed, sort: 'asc',
    }, 'bars');
    const out = {};
    for (const [s, list] of Object.entries(raw)) out[s] = list.map(normBar);
    return out;
  }
  // { SYM: { latestTrade, latestQuote, minuteBar, dailyBar, prevDailyBar } }
  stockSnapshots(symbols, feed = 'iex') { return this.req(this.dataUrl, '/v2/stocks/snapshots', { query: { symbols, feed } }); }
  news(symbols, start, end) {
    return this.pages(this.dataUrl, '/v1beta1/news', {
      symbols, start: new Date(start).toISOString(), end: end ? new Date(end).toISOString() : undefined, limit: 50, sort: 'asc', include_content: false,
    }, 'news');
  }
  // Option chain snapshots for one underlying: { OCC: { latestQuote, latestTrade, greeks, impliedVolatility } }
  optionChain(underlying, query) { return this.pages(this.dataUrl, `/v1beta1/options/snapshots/${underlying}`, { limit: 1000, ...query }, 'snapshots'); }
  optionSnapshots(symbols, feed) { return this.pages(this.dataUrl, '/v1beta1/options/snapshots', { symbols, feed }, 'snapshots'); }
}
