// Headline scoring. A rule-based read of each headline: which way it points, how specific it is to
// one company, and how fresh it is. It is deliberately simple and transparent; the strategy only acts on
// news when the price and volume confirm it, and it refuses trades that fight a strong headline.

const POS = [
  [/\bbeats?\b|\btops\b|\bsurpass(es|ed)?\b|above (estimates|expectations)/i, 1.5],
  [/(raises?|lifts?|boosts?|hikes?) (its )?(full[- ]year |annual |quarterly )?(guidance|outlook|forecast)/i, 2],
  [/\bupgrade[sd]?\b/i, 1.5],
  [/(raises?|lifts?|boosts?) (its )?price target|price target (raised|increased|hiked|boosted)/i, 1],
  [/record (revenue|sales|quarter|profit|earnings|demand)/i, 1],
  [/\bapprov(al|es|ed)\b|\bclears?\b.*\b(fda|regulator)/i, 1],
  [/\b(partnership|partners with|teams up|wins? (a )?(contract|deal)|multi-?billion|strategic (deal|agreement))\b/i, 0.75],
  [/\b(buyback|repurchase)\b/i, 1],
  [/\b(soars?|surges?|jumps?|rall(y|ies|ied)|spikes?|pops?|climbs?|rockets?)\b/i, 0.75],
  [/\b(outperform|overweight|buy rating|strong buy)\b/i, 1],
];
const NEG = [
  [/\bmiss(es|ed)?\b|falls? short|below (estimates|expectations)/i, 1.5],
  [/(cuts?|lowers?|slashes|reduces?|trims?) (its )?(full[- ]year |annual |quarterly )?(guidance|outlook|forecast)|(weak|soft|disappointing) (guidance|outlook|forecast)/i, 2],
  [/\bdowngrade[sd]?\b/i, 1.5],
  [/(cuts?|lowers?|slashes|trims?) (its )?price target|price target (cut|lowered|reduced|slashed|trimmed)/i, 1],
  [/\b(investigat\w*|probe|subpoena|lawsuit|sued|sues|antitrust|fined|penalty|indict\w*)\b/i, 1],
  [/export (ban|restriction|curb|control)s?|\bban(s|ned)?\b|\brestrict(s|ed|ions?)\b|tariffs?/i, 1],
  [/\b(recall|delay(s|ed)?|halt(s|ed)?|outage|breach|hack(ed)?)\b/i, 1],
  [/\b(plunges?|plummets?|tumbles?|sinks?|slumps?|drops?|falls?|slides?|tanks?|craters?|sell-?off)\b/i, 0.75],
  [/\b(underperform|underweight|sell rating)\b/i, 1],
];
const EARNINGS = /\bearnings\b|quarterly results|\b(Q[1-4]|first[- ]quarter|second[- ]quarter|third[- ]quarter|fourth[- ]quarter)\b.*\b(results|revenue|EPS|sales)\b/i;

// Direction of one piece of text: positive for good news, negative for bad, within ±3.
export function sentiment(text) {
  if (!text) return 0;
  let s = 0;
  for (const [re, w] of POS) if (re.test(text)) s += w;
  for (const [re, w] of NEG) if (re.test(text)) s -= w;
  return Math.max(-3, Math.min(3, s));
}

// A story tagged with many tickers (a market wrap) says little about any one of them.
export const specificity = (symbols) => { const n = symbols?.length || 1; return n <= 2 ? 1 : n <= 4 ? 0.6 : n <= 8 ? 0.3 : 0.1; };

// Alpaca news item -> the fields the bot uses.
export function normNews(n) {
  return {
    id: String(n.id), t: Date.parse(n.created_at || n.updated_at), headline: n.headline || '', summary: n.summary || '',
    symbols: n.symbols || [], source: n.source || '', url: n.url || '',
  };
}

// Score every headline once, so the strategy can ask about any symbol cheaply.
export function scoreItem(n) {
  const s = sentiment(n.headline) + 0.5 * sentiment(n.summary);
  return { ...n, s: Math.max(-3, Math.min(3, s)), w: specificity(n.symbols), earnings: EARNINGS.test(n.headline) };
}

// Recency-weighted news score for one symbol at time `now`, counting only headlines published by then.
// latest: the newest headline that matters on its own (strong and specific), which the news setup trades.
export function newsFor(items, symbol, now, halfLifeMin = 30) {
  let score = 0, latest = null, earnings = false;
  const top = [];
  for (const n of items) {
    if (n.t > now || !n.symbols.includes(symbol)) continue;
    const age = (now - n.t) / 60000;
    if (age > 24 * 60) continue;
    if (n.earnings && age < 18 * 60) earnings = true;
    if (!n.s) continue;
    score += n.s * n.w * 0.5 ** (age / halfLifeMin);
    if (Math.abs(n.s) * n.w >= 1 && (!latest || n.t > latest.t)) latest = n;
    top.push(n);
  }
  top.sort((a, b) => b.t - a.t);
  return { score, latest, earnings, recent: top.slice(0, 3) };
}
