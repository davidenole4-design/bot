// Motore del bot: solo calcoli, nessun ordine reale. Candele: [t, open, high, low, close].
(function (root) {
  const TF = { '15m': 9e5, '1h': 36e5, '4h': 144e5 };
  const COST = 0.003;      // commissione + slippage simulati, per ogni operazione
  const PERP = 0.0005;     // contratti su oro, materie prime e azioni: costano meno
  const KEEP = 90, WARM = 25;

  // id, nome, gruppo, simbolo su Crypto.com
  const C = 'Criptovalute', M = 'Oro e materie prime', A = 'Azioni e indici USA';
  const MARKETS = [
    ...[['XAU', 'Oro'], ['XAG', 'Argento'], ['XPT', 'Platino'], ['XPD', 'Palladio'], ['XCU', 'Rame'], ['CL', 'Petrolio WTI'], ['BZ', 'Petrolio Brent'], ['NATGAS', 'Gas naturale']].map(x => [...x, M, x[0] + 'USDPERP']),
    ...[['BTC', 'Bitcoin'], ['ETH', 'Ethereum'], ['SOL', 'Solana'], ['XRP', 'XRP'], ['DOGE', 'Dogecoin'], ['ADA', 'Cardano'], ['CRO', 'Cronos'], ['LTC', 'Litecoin'], ['SUI', 'Sui'], ['LINK', 'Chainlink'], ['XLM', 'Stellar'], ['NEAR', 'Near'], ['HBAR', 'Hedera'], ['ARB', 'Arbitrum'], ['AVAX', 'Avalanche'], ['DOT', 'Polkadot'], ['BCH', 'Bitcoin Cash'], ['SHIB', 'Shiba Inu'], ['PEPE', 'Pepe'], ['UNI', 'Uniswap'], ['AAVE', 'Aave'], ['TAO', 'Bittensor'], ['HYPE', 'Hyperliquid'], ['ALGO', 'Algorand'], ['ONDO', 'Ondo'], ['INJ', 'Injective'], ['ATOM', 'Cosmos'], ['QNT', 'Quant']].map(x => [...x, C, x[0] + 'USD']),
    ...[['SPY', 'S&P 500'], ['QQQ', 'Nasdaq 100'], ['NVDA', 'Nvidia'], ['TSLA', 'Tesla'], ['AMD', 'AMD'], ['MSFT', 'Microsoft'], ['GOOGL', 'Google']].map(x => [...x, A, x[0] + 'USDPERP'])
  ].map(([id, name, group, sym]) => ({ id, name, group, sym }));

  const LOW = new Set(MARKETS.filter(m => m.sym.endsWith('PERP')).map(m => m.id)), cost = c => LOW.has(c) ? PERP : COST;
  // Valore di una posizione. SELL (dir -1) guadagna quando il prezzo scende, senza leva.
  const worth = (p, v) => p.dir < 0 ? p.qty * (2 * p.entry - v) : p.qty * v, net = (c, p, v) => worth(p, v) - p.qty * v * cost(c);
  const defaults = () => ({ strat: 'figure', tf: '1h', coins: MARKETS.map(m => m.id), size: 10, sl: 3, tp: 6, dd: 5, on: true });
  const fresh = (now, cfg, start = 1000) => ({ v: 4, cfg: cfg || defaults(), start, cash: start, pos: {}, h: {}, last: {}, pend: {},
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

  const equity = st => Object.entries(st.pos).reduce((a, [c, p]) => a + worth(p, st.mark[c] || p.entry), st.cash);

  function log(st, x) { st.trades.push(x); if (st.trades.length > 150) st.trades.shift(); }
  function buy(st, coin, price, t, sig, partial) {
    const spend = Math.min(st.cash, equity(st) * st.cfg.size / 100 * (sig.part || 1));
    if (spend < 5) return;
    st.cash -= spend;
    const qty = spend / (1 + cost(coin)) / price;
    st.pos[coin] = { qty, entry: price, cost: spend, dir: sig.dir || 1, t, strat: sig.strat, partial,
      sl: price * (sig.sl || 1 - st.cfg.sl / 100), tp: price * (sig.tp || 1 + st.cfg.tp / 100), why: sig.why, lines: sig.lines, span: sig.span };
    log(st, { t, coin, side: 'buy', dir: sig.dir || 1, price, usd: spend, why: sig.why });
  }
  function sell(st, coin, price, t, why) {
    const p = st.pos[coin]; if (!p) return;
    const got = net(coin, p, price);
    st.cash += got; delete st.pos[coin]; delete st.pend[coin];
    st.note[coin] = 'Appena venduto: aspetto un segnale nuovo';
    st.armed[coin] = false; // prima di ricomprare il segnale deve spegnersi
    log(st, { t, coin, side: 'sell', dir: p.dir || 1, price, usd: got, pl: got - p.cost, why });
  }

  function decide(st, coin, isFresh) {
    const h = st.h[coin], p = st.pos[coin];
    delete st.pend[coin];
    if (p ? p.strat === 'figure' : st.cfg.strat === 'figure') return (coin === 'XAU' ? analystDecide : chartDecide)(st, coin, isFresh);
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

  // ---------- Lettura del grafico: candele e figure. Le figure ribassiste sono le stesse, a specchio.
  const FIG = {
    hammer: ['Martello', 'Impiccato'], inverted: ['Martello rovesciato', 'Stella cadente'], engulf: ['Engulfing rialzista', 'Engulfing ribassista'],
    harami: ['Harami rialzista', 'Harami ribassista'], pierce: ['Piercing line', 'Nuvola scura'], star: ['Stella del mattino', 'Stella della sera'],
    three: ['Tre soldati bianchi', 'Tre corvi neri'], inside: ['Three inside up', 'Three inside down'], outside: ['Three outside up', 'Three outside down'], tweezer: ['Doppio minimo di candele', 'Doppio massimo di candele'],
    shoulders: ['Testa e spalle rovesciato', 'Testa e spalle'], cup: ['Tazza con manico', 'Tazza rovesciata'], double: ['Doppio minimo', 'Doppio massimo'], tri: ['Triangolo ascendente', 'Triangolo discendente'],
    wedge: ['Cuneo discendente', 'Cuneo ascendente'], sym: ['Triangolo simmetrico rialzista', 'Triangolo simmetrico ribassista'], rect: ['Rettangolo rialzista', 'Rettangolo ribassista'], flag: ['Bandiera rialzista', 'Bandiera ribassista']
  };
  const LOOK = 90, NEED = 60, HOLD = 48;
  const mirror = h => h.map(k => [k[0], -k[1], -k[3], -k[2], -k[4]]);
  const atr = h => { let s = 0, n = 0; for (let i = Math.max(1, h.length - 21); i < h.length - 1; i++, n++) s += Math.max(h[i][2], h[i - 1][4]) - Math.min(h[i][3], h[i - 1][4]); return s / n; };

  function candleSigns(h, a) {
    const n = h.length - 1, K = i => { const [, o, hi, lo, c] = h[n - i]; return { o, c, hi, lo, b: Math.abs(c - o), g: c > o, r: hi - lo, u: hi - Math.max(o, c), d: Math.min(o, c) - lo }; };
    const x = K(0), y = K(1), z = K(2), out = [], e = a * .1;
    const fell = i => h[n - i][4] - h[n - i - 8][4] < -1.5 * a; // prima della figura il prezzo scendeva
    const add = (id, len) => { let lo = Infinity; for (let i = 0; i < len; i++) lo = Math.min(lo, h[n - i][3]); const risk = Math.max(x.c - lo + .2 * a, 1.2 * a); out.push({ id, stop: x.c - risk, target: x.c + 2 * risk, from: h[n - len + 1][0], to: h[n][0] }); };
    const engulf = (p, q) => !p.g && q.g && q.o <= p.c + e && q.c > p.o && q.b > p.b && q.b > .5 * a, harami = (p, q) => !p.g && p.b > .8 * a && q.g && q.o >= p.c - e && q.c < p.o && q.b < .6 * p.b;
    if (fell(1)) {
      if (x.r > .8 * a && x.d >= 2 * x.b && x.u <= .25 * x.r) add('hammer', 1);
      if (x.r > .8 * a && x.u >= 2 * x.b && x.d <= .25 * x.r) add('inverted', 1);
    }
    if (fell(2)) {
      if (engulf(y, x)) add('engulf', 2);
      else if (!y.g && y.b > .8 * a && x.g && x.o <= y.c + e && x.c > (y.o + y.c) / 2) add('pierce', 2);
      if (harami(y, x)) add('harami', 2);
      if (!y.g && x.g && Math.abs(x.lo - y.lo) < e && x.b > .4 * a) add('tweezer', 2);
    }
    if (fell(3)) {
      if (!z.g && z.b > .8 * a && y.b < .35 * a && x.g && x.c > (z.o + z.c) / 2) add('star', 3);
      if (harami(z, y) && x.g && x.c > z.o) add('inside', 3);
      if (engulf(z, y) && x.g && x.c > y.c) add('outside', 3);
    }
    if ([x, y, z].every(k => k.g && k.b > .5 * a && k.u < .4 * k.b) && x.c > y.c && y.c > z.c) add('three', 3);
    return out;
  }

  // Massimi e minimi importanti, alternati. Servono 3 candele dopo per confermarli: nessuno sguardo al futuro.
  function pivots(h, a) {
    const P = [];
    for (let i = 3; i < h.length - 3; i++) {
      let H = true, L = true;
      for (let j = i - 3; j <= i + 3; j++) if (j !== i) { if (h[j][2] > h[i][2]) H = false; if (h[j][3] < h[i][3]) L = false; }
      for (const [is, s, v] of [[H, 1, h[i][2]], [L, -1, h[i][3]]]) {
        if (!is) continue; const l = P.at(-1);
        if (l && l.s === s) { if (s * v > s * l.v) P[P.length - 1] = { i, s, v }; } else if (!l || Math.abs(v - l.v) > 1.5 * a) P.push({ i, s, v });
      }
    }
    return P;
  }

  function figures(h, a) {
    const n = h.length - 1, c = h[n][4], b = h[n - 1][4], P = pivots(h, a), H = P.filter(p => p.s > 0), L = P.filter(p => p.s < 0);
    const h1 = H.at(-2), h2 = H.at(-1), l1 = L.at(-2), l2 = L.at(-1), l0 = L.at(-3), near = (p, q, k) => Math.abs(p.v - q.v) < k * a, T = p => [h[p.i][0], p.v];
    const flat = v => () => v, line = (p, q) => i => p.v + (q.v - p.v) * (i - p.i) / (q.i - p.i);
    const list = [], add = (id, f, height, lines) => {
      const lv = f(n), ht = Math.min(height, 12 * a); if (ht < 2 * a) return;
      const hit = c > lv + .1 * a && b <= f(n - 1) + .1 * a && c - lv < 2.5 * a, wait = c <= lv + .1 * a && lv - c < 3 * a;
      if (hit || wait) list.push({ id, hit, level: lv, stop: Math.min(lv, c) - Math.max(1.5 * a, .4 * ht), target: lv + ht, lines: [...lines, [[h[Math.max(0, n - 12)][0], f(Math.max(0, n - 12))], [h[n][0], lv]]] });
    };
    if (h1 && h2 && l1 && l2) {
      const low = Math.min(l1.v, l2.v), top = Math.max(h1.v, h2.v), late = n - Math.max(h2.i, l2.i) < 30;
      if (late) {
        if (l0 && l0.i < h1.i && h1.i < l1.i && l1.i < h2.i && h2.i < l2.i && l1.v < l0.v - .7 * a && l1.v < l2.v - .7 * a && near(l0, l2, 2)) add('shoulders', line(h1, h2), (h1.v + h2.v) / 2 - l1.v, [[T(l0), T(l1), T(l2)], [T(h1), T(h2)]]);
        if (h2.i - h1.i >= 15 && near(h1, h2, 1) && l2.i > h2.i && l1.i > h1.i && l1.i < h2.i && top - l1.v > 3 * a && l2.v > (top + l1.v) / 2) add('cup', flat(top), top - l1.v, [[T(h1), T(l1), T(h2), T(l2)]]);
        if (h2.i > l1.i && l2.i > h2.i && near(l1, l2, 1.2) && h2.v - low > 3 * a) add('double', flat(h2.v), h2.v - low, [[T(l1), T(h2), T(l2)]]);
        const hs = h2.v - h1.v, ls = l2.v - l1.v, sh = hs / (h2.i - h1.i), sl = ls / (l2.i - l1.i), size = Math.max(h1.v - l1.v, h2.v - l2.v);
        if (near(h1, h2, .6) && ls > .7 * a) add('tri', flat(top), top - low, [[T(h1), T(h2)], [T(l1), T(l2)]]);
        else if (hs < -.7 * a && ls < -.2 * a && sh < sl * 1.3) add('wedge', line(h1, h2), size, [[T(h1), T(h2)], [T(l1), T(l2)]]);
        else if (hs < -.6 * a && ls > .6 * a) add('sym', line(h1, h2), size, [[T(h1), T(h2)], [T(l1), T(l2)]]);
        else if (near(h1, h2, .7) && near(l1, l2, .7)) add('rect', flat(top), top - low, [[T(h1), T(h2)], [T(l1), T(l2)]]);
      }
    }
    // Bandiera: salita veloce, poi una pausa piccola
    let m = n - 1; for (let i = n - 15; i < n; i++) if (h[i][2] > h[m][2]) m = i;
    let q = m; for (let i = Math.max(0, m - 10); i < m; i++) if (h[i][3] < h[q][3]) q = i;
    const pole = h[m][2] - h[q][3]; let dip = Infinity; for (let i = m + 1; i < n; i++) dip = Math.min(dip, h[i][3]);
    if (n - m >= 4 && pole > 5 * a && h[m][2] - dip < .5 * pole) add('flag', flat(h[m][2]), pole * .8, [[[h[q][0], h[q][3]], [h[m][0], h[m][2]]]]);
    return list;
  }

  // Tutto quello che si vede sull'ultima candela chiusa.
  function read(h) {
    h = h.slice(-LOOK); const r = { bull: [], bear: [], wait: [] }; if (h.length < NEED) return r;
    const a = atr(h); if (!(a > 0)) return r;
    for (const s of [0, 1]) {
      const v = s ? mirror(h) : h, f = s ? -1 : 1, fix = x => ({ ...x, name: FIG[x.id][s], key: (s ? '-' : '+') + x.id, stop: f * x.stop, target: f * x.target, level: x.level && f * x.level, lines: x.lines && x.lines.map(l => l.map(([t, p]) => [t, f * p])) });
      const fg = figures(v, a).map(fix), hits = fg.filter(x => x.hit), one = hits.slice(0, 1).map(x => ({ ...x, big: true }));
      r[s ? 'bear' : 'bull'] = [...one, ...candleSigns(v, a).map(fix)];
      if (!hits.length) r.wait.push(...fg.slice(0, 1).map(x => ({ ...x, up: !s })));
    }
    return r;
  }

  // ---------- Esame: ogni figura viene provata sui prezzi passati, costi compresi.
  // Promossa solo se guadagna sia nel periodo vecchio sia in quello recente, e non per caso.
  function exam(all, ms, now) {
    const R = {}, put = (k, t, v) => (R[k] = R[k] || []).push([t, v]); let first = Infinity, last = 0, bars = 0;
    for (const [id, k0] of Object.entries(all)) {
      const k = k0.filter(moved), COST = cost(id), n = k.length, busy = {}, old = {}; if (n < LOOK + 60) continue; first = Math.min(first, k[0][0]); last = Math.max(last, k[n - 1][0]); bars += n;
      let drift = 0; for (let i = LOOK; i < n - 13; i++) drift += k[i + 13][1] / k[i + 1][1] - 1; drift /= n - 13 - LOOK;
      for (let i = LOOK; i < n - 1; i++) {
        const h = k.slice(i - LOOK + 1, i + 1), rd = read(h), e = k[i + 1][1], cl = k[i][4];
        for (const x of rd.bull) {
          if (busy[x.key] > i) continue; const sl = e * x.stop / cl, tp = e * x.target / cl; let j = i + 1, out = null;
          for (; j < n && j <= i + HOLD; j++) { if (k[j][3] <= sl) { out = Math.min(k[j][1], sl); break; } if (k[j][2] >= tp) { out = Math.max(k[j][1], tp); break; } }
          if (out === null) { if (j >= n) continue; out = k[j][1]; }
          busy[x.key] = j; put(x.key, k[i][0], out / e * (1 - COST) / (1 + COST) - 1);
        }
        if (i < n - 13) for (const x of rd.bear) if (!(busy[x.key] > i)) { busy[x.key] = i + 12; put(x.key, k[i][0], k[i + 13][1] / e - 1 - drift); }
        for (const s of ['trend', 'rimbalzo', 'breakout']) {
          const p = old[s];
          if (p) { const o = k[i][3] <= p * .97 ? Math.min(k[i][1], p * .97) : k[i][2] >= p * 1.06 ? Math.max(k[i][1], p * 1.06) : null; if (o) { put('=' + s, k[i][0], o / p * (1 - COST) / (1 + COST) - 1); old[s] = 0; continue; } }
          const d = S[s](h.slice(-45)); if (p && d.sell) { put('=' + s, k[i][0], e / p * (1 - COST) / (1 + COST) - 1); old[s] = 0; } else if (!p && d.buy) old[s] = e;
        }
      }
    }
    const cut = first + (last - first) * .6, avg = v => v.length ? v.reduce((s, x) => s + x[1], 0) / v.length : 0, rows = {};
    for (const [key, v] of Object.entries(R)) {
      const f = key[0] === '-' ? -1 : 1, day = {}; for (const [t, x] of v) { const d = Math.floor(t / 864e5); day[d] = (day[d] || 0) + f * x; }
      const D = Object.values(day), t = D.reduce((s, x) => s + x, 0) / (Math.sqrt(D.reduce((s, x) => s + x * x, 0)) || 1), a = f * avg(v.filter(x => x[0] < cut)), b = f * avg(v.filter(x => x[0] >= cut));
      const cent = x => Math.round(x * 1e4) / 100;
      rows[key] = { n: v.length, w: v.filter(x => f * x[1] > 0).length, m: cent(f * avg(v)), a: cent(a), b: cent(b), t: Math.round(t * 10) / 10, ok: v.length >= 40 && a > 0 && b > 0 && t >= 2 };
    }
    Object.entries(rows).filter(([k, r]) => k[0] === '+' && !r.ok && r.n >= 20 && r.m > -200 * COST).sort((x, y) => y[1].m - x[1].m).slice(0, 4).forEach(([, r]) => { r.go = true; });
    return { t: now, ms, days: Math.round((last - first) / 864e5) || 0, bars, mk: Object.keys(all).length, rows, ai: { oro: all.XAU ? teach({ XAU: all.XAU }) : null, altri: teach(Object.fromEntries(Object.entries(all).filter(([c]) => c !== 'XAU'))) } };
  }
  const label = key => key[0] === '=' ? { trend: 'Vecchia regola: trend', rimbalzo: 'Vecchia regola: rimbalzi', breakout: 'Vecchia regola: massimi' }[key.slice(1)] : (FIG[key.slice(1)] || [])[key[0] === '-' ? 1 : 0];

  // ---------- Analista: guarda medie, struttura, forza, livelli e figure e stima se il prezzo salira' o scendera'.
  // I pesi non sono scelti a mano: li impara dai prezzi passati e si controlla su un periodo che non ha visto.
  const AHEAD = 24, moved = k => k[2] > k[3];
  function curve(v, n) { const a = 2 / (n + 1); let e = v[0]; return v.map(x => e += (x - e) * a); }
  const clip = (x, m) => Math.max(-m, Math.min(m, x));
  function look(h) {
    h = h.slice(-LOOK); if (h.length < NEED) return null; const a = atr(h); if (!(a > 0)) return null;
    const c = h.map(x => x[4]), n = c.length - 1, e20 = curve(c, 20), e50 = curve(c, 50), P = pivots(h, a), H = P.filter(p => p.s > 0), L = P.filter(p => p.s < 0);
    const up = (q, i = q.at(-1), j = q.at(-2)) => !i || !j ? 0 : i.v > j.v + .3 * a ? 1 : i.v < j.v - .3 * a ? -1 : 0, st = (up(H) + up(L)) / 2;
    const hi = Math.max(...h.map(x => x[2])), lo = Math.min(...h.map(x => x[3])), r = rsi(c), rd = read(h), e26 = curve(c, 26), mac = curve(c, 12).map((x, i) => x - e26[i]), sig = curve(mac, 9);
    const big = l => l.length ? (l[0].big ? 1 : .5) : 0;
    const f = [clip((e20[n] - e50[n]) / a, 4) / 2, clip((e20[n] - e20[n - 5]) / a, 3) / 1.5, st, clip((c[n] - c[n - 24]) / a, 10) / 5, clip((r - 50) / 20, 2), (c[n] - lo) / (hi - lo) * 2 - 1, clip((mac[n] - sig[n]) / a, 1) * 2, big(rd.bull) - big(rd.bear), clip((c[n] - c[n - 4]) / a, 5) / 2.5];
    return { h, a, c: c[n], f, e20, e50, P, H, L, st, r, rd, hi, lo };
  }
  // Supporti e resistenze: zone dove il prezzo si e' girato piu' volte.
  function zones(v) {
    const g = []; for (const p of [...v.P].sort((x, y) => x.v - y.v)) { const l = g.at(-1); if (l && p.v - l.sum / l.n < 1.2 * v.a) { l.sum += p.v; l.n++; l.lo = Math.min(l.lo, p.v); l.hi = Math.max(l.hi, p.v); } else g.push({ sum: p.v, n: 1, lo: p.v, hi: p.v }); }
    const z = g.map(x => ({ v: x.sum / x.n, n: x.n, lo: x.lo, hi: x.hi }));
    return { up: z.filter(x => x.v > v.c + .3 * v.a).sort((x, y) => x.v - y.v), down: z.filter(x => x.v < v.c - .3 * v.a).sort((x, y) => y.v - x.v) };
  }
  // Stop dietro al livello piu' vicino, obiettivo al livello opposto se vale almeno 1,5 volte il rischio.
  function plan(v, d) {
    const z = zones(v), back = (d > 0 ? z.down : z.up)[0], risk = clip(back ? Math.abs(v.c - back.v) + .4 * v.a : 2 * v.a, 3 * v.a), R = Math.max(risk, 1.5 * v.a);
    const t = (d > 0 ? z.up : z.down).map(x => Math.abs(x.v - v.c)).find(x => x >= 1.5 * R && x <= 3 * R) || 2 * R;
    return { stop: v.c - d * R, target: v.c + d * t, rr: t / R };
  }
  const dot = (w, f) => w[0] + f.reduce((s, x, i) => s + x * w[i + 1], 0);
  function ridge(X, y, l) {
    const m = X[0].length + 1, A = Array.from({ length: m }, () => Array(m + 1).fill(0));
    X.forEach((f, r) => { const x = [1, ...f]; for (let i = 0; i < m; i++) { for (let j = 0; j < m; j++) A[i][j] += x[i] * x[j]; A[i][m] += x[i] * y[r]; } });
    for (let i = 0; i < m; i++) A[i][i] += l * X.length + 1e-9;
    for (let i = 0; i < m; i++) { let p = i; for (let r = i + 1; r < m; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]]; for (let r = 0; r < m; r++) if (r !== i) { const q = A[r][i] / A[i][i]; for (let j = i; j <= m; j++) A[r][j] -= q * A[i][j]; } }
    return A.map((r, i) => +(r[m] / r[i]).toFixed(5));
  }
  function teach(all) {
    const S = []; let first = Infinity, last = 0;
    for (const [c, k0] of Object.entries(all)) {
      const k = k0.filter(moved), n = k.length; if (n < 400) continue; first = Math.min(first, k[0][0]); last = Math.max(last, k[n - 1][0]);
      for (let i = LOOK; i < n - AHEAD - 1; i += 2) { const v = look(k.slice(i - LOOK + 1, i + 1)); if (v) S.push({ c, k, i, v, t: k[i][0], y: clip((k[i + 1 + AHEAD][1] - k[i + 1][1]) / v.a, 8), f: v.f }); }
    }
    if (S.length < 200) return null;
    const cut = first + (last - first) * .6, A = S.filter(s => s.k[s.i + 1 + AHEAD][0] < cut), B = S.filter(s => s.t >= cut); if (A.length < 100 || B.length < 60) return null;
    const w = ridge(A.map(s => s.f), A.map(s => s.y), .3), abs = A.map(s => Math.abs(dot(w, s.f))).sort((x, y) => x - y), th = abs[Math.floor(abs.length * .65)];
    const hit = l => l.length ? Math.round(l.filter(s => dot(w, s.f) * s.y > 0).length / l.length * 100) : 50, strong = B.filter(s => Math.abs(dot(w, s.f)) >= th), weak = B.filter(s => Math.abs(dot(w, s.f)) < th);
    const busy = {}, T = []; // operazioni finte sul periodo mai visto, costi compresi
    for (const s of strong) { if (busy[s.c] > s.i) continue; const d = dot(w, s.f) > 0 ? 1 : -1, x = plan(s.v, d), e = s.k[s.i + 1][1], K = cost(s.c), sl = e * x.stop / s.v.c, tp = e * x.target / s.v.c; let j = s.i + 1, out = null;
      for (; j <= s.i + AHEAD; j++) { const q = s.k[j], bad = d > 0 ? q[3] : q[2], good = d > 0 ? q[2] : q[3]; if (d * (bad - sl) <= 0) { out = d > 0 ? Math.min(q[1], sl) : Math.max(q[1], sl); break; } if (d * (good - tp) >= 0) { out = tp; break; } }
      if (out === null) out = s.k[j][1]; busy[s.c] = j; T.push([s.t, d * (out / e - 1) - 2 * K]); }
    const avg = l => l.length ? l.reduce((q, x) => q + x[1], 0) / l.length : 0, mid = (cut + last) / 2, day = {}; for (const [t, x] of T) { const q = Math.floor(t / 864e5); day[q] = (day[q] || 0) + x; }
    const D = Object.values(day), t = D.reduce((q, x) => q + x, 0) / (Math.sqrt(D.reduce((q, x) => q + x * x, 0)) || 1), a = avg(T.filter(x => x[0] < mid)), b = avg(T.filter(x => x[0] >= mid)), cent = x => Math.round(x * 1e4) / 100;
    return { w: ridge(S.map(s => s.f), S.map(s => s.y), .3), th: +th.toFixed(5), hs: hit(strong), ns: strong.length, hw: hit(weak), nw: weak.length, days: Math.round((last - cut) / 864e5), n: T.length, win: T.filter(x => x[1] > 0).length, m: cent(avg(T)), t: Math.round(t * 10) / 10, ok: T.length >= 25 && a > 0 && b > 0 && t >= 2 };
  }
  const brain = (st, c) => { const a = (st.school || {}).ai; return a ? (c === 'XAU' ? a.oro : a.altri) : null; };
  function analyze(h, m) {
    const v = look(h.filter(moved)); if (!v) return null; const s = m ? dot(m.w, v.f) : 0, d = s >= 0 ? 1 : -1, strong = !!m && Math.abs(s) >= m.th, z = zones(v), say = [], n = v.e20.length - 1, fig = v.rd.bull[0] || v.rd.bear[0] || v.rd.wait[0];
    say.push(v.e20[n] > v.e50[n] ? [1, 'Media 20 sopra la media 50: spinta verso l\'alto'] : [-1, 'Media 20 sotto la media 50: spinta verso il basso']);
    say.push(v.st > 0 ? [1, 'Massimi e minimi crescenti'] : v.st < 0 ? [-1, 'Massimi e minimi decrescenti'] : [0, 'Struttura laterale, senza direzione']);
    say.push([v.r > 70 ? -1 : v.r < 30 ? 1 : 0, `RSI ${Math.round(v.r)}: ` + (v.r > 70 ? 'salito troppo in fretta' : v.r < 30 ? 'sceso troppo in fretta' : v.r > 55 ? 'compratori un po\' più forti' : v.r < 45 ? 'venditori un po\' più forti' : 'equilibrio')]);
    if (fig) { const b = fig.key[0] === '+' ? 1 : -1; say.push([b, (fig.hit === false ? 'Si sta formando: ' : 'Figura: ') + fig.name]); }
    return { ...v, z, d, strong, score: s, say, fig, plan: plan(v, d), hit: m ? (strong ? m.hs : m.hw) : null, seen: m ? (strong ? m.ns : m.nw) : 0 };
  }
  function analystDecide(st, coin, isFresh) {
    const h = st.h[coin], p = st.pos[coin], m = brain(st, coin), v = analyze(h, m);
    if (!v || !m) { st.note[coin] = v ? 'Prima devo studiare lo storico' : 'Raccolgo dati'; return; }
    const word = v.d > 0 ? 'BUY' : 'SELL';
    if (p) {
      st.note[coin] = (p.dir < 0 ? 'SELL aperto' : 'BUY aperto') + ', lo seguo';
      if (v.strong && v.d !== (p.dir || 1)) st.pend[coin] = { side: 'sell', why: 'La previsione è cambiata: ' + word };
      else if (h.at(-1)[0] - p.t >= AHEAD * TF[st.cfg.tf]) st.pend[coin] = { side: 'sell', why: 'Tempo della previsione finito' };
      return;
    }
    st.note[coin] = v.strong ? 'Previsione ' + word : `Nessun vantaggio chiaro, aspetto (tendenza ${word})`;
    if (!v.strong) return;
    if (!st.cfg.on) { st.note[coin] = 'In pausa: niente operazioni'; return; }
    if (!st.cfg.coins.includes(coin)) return;
    if (equity(st) <= st.dayV * (1 - st.cfg.dd / 100)) { st.note[coin] = 'Limite di perdita di oggi raggiunto'; return; }
    const why = v.say.filter(x => x[0] === v.d).map(x => x[1].split(':')[0])[0] || 'Somma dei segnali';
    st.pend[coin] = { side: 'buy', dir: v.d, why: `${word}: ${why}${m.ok ? '' : ' (in prova)'}`, strat: 'figure', fresh: isFresh, sl: v.plan.stop / v.c, tp: v.plan.target / v.c, part: m.ok ? 1 : .5 };
  }

  function chartDecide(st, coin, isFresh) {
    const h = st.h[coin], p = st.pos[coin], g = (st.school && st.school.rows) || {}, ms = TF[st.cfg.tf];
    if (h.length < NEED) { st.note[coin] = 'Raccolgo dati (' + h.length + ' di ' + NEED + ')'; return; }
    const rd = read(h), bad = rd.bear.find(x => (g[x.key] || {}).ok);
    if (p) {
      st.note[coin] = 'Comprato per: ' + p.why;
      if (bad) st.pend[coin] = { side: 'sell', why: 'Segnale di discesa: ' + bad.name };
      else if (h.at(-1)[0] - p.t >= HOLD * ms) st.pend[coin] = { side: 'sell', why: 'La figura non ha funzionato in tempo' };
      if (st.pend[coin]) st.note[coin] = 'Sto per vendere';
      return;
    }
    st.armed[coin] = true;
    const w = rd.wait[0], seen = rd.bull[0] || rd.bear[0], sig = rd.bull.filter(x => (g[x.key] || {}).ok || (g[x.key] || {}).go).sort((x, y) => (g[y.key].ok - g[x.key].ok) || g[y.key].m - g[x.key].m)[0];
    st.note[coin] = seen && !sig ? `Vedo: ${seen.name}. ${st.school ? 'Nel passato non rende abbastanza, non compro' : 'Prima devo fare l\'esame sul passato'}` : w ? `Si sta formando: ${w.name}. Conferma ${w.up ? 'sopra' : 'sotto'} ${+w.level.toPrecision(6)}` : 'Nessuna figura chiara sul grafico';
    if (!sig) return;
    if (rd.bear.some(x => x.big)) { st.note[coin] = 'Segnali opposti sul grafico, non compro'; return; }
    if (!st.cfg.on) { st.note[coin] = 'In pausa: niente acquisti'; return; }
    if (!st.cfg.coins.includes(coin)) return;
    if (equity(st) <= st.dayV * (1 - st.cfg.dd / 100)) { st.note[coin] = 'Limite di perdita di oggi raggiunto'; return; }
    const c = h.at(-1)[4], ok = g[sig.key].ok;
    st.pend[coin] = { side: 'buy', why: sig.name + (ok ? '' : ' (in prova)'), strat: 'figure', fresh: isFresh, sl: sig.stop / c, tp: sig.target / c, part: ok ? 1 : .5, lines: sig.lines || null, span: sig.from ? [sig.from, sig.to] : null };
    st.note[coin] = 'Segnale di acquisto: ' + sig.name;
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
        st.h[c] = closed.slice(0, -1).filter(moved).slice(-KEEP);
        st.last[c] = closed.length > 1 ? closed.at(-2)[0] : 0;
        start[c] = closed.length ? closed.at(-1)[0] : null;
      } else if (tail != null && all.length && all[0][0] > tail + ms) {
        st.h[c] = []; st.gaps++; delete st.pend[c]; // buco nei dati: non lo invento
      }
      if (st.h[c].length < KEEP && all.length) { const past = all.filter(k => k[0] <= st.last[c] && moved(k)).slice(-KEEP); if (past.length > st.h[c].length) st.h[c] = past; }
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
          if (p.dir < 0 ? high >= p.sl : low <= p.sl) { sell(st, c, p.dir < 0 ? Math.max(op, p.sl) : Math.min(op, p.sl), when, 'Stop loss'); st.note[c] = 'Uscito con stop loss'; }
          else if (p.dir < 0 ? low <= p.tp : high >= p.tp) { sell(st, c, p.dir < 0 ? Math.min(op, p.tp) : Math.max(op, p.tp), when, 'Take profit'); st.note[c] = 'Uscito in guadagno'; }
        }
        st.mark[c] = cl;
      }
      let done = false;
      for (const c of coins) {
        const k = todo[c].get(t); if (!k || t + ms > now) continue;
        st.last[c] = t; done = true; if (!moved(k)) { if (LOW.has(c) && !st.pos[c]) st.note[c] = 'Mercato chiuso, aspetto la riapertura'; continue; }
        st.h[c] = [...st.h[c], k].slice(-KEEP);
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
    if (st.v === 2) { st.v = 3; if (st.cfg.strat === 'auto') st.cfg.strat = 'figure'; }
    if (st.v === 3) { st.v = 4; if (!st.cfg.coins.includes('XAU')) { st.cfg.coins = MARKETS.map(m => m.id).filter(c => c === 'XAU' || st.cfg.coins.includes(c)); if (!st.pos.XAU) { delete st.h.XAU; delete st.last.XAU; } } }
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
  root.Engine = { MARKETS, upgrade, TF, COST, defaults, fresh, step, sell, equity, active, retime, parse, read, exam, label, analyze, brain, net, cost, teach, moved };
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
// Una volta al giorno rifa' l'esame delle figure su circa 4 mesi di prezzi veri.
async function school(st, now) {
  const ms = E.TF[st.cfg.tf], s = st.school; if (st.cfg.strat !== 'figure' || (s && s.ms === ms && now - s.t < 864e5 && s.ai && (s.ai.oro || !st.cfg.coins.includes('XAU') || now - s.t < 36e5))) return;
  const all = {}, q = [...st.cfg.coins];
  const one = async c => {
    const m = new Map(); let end = now;
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${API}?instrument_name=${code(MK[c].sym)}&timeframe=${st.cfg.tf}&count=300&end_ts=${end}`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const k = (await r.json()).result.data.map(x => [+x.t, +x.o, +x.h, +x.l, +x.c]).filter(x => x.every(Number.isFinite) && x[4] > 0), n = m.size;
      for (const x of k) if (x[0] + ms <= now) m.set(x[0], x);
      if (m.size === n || k.length < 50) break;
      end = Math.min(...k.map(x => x[0])) - 1; await wait(60);
    }
    all[c] = [...m.values()].sort((a, b) => a[0] - b[0]);
  };
  await Promise.all(Array.from({ length: 5 }, async () => { while (q.length) { const c = q.shift(); await one(c).catch(e => console.log('Esame senza', c, e.message)); } }));
  if (Object.keys(all).length < st.cfg.coins.length / 2) throw new Error('troppi mercati senza storico');
  st.school = E.exam(all, ms, now);
  console.log('Analista', JSON.stringify(st.school.ai));
  console.log('Esame su', st.school.days, 'giorni:', Object.entries(st.school.rows).map(([k, r]) => `${E.label(k)} ${r.n} casi ${r.m}%${r.ok ? ' PROMOSSA' : r.go ? ' in prova' : ''}`).join(' | '));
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
const OK = { strat: ['figure', 'auto', 'trend', 'rimbalzo', 'breakout'], tf: ['15m', '1h', '4h'], size: [5, 10, 25, 50], sl: [1.5, 3, 5, 8], tp: [3, 6, 10, 20], dd: [3, 5, 10], on: [true, false] };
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
  st.done = st.done || []; E.upgrade(st);
  await school(st, Date.now()).catch(e => console.log('Esame rimandato:', e.message));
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
  // massimo e minimo del saldo in ogni ora: servono alle candele nell'app
  { const h = Math.floor(Date.now() / 36e5) * 36e5, v = E.equity(st), o = (st.ek = st.ek || {})[h] || [v, v]; st.ek[h] = [Math.max(o[0], v), Math.min(o[1], v)]; for (const k of Object.keys(st.ek).sort().slice(0, -120)) delete st.ek[k]; }
  st.run = Date.now();
  save(st);
  for (const i of list) await gh('/issues/' + i.number, 'PATCH', { state: 'closed' }).catch(e => console.log(e.message));
  console.log('Saldo', E.equity(st).toFixed(2), '| posizioni', Object.keys(st.pos).join(' ') || 'nessuna');
  for (const x of st.trades.filter(x => x.t > n0)) console.log(new Date(x.t).toISOString(), x.side, x.coin, x.price, x.why);
})().catch(e => { console.error('Errore:', e.message); process.exit(1); });
