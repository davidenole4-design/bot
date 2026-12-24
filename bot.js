// Motore del bot: solo calcoli, nessun ordine reale. Candele: [t, open, high, low, close].
(function (root) {
  const TF = { '15m': 9e5, '1h': 36e5, '4h': 144e5 };
  const COST = 0.003;      // commissione + slippage simulati, per ogni operazione
  const KEEP = 45, WARM = 25;

  // id, nome, gruppo, simbolo su Crypto.com
  const C = 'Criptovalute', M = 'Oro e materie prime', A = 'Azioni e indici USA';
  const MARKETS = [
    ...[['XAU', 'Oro'], ['XAG', 'Argento'], ['XPT', 'Platino'], ['XPD', 'Palladio'], ['XCU', 'Rame'], ['CL', 'Petrolio WTI'], ['BZ', 'Petrolio Brent'], ['NATGAS', 'Gas naturale']].map(x => [...x, M, x[0] + 'USDPERP']),
    ...[['BTC', 'Bitcoin'], ['ETH', 'Ethereum'], ['SOL', 'Solana'], ['XRP', 'XRP'], ['DOGE', 'Dogecoin'], ['ADA', 'Cardano'], ['CRO', 'Cronos'], ['LTC', 'Litecoin'], ['SUI', 'Sui'], ['LINK', 'Chainlink'], ['XLM', 'Stellar'], ['NEAR', 'Near'], ['HBAR', 'Hedera'], ['ARB', 'Arbitrum'], ['AVAX', 'Avalanche'], ['DOT', 'Polkadot'], ['BCH', 'Bitcoin Cash'], ['SHIB', 'Shiba Inu'], ['PEPE', 'Pepe'], ['UNI', 'Uniswap'], ['AAVE', 'Aave'], ['TAO', 'Bittensor'], ['HYPE', 'Hyperliquid'], ['ALGO', 'Algorand'], ['ONDO', 'Ondo'], ['INJ', 'Injective'], ['ATOM', 'Cosmos'], ['QNT', 'Quant']].map(x => [...x, C, x[0] + 'USD']),
    ...[['SPY', 'S&P 500'], ['QQQ', 'Nasdaq 100'], ['NVDA', 'Nvidia'], ['TSLA', 'Tesla'], ['AMD', 'AMD'], ['MSFT', 'Microsoft'], ['GOOGL', 'Google']].map(x => [...x, A, x[0] + 'USDPERP'])
  ].map(([id, name, group, sym]) => ({ id, name, group, sym }));

  const defaults = () => ({ strat: 'auto', tf: '1h', coins: MARKETS.map(m => m.id), size: 10, sl: 3, tp: 6, dd: 5, on: true });
  const fresh = (now, cfg, start = 1000) => ({ v: 2, cfg: cfg || defaults(), start, cash: start, pos: {}, h: {}, last: {}, pend: {},
    armed: {}, mark: {}, note: {}, trades: [], eq: [[now, start]], day: null, dayT: 0, dayV: start, created: now, gaps: 0 });

  function ema(v, n) { const k = 2 / (n + 1); let e = v[0]; for (const x of v) e += (x - e) * k; return e; }
  function rsi(v, n = 14) {
    let u = 0, d = 0;
    for (let i = 1; i < v.length; i++) {
      const x = v[i] - v[i - 1], a = Math.max(x, 0), b = Math.max(-x, 0);
      if (i <= n) { u += a / n; d += b / n; } else { u = (u * (n - 1) + a) / n; d = (d * (n - 1) + b) / n; }
    }
    return u + d === 0 ? 50 : 100 * u / (u + d);
  }

  const S = {
    trend(h) {
      const c = h.map(x => x[4]), f = ema(c, 9), s = ema(c, 21), p = c.at(-1);
      return { buy: f > s && p > f, sell: f < s, yes: 'Prezzo in salita sopra le medie', out: 'La salita è finita',
        note: f > s ? 'In salita, ma il prezzo è sotto la media' : 'In discesa: aspetto che risalga' };
    },
    rimbalzo(h) {
      const c = h.map(x => x[4]), r = rsi(c), q = rsi(c.slice(0, -1));
      return { buy: q < 32 && r >= 32, sell: r >= 60, yes: 'Rimbalzo dopo un calo forte', out: 'Rimbalzo completato',
        note: 'Aspetto un calo forte seguito da un rimbalzo (RSI ' + Math.round(r) + ')' };
    },
    breakout(h) {
      const p = h.at(-1)[4], hi = Math.max(...h.slice(-21, -1).map(x => x[2])), lo = Math.min(...h.slice(-11, -1).map(x => x[3]));
      return { buy: p > hi, sell: p < lo, yes: 'Superato il massimo recente', out: 'Sceso sotto il minimo recente',
        note: 'Aspetto che superi ' + hi };
    }
  };
  // Automatico: se il mercato ha una direzione chiara segue il trend, altrimenti cerca rimbalzi.
  function pick(h) {
    const c = h.slice(-21).map(x => x[4]); let path = 0;
    for (let i = 1; i < c.length; i++) path += Math.abs(c[i] - c[i - 1]);
    return path && Math.abs(c.at(-1) - c[0]) / path >= 0.3 ? 'trend' : 'rimbalzo';
  }

  const equity = st => Object.entries(st.pos).reduce((a, [c, p]) => a + p.qty * (st.mark[c] || p.entry), st.cash);

  function log(st, x) { st.trades.push(x); if (st.trades.length > 150) st.trades.shift(); }
  function buy(st, coin, price, t, sig, partial) {
    const spend = Math.min(st.cash, equity(st) * st.cfg.size / 100);
    if (spend < 5) return;
    st.cash -= spend;
    const qty = spend / (1 + COST) / price;
    st.pos[coin] = { qty, entry: price, cost: spend, t, strat: sig.strat, partial,
      sl: price * (1 - st.cfg.sl / 100), tp: price * (1 + st.cfg.tp / 100) };
    log(st, { t, coin, side: 'buy', price, usd: spend, why: sig.why });
  }
  function sell(st, coin, price, t, why) {
    const p = st.pos[coin]; if (!p) return;
    const got = p.qty * price * (1 - COST);
    st.cash += got; delete st.pos[coin]; delete st.pend[coin];
    st.note[coin] = 'Appena venduto: aspetto un segnale nuovo';
    st.armed[coin] = false; // prima di ricomprare il segnale deve spegnersi
    log(st, { t, coin, side: 'sell', price, usd: got, pl: got - p.cost, why });
  }

  function decide(st, coin, isFresh) {
    const h = st.h[coin], p = st.pos[coin];
    delete st.pend[coin];
    if (h.length < WARM) { st.note[coin] = 'Raccolgo dati (' + h.length + ' di ' + WARM + ')'; return; }
    const strat = p ? p.strat : st.cfg.strat === 'auto' ? pick(h) : st.cfg.strat;
    const s = S[strat](h);
    if (p) {
      st.note[coin] = 'Comprato, lo tengo';
      if (s.sell) { st.pend[coin] = { side: 'sell', why: s.out }; st.note[coin] = 'Sto per vendere'; }
      return;
    }
    if (!s.buy) { st.armed[coin] = true; st.note[coin] = s.note; return; }
    if (st.armed[coin] === false) { st.note[coin] = 'Appena venduto: aspetto un segnale nuovo'; return; }
    if (!st.cfg.on) { st.note[coin] = 'In pausa: niente acquisti'; return; }
    if (!st.cfg.coins.includes(coin)) return;
    if (equity(st) <= st.dayV * (1 - st.cfg.dd / 100)) { st.note[coin] = 'Limite di perdita di oggi raggiunto'; return; }
    st.pend[coin] = { side: 'buy', why: s.yes, strat, fresh: isFresh };
    st.note[coin] = 'Segnale di acquisto';
  }

  const active = st => [...new Set([...st.cfg.coins, ...Object.keys(st.pos)])];

  // Elabora tutto cio' che e' successo dall'ultima volta, in ordine di tempo.
  // Ogni decisione usa solo candele gia' chiuse in quel momento.
  function step(st, data, now) {
    const ms = TF[st.cfg.tf], coins = active(st).filter(c => data[c]), todo = {}, times = new Set(), start = {};
    for (const c of coins) {
      const all = data[c].filter(k => k[0] <= now);
      const h = st.h[c] || [], tail = h.length ? h.at(-1)[0] : null;
      if (st.last[c] == null) {
        const closed = all.filter(k => k[0] + ms <= now);
        st.h[c] = closed.slice(0, -1).slice(-KEEP);
        st.last[c] = closed.length > 1 ? closed.at(-2)[0] : 0;
        start[c] = closed.length ? closed.at(-1)[0] : null;
      } else if (tail != null && all.length && all[0][0] > tail + ms) {
        st.h[c] = []; st.gaps++; delete st.pend[c]; // buco nei dati: non lo invento
      }
      todo[c] = new Map(all.filter(k => k[0] > st.last[c]).map(k => [k[0], k]));
      for (const t of todo[c].keys()) times.add(t);
    }
    for (const t of [...times].sort((a, b) => a - b)) {
      const day = new Date(t).toDateString();
      for (const c of coins) {
        const k = todo[c].get(t);
        if (k) st.mark[c] = k[1];
      }
      if (st.day !== day && t > (st.dayT || 0)) { st.dayT = t; st.day = day; st.dayV = equity(st); }
      for (const c of coins) {
        const k = todo[c].get(t); if (!k) continue;
        const o = k[1], cl = k[4], open = t + ms > now, q = st.pend[c];
        if (q) {
          delete st.pend[c];
          if (q.side === 'sell') sell(st, c, o, t, q.why);
          else if (!st.pos[c] && st.cfg.on) q.fresh && open ? buy(st, c, cl, now, q, t) : buy(st, c, o, t, q);
          if (st.pos[c]) st.note[c] = 'Comprato, lo tengo';
        }
      }
      for (const c of coins) {
        const k = todo[c].get(t); if (!k) continue;
        const [, o, hi, lo, cl] = k;
        const p = st.pos[c];
        if (p) {
          const part = p.partial === t, low = part ? cl : lo, high = part ? cl : hi, op = part ? cl : o;
          const when = Math.min(now, t + ms);
          if (low <= p.sl) { sell(st, c, Math.min(op, p.sl), when, 'Stop loss'); st.note[c] = 'Uscito con stop loss'; }
          else if (high >= p.tp) { sell(st, c, Math.max(op, p.tp), when, 'Take profit'); st.note[c] = 'Uscito in guadagno'; }
        }
        st.mark[c] = cl;
      }
      let done = false;
      for (const c of coins) {
        const k = todo[c].get(t); if (!k || t + ms > now) continue;
        st.h[c] = [...st.h[c], k].slice(-KEEP); st.last[c] = t; done = true;
        decide(st, c, start[c] === t);
      }
      if (done && t + ms > st.eq.at(-1)[0]) { st.eq.push([t + ms, equity(st)]); if (st.eq.length > 400) st.eq = st.eq.filter((_, i) => i % 2 === 0 || i > 300); }
    }
    return st;
  }
  // Cambio di ritmo: si riparte da candele nuove, le posizioni restano.
  function retime(st) { st.h = {}; st.last = {}; st.pend = {}; for (const p of Object.values(st.pos)) p.partial = null; }

  // Dalla prima versione (4 monete) a tutti i mercati: saldo e storico restano.
  function upgrade(st) {
    if (st.v >= 2) return st;
    st.v = 2; st.dayT = 0;
    st.cfg.coins = MARKETS.map(m => m.id);
    if (st.cfg.size === 25) st.cfg.size = 10;
    return st;
  }

  function parse(res) {
    let d = res && res.payload;
    if (typeof d !== 'object' || !d || !d.data) {
      const txt = typeof d === 'string' ? d : ((res && res.content) || []).map(b => b.text || '').join('\n');
      d = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    }
    const out = d.data.map(k => [Date.parse(k.timestamp), +k.open, +k.high, +k.low, +k.close])
      .filter(k => k.every(Number.isFinite) && k[4] > 0).sort((a, b) => a[0] - b[0]);
    if (!out.length) throw new Error('nessun prezzo');
    return out;
  }
  root.Engine = { MARKETS, upgrade, TF, COST, defaults, fresh, step, sell, equity, active, retime, parse };
})(globalThis);

// ---------- Esecuzione su GitHub: legge i prezzi, aggiorna il conto finto, salva sul ramo "stato".
const { execFileSync } = require('child_process'), fs = require('fs');
const E = globalThis.Engine, REPO = process.env.GITHUB_REPOSITORY, OWNER = REPO.split('/')[0];
const API = process.env.PRICE_API || 'https://api.crypto.com/exchange/v1/public/get-candlestick';
const GH = process.env.GITHUB_API_URL || 'https://api.github.com';
const git = (args, input) => execFileSync('git', args, { encoding: 'utf8', input, maxBuffer: 1e8 }).trim();
const wait = ms => new Promise(r => setTimeout(r, ms));
const MK = Object.fromEntries(E.MARKETS.map(m => [m.id, m]));
const code = s => s.endsWith('USDPERP') ? s.replace('USDPERP', 'USD-PERP') : s.replace(/USD$/, '_USD');

async function prices(st) {
  const coins = E.active(st), q = [...coins], d = {};
  const one = async c => {
    for (let i = 0; i < 3; i++) try {
      const r = await fetch(`${API}?instrument_name=${code(MK[c].sym)}&timeframe=${st.cfg.tf}&count=300`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const k = (await r.json()).result.data;
      d[c] = E.parse({ payload: { data: k.map(x => ({ open: x.o, high: x.h, low: x.l, close: x.c, timestamp: new Date(+x.t).toISOString() })) } });
      return;
    } catch (e) { if (i === 2) console.log('Senza prezzi:', c, e.message); else await wait(1000 * (i + 1)); }
  };
  await Promise.all(Array.from({ length: 6 }, async () => { while (q.length) await one(q.shift()); }));
  if (Object.keys(d).length < coins.length / 2) throw new Error('Troppi mercati senza prezzi: non tocco il conto');
  return d;
}
async function gh(path, method = 'GET', body) {
  const r = await fetch(GH + '/repos/' + REPO + path, { method, body: body && JSON.stringify(body), headers: { authorization: 'Bearer ' + process.env.GH_TOKEN, accept: 'application/vnd.github+json', 'user-agent': 'bot' } });
  if (!r.ok) throw new Error('GitHub ' + r.status + ' ' + path);
  return r.json();
}
// Il conto si crea da zero solo se il ramo non esiste davvero, mai per un errore di rete.
function load() {
  if (!git(['ls-remote', '--heads', 'origin', 'refs/heads/stato'])) return null;
  git(['fetch', '--depth=1', 'origin', 'refs/heads/stato']);
  return JSON.parse(git(['show', 'FETCH_HEAD:stato.json']));
}
function save(st) {
  const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(st));
  const tree = git(['mktree'], `100644 blob ${blob}\tstato.json\n`);
  const id = ['-c', 'user.name=bot', '-c', 'user.email=bot@users.noreply.github.com'];
  const commit = git([...id, 'commit-tree', tree, '-m', 'Conto aggiornato']);
  git(['push', '--force', 'origin', commit + ':refs/heads/stato']);
}
const OK = { strat: ['auto', 'trend', 'rimbalzo', 'breakout'], tf: ['15m', '1h', '4h'], size: [5, 10, 25, 50], sl: [1.5, 3, 5, 8], tp: [3, 6, 10, 20], dd: [3, 5, 10], on: [true, false] };
function apply(st, c, now) {
  if (!c || typeof c !== 'object') return st;
  for (const x of Array.isArray(c.sell) ? c.sell : []) if (MK[x] && st.pos[x]) E.sell(st, x, st.mark[x], now, 'Venduto da te');
  const g = c.cfg && typeof c.cfg === 'object' ? c.cfg : {};
  for (const k in OK) if (OK[k].includes(g[k]) && g[k] !== st.cfg[k]) { st.cfg[k] = g[k]; if (k === 'tf') E.retime(st); }
  if (Array.isArray(g.coins)) {
    const next = E.MARKETS.map(m => m.id).filter(x => g.coins.includes(x));
    if (next.length) { for (const x of next) if (!st.cfg.coins.includes(x) && !st.pos[x]) { delete st.last[x]; delete st.h[x]; delete st.pend[x]; } st.cfg.coins = next; }
  }
  if ([100, 1000, 10000].includes(c.reset)) { const done = st.done; st = E.fresh(now, { ...st.cfg, on: true }, c.reset); st.done = done; }
  return st;
}
(async () => {
  let st = load() || E.fresh(Date.now());
  const n0 = st.trades.length ? st.trades.at(-1).t : 0;
  st.done = st.done || [];
  E.step(st, await prices(st), Date.now());
  // Comandi mandati dall'app: valgono solo quelli scritti dal proprietario del repository.
  const list = (await gh(`/issues?state=open&creator=${OWNER}&sort=created&direction=asc&per_page=50`)).filter(i => i.user.login === OWNER && !i.pull_request && i.title.startsWith('bot:'));
  let changed = false;
  for (const i of list) {
    if (st.done.includes(i.number)) continue;
    try { st = apply(st, JSON.parse(i.body), Date.now()); changed = true; } catch (e) { console.log('Comando ignorato', i.number, e.message); }
    st.done = [...st.done, i.number].slice(-50);
  }
  if (changed) E.step(st, await prices(st), Date.now());
  st.run = Date.now();
  save(st);
  for (const i of list) await gh('/issues/' + i.number, 'PATCH', { state: 'closed' }).catch(e => console.log(e.message));
  console.log('Saldo', E.equity(st).toFixed(2), '| posizioni', Object.keys(st.pos).join(' ') || 'nessuna');
  for (const x of st.trades.filter(x => x.t > n0)) console.log(new Date(x.t).toISOString(), x.side, x.coin, x.price, x.why);
})().catch(e => { console.error('Errore:', e.message); process.exit(1); });
