/* SIF Competitor Monitor — drawings, controls and calcs. Data: funds, daily, alloc, holdings, trades, aum, sources. */
(function () {
  const root = document.getElementById('sif');
  // vivid, high-contrast series colours on a light page (fixed here so the claude.ai and static copies match)
  // nine clearly different hues; a 10th+ series reuses a hue with a dashed line (see mfdash), never a second shade
  // every pair at least 17 OKLab units apart for normal vision (old orange/red pair was 9, easy to confuse)
  const C = ['#1f6fd1', '#ff4f00', '#1b9e3e', '#5b2a86', '#ff7eb6', '#14b8c4', '#7a4a2a', '#111827', '#9acd32'];
  const col = (i) => C[i % Math.max(C.length, 1)] || 'var(--color-fg)';
  if (root) {
    root.style.setProperty('--sif-c-open', col(0));
    root.style.setProperty('--sif-c-hedged', 'color-mix(in srgb, ' + col(0) + ' 40%, transparent)');
    root.style.setProperty('--sif-c-reit', col(3));
    root.style.setProperty('--sif-c-debt', col(1));
    root.style.setProperty('--sif-c-mm', 'color-mix(in srgb, ' + col(1) + ' 55%, transparent)');
    root.style.setProperty('--sif-c-cash', col(2));
    root.style.setProperty('--sif-c-resid', 'var(--cds-chart-muted)');
  }

  const CAT_SHORT = { 'Hybrid long-short': 'HLS', 'Equity long-short': 'ELS', 'Ex-top 100 long-short': 'Ex100', 'Active asset allocator': 'AAA', 'Sector rotation': 'SR' };
  const BENCH = ['nifty_tri', 'blend', 'debt65', 'arbitrage', 'liquid', 'nifty50'];
  const BENCH_STYLE = { nifty_tri: '6 3', blend: '3 3', debt65: '10 4', arbitrage: '1 3', liquid: '1 5', nifty50: '8 3 2 3' };
  const BENCH_COLOR = { nifty_tri: '#111827', blend: '#64748b', debt65: '#a16207', arbitrage: '#0f766e', liquid: '#94a3b8', nifty50: '#374151' };
  const DEFAULT_HL = ['SIF-9', 'SIF-79', 'SIF-139', 'SIF-14', 'SIF-145'];
  const S = window.SIF = {
    cat: 'Hybrid long-short', win: 'all', metric: 'idx', hl: [], slot: {}, range: null, annual: true, bench: new Set(['nifty_tri', 'blend', 'debt65', 'arbitrage']),
    sort: { key: 'ret_inception', dir: -1 }, fund: null, kind: 'all', period: null, catInit: null,
  };

  const num = (v) => (v === null || v === undefined || v === '' ? NaN : +v);
  const f1 = d3.format('.1f'), f2 = d3.format('.2f'), sg1 = d3.format('+.1f'), f0 = d3.format(',.0f'), fq = d3.format(',.0f');
  const fx = (v, f) => (Number.isFinite(v) ? f(v) : '–');
  const parseDate = d3.utcParse('%Y-%m-%d'), fmtDate = d3.utcFormat('%d %b %Y'), fmtMon = d3.utcFormat('%b %y');

  // ---------- data access ----------
  const cache = new WeakMap();
  function rows(id) {
    const r = dash.data(id);
    return r.status === 'ok' ? r.data : null;
  }
  function funds() {
    const d = rows('funds'); if (!d) return null;
    if (cache.has(d)) return cache.get(d);
    const out = d.map((r) => {
      const o = { ...r };
      for (const k of Object.keys(r)) if (!['id', 'kind', 'brand', 'sponsor', 'name', 'category', 'isin', 'first_date', 'last_date', 'fund'].includes(k) && !k.endsWith('_date')) o[k] = num(r[k]);
      if (r.first_date && r.last_date) o.span_days = Math.round((parseDate(r.last_date) - parseDate(r.first_date)) / 864e5);
      if (r.kind === 'SIF' && Number.isFinite(o.span_days)) o.days_live = o.span_days;
      return o;
    });
    cache.set(d, out); return out;
  }
  function daily() {
    const d = rows('daily'); if (!d) return null;
    if (cache.has(d)) return cache.get(d);
    const by = new Map();
    for (const r of d) {
      if (!by.has(r.id)) by.set(r.id, []);
      by.get(r.id).push({ date: parseDate(r.date), ds: r.date, nav: num(r.nav), idx: num(r.idx), dd: num(r.dd), vol20: num(r.vol20), vol60: num(r.vol60), beta20: num(r.beta20), beta60: num(r.beta60), ret1m: num(r.ret1m), ret3m: num(r.ret3m), ret6m: num(r.ret6m), ret12m: num(r.ret12m), sharpe6m: num(r.sharpe6m) });
    }
    for (const a of by.values()) a.sort((x, y) => x.date - y.date);
    cache.set(d, by); return by;
  }
  function allocLatest() {
    const d = rows('alloc'); if (!d) return null;
    const m = new Map();
    for (const r of d) { const p = m.get(r.fund); if (!p || r.asof > p.asof) m.set(r.fund, r); }
    return m;
  }
  const QRANK = (q) => (q === 'Official' ? 3 : q === 'Reported' ? 1 : 2);
  const QCLS = (q) => (q === 'Official' ? 'official' : q === 'Reported' ? 'reported' : 'disclosed');
  function aumLatest() {
    const d = rows('aum'); if (!d) return null;
    const m = new Map();
    for (const r of d) {
      if (r.kind !== 'Fund') continue;
      const p = m.get(r.fund);
      const better = !p || r.date > p.date || (r.date === p.date && QRANK(r.quality) > QRANK(p.quality));
      if (better) m.set(r.fund, r);
    }
    return m;
  }
  const CATS = [
    { key: 'Hybrid long-short', c: '#2563eb', what: 'Holds both shares and bonds, and may run a limited short book.',
      rule: 'At least 25% in equity and 25% in debt. Unhedged short derivatives up to 25% of NAV.',
      liq: 'Interval strategy: redemption at most twice a week, listed on an exchange.' },
    { key: 'Equity long-short', c: '#ea580c', what: 'Mainly a share portfolio, with the option of short positions through derivatives.',
      rule: 'At least 80% in equity. Unhedged short derivatives up to 25% of NAV.',
      liq: 'Open-ended or interval; daily redemption or less often.' },
    { key: 'Ex-top 100 long-short', c: '#16a34a', what: 'Shares outside the 100 largest companies (mid and small caps), plus shorts.',
      rule: 'At least 65% outside the top 100 by AMFI market-cap rank; up to 35% may be in the top 100, including index derivatives. Unhedged shorts up to 25%, only in stocks outside the top 100.',
      liq: 'Open-ended or interval; daily redemption or less often.' },
    { key: 'Active asset allocator', c: '#9333ea', what: 'Moves freely between shares, bonds, InvITs and commodity derivatives.',
      rule: 'No minimum in any asset class. Unhedged shorts up to 25%, in equity and debt only (not commodities).',
      liq: 'Interval strategy: redemption at most twice a week, listed on an exchange.' },
    { key: 'Sector rotation', c: '#db2777', what: 'Shares in at most four sectors at a time, rotated as views change.',
      rule: 'At least 80% in equity of at most four sectors. Unhedged shorts up to 25%, taken at sector level: cannot be long and short the same sector.',
      liq: 'Open-ended or interval; daily redemption or less often.' },
    { key: 'Debt long-short', c: '#0f766e', what: 'Bonds across maturities, with short positions through exchange-traded debt derivatives.',
      rule: 'Unhedged short through exchange-traded debt derivatives up to 25%.', liq: 'Interval strategy: redemption at most once a week.' },
    { key: 'Sectoral debt long-short', c: '#64748b', what: 'Bonds of at least two sectors, with sector-level shorts.',
      rule: 'At least two sectors, at most 75% in one. Unhedged shorts up to 25%, at sector level.', liq: 'Interval strategy: redemption at most once a week.' },
  ];
  const CATC = Object.fromEntries(CATS.map((c) => [c.key, c.c]));
  function fams() {
    const d = rows('families'); if (!d) return null;
    if (cache.has(d)) return cache.get(d);
    // aum: net assets in the fund's latest monthly portfolio disclosure from the AMC (aum_disc_cr, dated aum_disc_date);
    // where no AMC file is held, the latest figure Groww reports (read date in aum_read; no month-end stated: aumGroww)
    const out = d.map((r) => { const l = num(r.aum_latest_cr), sp = num(r.aum_sep_cr), dc = num(r.aum_disc_cr);
      const hasDisc = Number.isFinite(dc) && dc > 0;
      const g = Number.isFinite(l) && l > 0 ? l : sp;
      return { ...r, aum: hasDisc ? dc : g, aumDate: hasDisc ? r.aum_disc_date : '', aumGroww: !hasDisc && Number.isFinite(g) && g > 0,
        aumSep: sp, moved: !hasDisc && Number.isFinite(l) && Number.isFinite(sp) && Math.abs(l - sp) > 0.5, ter: num(r.ter_direct), risk: num(r.risk_level) }; });
    cache.set(d, out); return out;
  }
  const readDate = () => { const R = fams(); const d = R && d3.max(R, (r) => r.aum_read); return d ? fmtDate(parseDate(d)) : ''; };
  const fcr = (v) => (Number.isFinite(v) ? '₹' + f0(v) + ' cr' : '–');
  // Fund names always read 'Platform (fund house)', plus that fund's AUM where it helps identify it
  const AMC_SHORT = { 'Aditya Birla Sun Life': 'Aditya Birla', 'ICICI Prudential': 'ICICI Pru', 'Franklin Templeton': 'Franklin', 'Mahindra Manulife': 'Mahindra', 'Kotak Mahindra': 'Kotak', 'Quant': 'quant', 'JioBlackRock': 'Jio BlackRock', '360 ONE Asset': '360 ONE' };
  function fmeta(code) { const R = fams(); const r = R ? R.find((x) => x.code === code) : null; return r ? { amc: AMC_SHORT[r.amc] || r.amc, aum: r.aum } : {}; }
  const withHouse = (brand, code, category) => { const m_ = fmeta(code); return brand + (m_.amc ? ' (' + m_.amc + ')' : '') + (S.cat === 'all' && category ? ' ' + (CAT_SHORT[category] || '') : ''); };
  const aumTxt = (code) => { const m_ = fmeta(code); return Number.isFinite(m_.aum) && m_.aum > 0 ? '₹' + d3.format(',.0f')(m_.aum) + ' cr' : ''; };
  const label = (f) => (f.kind === 'SIF' ? withHouse(f.brand, f.id, f.category) : f.brand);
  const labelAum = (f) => (f.kind === 'SIF' && aumTxt(f.id) ? label(f) + ' · ' + aumTxt(f.id) : label(f));
  const allocLabel = (r) => withHouse(r.brand, r.code, r.category || 'Hybrid long-short');
  const allocIn = (r) => S.cat === 'all' || (r.category || 'Hybrid long-short') === S.cat;
  const famLabel = () => (S.cat === 'all' ? 'All SIF funds' : S.cat);
  const inCat = (f) => f.kind === 'SIF' && (S.cat === 'all' || f.category === S.cat);

  function ensureHL(F) {
    if (S.catInit === S.cat) return;
    S.catInit = S.cat;
    const pool = F.filter(inCat);
    // every fund in the family is shown by default; colours go to the largest funds first
    const aumOf = (f) => { const R = fams(); const r = R ? R.find((x) => x.code === f.id) : null; return r && Number.isFinite(r.aum) ? r.aum : -1; };
    const hl = pool.slice().sort((a, b) => aumOf(b) - aumOf(a) || label(a).localeCompare(label(b))).map((f) => f.id);
    S.hl = hl; S.slot = {}; hl.forEach((c, i) => (S.slot[c] = i));
  }
  const colorOf = (id) => (id in S.slot ? col(S.slot[id]) : 'var(--cds-chart-muted)');
  function toggleHL(id) {
    const i = S.hl.indexOf(id);
    if (i >= 0) { S.hl.splice(i, 1); delete S.slot[id]; }
    else {
      const used = new Set(Object.values(S.slot));
      let s = 0; while (used.has(s)) s++;
      S.hl.push(id); S.slot[id] = s;
    }
  }
  function redraw(...names) { for (const n of names) dash.draw(n); }
  const ROLLS = ['rollnote', 'roll1m', 'roll3m', 'roll6m', 'roll12m', 'rolltable'];
  const ALL = ['chips', 'score', 'ts', ...ROLLS, 'scatter', 'scnote', 'cons', 'constitle', 'consnum', 'constable', 'fundsel', 'ddtiles', 'hist', 'histnote', 'periodsel', 'trades', 'hold', 'holdnote', 'aum', 'aumtitle', 'aumnote', 'attr'];

  function winStart(F, lastDate) {
    const days = { '1m': 30, '3m': 91, '6m': 182, '1y': 365 }[S.win];
    if (days) return d3.utcDay.offset(lastDate, -days);
    if (S.win === 'common') {
      const ds = F.filter((f) => S.hl.includes(f.id)).map((f) => parseDate(f.first_date));
      return ds.length ? d3.max(ds) : null;
    }
    return null;
  }

  // ---------- controls (static HTML; scripts only listen and set class/aria) ----------
  const catSel = document.getElementById('sif-cat');
  if (catSel) catSel.addEventListener('change', () => { S.cat = catSel.value; redraw(...ALL); });
  function seg(id, attr, key, after) {
    const g = document.getElementById(id); if (!g) return;
    g.addEventListener('click', (e) => {
      const b = e.target.closest('button[' + attr + ']'); if (!b) return;
      for (const x of g.querySelectorAll('button')) { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); }
      S[key] = b.getAttribute(attr); after();
    });
  }
  seg('sif-win', 'data-win', 'win', () => { S.range = null; redraw('ts', 'scatter', 'scnote'); });
  function markWin(v) {
    for (const x of document.querySelectorAll('#sif-win button')) { const on = x.getAttribute('data-win') === v; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    if (v) S.win = v;
  }
  const inFrom = document.getElementById('sif-from'), inTo = document.getElementById('sif-to');
  for (const inp of [inFrom, inTo]) if (inp) inp.addEventListener('change', () => {
    const a = parseDate(inFrom.value), b = parseDate(inTo.value);
    if (a && b && b > a) { S.range = [a, b]; markWin(null); redraw('ts'); }
  });
  const btnReset = document.getElementById('sif-reset');
  if (btnReset) btnReset.addEventListener('click', () => { S.range = null; markWin('all'); redraw('ts', 'scatter', 'scnote'); });
  seg('sif-metric', 'data-metric', 'metric', () => redraw('ts', 'tstitle'));
  seg('sif-roll', 'data-roll', 'rollBench', () => redraw(...ROLLS));
  seg('sif-kind', 'data-kind', 'kind', () => redraw('hold', 'holdnote'));
  for (const th of document.querySelectorAll('#score-table th button[data-sort]')) {
    th.addEventListener('click', () => {
      const k = th.getAttribute('data-sort');
      S.sort = { key: k, dir: S.sort.key === k ? -S.sort.dir : (k === 'brand' || k === 'first_date' || k === 'days_live' ? 1 : -1) };
      redraw('score');
    });
  }

  // ---------- calc: construction table (latest disclosure + NAV-implied exposure) ----------
  dash.calc('construction', {
    title: 'Portfolio construction, latest disclosure',
    description: 'Latest portfolio row per fund, joined to its 60-day NAV beta (x 100) as the exposure the NAV implies.',
    inputs: ['alloc', 'funds'],
    fn: (alloc, funds) => {
      const latest = new Map();
      for (const r of alloc) { const p = latest.get(r.fund); if (!p || r.asof > p.asof) latest.set(r.fund, r); }
      const beta = new Map(funds.map((f) => [f.id, +f.beta_60d]));
      const r1 = (v) => (v === '' || v == null ? null : Math.round(+v * 10) / 10);
      return [...latest.values()].map((r) => ({
        fund: r.fund, code: r.code, brand: r.brand, category: r.category || 'Hybrid long-short', asof: r.asof, source: r.source,
        net_equity: r1(r.net_equity), implied: beta.has(r.code) && Number.isFinite(beta.get(r.code)) ? Math.round(beta.get(r.code) * 1000) / 10 : null,
        stock_fut_short: r1(r.stock_fut_short), index_fut: r1(r.index_fut),
        options: (+r.n_opt_written || 0) + ' / ' + (+r.n_opt_bought || 0) + ((r.index_put_bought === 'True') ? ' (index put)' : ''),
        n_stocks: +r.n_stocks, top10_share: r1(r.top10_share), eff_n: r1(r.eff_n),
        long_lms: [r.long_large, r.long_mid, r.long_small].map((v) => (+v || 0).toFixed(1)).join(' / '),
        net_lms: [r.net_large, r.net_mid, r.net_small].map((v) => (+v || 0).toFixed(1)).join(' / '),
      })).sort((a, b) => a.brand.localeCompare(b.brand));
    },
  });

  // ---------- header ----------
  dash.draw('asof', (el) => {
    const F = funds(); if (!F) { el.textContent = '—'; return; }
    const d = d3.max(F.filter((f) => f.kind === 'SIF'), (f) => f.last_date);
    el.textContent = d ? fmtDate(parseDate(d)) : '—';
    el.setAttribute('data-where', 'last_date=' + d);
  });
  dash.draw('takeaway', (el) => {
    const F = funds(); if (!F) { el.textContent = '—'; return; }
    ensureHL(F);
    const pool = F.filter((f) => inCat(f) && Number.isFinite(f.ret_3m));
    const tri = F.find((f) => f.id === 'nifty_tri'), arb = F.find((f) => f.id === 'arbitrage');
    el.replaceChildren();
    const add = (t, b, mark) => {
      if (t) el.append(t);
      if (b !== undefined) { const s = document.createElement('b'); s.className = 'num'; s.textContent = b; if (mark) for (const [k, v] of Object.entries(mark)) s.setAttribute(k, v); el.append(s); }
    };
    if (!pool.length) { add('No fund in this category has three months of NAVs yet.'); return; }
    const best = pool.reduce((a, b) => (b.ret_3m > a.ret_3m ? b : a));
    const m = (f, k) => ({ 'data-source': 'funds', 'data-field': k, 'data-where': 'id=' + f.id });
    add('Best 3-month return in ' + (S.cat === 'all' ? 'all SIFs' : S.cat.toLowerCase()) + ': ' + label(best) + ' ', sg1(best.ret_3m) + '%', m(best, 'ret_3m'));
    add(', with 60-day volatility of ', f1(best.vol_60d) + '%', m(best, 'vol_60d'));
    add(' and beta ', f2(best.beta_60d), m(best, 'beta_60d'));
    add('. Nifty 50 TRI ', sg1(tri.ret_3m) + '%', m(tri, 'ret_3m'));
    add(', arbitrage fund ', sg1(arb.ret_3m) + '%', m(arb, 'ret_3m'));
    add(' over the same three months.');
  });

  // ---------- chips ----------
  dash.draw('chips', (el) => {
    const F = funds(); if (!F) { el.textContent = '—'; return; }
    ensureHL(F);
    el.replaceChildren();
    const mk = (id, text, on, bench) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'sif-chip' + (on ? ' on' : '') + (bench ? ' bench' : '');
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      const i = document.createElement('i');
      const c = bench ? BENCH_COLOR[id] : colorOf(id);
      if (on) { b.style.borderColor = c; b.style.background = 'color-mix(in srgb, ' + c + ' 10%, transparent)'; }
      if (!bench && on) i.style.background = c;
      if (bench && on) i.style.borderTopColor = c;
      b.append(i, document.createTextNode(text));
      b.addEventListener('click', () => {
        if (bench) { S.bench.has(id) ? S.bench.delete(id) : S.bench.add(id); }
        else toggleHL(id);
        redraw('chips', 'ts', 'scatter', 'score', ...ROLLS);
      });
      el.append(b);
    };
    F.filter(inCat).sort((a, b) => label(a).localeCompare(label(b))).forEach((f) => mk(f.id, labelAum(f), S.hl.includes(f.id), false));
    BENCH.forEach((id) => { const f = F.find((x) => x.id === id); if (f) mk(id, f.brand, S.bench.has(id), true); });
  });

  // ---------- scoreboard ----------
  // returns shown % a year (compound, actual days) by default; the toggle switches to plain period returns
  const retKey = (c) => (S.annual && c.startsWith('ret_') && c !== 'ret_1m' ? c + '_ann' : c);   // a month annualised (x12) is noise
  const RF = 5.5;   // risk-free rate for Sharpe, % a year (fixed)
  const NO_SHARPE = new Set(['debt65', 'liquid']);   // near-zero volatility makes their Sharpe meaningless
  seg('sif-annual', 'data-annual', 'annualStr', () => { S.annual = S.annualStr !== 'period'; redraw('score', 'scatter', 'scnote'); });
  const SCORE_COLS = ['brand', 'first_date', 'days_live', 'aum', 'ret_1m', 'ret_3m', 'ret_6m', 'ret_1y', 'ret_inception', 'vol_life', 'vol_1y', 'vol_60d', 'vol60_max_12m', 'vol60_min_12m', 'beta_life', 'beta_dimson', 'beta_60d', 'beta_20d', 'beta60_max_12m', 'beta60_min_12m', 'alpha', 'sharpe_life', 'sharpe_6m', 'sharpe_1y', 'max_dd', 'dd_now', 'up_capture', 'down_capture'];
  dash.draw('score', (tb) => {
    const F = funds(); if (!F) { tb.replaceChildren(); return; }
    ensureHL(F);
    const A = aumLatest() || new Map();
    const k = S.sort.key, dir = S.sort.dir;
    const val = (f) => (k === 'aum' ? num((A.get(f.fund) || {}).aum_cr) : f[retKey(k)]);
    const sifs = F.filter(inCat).sort((a, b) => {
      const x = val(a), y = val(b);
      if (typeof x === 'string' || typeof y === 'string') return dir * String(x).localeCompare(String(y));
      const fx_ = Number.isFinite(x), fy = Number.isFinite(y);
      if (!fx_ && !fy) return 0; if (!fx_) return 1; if (!fy) return -1;
      return dir * (x - y);
    });
    const list = sifs.concat(BENCH.map((id) => F.find((f) => f.id === id)).filter(Boolean));
    tb.replaceChildren();
    for (const f of list) {
      const tr = document.createElement('tr');
      tr.setAttribute('data-key', f.id);
      if (f.kind === 'Benchmark') tr.className = 'bench';
      else if (S.hl.includes(f.id)) tr.className = 'hl';
      for (const c of SCORE_COLS) {
        const td = document.createElement('td');
        if (c === 'brand') {
          const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = f.kind === 'SIF' && S.hl.includes(f.id) ? colorOf(f.id) : 'transparent';
          td.append(sw, document.createTextNode(labelAum(f)));
        } else if (c === 'first_date') { td.className = 'n'; td.textContent = f.kind === 'SIF' ? fmtMon(parseDate(f.first_date)) : '–'; }
        else if (c === 'aum') {
          td.className = 'n';
          let a = null;
          const fr = f.kind === 'SIF' ? (fams() || []).find((x) => x.code === f.id) : null;
          if (fr && Number.isFinite(fr.aum) && fr.aum > 0) a = fr.aumGroww
            ? { aum_cr: fr.aum, fund: f.fund, date: fr.aum_read || '', quality: 'Disclosed (via Groww)', source: 'Latest figure on Groww, read ' + (fr.aum_read || '') + '; no AMC portfolio file held' }
            : { aum_cr: fr.aum, fund: f.fund, date: fr.aumDate, quality: 'Official', source: 'Net assets in the AMC monthly portfolio disclosure (' + fr.aum_disc_file + ')' };
          if (!a) a = A.get(f.fund);
          if (a) {
            const s = document.createElement('span'); s.textContent = f0(+a.aum_cr) + (fr && fr.aumGroww ? '* ' : ' ');
            s.setAttribute('data-source', 'aum'); s.setAttribute('data-field', 'aum_cr'); s.setAttribute('data-where', 'fund=' + a.fund + '&date=' + a.date);
            const p = document.createElement('span'); p.className = 'pill ' + QCLS(a.quality); p.textContent = { official: 'off', disclosed: 'disc', reported: 'rep' }[QCLS(a.quality)];
            p.title = a.source + ', ' + a.date;
            td.append(s, p);
          } else td.textContent = '–';
        } else {
          td.className = 'n';
          const v = NO_SHARPE.has(f.id) && c.startsWith('sharpe') ? NaN : f[retKey(c)];
          const isRet = c.startsWith('ret_') || c === 'cagr' || c === 'alpha';
          const isBeta = c.startsWith('beta') || c.startsWith('sharpe');
          const isPct = isRet || c.startsWith('vol') || c === 'max_dd' || c === 'dd_now' || c.endsWith('capture');
          const young = Number.isFinite(f.span_days) && f.span_days < 365;
          const extrap = Number.isFinite(v) && ((S.annual && (c === 'ret_3m' || c === 'ret_6m' || (c === 'ret_inception' && young))) || c === 'sharpe_6m' || ((c === 'sharpe_life' || c === 'alpha') && young));
          td.textContent = c === 'days_live' ? fx(v, f0) : fx(v, isBeta ? f2 : isRet ? sg1 : (c.endsWith('capture') ? f0 : f1)) + (isPct && Number.isFinite(v) ? '%' : '') + (extrap ? '†' : '');
          if (extrap) td.title = 'Annualised from less than a year of data: an extrapolation, not a realised return';
          if (f[c + '_date']) td.title = 'on ' + fmtDate(parseDate(f[c + '_date']));
          if ((isRet || c === 'dd_now' || c === 'max_dd') && v < 0 && f.kind === 'SIF' && isRet) td.classList.add('bad');
        }
        tr.append(td);
      }
      tb.append(tr);
    }
  });

  // ---------- time series ----------
  const TS_TITLE = { idx: 'Growth of ₹100', dd: 'Drawdown from peak, %', vol60: 'Rolling 60-day volatility, % a year', vol20: 'Rolling 20-day volatility, % a year', beta60: 'Rolling 60-day beta to Nifty 50', beta20: 'Rolling 20-day beta to Nifty 50', ret1m: 'Trailing 1-month return, %', ret3m: 'Trailing 3-month return, %', ret6m: 'Trailing 6-month return, %', ret12m: 'Trailing 12-month return, %', sharpe6m: 'Trailing 6-month Sharpe ratio, risk-free 5.5% a year' };
  dash.draw('tstitle', (el) => { el.textContent = TS_TITLE[S.metric]; });

  function chartFrame(el, height) {
    el.replaceChildren();
    const W = Math.max(280, el.clientWidth || 600);
    const H = height || (W < 560 ? 260 : 340);
    const svg = d3.select(el).append('svg').attr('width', '100%').attr('viewBox', `0 0 ${W} ${H}`).attr('role', 'img');
    const tip = d3.select(el).append('div').attr('class', 'sif-tip').attr('hidden', '');
    return { svg, tip, W, H };
  }
  function failNote(el, status) {
    el.replaceChildren();
    const p = document.createElement('p'); p.className = 'note';
    p.textContent = status === 'error' ? 'Failed to load.' : status === 'loading' ? 'Loading…' : '—';
    el.append(p);
  }

  const isoDay = d3.utcFormat('%Y-%m-%d');
  const tsColor = (s) => (s.kind === 'hl' ? colorOf(s.id) : BENCH_COLOR[s.id] || 'var(--color-fg-muted)');
  // Full span = earliest launch among highlighted funds (or the benchmark history) to the last NAV date.
  function tsDomain(F, D) {
    const ref = D.get('nifty50') || [];
    const last = d3.max(ref, (r) => r.date);
    const firsts = S.hl.map((id) => D.get(id)).filter((a) => a && a.length).map((a) => a[0].date);
    const full = [firsts.length ? d3.min(firsts) : (ref[0] || {}).date, last];
    let a, b;
    if (S.range) [a, b] = S.range; else { a = winStart(F, last) || full[0]; b = last; }
    if (a < full[0]) a = full[0];
    if (b > full[1]) b = full[1];
    return { full, a, b };
  }
  function syncRange(dom) {
    if (!inFrom || !inTo) return;
    for (const inp of [inFrom, inTo]) { inp.min = isoDay(dom.full[0]); inp.max = isoDay(dom.full[1]); }
    inFrom.value = isoDay(dom.a); inTo.value = isoDay(dom.b);
  }
  function tsSeries(F, D, a, b, metric) {
    const ids = BENCH.filter((x) => S.bench.has(x)).map((id) => [id, 'bench']).concat(S.hl.map((id) => [id, 'hl']));
    const out = [];
    for (const [id, kind] of ids) {
      if (metric === 'sharpe6m' && NO_SHARPE.has(id)) continue;
      const arr = (D.get(id) || []).filter((r) => r.date >= a && r.date <= b);
      if (arr.length < 2) continue;
      let vals;
      if (metric === 'idx' || metric === 'dd') {
        const base = arr[0].idx; let peak = -Infinity;
        vals = arr.map((r) => { const v = (r.idx / base) * 100; peak = Math.max(peak, v); return { date: r.date, v: metric === 'idx' ? v : (v / peak - 1) * 100 }; });
      } else vals = arr.map((r) => ({ date: r.date, v: r[metric] })).filter((p) => Number.isFinite(p.v));
      if (vals.length < 2) continue;
      const f = F.find((x) => x.id === id);
      out.push({ id, kind, vals, raw: arr, name: f ? labelAum(f) : id });
    }
    return out;
  }

  function drawMain(el, series, metric) {
    el.replaceChildren();
    if (!series.length) { failNote(el, 'empty'); return null; }
    const W0 = Math.max(280, el.clientWidth || 520);
    // tall and narrow so the slopes of low-volatility funds are readable
    const { svg, tip, W, H } = chartFrame(el, W0 < 430 ? Math.round(W0 * 1.2) : Math.min(600, Math.round(W0 * 1.15)));
    svg.attr('aria-label', TS_TITLE[metric] + ' for highlighted SIFs and benchmarks');
    const all = series.flatMap((s) => s.vals);
    const x = d3.scaleUtc().domain(d3.extent(all, (p) => p.date));
    const ext = d3.extent(all, (p) => p.v);       // only what is shown: hiding a fund rescales the axis
    const pad = (ext[1] - ext[0]) * 0.06 || 1;
    const y = d3.scaleLinear().domain([ext[0] - pad, ext[1] + pad]).nice();
    const meas = svg.append('g');
    const widths = series.map((s) => meas.append('text').text(s.name).node().getComputedTextLength());
    meas.remove();
    const m = { t: 12, r: Math.min(W0 < 430 ? 120 : 210, (d3.max(widths) || 40) + 14), b: 26, l: 46 };
    x.range([m.l, W - m.r]); y.range([H - m.b, m.t]);
    const nx = Math.max(2, Math.floor((W - m.l - m.r) / 70));
    svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(10).tickSize(-(W - m.l - m.r)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(nx).tickFormat(d3.utcFormat((x.domain()[1] - x.domain()[0]) / 864e5 > 150 ? '%b %y' : '%d %b')));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(10));
    const ref = metric === 'idx' ? 100 : ['beta60', 'beta20', 'dd', 'ret1m', 'ret3m', 'ret6m', 'ret12m', 'sharpe6m'].includes(metric) ? 0 : null;
    if (ref !== null && ref >= y.domain()[0] && ref <= y.domain()[1]) svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(ref)).attr('y2', y(ref)).style('stroke', 'var(--cds-chart-reference)');
    const line = d3.line().x((p) => x(p.date)).y((p) => y(p.v));
    for (const s of series) {
      const p = svg.append('path').datum(s.vals).attr('d', line).attr('fill', 'none').style('stroke', tsColor(s));
      if (s.kind === 'bench') p.style('stroke-width', 1.6).style('stroke-dasharray', BENCH_STYLE[s.id]);
      else p.style('stroke-width', 2.4);
    }
    const ends = series.map((s) => ({ s, y: y(s.vals[s.vals.length - 1].v), x: x(s.vals[s.vals.length - 1].date) }));
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
    for (let i = ends.length - 2; i >= 0; i--) if (ends[i].y > H - m.b) ends[i].y = Math.min(ends[i].y, ends[i + 1].y - 12);
    for (const e of ends) {
      svg.append('circle').attr('cx', e.x).attr('cy', y(e.s.vals[e.s.vals.length - 1].v)).attr('r', 2.8).style('fill', tsColor(e.s));
      svg.append('text').attr('x', W - m.r + 6).attr('y', e.y).attr('dy', '0.32em').text(e.s.name).style('fill', tsColor(e.s)).style('font-weight', e.s.kind === 'hl' ? 600 : 400);
    }
    const vline = svg.append('line').attr('y1', m.t).attr('y2', H - m.b).style('stroke', 'var(--cds-chart-axis)').style('display', 'none'); // SVG ignores the hidden attribute
    const bis = d3.bisector((p) => p.date).right;
    const fmtV = metric.startsWith('beta') || metric === 'sharpe6m' ? f2 : f1;
    svg.append('rect').attr('x', m.l).attr('y', m.t).attr('width', W - m.l - m.r).attr('height', H - m.t - m.b).style('fill', 'transparent')
      .on('pointermove', (ev) => {
        const [px] = d3.pointer(ev); const dt = x.invert(px);
        vline.attr('x1', px).attr('x2', px).style('display', null);
        const lines = series.map((s) => { const i = bis(s.vals, dt) - 1; return i >= 0 ? [s, s.vals[i].v] : null; }).filter(Boolean).sort((a, b) => b[1] - a[1]);
        tip.attr('hidden', null).html('');
        tip.append('div').attr('class', 'muted').text(fmtDate(dt));
        for (const [s, v] of lines) { const r = tip.append('div').attr('class', 'row'); r.append('span').text(s.name).style('color', tsColor(s)); r.append('span').text(fmtV(v)); }
        const tw = tip.node().offsetWidth; const left = px + 14 + tw > W ? px - tw - 14 : px + 14;
        tip.style('left', Math.max(0, left) + 'px').style('top', m.t + 'px');
      })
      .on('pointerleave', () => { tip.attr('hidden', ''); vline.style('display', 'none'); });
    return { m, W };
  }

  // Period strip: Nifty 50 over the full span; drag to choose dates, drag the box to move it, click outside to reset.
  function drawNav(el, D, dom, geom, onPick) {
    el.replaceChildren();
    const { m, W } = geom; const h = 58, base = h - 18;
    const svg = d3.select(el).append('svg').attr('width', '100%').attr('viewBox', `0 0 ${W} ${h}`).attr('role', 'img').attr('aria-label', 'Period selector: drag to choose the dates shown');
    const xb = d3.scaleUtc().domain(dom.full).range([m.l, W - m.r]);
    const ref = (D.get('nifty50') || []).filter((r) => r.date >= dom.full[0] && r.date <= dom.full[1]);
    if (ref.length > 1) {
      const yb = d3.scaleLinear().domain(d3.extent(ref, (r) => r.idx)).range([base, 6]);
      svg.append('path').datum(ref).attr('d', d3.area().x((r) => xb(r.date)).y0(base).y1((r) => yb(r.idx))).style('fill', 'var(--cds-chart-grid)').style('stroke', 'var(--cds-chart-muted)');
    }
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${base})`).call(d3.axisBottom(xb).ticks(Math.max(2, Math.floor((W - m.l - m.r) / 70))).tickFormat(d3.utcFormat('%b %y')));
    svg.append('text').attr('x', 2).attr('y', base / 2).attr('dy', '0.32em').text('Period');
    const brush = d3.brushX().extent([[m.l, 2], [W - m.r, base]]).on('brush end', (ev) => {
      if (!ev.sourceEvent) return;
      if (!ev.selection) { if (ev.type === 'end') onPick(null); return; }
      const [a, b] = ev.selection.map((v) => d3.utcDay.round(xb.invert(v)));
      if (b - a < 5 * 864e5) return;
      onPick([a, b]);
    });
    // no box when the whole span is shown, so a drag anywhere starts a new selection
    const whole = dom.a <= dom.full[0] && dom.b >= dom.full[1];
    svg.append('g').attr('class', 'sif-brush').call(brush).call(brush.move, whole ? null : [xb(dom.a), xb(dom.b)]);
  }

  // Stats over the chosen period, for every line on the chart.
  function drawStats(series, dom) {
    const tb = document.getElementById('ts-stats'), cap = document.getElementById('ts-period');
    if (cap) cap.textContent = fmtDate(dom.a) + ' to ' + fmtDate(dom.b) + ' (' + Math.round((dom.b - dom.a) / 864e5) + ' days)';
    if (!tb) return;
    const D = daily(); const nr = new Map();
    const nf = (D.get('nifty50') || []);
    for (let i = 1; i < nf.length; i++) nr.set(nf[i].ds, nf[i].idx / nf[i - 1].idx - 1);
    tb.replaceChildren();
    const rowsS = series.map((s) => {
      const a = s.raw, rets = [];
      for (let i = 1; i < a.length; i++) rets.push([a[i].ds, a[i].idx / a[i - 1].idx - 1]);
      const ret = (a[a.length - 1].idx / a[0].idx - 1) * 100;
      const vol = rets.length > 4 ? d3.deviation(rets, (r) => r[1]) * Math.sqrt(252) * 100 : NaN;
      let peak = -Infinity, mdd = 0;
      for (const r of a) { peak = Math.max(peak, r.idx); mdd = Math.min(mdd, (r.idx / peak - 1) * 100); }
      const pr = rets.filter((r) => nr.has(r[0]));
      let beta = NaN;
      if (pr.length >= 10 && s.id !== 'nifty50') {
        const mx = d3.mean(pr, (r) => nr.get(r[0])), my = d3.mean(pr, (r) => r[1]);
        let cv = 0, vv = 0; for (const r of pr) { const dx = nr.get(r[0]) - mx; cv += dx * (r[1] - my); vv += dx * dx; }
        beta = vv ? cv / vv : NaN;
      } else if (s.id === 'nifty50') beta = 1;
      const days = Math.max((a[a.length - 1].date - a[0].date) / 864e5, 1);
      const ann = (Math.pow(1 + ret / 100, 365 / days) - 1) * 100;
      const sh = NO_SHARPE.has(s.id) || !(vol > 0) ? NaN : (ann - RF) / vol;
      return { s, ret, ann, vol, sh, mdd, beta, from: a[0].date, short: days < 365 };
    }).sort((p, q) => q.ann - p.ann);
    for (const r of rowsS) {
      const tr = document.createElement('tr'); if (r.s.kind === 'bench') tr.className = 'bench';
      const td0 = document.createElement('td'); const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = tsColor(r.s);
      td0.append(sw, document.createTextNode(r.s.name + (r.from > dom.a ? ' *' : ''))); tr.append(td0);
      for (const [v, f, bad, dag] of [[r.ann, sg1, r.ann < 0, r.short], [r.ret, sg1, r.ret < 0], [r.vol, f1, false], [r.sh, f2, r.sh < 0, r.short], [r.mdd, f1, r.mdd < -2], [r.beta, f2, false]]) {
        const td = document.createElement('td'); td.className = 'n' + (bad && r.s.kind === 'hl' ? ' bad' : ''); td.textContent = fx(v, f) + (dag && Number.isFinite(v) ? '†' : ''); if (dag) td.title = 'Annualised from less than a year: an extrapolation'; tr.append(td);
      }
      tb.append(tr);
    }
  }

  dash.draw('ts', (el) => {
    const F = funds(), D = daily();
    if (!F || !D) { failNote(el, dash.data(!F ? 'funds' : 'daily').status); return; }
    ensureHL(F);
    const metric = S.metric;
    const dom = tsDomain(F, D);
    el.replaceChildren();
    const main = document.createElement('div'); main.className = 'sif-ts-main';
    const nav = document.createElement('div'); nav.className = 'sif-ts-nav';
    el.append(main, nav);
    syncRange(dom);
    const render = (d) => { const ser = tsSeries(F, D, d.a, d.b, metric); const g = drawMain(main, ser, metric); drawStats(tsSeries(F, D, d.a, d.b, 'idx'), d); return g; };
    const geom = render(dom);
    if (!geom) return;
    drawNav(nav, D, dom, geom, (r) => {
      if (!r) { S.range = null; markWin('all'); redraw('ts', 'scatter', 'scnote'); return; }
      S.range = r; markWin(null);
      const d = { full: dom.full, a: r[0], b: r[1] };
      syncRange(d); render(d);
    });
  });

  // ---------- rolling returns: four charts, one per horizon ----------
  const ROLL = [['ret1m', '1 month', 30, 'roll1m'], ['ret3m', '3 months', 91, 'roll3m'], ['ret6m', '6 months', 182, 'roll6m'], ['ret12m', '12 months', 365, 'roll12m']];
  const rollIds = () => (S.rollBench === 'nifty' ? ['arbitrage', 'nifty_tri'] : ['arbitrage']);
  const rollDash = (id) => (id in S.slot && S.slot[id] >= C.length ? '7 4' : null);   // a 10th+ fund reuses a hue with a dashed line
  const rollName = (s) => (!s.bench && s.dash ? '╌ ' : '') + s.name;   // the dash marks which of two same-hue lines is the dashed one
  function rollPts(D, id, key) { return (D.get(id) || []).filter((r) => Number.isFinite(r[key])).map((r) => ({ date: r.date, ds: r.ds, v: r[key] })); }
  function rollSeries(F, D, key) {
    const fundsS = S.hl.map((id) => { const f = F.find((x) => x.id === id); return { id, name: f ? (S.cat === 'all' ? f.brand + ' ' + (CAT_SHORT[f.category] || '') : f.brand) : id, pts: rollPts(D, id, key), c: colorOf(id), dash: rollDash(id), w: 2 }; }).filter((s) => s.pts.length > 1);
    if (!fundsS.length) return [];
    const t0 = d3.min(fundsS, (s) => s.pts[0].date);
    const bn = rollIds().map((id) => { const f = F.find((x) => x.id === id); return { id, bench: true, name: f ? f.brand : id, pts: rollPts(D, id, key).filter((p) => p.date >= t0), c: BENCH_COLOR[id], dash: id === 'arbitrage' ? '2 3' : '6 3', w: 2.4 }; }).filter((s) => s.pts.length > 1);
    return fundsS.concat(bn);
  }
  function drawRoll(el, key, label) {
    const F = funds(), D = daily();
    if (!F || !D) { failNote(el, dash.data(!F ? 'funds' : 'daily').status); return; }
    ensureHL(F);
    const ser = rollSeries(F, D, key);
    if (!ser.length) { el.replaceChildren(); const p = document.createElement('p'); p.className = 'note'; p.textContent = S.hl.length ? 'No fund shown is ' + label + ' old yet.' : 'No fund is switched on.'; el.append(p); return; }
    const { svg, tip, W, H } = chartFrame(el, 330);
    svg.attr('aria-label', 'Rolling ' + label + ' return of the SIFs shown and the arbitrage fund, %');
    const all = ser.flatMap((s) => s.pts), meas = svg.append('g');
    const lw = d3.max(ser, (s) => meas.append('text').text(rollName(s)).node().getComputedTextLength()) || 60; meas.remove();
    const m = { t: 10, r: Math.min(120, lw + 12), b: 26, l: 40 };
    const x = d3.scaleUtc().domain(d3.extent(all, (p) => p.date)).range([m.l, W - m.r]);
    const ext = d3.extent(all, (p) => p.v), pad = (ext[1] - ext[0]) * 0.05 || 1;
    const y = d3.scaleLinear().domain([Math.min(0, ext[0] - pad), Math.max(0, ext[1] + pad)]).nice().range([H - m.b, m.t]);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(7).tickSize(-(W - m.l - m.r)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(Math.max(2, Math.floor((W - m.l - m.r) / 70))).tickFormat(d3.utcFormat((x.domain()[1] - x.domain()[0]) / 864e5 > 150 ? '%b %y' : '%d %b')));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(7));
    svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(0)).attr('y2', y(0)).style('stroke', 'var(--cds-chart-reference)').style('stroke-width', 1.4);
    const focus = (i) => svg.selectAll('[data-s]').style('opacity', function () { return i === null || +this.getAttribute('data-s') === i ? 1 : 0.15; });
    const line = d3.line().x((p) => x(p.date)).y((p) => y(p.v));
    ser.forEach((s, i) => svg.append('path').attr('data-s', i).attr('d', line(s.pts)).attr('fill', 'none').style('stroke', s.c).style('stroke-width', s.w).style('stroke-dasharray', s.dash));
    const ends = ser.map((s, i) => { const p = s.pts[s.pts.length - 1]; return { s, i, p, y: y(p.v) }; }).sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
    for (let i = ends.length - 1; i >= 0; i--) { const lim = i === ends.length - 1 ? H - m.b : ends[i + 1].y - 12; if (ends[i].y > lim) ends[i].y = lim; }
    for (const e of ends) {
      svg.append('circle').attr('data-s', e.i).attr('cx', x(e.p.date)).attr('cy', y(e.p.v)).attr('r', 2.6).style('fill', e.s.c);
      svg.append('text').attr('data-s', e.i).attr('x', W - m.r + 6).attr('y', e.y).attr('dy', '0.32em').text(rollName(e.s)).style('fill', e.s.c).style('font-weight', e.s.bench ? 400 : 600);
    }
    const guide = svg.append('line').attr('y1', m.t).attr('y2', H - m.b).style('stroke', 'var(--cds-chart-axis)').style('display', 'none');
    const bis = d3.bisector((p) => p.date).right;
    svg.append('rect').attr('x', m.l).attr('y', m.t).attr('width', Math.max(0, W - m.l - m.r)).attr('height', H - m.t - m.b).style('fill', 'transparent')
      .on('pointermove', (ev) => {
        const [px, py] = d3.pointer(ev), dt = x.invert(px);
        guide.attr('x1', px).attr('x2', px).style('display', null);
        const at = ser.map((s, i) => { const k = bis(s.pts, dt) - 1; return k >= 0 ? { s, i, v: s.pts[k].v } : null; }).filter(Boolean).sort((a, b) => b.v - a.v);
        const near = at.length ? at.reduce((a, b) => (Math.abs(y(b.v) - py) < Math.abs(y(a.v) - py) ? b : a)) : null;
        focus(near ? near.i : null);
        tip.attr('hidden', null).html(''); tip.append('div').attr('class', 'muted').text(label + ' to ' + fmtDate(dt));
        for (const r of at) { const d = tip.append('div').attr('class', 'row'); d.append('span').text(rollName(r.s)).style('color', r.s.c); d.append('span').text(sg1(r.v) + '%'); if (near && r.i === near.i) d.style('font-weight', 700); }
        const tw = tip.node().offsetWidth, left = px + 14 + tw > W ? px - tw - 14 : px + 14;
        tip.style('left', Math.max(0, left) + 'px').style('top', m.t + 'px');
      })
      .on('pointerleave', () => { tip.attr('hidden', ''); guide.style('display', 'none'); focus(null); });
  }
  for (const [key, label, , name] of ROLL) dash.draw(name, (el) => drawRoll(el, key, label));
  function rollStats(D, id, key) {
    const a = rollPts(D, id, key); if (!a.length) return null;
    const ref = new Map(rollPts(D, 'arbitrage', key).map((p) => [p.ds, p.v])); const both = a.filter((p) => ref.has(p.ds));
    return { now: a[a.length - 1].v, low: d3.min(a, (p) => p.v), ahead: id !== 'arbitrage' && both.length ? (100 * both.filter((p) => p.v > ref.get(p.ds)).length) / both.length : NaN, n: a.length };
  }
  dash.draw('rollnote', (el) => {
    const F = funds(), D = daily(); if (!F || !D) { el.textContent = '—'; return; }
    ensureHL(F);
    const last = d3.max(S.hl.flatMap((id) => (D.get(id) || []).slice(-1)), (r) => r.date);
    const cnt = ROLL.map(([key, label]) => S.hl.filter((id) => rollPts(D, id, key).length).length + ' at ' + label).join(', ');
    el.textContent = (last ? 'NAVs to ' + fmtDate(last) + '. ' : '') + 'Funds old enough for each chart: ' + cnt + '. Hover to read every fund on a date. One fund can stretch the scale: click its name at the top of the page to hide it and the charts rescale.';
  });
  dash.draw('rolltable', (el) => {
    const F = funds(), D = daily(); if (!F || !D) { failNote(el, dash.data(!F ? 'funds' : 'daily').status); return; }
    ensureHL(F);
    const R = S.hl.concat(rollIds()).map((id) => ({ id, f: F.find((x) => x.id === id), st: ROLL.map(([key]) => rollStats(D, id, key)) })).filter((r) => r.f && r.st.some(Boolean));
    const t = document.createElement('table'), th = document.createElement('thead'), h1 = document.createElement('tr'), h2 = document.createElement('tr');
    const cell = (tag, txt, cls) => { const c = document.createElement(tag); c.textContent = txt; if (cls) c.className = cls; return c; };
    const c0 = cell('th', 'Fund'); c0.rowSpan = 2; h1.append(c0);
    for (const [, label] of ROLL) { const g = cell('th', label, 'g gs'); g.colSpan = 3; h1.append(g); h2.append(cell('th', 'Now %', 'gs'), cell('th', 'Low %'), cell('th', 'Ahead %')); }
    th.append(h1, h2); const tb = document.createElement('tbody');
    for (const r of R) {
      const tr = document.createElement('tr'), bench = r.f.kind === 'Benchmark'; if (bench) tr.className = 'bench';
      const td = cell('td', ''); const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = bench ? BENCH_COLOR[r.id] : rollDash(r.id) ? `repeating-linear-gradient(135deg, ${colorOf(r.id)} 0 2px, #ffffff 2px 4px)` : colorOf(r.id); td.append(sw, document.createTextNode(label(r.f))); tr.append(td);
      for (const s of r.st) tr.append(cell('td', s ? sg1(s.now) : '–', 'n gs' + (s && s.now < 0 && !bench ? ' bad' : '')), cell('td', s ? sg1(s.low) : '–', 'n' + (s && s.low < 0 && !bench ? ' bad' : '')), cell('td', s ? fx(s.ahead, f0) : '–', 'n'));
      tb.append(tr);
    }
    t.append(th, tb); el.replaceChildren(t);
  });

  // ---------- scatter ----------
  const WIN_FIELD = { '1m': 'ret_1m_ann', '3m': 'ret_3m_ann', '6m': 'ret_6m_ann', '1y': 'ret_1y_ann', all: 'ret_inception_ann', common: 'ret_inception_ann' };
  const WIN_NAME = { '1m': '1 month', '3m': '3 months', '6m': '6 months', '1y': '1 year', all: 'since launch', common: 'since launch' };
  dash.draw('scnote', (el) => { el.textContent = 'CAGR over ' + WIN_NAME[S.win] + (['3m', '6m'].includes(S.win) ? ' (annualised from under a year: extrapolated)' : ''); });
  dash.draw('scatter', (el) => {
    const F = funds(); if (!F) { failNote(el, dash.data('funds').status); return; }
    ensureHL(F);
    const k = WIN_FIELD[S.win];
    const pts = F.filter((f) => inCat(f) || (f.kind === 'Benchmark' && S.bench.has(f.id)))
      .map((f) => ({ f, x: Number.isFinite(f.vol_1y) ? f.vol_1y : f.vol_life, y: f[k] }))
      .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!pts.length) { failNote(el, 'empty'); return; }
    const { svg, tip, W, H } = chartFrame(el, el.clientWidth < 560 ? 260 : 300);
    svg.attr('aria-label', 'Return over ' + WIN_NAME[S.win] + ' against volatility');
    const m = { t: 14, r: 16, b: 34, l: 40 };
    const x = d3.scaleLinear().domain([0, d3.max(pts, (p) => p.x) * 1.08]).nice().range([m.l, W - m.r]);
    const ye = d3.extent(pts, (p) => p.y); const yp = (ye[1] - ye[0]) * 0.1 || 1;
    const y = d3.scaleLinear().domain([Math.min(0, ye[0] - yp), ye[1] + yp]).nice().range([H - m.b, m.t]);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(W - m.l - m.r)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(6));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5));
    svg.append('text').attr('x', W - m.r).attr('y', H - 4).attr('text-anchor', 'end').text('Volatility, % a year');
    svg.append('text').attr('x', m.l + 4).attr('y', m.t + 2).attr('dy', '0.7em').text('Return, %');
    if (y.domain()[0] < 0) svg.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(0)).attr('y2', y(0)).style('stroke', 'var(--cds-chart-reference)');
    const placed = [];
    for (const p of pts.sort((a, b) => (S.hl.includes(a.f.id) ? 1 : 0) - (S.hl.includes(b.f.id) ? 1 : 0))) {
      const hl = S.hl.includes(p.f.id), bench = p.f.kind === 'Benchmark';
      const cx = x(p.x), cy = y(p.y);
      const c = svg.append('circle').attr('cx', cx).attr('cy', cy).attr('r', hl ? 5.5 : 4);
      if (bench) c.style('fill', 'none').style('stroke', 'var(--color-fg-muted)').style('stroke-width', 1.5);
      else c.style('fill', hl ? colorOf(p.f.id) : 'var(--cds-chart-muted)');
      let ly = cy - 8; while (placed.some((q) => Math.abs(q.y - ly) < 11 && Math.abs(q.x - cx) < 70)) ly -= 11;
      placed.push({ x: cx, y: ly });
      const t = svg.append('text').attr('x', cx + (cx > W - 90 ? -6 : 6)).attr('y', ly).attr('text-anchor', cx > W - 90 ? 'end' : 'start').text(label(p.f));
      if (hl) t.style('fill', colorOf(p.f.id));
      c.on('pointerenter', () => {
        tip.attr('hidden', null).html('');
        tip.append('div').text(label(p.f)).style('font-weight', 600);
        const r1 = tip.append('div').attr('class', 'row'); r1.append('span').text('CAGR' + (Number.isFinite(p.f.span_days) && p.f.span_days < 365 && !['1m'].includes(S.win) ? ' (extrapolated)' : '')); r1.append('span').text(sg1(p.y) + '%');
        const r2 = tip.append('div').attr('class', 'row'); r2.append('span').text('Volatility'); r2.append('span').text(f1(p.x) + '%');
        const r3 = tip.append('div').attr('class', 'row'); r3.append('span').text('Beta 60d'); r3.append('span').text(fx(p.f.beta_60d, f2));
        const tw = tip.node().offsetWidth; tip.style('left', (cx + 12 + tw > W ? cx - tw - 12 : cx + 12) + 'px').style('top', Math.max(0, cy - 30) + 'px');
      }).on('pointerleave', () => tip.attr('hidden', ''));
    }
  });

  // ---------- AUM (30 Sep 2026 disclosures, every fund in the selected family) ----------
  dash.draw('aumtitle', (el) => { el.textContent = 'Assets under management, latest: ' + famLabel(); });
  dash.draw('aum', (el) => {
    const R = fams(); if (!R) { failNote(el, dash.data('families').status); return; }
    const pts = R.filter((r) => (S.cat === 'all' || r.category === S.cat) && Number.isFinite(r.aum) && r.aum > 0)
      .map((r) => ({ r, v: r.aum, lab: r.family + ' (' + r.amc + ')' + (S.cat === 'all' ? ' · ' + (CAT_SHORT[r.category] || '') : '') })).sort((p, q) => q.v - p.v);
    if (!pts.length) { el.replaceChildren(); const p = document.createElement('p'); p.className = 'note'; p.textContent = 'No AUM disclosed yet in this family.'; el.append(p); return; }
    const { svg, tip, W } = chartFrame(el, 20 * pts.length + 12);
    svg.attr('aria-label', 'AUM on 30 Sep 2026 by fund, ' + famLabel());
    const meas = svg.append('g'); const lw = d3.max(pts, (p) => meas.append('text').text(p.lab).node().getComputedTextLength()) + 10; meas.remove();
    const m = { t: 4, r: 80, b: 6, l: lw };
    const x = d3.scaleLinear().domain([0, d3.max(pts, (p) => p.v)]).range([m.l, W - m.r]);
    pts.forEach((p, i) => {
      const yy = m.t + i * 20;
      svg.append('text').attr('x', m.l - 8).attr('y', yy + 8).attr('dy', '0.32em').attr('text-anchor', 'end').text(p.lab);
      svg.append('rect').attr('x', m.l).attr('y', yy + 2).attr('height', 13).attr('width', Math.max(1, x(p.v) - m.l)).attr('rx', 2).style('fill', CATC[p.r.category] || col(0));
      svg.append('text').attr('x', x(p.v) + 6).attr('y', yy + 8).attr('dy', '0.32em').text('₹' + f0(p.v) + (p.r.aumGroww ? ' *' : ''));
    });
  });
  dash.draw('aumnote', (el) => {
    const R = fams(); if (!R) { el.textContent = '—'; return; }
    const sel = R.filter((r) => S.cat === 'all' || r.category === S.cat);
    const moved = sel.filter((r) => r.moved).length;
    const disc = sel.filter((r) => r.aum > 0 && !r.aumGroww), grw = sel.filter((r) => r.aumGroww);
    const dates = [...new Set(disc.map((r) => r.aumDate))].sort();
    el.textContent = '₹ crore. ' + disc.length + ' funds: net assets in the AMC\'s own monthly portfolio disclosure' + (dates.length ? ' (latest file held, ' + dates.map((d) => fmtDate(parseDate(d))).join(', ') + ')' : '') + '. ' + grw.length + ' funds with no AMC file held: the latest figure on Groww, read ' + readDate() + ', month-end not stated (marked *). Total ₹' + f0(d3.sum(sel, (r) => r.aum || 0)) + ' cr across ' + sel.filter((r) => r.aum > 0).length + ' funds.';
  });

  // ---------- fills: a colour, or a colour with stripes ('#257de0|45', '#257de0|135') when a hue must repeat ----------
  // Distinct hues first; a repeated hue always carries a different stripe direction so neighbours differ at a glance.
  const fillSpec = (spec) => { const [c, a] = String(spec).split('|'); return { c, a: a ? +a : 0 }; };
  function svgFill(svg, spec) {
    const { c, a } = fillSpec(spec); if (!a) return c;
    const node = svg.node(); node.__pid = node.__pid || Math.random().toString(36).slice(2, 8);  // ids unique per chart: a hidden view's pattern would render blank
    const id = 'stripe' + node.__pid + '_' + c.slice(1) + '_' + a;
    let defs = svg.select('defs.sif-pat'); if (defs.empty()) defs = svg.insert('defs', ':first-child').attr('class', 'sif-pat');
    if (defs.select('#' + id).empty()) {
      const pt = defs.append('pattern').attr('id', id).attr('patternUnits', 'userSpaceOnUse').attr('width', 6).attr('height', 6).attr('patternTransform', `rotate(${a})`);
      pt.append('rect').attr('width', 6).attr('height', 6).style('fill', '#ffffff'); pt.append('rect').attr('width', 3.4).attr('height', 6).style('fill', c);
    }
    return `url(#${id})`;
  }
  const cssFill = (spec) => { const { c, a } = fillSpec(spec); return a ? `repeating-linear-gradient(${a === 45 ? 135 : 45}deg, ${c} 0 2px, #ffffff 2px 4px)` : c; };
  const baseCol = (spec) => fillSpec(spec).c;
  const striped = (spec) => fillSpec(spec).a > 0;

  // ---------- trading-strategy breakdown: every rupee of NAV in one bucket; the buckets add to 100 ----------
  // Equity buckets are built stock by stock from the disclosed stock, futures and options lines.
  const SEGS = [
    ['cc', 'Covered call', 'Holds the share and sells a call on it. Earns the premium plus gains up to the strike; keeps the full fall.', '#f47230', 'eq'],
    ['cc_put', 'Covered call + put written', 'Holds the share, sells a call and a put on it (covered strangle). More premium; more loss if the share falls.', '#f47230|45', 'eq'],
    ['collar', 'Collar', 'Holds the share, sells a call and buys a put on it. Gains capped above, losses capped below.', '#f47230|135', 'eq'],
    ['prot', 'Protective put', 'Holds the share and buys a put on it. Pays premium to cap the loss.', '#6a4ce2|45', 'eq'],
    ['pheld', 'Share + put written', 'Holds the share and also sells a put on it: more exposure to a fall.', '#ee7fac|45', 'eq'],
    ['ow', 'Share + options written, type not disclosed', 'Holds the share and has sold options on it; the source (Groww\'s copy) does not say calls or puts.', '#ee7fac', 'eq'],
    ['ipo', 'IPO / new listing', 'Shares first traded in the 12 months before the portfolio date (mostly IPOs, plus demerger listings), not held against a future. Usually unhedgeable: new listings have no futures yet.', '#f2a600', 'eq'],
    ['open', 'Plain long stock', 'Owns the share with nothing against it: the full gain and the full loss. This is what drives beta.', '#ec4647', 'eq'],
    ['optb', 'Options bought, premium', 'Premium paid for options, mostly puts (Nifty or stock). Can be lost in full.', '#6a4ce2', 'eq'],
    ['arb', 'Arbitrage (counted as fixed income)', 'Buys a share and sells its future (same stock). Earns the futures premium, about a money-market rate, with no market risk, so it sits with debt and cash.', '#008a17', 'fi'],
    ['reit', 'REITs and InvITs', 'Listed trusts that own offices, roads or power lines and pay out rent or tolls.', '#8c5a3c|45', 'fi'],
    ['units', 'Fund units', 'Units of other funds (liquid, debt or equity ETFs).', '#8c5a3c', 'fi'],
    ['gsec', 'G-secs and state loans', 'Government bonds.', '#257de0|45', 'fi'],
    ['corp', 'Corporate bonds', 'Loans to companies, usually one to five years.', '#257de0', 'fi'],
    ['mm', 'Money market', 'Treasury bills, commercial paper, certificates of deposit: loans of under a year.', '#257de0|135', 'fi'],
    ['cash', 'Cash, TREPS, margin', 'Overnight lending and margin posted for futures; net of option premium received.', '#6b7280', 'fi'],
    ['resid', 'Debt and cash, not split', 'Older snapshots only.', '#6b7280|45', 'fi'],
  ];
  const SEGC = Object.fromEntries(SEGS.map((x) => [x[0], x[3]]));
  const SEGN = Object.fromEntries(SEGS.map((x) => [x[0], x[1]]));
  function segVals(r) {
    const n_ = (k) => num(r[k]) || 0;
    if (r.s_plain !== undefined && r.s_plain !== '' && r.source !== 'groww_page') {
      const prem = n_('s_opt_premium');
      return { arb: n_('s_arb'), cc: n_('s_cc'), cc_put: n_('s_cc_put'), collar: n_('s_collar'), prot: n_('s_prot_put'), pheld: n_('s_put_on_held'),
        ow: n_('s_opt_untyped'), ipo: n_('s_ipo'), open: n_('s_plain'), optb: Math.max(prem, 0), reit: n_('f_reit'), units: n_('f_units'), gsec: n_('f_gsec'),
        corp: n_('f_corp'), mm: n_('f_mm'), cash: n_('f_cash') + Math.min(prem, 0), resid: 0 };
    }
    const eq = n_('equity_long'), arb = Math.min(n_('hedged_same_stock'), eq), opt = n_('options_premium');
    return { arb, open: eq - arb, reit: n_('reit_invit'), units: n_('mf_units'), corp: n_('debt'), mm: n_('money_market'),
      optb: Math.max(opt, 0), cash: n_('cash') + n_('irs') + Math.min(opt, 0), resid: r.source === 'groww_page' ? n_('debt_cash_residual') : 0 };
  }
  function overlay(r) {
    const n_ = (k) => num(r[k]) || 0;
    const has = r.ov_long_fut !== undefined && r.ov_long_fut !== '';
    return { longFut: has ? n_('ov_long_fut') : n_('stock_fut_long'), shortFut: has ? n_('ov_short_fut') : n_('naked_stock_short'), idx: n_('index_fut'), net: n_('net_equity'),
      nPut: n_('n_naked_put'), nCall: n_('n_naked_call'), nStr: n_('n_short_strangle'), nU: n_('n_untyped_unheld'),
      idxPB: n_('n_idx_p_bought') + n_('n_idx_u_bought'), idxCB: n_('n_idx_c_bought'), idxW: n_('n_idx_p_written') + n_('n_idx_c_written') + n_('n_idx_u_written'),
      premIdxB: n_('prem_idx_p_bought') + n_('prem_idx_u_bought') + n_('prem_idx_c_bought') };
  }
  dash.draw('conskey', (el) => {
    el.replaceChildren();
    for (const [grp, title] of [['eq', 'Equity at risk, by trading strategy'], ['fi', 'Fixed income: arbitrage, debt, cash and other income']]) {
      const h = document.createElement('div'); h.className = 'sif-key-h'; h.textContent = title; el.append(h);
      const box = document.createElement('div'); box.className = 'sif-key';
      for (const [k, name, desc, c, g] of SEGS) {
        if (g !== grp || k === 'resid') continue;
        const d = document.createElement('div'); const i = document.createElement('i'); i.style.background = cssFill(c); i.style.boxShadow = 'inset 0 0 0 1px ' + baseCol(c);
        const b = document.createElement('b'); b.textContent = name; const sp = document.createElement('span'); sp.textContent = desc;
        d.append(i, b, sp); box.append(d);
      }
      el.append(box);
    }
  });
  dash.draw('constitle', (el) => { el.textContent = 'How each fund\'s money is invested: ' + famLabel(); });
  dash.draw('cons', (el) => {
    const L = allocLatest(); if (!L) { failNote(el, dash.data('alloc').status); return; }
    const F = funds() || [];
    const beta = new Map(F.map((f) => [f.fund, f.beta_60d]));
    const list = [...L.values()].filter(allocIn);
    if (!list.length) { el.replaceChildren(); const p = document.createElement('p'); p.className = 'note'; p.textContent = 'No portfolio disclosed yet in this family.'; el.append(p); return; }
    const eqOf = (v) => SEGS.filter((x) => x[4] === 'eq').reduce((t, x) => t + (v[x[0]] || 0), 0);
    list.sort((a, b) => eqOf(segVals(b)) - eqOf(segVals(a)));
    // AUM-weighted family total first
    const wsum = d3.sum(list, (r) => +r.aum_cr || 0);
    const tot = { brand: 'Family total', total: true, asof: d3.max(list, (r) => r.asof), source: '' };
    const tv = {}; const to = { longFut: 0, shortFut: 0, idx: 0, net: 0 };
    for (const r of list) { const w = (+r.aum_cr || 0) / (wsum || 1); const v = segVals(r); for (const k in v) tv[k] = (tv[k] || 0) + w * v[k]; const o = overlay(r); for (const k in to) to[k] += w * o[k]; }
    const rowsAll = (list.length > 1 && wsum > 0 ? [{ r: tot, v: tv, o: to }] : []).concat(list.map((r) => ({ r, v: segVals(r), o: overlay(r) })));
    const RH = 40;
    const { svg, tip, W } = chartFrame(el, RH * rowsAll.length + 34);
    svg.attr('aria-label', 'Trading-strategy breakdown of each fund in ' + famLabel());
    const meas = svg.append('g');
    const lw = d3.max(rowsAll, (x) => meas.append('text').text(x.r.total ? x.r.brand : allocLabel(x.r)).node().getComputedTextLength()) + 14; meas.remove();
    const wide = W > 760;
    const m = { t: 18, r: wide ? 290 : 10, b: 24, l: Math.max(lw, 70) };
    const x = d3.scaleLinear().domain([0, 100]).range([m.l, W - m.r]);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(0,${m.t + RH * rowsAll.length})`).call(d3.axisBottom(x).ticks(10).tickSize(-(RH * rowsAll.length)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${m.t + RH * rowsAll.length + 2})`).call(d3.axisBottom(x).ticks(10).tickFormat((d) => d + '%'));
    if (wide) svg.append('text').attr('x', W - m.r + 12).attr('y', 6).text('Beyond the 100').style('font-weight', 600).style('fill', 'var(--color-fg)');
    rowsAll.forEach(({ r, v, o }, i) => {
      const yy = m.t + i * RH; let acc = 0;
      if (r.total) svg.append('rect').attr('x', 0).attr('y', yy - 6).attr('width', W).attr('height', RH - 2).style('fill', 'var(--cds-chart-grid)');
      svg.append('text').attr('x', m.l - 8).attr('y', yy + 10).attr('dy', '0.32em').attr('text-anchor', 'end').text(r.total ? r.brand : allocLabel(r)).style('fill', 'var(--color-fg)').style('font-weight', 600);
      svg.append('text').attr('x', m.l - 8).attr('y', yy + 25).attr('text-anchor', 'end').text(r.total ? 'AUM-weighted · ₹' + f0(wsum) + ' cr' : (r.aum_cr ? fmtDate(parseDate(r.asof)) + ': ₹' + f0(+r.aum_cr) + ' cr' : aumTxt(r.code))).style('font-size', '10px');
      const b = r.total ? NaN : beta.get(r.fund);
      const show = (ev) => {
        tip.attr('hidden', null).html('');
        tip.append('div').text(r.total ? famLabel() + ', AUM-weighted · ' + list.length + ' funds' : allocLabel(r) + ' · ' + fmtDate(parseDate(r.asof)) + ' · ' + (r.source === 'official' ? 'AMC file' : 'via Groww') + (r.aum_cr ? ' · ₹' + f0(+r.aum_cr) + ' cr' : '')).style('font-weight', 600);
        let t = 0;
        for (const [grp, title] of [['eq', 'Equity at risk'], ['fi', 'Fixed income (arbitrage, debt, cash, other)']]) {
          const g = SEGS.filter((s_) => s_[4] === grp && v[s_[0]] > 0.05); if (!g.length) continue;
          const sub = d3.sum(g, (s_) => v[s_[0]]);
          const hr = tip.append('div').attr('class', 'row').style('margin-top', '4px').style('font-weight', 600); hr.append('span').text(title); hr.append('span').text(f1(sub) + '%');
          for (const [k, nn, , c] of g) { t += v[k]; const row = tip.append('div').attr('class', 'row'); row.append('span').html('<i style="display:inline-block;width:8px;height:8px;border-radius:2px;margin:0 6px 0 8px;background:' + cssFill(c) + ';box-shadow:inset 0 0 0 1px ' + baseCol(c) + '"></i>' + nn); row.append('span').text(f1(v[k]) + '%'); }
        }
        const tr = tip.append('div').attr('class', 'row').style('border-top', '1px solid var(--color-border-line)').style('margin-top', '4px'); tr.append('span').text('Total'); tr.append('span').text(f1(t) + '%');
        tip.append('div').attr('class', 'muted').style('margin-top', '6px').text('Beyond the 100 (futures at full value; options not tied to a held share):');
        const items = [['Long stock futures', sg1(o.longFut) + '%'], ['Naked short stock futures', sg1(o.shortFut) + '%'], ['Index futures', sg1(o.idx) + '%']];
        if (!r.total) items.push(['Naked puts written (stocks not held)', String(o.nPut)], ['Naked calls written (stocks not held)', String(o.nCall)], ['Short strangles on stocks not held', String(o.nStr)], ['Options written on stocks not held, type n/a', String(o.nU)], ['Nifty / index puts bought', String(o.idxPB) + (o.premIdxB ? ' (premium ' + f2(o.premIdxB) + '%)' : '')], ['Index options written', String(o.idxW)]);
        for (const [nn, val] of items) { const row = tip.append('div').attr('class', 'row'); row.append('span').text(nn); row.append('span').text(val); }
        const n1 = tip.append('div').attr('class', 'row').style('margin-top', '4px'); n1.append('span').text('Equity exposure before options (black line)'); n1.append('span').text(f1(o.net) + '%');
        if (!r.total) { const n2 = tip.append('div').attr('class', 'row'); n2.append('span').text('Exposure the NAV shows, 60d beta x100 (diamond)'); n2.append('span').text(Number.isFinite(b) ? f1(b * 100) + '%' : '–'); }
        const [px] = d3.pointer(ev, el); const tw = tip.node().offsetWidth; tip.style('left', Math.max(0, Math.min(px + 12, W - tw - 4)) + 'px').style('top', yy + RH - 4 + 'px');
      };
      for (const [k] of SEGS) {
        const w = Math.max(0, v[k] || 0); if (w <= 0.05) continue;
        const x0 = x(acc), x1 = x(Math.min(100.5, acc + w));
        svg.append('rect').attr('x', x0).attr('y', yy + 1).attr('height', 20).attr('width', Math.max(0.5, x1 - x0 - 0.6)).style('fill', svgFill(svg, SEGC[k])).style('stroke', striped(SEGC[k]) ? baseCol(SEGC[k]) : 'none').style('stroke-width', 0.8)
          .on('pointerenter', show).on('pointermove', show).on('pointerleave', () => tip.attr('hidden', ''));
        if (x1 - x0 > 26) svg.append('text').attr('x', (x0 + x1) / 2).attr('y', yy + 11).attr('dy', '0.32em').attr('text-anchor', 'middle').text(f0(w)).style('fill', !striped(SEGC[k]) && ['open', 'corp', 'optb', 'arb', 'cash', 'units'].includes(k) ? '#ffffff' : '#111827').style('paint-order', 'stroke').style('stroke', striped(SEGC[k]) ? '#ffffff' : 'none').style('stroke-width', 3).style('font-size', '10.5px').style('pointer-events', 'none');
        acc += w;
      }
      const ne = Math.max(-5, Math.min(100, o.net));
      svg.append('line').attr('x1', x(ne)).attr('x2', x(ne)).attr('y1', yy - 2).attr('y2', yy + 24).style('stroke', '#111827').style('stroke-width', 2.5).style('pointer-events', 'none');
      if (Number.isFinite(b)) svg.append('path').attr('d', d3.symbol(d3.symbolDiamond, 46)()).attr('transform', `translate(${x(Math.max(-5, Math.min(100, b * 100)))},${yy + 29})`).style('fill', '#ffffff').style('stroke', '#111827').style('stroke-width', 1.5);
      if (wide) {
        const parts = [];
        if (o.longFut > 0.05) parts.push('long fut +' + f1(o.longFut));
        if (o.shortFut < -0.05) parts.push('short fut ' + f1(o.shortFut));
        if (Math.abs(o.idx) > 0.05) parts.push('index ' + sg1(o.idx));
        const opts = r.total ? [] : [o.nPut ? o.nPut + ' naked puts' : null, o.nCall ? o.nCall + ' naked calls' : null, o.nStr ? o.nStr + ' strangles' : null, o.nU ? o.nU + ' opts on unheld' : null, o.idxPB ? o.idxPB + ' Nifty puts' : null].filter(Boolean);
        svg.append('text').attr('x', W - m.r + 12).attr('y', yy + 8).attr('dy', '0.32em').text(parts.join(', ') || 'no futures').style('font-size', '10px');
        if (opts.length) svg.append('text').attr('x', W - m.r + 12).attr('y', yy + 22).attr('dy', '0.32em').text(opts.join(', ')).style('font-size', '10px');
      }
    });
  });

  // the same breakdown as a table with named columns (readable without colours, copies cleanly)
  dash.draw('consnum', (el) => {
    const L = allocLatest(); el.replaceChildren(); if (!L) return;
    const list = [...L.values()].filter(allocIn);
    if (!list.length) return;
    const vals = list.map((r) => ({ r, v: segVals(r), o: overlay(r) }));
    const cols = SEGS.filter(([k]) => vals.some((x) => (x.v[k] || 0) > 0.05));
    const eqSum = (v) => SEGS.filter((s_) => s_[4] === 'eq').reduce((t_, s_) => t_ + (v[s_[0]] || 0), 0);
    vals.sort((a, b) => eqSum(b.v) - eqSum(a.v));
    const tab = document.createElement('table');
    const hr = document.createElement('tr');
    const SHORT = { arb: 'Arbitrage', cc: 'Covered call', cc_put: 'Cov. call + put', collar: 'Collar', prot: 'Protective put', pheld: 'Stock + put written', ow: 'Options written (type n/a)', ipo: 'IPO / new listing', open: 'Plain long', optb: 'Options bought', reit: 'REIT / InvIT', units: 'Fund units', gsec: 'G-sec', corp: 'Corporate bonds', mm: 'Money market', cash: 'Cash & margin', resid: 'Debt & cash' };
    const heads = [['Fund', ''], ['As of', 'Portfolio date'], ['AUM then, ₹ cr', 'Net assets in this portfolio'], ...cols.map((c) => [SHORT[c[0]] + ' %', c[1] + ': ' + c[2]]), ['Total %', ''], ['Futures beyond the 100, % NAV', 'Long, short and index futures at full value; they need only margin, which sits in cash'], ['Options on stocks not held', 'Count of option positions on stocks the fund does not own, and Nifty puts bought']];
    for (const [h, tip_] of heads) { const th = document.createElement('th'); th.textContent = h; if (tip_) th.title = tip_; hr.append(th); }
    const thead = document.createElement('thead'); thead.append(hr); tab.append(thead);
    const tb = document.createElement('tbody');
    for (const { r, v, o } of vals) {
      const tr = document.createElement('tr');
      const fut = [o.longFut > 0.05 ? 'long ' + sg1(o.longFut) : '', o.shortFut < -0.05 ? 'short ' + f1(o.shortFut) : '', Math.abs(o.idx) > 0.05 ? 'index ' + sg1(o.idx) : ''].filter(Boolean).join(', ') || 'none';
      const opt = [o.nPut ? o.nPut + ' naked puts' : '', o.nCall ? o.nCall + ' naked calls' : '', o.nStr ? o.nStr + ' strangles' : '', o.nU ? o.nU + ' options (type n/a)' : '', o.idxPB ? o.idxPB + ' Nifty puts' : ''].filter(Boolean).join(', ') || 'none';
      const cells = [allocLabel(r), fmtDate(parseDate(r.asof)), r.aum_cr ? f0(+r.aum_cr) : '–', ...cols.map(([k]) => ((v[k] || 0) > 0.05 ? f1(v[k]) : '–')), f1(d3.sum(Object.values(v))), fut, opt];
      cells.forEach((c, i) => { const td = document.createElement('td'); td.textContent = c; if (i >= 2 && i < 3 + cols.length + 1) td.className = 'n'; else if (i > 0) td.className = 'l'; tr.append(td); });
      tb.append(tr);
    }
    tab.append(tb); el.append(tab);
  });
  dash.draw('constable', (tb) => {
    const c = dash.data('construction');
    tb.replaceChildren(); if (c.status !== 'ok' || !Array.isArray(c.data)) return;
    for (const r of c.data.filter((x) => S.cat === 'all' || x.category === S.cat)) {
      const tr = document.createElement('tr'); tr.setAttribute('data-key', r.fund);
      const cells = [withHouse(r.brand, r.code, r.category) + (aumTxt(r.code) ? ' · ' + aumTxt(r.code) : ''), r.asof ? fmtDate(parseDate(r.asof)) : '–', null, fx(r.net_equity, f1), fx(r.implied, f1), fx(r.stock_fut_short, f1), fx(r.index_fut, f1), r.options, String(r.n_stocks), fx(r.top10_share, f1), fx(r.eff_n, f1), r.long_lms, r.net_lms];
      cells.forEach((t, i) => {
        const td = document.createElement('td');
        if (i === 2) { td.className = 'l'; const p = document.createElement('span'); p.className = 'pill ' + r.source; p.textContent = r.source === 'official' ? 'AMC file' : 'via Groww'; td.append(p); }
        else { td.textContent = t; if (i > 0) td.className = 'n'; if (i === 1) td.className = 'l'; }
        tr.append(td);
      });
      tb.append(tr);
    }
  });


  // ---------- what drove recent returns ----------
  const ATTR = [
    ['carry', 'Carry: debt, cash, arbitrage (est. 6.5% a year)', '#008a17'],
    ['top', 'Largest single stock', '#f47230'],
    ['ipo', 'IPO / new listings', '#f2a600'],
    ['other', 'All other stocks', '#ec4647'],
    ['fut', 'Futures and shorts', '#257de0'],
    ['rem', 'Options and trading since the disclosure', '#9ca3af'],
  ];
  const FLAG_C = { 'Single-stock driven': '#c2410c', 'IPO-driven': '#1e293b', 'Event-driven': '#7c3aed', 'Market-driven': '#2563eb', 'Options or trading dominant': '#57534e' };
  dash.draw('attrkey', (el) => {
    el.replaceChildren();
    for (const [, n, c] of ATTR) { const s1 = document.createElement('span'); const i = document.createElement('i'); i.style.background = c; s1.append(i, document.createTextNode(n)); el.append(s1); }
    const s2 = document.createElement('span'); s2.innerHTML = '<i style="background:#111827;width:3px"></i>Actual NAV return'; el.append(s2);
  });
  dash.draw('attr', (el) => {
    const A = rows('attrib'), T = rows('attrib_top'); el.replaceChildren();
    if (!A) { failNote(el, dash.data('attrib').status); return; }
    const list = A.filter((r) => S.cat === 'all' || r.category === S.cat).map((r) => {
      const n_ = (k) => num(r[k]) || 0;
      return { r, v: { carry: n_('carry'), top: n_('top_c'), ipo: n_('ipo_c'), other: n_('other'), fut: n_('futures'), rem: n_('remainder') }, nav: n_('r_nav') };
    }).sort((a, b) => b.nav - a.nav);
    if (!list.length) { const p = document.createElement('p'); p.className = 'note'; p.textContent = 'No disclosed portfolio in this family yet.'; el.append(p); return; }
    let lo = 0, hi = 0;
    for (const x of list) { const pos = d3.sum(Object.values(x.v).filter((v) => v > 0)), neg = d3.sum(Object.values(x.v).filter((v) => v < 0)); lo = Math.min(lo, neg, x.nav); hi = Math.max(hi, pos, x.nav); }
    const W = Math.max(280, el.clientWidth || 800);
    const x = d3.scaleLinear().domain([lo * 1.05, hi * 1.05]).range([8, W - 8]);
    for (const { r, v, nav } of list) {
      const row = document.createElement('div'); row.className = 'sif-attr';
      const head = document.createElement('div'); head.className = 'sif-attr-h';
      const nm = document.createElement('b'); nm.textContent = withHouse(r.brand, r.code, r.category) + (aumTxt(r.code) ? ' · ' + aumTxt(r.code) : ''); head.append(nm);
      const ret = document.createElement('span'); ret.className = 'num'; ret.textContent = sg1(nav) + '% from ' + fmtDate(parseDate(r.asof)) + ' to ' + fmtDate(parseDate(r.to)) + (r.r_nifty !== '' ? ' (Nifty ' + sg1(num(r.r_nifty)) + '%)' : ''); head.append(ret);
      for (const f of (r.flags || '').split(';').map((s) => s.trim()).filter(Boolean)) {
        const pill = document.createElement('span'); pill.className = 'pill flag'; pill.textContent = f; pill.style.borderColor = pill.style.color = FLAG_C[f.replace(/ \(.*\)$/, '')] || '#57534e'; head.append(pill);
      }
      row.append(head);
      const svg = d3.select(row).append('svg').attr('width', '100%').attr('viewBox', `0 0 ${W} 30`).attr('role', 'img').attr('aria-label', 'Return contributions for ' + r.brand);
      svg.append('line').attr('x1', x(0)).attr('x2', x(0)).attr('y1', 0).attr('y2', 30).style('stroke', 'var(--cds-chart-reference)');
      let pos = 0, neg = 0;
      for (const [k, n, c] of ATTR) {
        const val = v[k]; if (!val || Math.abs(val) < 0.005) continue;
        const a0 = val > 0 ? pos : neg + val, a1 = val > 0 ? pos + val : neg;
        svg.append('rect').attr('x', x(a0)).attr('y', 6).attr('height', 16).attr('width', Math.max(1, x(a1) - x(a0) - 0.5)).style('fill', c).append('title').text(n + ': ' + sg1(val) + ' pts' + (k === 'top' ? ' (' + r.top_name + ')' : ''));
        if (val > 0) pos += val; else neg += val;
      }
      svg.append('rect').attr('x', x(nav) - 1.5).attr('y', 1).attr('width', 3).attr('height', 26).style('fill', '#111827').append('title').text('Actual NAV return ' + sg1(nav) + '%');
      const det = document.createElement('p'); det.className = 'note';
      const parts = [];
      if (r.top_name) parts.push('Largest: ' + r.top_name + (String(r.top_ipo) === 'True' ? ' (IPO)' : '') + ' ' + sg1(num(r.top_c)) + ' pts (' + f1(num(r.top_w)) + '% of NAV, stock ' + sg1(num(r.top_ret)) + '%)');
      parts.push('IPO / new listings ' + sg1(num(r.ipo_total)) + ' pts');
      parts.push('options and trading ' + sg1(num(r.remainder)) + ' pts');
      if (num(r.unpriced_w) > 0.5) parts.push(f1(num(r.unpriced_w)) + '% of NAV unpriced');
      if (r.market !== '') parts.push('beta × Nifty would give ' + sg1(num(r.market)) + '%');
      let ev = []; try { ev = JSON.parse(r.events || '[]'); } catch (e) {}
      det.textContent = parts.join(' · ') + '.' + (ev.length ? ' Event days, last 3 months (3M return ' + sg1(num(r.r_91)) + '%): ' + ev.map((e) => fmtDate(parseDate(e.date)) + ' ' + sg1(e.ret) + '%' + (e.listing ? ' (listing day of ' + e.listing + ')' : '')).join(', ') + '.' : '');
      row.append(det);
      if (T) {
        const tops = T.filter((t) => t.fund === r.fund).slice(0, 5);
        if (tops.length) { const p = document.createElement('p'); p.className = 'note muted'; p.textContent = 'Top contributors: ' + tops.map((t) => t.name + (String(t.ipo) === 'True' ? ' (IPO)' : '') + ' ' + sg1(num(t.contrib)) ).join(', ') + ' pts.'; row.append(p); }
      }
      el.append(row);
    }
  });

  // ---------- deep dive ----------
  function fundRows() { const d = rows('alloc'); return d ? d.filter((r) => r.fund === S.fund).sort((a, b) => (a.asof < b.asof ? -1 : 1)) : null; }
  dash.draw('fundsel', (sel) => {
    const d = rows('alloc'); if (!d) { sel.replaceChildren(); return; }
    const dd = d.filter(allocIn);
    const cnt = d3.rollup(dd, (v) => v.length, (r) => r.fund);
    const names = d3.rollup(dd, (v) => allocLabel(v[0]) + (aumTxt(v[0].code) ? ' · ' + aumTxt(v[0].code) : ''), (r) => r.fund);
    if (!cnt.size) { sel.replaceChildren(new Option('No disclosure in this family yet', '')); S.fund = null; return; }
    if (!S.fund || !cnt.has(S.fund)) S.fund = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0][0];
    sel.replaceChildren(...[...names.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([k, n]) => new Option(n + (cnt.get(k) > 1 ? ' (' + cnt.get(k) + ' disclosures)' : ''), k)));
    sel.value = S.fund;
    sel.onchange = () => { S.fund = sel.value; S.period = null; redraw('ddtiles', 'hist', 'histnote', 'periodsel', 'trades', 'hold', 'holdnote'); };
  });
  dash.draw('ddtiles', (el) => {
    const R = fundRows(), F = funds(); el.replaceChildren(); if (!R || !R.length || !F) return;
    const r = R[R.length - 1]; const f = F.find((x) => x.id === r.code);
    const where = 'fund=' + r.fund + '&asof=' + r.asof;
    const tile = (lab, val, src, field, w) => {
      const d = document.createElement('div'); d.className = 'tile';
      const s = document.createElement('span'); s.textContent = lab;
      const b = document.createElement('b'); b.textContent = val; if (src) { b.setAttribute('data-source', src); b.setAttribute('data-field', field); b.setAttribute('data-where', w); }
      d.append(s, b); el.append(d);
    };
    tile('AUM, ₹ cr', r.aum_cr ? f0(+r.aum_cr) : 'not in file', r.aum_cr ? 'alloc' : null, 'aum_cr', where);
    tile('Stocks held', String(+r.n_stocks), 'alloc', 'n_stocks', where);
    tile('Top 10, % of stock book', f1(+r.top10_share), 'alloc', 'top10_share', where);
    tile('Stocks held as arbitrage, % of stock book', f1(+r.hedged_share) + '%', 'alloc', 'hedged_share', where);
    tile('Equity exposure before options', f1(+r.net_equity) + '%', 'alloc', 'net_equity', where);
    if (f) tile('Beta 60d (NAV)', fx(f.beta_60d, f2), 'funds', 'beta_60d', 'id=' + f.id);
  });
  dash.draw('hist', (el) => {
    const R = fundRows(); if (!R) { failNote(el, dash.data('alloc').status); return; }
    const { svg, tip, W, H } = chartFrame(el, el.clientWidth < 560 ? 230 : 260);
    svg.attr('aria-label', 'Asset mix by disclosure date for the selected fund');
    const m = { t: 22, r: 12, b: 26, l: 40 };
    const x = d3.scaleBand().domain(R.map((r) => r.asof)).range([m.l, W - m.r]).padding(0.3);
    const y = d3.scaleLinear().domain([0, 100]).range([H - m.b, m.t]);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(W - m.l - m.r)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickFormat((d) => fmtMon(parseDate(d))));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickFormat((d) => d + '%'));
    for (const r of R) {
      const v = segVals(r); let acc = 0; const bx = x(r.asof), bw = x.bandwidth();
      for (const [k] of SEGS) { const w = Math.max(0, v[k]); if (w <= 0.05) continue; svg.append('rect').attr('x', bx).attr('width', bw).attr('y', y(Math.min(100, acc + w))).attr('height', Math.max(0.5, y(acc) - y(Math.min(100, acc + w)))).style('fill', SEGC[k] ? svgFill(svg, SEGC[k]) : 'var(--cds-chart-muted)').style('stroke', SEGC[k] && striped(SEGC[k]) ? baseCol(SEGC[k]) : 'none').style('stroke-width', 0.8); acc += w; }
      if (r.aum_cr) svg.append('text').attr('x', bx + bw / 2).attr('y', m.t - 6).attr('text-anchor', 'middle').text('₹' + f0(+r.aum_cr));
      svg.append('rect').attr('x', bx).attr('width', bw).attr('y', m.t).attr('height', H - m.t - m.b).style('fill', 'transparent')
        .on('pointerenter', () => {
          tip.attr('hidden', null).html('');
          tip.append('div').text(fmtDate(parseDate(r.asof)) + (r.aum_cr ? ' · ₹' + f0(+r.aum_cr) + ' cr' : '')).style('font-weight', 600);
          for (const [kk, nn] of SEGS) if (v[kk] > 0.05) { const row = tip.append('div').attr('class', 'row'); row.append('span').text(nn); row.append('span').text(f1(v[kk]) + '%'); }
          const row = tip.append('div').attr('class', 'row'); row.append('span').text('Equity exposure before options'); row.append('span').text(f1(+r.net_equity) + '%');
          const tw = tip.node().offsetWidth; tip.style('left', Math.min(bx + bw + 6, W - tw - 4) + 'px').style('top', m.t + 'px');
        }).on('pointerleave', () => tip.attr('hidden', ''));
    }
  });
  dash.draw('histnote', (el) => {
    const R = fundRows(); if (!R) { el.textContent = '—'; return; }
    el.textContent = R.length > 1
      ? R.length + ' disclosures from ' + fmtDate(parseDate(R[0].asof)) + ' to ' + fmtDate(parseDate(R[R.length - 1].asof)) + '. AUM above each bar where the file states net assets.'
      : 'One disclosure held so far (' + (R[0] ? fmtDate(parseDate(R[0].asof)) : '–') + '). History builds as each new portfolio file is added.';
  });
  function tradeRows() { const d = rows('trades'); return d ? d.filter((r) => r.fund === S.fund) : null; }
  dash.draw('periodsel', (sel) => {
    const T = tradeRows(); if (!T) { sel.replaceChildren(); return; }
    const per = [...new Set(T.map((r) => r.from_date + '|' + r.to_date))].sort().reverse();
    if (!per.includes(S.period)) S.period = per[0] || null;
    sel.replaceChildren(...(per.length ? per.map((p) => { const [a, b] = p.split('|'); return new Option(fmtMon(parseDate(a)) + ' to ' + fmtMon(parseDate(b)), p); }) : [new Option('No official file pairs yet', '')]));
    sel.disabled = !per.length;
    sel.value = S.period || '';
    sel.onchange = () => { S.period = sel.value; redraw('trades'); };
  });
  dash.draw('trades', (tb) => {
    const T = tradeRows(); tb.replaceChildren(); if (!T || !S.period) return;
    const [a, b] = S.period.split('|');
    const list = T.filter((r) => r.from_date === a && r.to_date === b).sort((p, q) => Math.abs(+q.trade_value_cr) - Math.abs(+p.trade_value_cr)).slice(0, 40);
    for (const r of list) {
      const tr = document.createElement('tr');
      const cells = [r.name, r.leg, r.status, r.band, fq(+r.qty_from), fq(+r.qty_to), f2(+r.pct_from), f2(+r.pct_to), d3.format('+,.2f')(+r.trade_value_cr)];
      cells.forEach((t, i) => { const td = document.createElement('td'); td.textContent = t; td.className = i >= 4 ? 'n' : (i ? 'l' : ''); if (i === 2) td.classList.add(r.status === 'new' || r.status === 'added' ? 'good' : 'bad'); tr.append(td); });
      tb.append(tr);
    }
  });
  const KIND_GROUP = { EQ: ['EQ'], FUT: ['FUT', 'IDXFUT'], OPT: ['OPT', 'IDXOPT'], DEBT: ['DEBT', 'GSEC', 'MM', 'CASH', 'IRS'], REIT: ['REIT', 'MF'] };
  const KIND_NAME = { EQ: 'Stock', FUT: 'Stock future', IDXFUT: 'Index future', OPT: 'Stock option', IDXOPT: 'Index option', DEBT: 'Bond', GSEC: 'G-sec / SDL', MM: 'Money market', CASH: 'Cash / TREPS', IRS: 'Rate swap', REIT: 'REIT / InvIT', MF: 'Fund units', OTHER: 'Other' };
  function holdRows() {
    const d = rows('holdings'); if (!d) return null;
    return d.filter((r) => r.fund === S.fund && (S.kind === 'all' || KIND_GROUP[S.kind].includes(r.kind)));
  }
  dash.draw('hold', (tb) => {
    const H = holdRows(); tb.replaceChildren(); if (!H) return;
    const list = H.slice().sort((a, b) => Math.abs(+b.pct) - Math.abs(+a.pct)).slice(0, 60);
    for (const r of list) {
      const tr = document.createElement('tr');
      const kind = KIND_NAME[r.kind] + (r.opt ? (r.opt === 'C' ? ' (call)' : ' (put)') : '');
      const cells = [r.name, kind, r.band || '', r.industry || '', f2(+r.pct), r.qty ? fq(+r.qty) : '–', r.mv_lakh ? d3.format(',.2f')(+r.mv_lakh / 100) : '–'];
      cells.forEach((t, i) => { const td = document.createElement('td'); td.textContent = t; td.className = i >= 4 ? 'n' : (i ? 'l' : ''); if (i === 4 && +r.pct < 0) td.classList.add('bad'); tr.append(td); });
      if (String(r.ipo) === 'True' || r.ipo === true) {   // flag IPO / new listings next to the name
        const pill = document.createElement('span'); pill.className = 'pill ipo'; pill.textContent = 'IPO · listed ' + fmtDate(parseDate(r.listed));
        pill.title = 'First traded ' + r.listed + ', within 12 months of the portfolio date (Yahoo Finance first trading day)';
        tr.children[0].append(' ', pill);
      }
      tb.append(tr);
    }
  });
  dash.draw('holdnote', (el) => {
    const d = rows('holdings'); if (!d) { el.textContent = '—'; return; }
    const all = d.filter((r) => r.fund === S.fund), H = holdRows() || [];
    if (!all.length) { el.textContent = 'No disclosure held for this fund yet.'; return; }
    el.textContent = 'Showing ' + Math.min(60, H.length) + ' of ' + H.length + ' lines, largest first, as of ' + fmtDate(parseDate(all[0].asof)) + ' (' + (all[0].source === 'official' ? 'AMC portfolio file' : 'AMC disclosure via Groww: every line with value and % of NAV, no quantities') + '). Negative % = short position or written option.';
  });

  // ---------- sources ----------
  dash.draw('src', (tb) => {
    const d = rows('sources'); tb.replaceChildren(); if (!d) return;
    for (const r of d) {
      const tr = document.createElement('tr'); tr.setAttribute('data-key', r.fund);
      const cells = [withHouse(r.brand, r.amfi_code, null), r.amfi_code, r.nav_from, r.nav_to, r.nav_groww_check || '–', r.holdings_source, r.holdings_asof || '–', (r.official_months || '').split(';').filter(Boolean).length + ' file(s)'];
      cells.forEach((t, i) => { const td = document.createElement('td'); td.textContent = t; if (i) td.className = 'l'; tr.append(td); });
      const td = document.createElement('td'); td.className = 'l';
      if (r.disclosure_page) { const a = document.createElement('a'); a.href = r.disclosure_page; a.target = '_blank'; a.rel = 'noopener'; a.textContent = new URL(r.disclosure_page).hostname.replace('www.', ''); td.append(a); } else td.textContent = 'not yet listed';
      tr.append(td); tb.append(tr);
    }
  });
  // ---------- SIF families: every strategy, its family, SEBI type, official facts, 30 Sep AUM ----------
  dash.draw('famasof', (el) => {
    const R = fams(); if (!R) { el.textContent = '—'; return; }
    const f = R.find((r) => r.amfi_fetched)?.amfi_fetched;
    const moved = R.filter((r) => r.moved).length;
    el.textContent = 'AUM: net assets in each fund\'s latest monthly portfolio disclosure from the AMC; where no AMC file is held, the latest figure Groww reports (read ' + readDate() + ', month-end not stated). Fund facts from AMFI summary documents' + (f ? ', fetched ' + fmtDate(parseDate(f)) : '') + '. Rules: SEBI Master Circular, 20 Mar 2026.';
  });
  dash.draw('famtiles', (el) => {
    const R = fams(); if (!R) { el.textContent = '—'; return; }
    const live = new Set(R.map((r) => r.category));
    const t = [['Families (SEBI types) with a fund', live.size + ' of ' + CATS.length], ['SIF houses', String(new Set(R.map((r) => r.family)).size)], ['Funds with a NAV', String(R.length)],
      ['AUM, latest (AMC disclosures; Groww where none)', fcr(d3.sum(R, (r) => r.aum || 0))], ['of which from AMC portfolio disclosures', fcr(d3.sum(R.filter((r) => !r.aumGroww), (r) => r.aum || 0))]];
    el.replaceChildren();
    for (const [k, v] of t) { const d = document.createElement('div'); d.className = 'tile'; const s1 = document.createElement('span'); s1.textContent = k; const b = document.createElement('b'); b.textContent = v; d.append(s1, b); el.append(d); }
  });
  dash.draw('famlegend', (el) => { el.replaceChildren(); });
  // one bar per family, split into its funds (largest first), each fund labelled by its SIF house
  dash.draw('famchart', (el) => {
    const R = fams(); if (!R) { failNote(el, dash.data('families').status); return; }
    const G = CATS.map((c) => ({ c, rs: R.filter((r) => r.category === c.key).sort((a, b) => (b.aum || 0) - (a.aum || 0)) })).map((g) => ({ ...g, aum: d3.sum(g.rs, (r) => r.aum || 0) }));
    const RH = 30;
    const { svg, tip, W } = chartFrame(el, RH * G.length + 28);
    svg.attr('aria-label', 'AUM by family, split by fund');
    const meas = svg.append('g'); const lw = d3.max(G, (g) => meas.append('text').text(g.c.key).node().getComputedTextLength()) + 14; meas.remove();
    const m = { t: 4, r: 210, b: 22, l: lw };
    const x = d3.scaleLinear().domain([0, d3.max(G, (g) => g.aum) || 1]).nice().range([m.l, W - m.r]);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(0,${m.t + RH * G.length})`).call(d3.axisBottom(x).ticks(6).tickSize(-(RH * G.length)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${m.t + RH * G.length + 2})`).call(d3.axisBottom(x).ticks(6).tickFormat((d) => '₹' + d3.format(',')(d)));
    G.forEach((g, i) => {
      const yy = m.t + i * RH; let acc = 0;
      svg.append('text').attr('x', m.l - 8).attr('y', yy + 11).attr('dy', '0.32em').attr('text-anchor', 'end').text(g.c.key).style('fill', 'var(--color-fg)').style('font-weight', S.cat === g.c.key ? 700 : 500);
      g.rs.forEach((r, j) => {
        if (!(r.aum > 0)) return;
        const x0 = x(acc), x1 = x(acc + r.aum);
        svg.append('rect').attr('x', x0).attr('y', yy + 2).attr('height', RH - 9).attr('width', Math.max(1, x1 - x0 - 1)).style('fill', g.c.c).style('opacity', j % 2 ? 0.62 : 1)
          .on('pointerenter pointermove', (ev) => {
            tip.attr('hidden', null).html('');
            tip.append('div').text(r.strategy).style('font-weight', 600);
            const a1 = tip.append('div').attr('class', 'row'); a1.append('span').text('SIF house'); a1.append('span').text(r.family + ' (' + r.amc + ')');
            const a2 = tip.append('div').attr('class', 'row'); a2.append('span').text('AUM, 30 Sep'); a2.append('span').text(fcr(r.aum));
            const a3 = tip.append('div').attr('class', 'row'); a3.append('span').text('Share of family'); a3.append('span').text(f0(r.aum / g.aum * 100) + '%');
            const [px] = d3.pointer(ev, el); const tw = tip.node().offsetWidth; tip.style('left', Math.max(0, Math.min(px + 12, W - tw - 4)) + 'px').style('top', yy + RH + 'px');
          }).on('pointerleave', () => tip.attr('hidden', ''));
        if (x1 - x0 > 44) svg.append('text').attr('x', (x0 + x1) / 2).attr('y', yy + 11).attr('dy', '0.32em').attr('text-anchor', 'middle').text(r.family).style('fill', '#fff').style('font-size', '10.5px').style('pointer-events', 'none');
        acc += r.aum;
      });
      const pending = g.rs.filter((r) => !(r.aum > 0)).length;
      svg.append('text').attr('x', x(acc) + 6).attr('y', yy + 11).attr('dy', '0.32em')
        .text(g.rs.length ? '₹' + f0(g.aum) + ' cr · ' + g.rs.length + (g.rs.length > 1 ? ' funds' : ' fund') + (pending ? ', ' + pending + ' new' : '') : 'no fund launched yet').style('fill', 'var(--color-fg)');
    });
  });
  dash.draw('famcats', (el) => {
    const R = fams(); if (!R) { el.textContent = '—'; return; }
    el.replaceChildren();
    for (const c of CATS) {
      const rs = R.filter((r) => r.category === c.key);
      const card = document.createElement('div'); card.className = 'sif-cat'; card.style.setProperty('--c', c.c);
      const h = document.createElement('h3'); h.append(document.createTextNode(c.key)); const hs = document.createElement('span'); hs.textContent = rs.length ? rs.length + ' funds · ' + fcr(d3.sum(rs, (r) => r.aum || 0)) : 'none yet'; h.append(hs);
      const benches = d3.rollups(rs.filter((r) => r.benchmark), (v) => v.length, (r) => r.benchmark.toUpperCase().replace(/TOTAL RETURN INDEX \(TRI\)/, 'TRI').replace(/\(TRI\)/, 'TRI').replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' ').replace(/ TRI TRI/, ' TRI').trim())
        .sort((a, b) => b[1] - a[1]).map(([b, n]) => b.replace(/NIFTY/g, 'Nifty').replace(/HYBRID COMPOSITE DEBT/g, 'Hybrid Composite Debt').replace(/INDEX/g, 'Index') + (n > 1 ? ' (' + n + ')' : ''));
      const dl = document.createElement('dl');
      for (const [k, v] of [['What it is', c.what], ['SEBI rule', c.rule], ['Liquidity', c.liq], ['Benchmarks filed', benches.join('; ') || '–']]) {
        const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; dl.append(dt, dd);
      }
      card.append(h, dl); el.append(card);
    }
  });
  dash.draw('famlist', (el) => {
    const R = fams(); if (!R) { el.textContent = '—'; return; }
    el.replaceChildren();
    for (const c of CATS) {
      const rs = R.filter((r) => r.category === c.key).sort((a, b) => (b.aum || 0) - (a.aum || 0));
      if (!rs.length) continue;
      const det = document.createElement('details'); det.className = 'sif-fam'; if (S.cat === c.key) det.open = true;
      const sm = document.createElement('summary');
      const n = document.createElement('span'); const bb = document.createElement('b'); bb.textContent = c.key; bb.style.color = c.c; n.append(bb);
      const ch = document.createElement('span'); ch.className = 'chips';
      for (const r of rs) { const t = document.createElement('span'); t.style.background = c.c; t.textContent = r.family; ch.append(t); }
      const cnt = document.createElement('span'); cnt.className = 'n'; cnt.textContent = rs.length + (rs.length > 1 ? ' funds' : ' fund');
      const au = document.createElement('span'); au.className = 'n'; au.textContent = fcr(d3.sum(rs, (r) => r.aum || 0));
      sm.append(n, ch, cnt, au); det.append(sm);
      const box = document.createElement('div'); box.className = 'sif-strat';
      for (const r of rs) {
        const a = document.createElement('article'); a.style.setProperty('--c', c.c);
        const h = document.createElement('h4'); h.textContent = r.strategy + ' · ' + r.family + ' (' + r.amc + ')'; a.append(h);
        const facts = document.createElement('div'); facts.className = 'facts';
        const ter = Number.isFinite(r.ter) ? (r.ter > 3 ? f2(r.ter) + '% as filed (verify)' : f2(r.ter) + '%' + (r.ter_source === 'Groww' ? ' (Groww)' : '')) : '–';
        const fr = (funds() || []).find((x) => x.id === r.code);
        for (const [k, v] of [['Type', r.type ? r.type.toLowerCase() : 'n/a'], ['NFO opened', r.launch ? fmtDate(parseDate(r.launch)) : '–'], ['Live for', fr && Number.isFinite(fr.days_live) ? fr.days_live + ' days' : '–'], ['AUM 30 Sep', Number.isFinite(r.aum) ? fcr(r.aum) : 'not yet disclosed'],
          ['Benchmark', r.benchmark || 'not on AMFI'], ['Expense, direct', ter], ['Risk level (1-5)', Number.isFinite(r.risk) ? String(r.risk) : '–'], ['Exit load', r.exit_load || '–']]) {
          const s1 = document.createElement('span'); s1.append(document.createTextNode(k + ': ')); const b = document.createElement('b'); b.textContent = v; s1.append(b); facts.append(s1);
        }
        a.append(facts);
        if (r.objective) { const p2 = document.createElement('p'); p2.textContent = r.objective.replace(/There is no assurance.*$/i, '').trim(); a.append(p2); }
        if (r.allocation) { const p2 = document.createElement('p'); p2.className = 'muted'; p2.textContent = 'Stated allocation: ' + r.allocation.replace(/\s+/g, ' '); a.append(p2); }
        if (r.ssd) { const l = document.createElement('a'); l.href = r.ssd; l.target = '_blank'; l.rel = 'noopener'; l.textContent = 'AMFI summary document'; l.style.fontSize = '12px'; a.append(l); }
        box.append(a);
      }
      det.append(box); el.append(det);
    }
  });
  // ---------- Family summary: a separate view (#summary) with one row per SEBI family ----------
  const famStats = () => {
    const R = fams(), F = funds(); if (!R) return null;
    const live = new Map((F || []).filter((f) => f.kind === 'SIF').map((f) => [f.id, f.days_live]));
    const one = (rs) => {
      const a = rs.filter((r) => r.aum > 0).sort((x, y) => y.aum - x.aum), tot = d3.sum(a, (r) => r.aum), top = a.slice(0, 5);
      const dl = rs.map((r) => live.get(r.code)).filter(Number.isFinite);
      return { rs, n: rs.length, houses: new Set(rs.map((r) => r.family)).size, nAum: a.length, tot, avg: a.length ? tot / a.length : NaN,
        top, topAvg: top.length ? d3.mean(top, (r) => r.aum) : NaN, topShare: tot ? d3.sum(top, (r) => r.aum) / tot * 100 : NaN,
        med: dl.length ? d3.median(dl) : NaN, minD: d3.min(dl), maxD: d3.max(dl) };
    };
    return { all: one(R), fam: CATS.map((c) => ({ c, ...one(R.filter((r) => r.category === c.key)) })) };
  };
  dash.draw('famsumnote', (el) => {
    const R = fams(), F = funds(); if (!R) { el.textContent = '—'; return; }
    const last = F && d3.max(F.filter((f) => f.kind === 'SIF'), (f) => f.last_date);
    el.textContent = 'AUM read from Groww ' + readDate() + (last ? '; NAVs to ' + fmtDate(parseDate(last)) : '') + '. Families are SEBI\'s SIF investment strategy types; a fund house may run funds in several.';
  });
  dash.draw('famsumtiles', (el) => {
    const T = famStats(); if (!T) { el.textContent = '—'; return; }
    const a = T.all;
    const t = [['Families with a fund', T.fam.filter((g) => g.n).length + ' of ' + CATS.length], ['Fund houses', String(a.houses)], ['Funds', String(a.n)],
      ['Total AUM', fcr(a.tot)], ['Average AUM per fund', fcr(a.avg)], ['Median days live', Number.isFinite(a.med) ? f0(a.med) : '–']];
    el.replaceChildren();
    for (const [k, v] of t) { const d = document.createElement('div'); d.className = 'tile'; const s1 = document.createElement('span'); s1.textContent = k; const b = document.createElement('b'); b.textContent = v; d.append(s1, b); el.append(d); }
  });
  dash.draw('famsum', (el) => {
    const T = famStats(); if (!T) { failNote(el, dash.data('families').status); return; }
    const H = ['Family and SEBI rule', 'Fund houses', 'Funds', 'Total AUM', 'Share of all SIF AUM', 'Average AUM per fund', 'Average AUM, top 5', 'Top 5 share of family', 'Median days live (newest – oldest)', 'Top 5 funds by AUM'];
    const tbl = document.createElement('table'), th = tbl.createTHead().insertRow(), tb = tbl.createTBody();
    H.forEach((h, i) => { const c = document.createElement('th'); c.textContent = h; if (i === 0 || i === H.length - 1) c.className = 'l'; th.append(c); });
    const pct = (v) => (Number.isFinite(v) ? (v > 0 && v < 1 ? f1(v) : f0(v)) + '%' : '–');
    const row = (g, isTot) => {
      const tr = tb.insertRow(); if (isTot) tr.className = 'tot';
      const c0 = tr.insertCell(); c0.className = 'fam';
      const b = document.createElement('b');
      if (!isTot) { const sw = document.createElement('i'); sw.className = 'sw'; sw.style.background = g.c.c; b.append(sw); }
      b.append(document.createTextNode(isTot ? 'All SIF families' : g.c.key)); c0.append(b);
      if (!isTot) { const r = document.createElement('span'); r.className = 'rule'; r.textContent = g.c.rule + ' ' + g.c.liq; c0.append(r); }
      const vals = g.n ? [String(g.houses), String(g.n), fcr(g.tot), pct(g.tot / T.all.tot * 100), fcr(g.avg), fcr(g.topAvg), pct(g.topShare),
        Number.isFinite(g.med) ? f0(g.med) + (g.n > 1 ? ' (' + f0(g.minD) + ' – ' + f0(g.maxD) + ')' : '') : '–'] : ['0', '0', '–', '–', '–', '–', '–', '–'];
      for (const v of vals) { const c = tr.insertCell(); c.className = 'n'; c.textContent = v; }
      const ct = tr.insertCell(); ct.className = 'top';
      if (!g.n) ct.textContent = 'No fund launched yet';
      else g.top.forEach((r, i) => { const d = document.createElement('div'); d.textContent = (i + 1) + '. ' + r.family + ' (' + (AMC_SHORT[r.amc] || r.amc) + ')' + (isTot && CAT_SHORT[r.category] ? ' ' + CAT_SHORT[r.category] : '') + ' · ' + fcr(r.aum); ct.append(d); });
      if (!isTot && g.n > g.nAum) { const d = document.createElement('div'); d.className = 'note'; d.textContent = (g.n - g.nAum) + ' newer fund' + (g.n - g.nAum > 1 ? 's' : '') + ' with no AUM yet'; ct.append(d); }
    };
    for (const g of T.fam) row(g, false);
    row(T.all, true);
    el.replaceChildren(tbl);
  });
  // ---------- Monthly portfolios (view #monthly): AMC month-end disclosures from the research workbook ----------
  const MS = { fund: null, scale: 'log', metric: 'fi', layout: 'panels', basis: 'nav', cat: 'Hybrid long-short' };
  const M_CATS = ['Hybrid long-short', 'Equity long-short', 'Ex-top 100 long-short', 'Active asset allocator', 'Sector rotation'];
  const mrows = () => {
    const d = rows('monthly'); if (!d) return null; if (cache.has(d)) return cache.get(d);
    const o = d.map((r) => { const q = { ...r }; for (const k of Object.keys(r)) if (!['fund', 'code', 'category', 'month', 'asof', 'opt_note', 'split_source'].includes(k)) q[k] = num(r[k]); q.date = parseDate(String(r.asof).slice(0, 10)) || parseDate(r.month + '-01'); q.fi_debt = q.tbills + q.mm_other + q.corp_debt + q.gsec + q.treps_cash; q.fi = q.fi_debt + (q.deriv_ok === 1 ? (q.s_arb || 0) : 0); q.sov = q.tbills + q.gsec; q.calls = q.s_calls + q.s_both + q.s_untyped;
      // no futures or options captured for that month: the stock cannot be called unhedged
      q.s_nocap = q.deriv_ok === 0 ? q.s_plain : 0; if (q.deriv_ok === 0) q.s_plain = 0;
      q.fno = (q.fno_large || 0) + (q.fno_mid || 0) + (q.fno_small || 0) + (q.fno_unclassified || 0);
      q.nonfno = (q.nonfno_large || 0) + (q.nonfno_mid || 0) + (q.nonfno_small || 0) + (q.nonfno_unclassified || 0);
      // F&O stock with no derivatives captured that month: cannot say strategy vs plain
      q.fno_nocap = q.deriv_ok === 0 ? q.fno : 0; if (q.deriv_ok === 0) { q.fno_strategy = 0; q.fno_plain = 0; }
      return q; });
    cache.set(d, o); return o;
  };
  // one series per AMFI strategy code within the chosen family (a house with several families has one book per family a month)
  const mcat = (r) => r.category || 'Hybrid long-short';
  const mfunds = () => { const R = mrows(); return R ? d3.groups(R.filter((r) => mcat(r) === MS.cat), (r) => r.code || r.fund).map(([f, a]) => { a.sort((x, y) => x.date - y.date); return { f, brand: a[0].fund, a, last: a[a.length - 1] }; }).sort((x, y) => y.last.aum_cr - x.last.aum_cr) : []; };
  const mhouse = (f) => { const R = fams(); const r = R && R.find((x) => String(x.code).toUpperCase() === String(f).toUpperCase()); return r ? (AMC_SHORT[r.amc] || r.amc) : ''; };
  const mname = (f) => { const g = mfunds().find((x) => x.f === f); const b = g ? g.brand : f; return b + (mhouse(f) ? ' (' + mhouse(f) + ')' : ''); };
  const mfcol = (f) => col(Math.max(0, mfunds().findIndex((x) => x.f === f)));
  const mfdash = (f) => [null, '7 4', '2 3'][Math.floor(Math.max(0, mfunds().findIndex((x) => x.f === f)) / C.length) % 3];
  // one hue per category (dataviz palette; stack orders checked for colour-blind and normal-vision separation)
  const MCOL = { cash: '#6b7280', tb: '#257de0|45', mm: '#257de0|135', gsec: '#257de0|45', corp: '#257de0', large: '#257de0', mid: '#f47230', small: '#6a4ce2', uncl: '#9ca3af', arb: '#008a17', calls: '#f47230', both: '#6a4ce2', untyped: '#ee7fac', plain: '#ec4647', ipo: '#f2a600', reit: '#8c5a3c|45', units: '#8c5a3c', nocap: '#9ca3af|45', fnostrat: '#008a17', fnoplain: '#ec4647', nonfno: '#6a4ce2', rest: '#e5e7eb' };
  function legendInto(el, items) {
    const d = document.createElement('div'); d.className = 'sif-legend';
    for (const [c0, l, hatch] of items) { const c = hatch && !striped(c0) ? baseCol(c0) + '|45' : c0; const sp = document.createElement('span'); const i = document.createElement('i'); i.style.background = cssFill(c); if (striped(c)) i.style.boxShadow = `inset 0 0 0 1px ${baseCol(c)}`; sp.append(i, document.createTextNode(l)); d.append(sp); }
    el.append(d);
  }
  function drawStack(el, A, series, opt = {}) {
    const H = opt.h || 290; const { svg, tip, W } = chartFrame(el, H);
    const m = { t: 20, r: 8, b: 30, l: 36 };
    const rawTot = A.map((r) => d3.sum(series, (q) => Math.max(0, q.f(r) || 0)));
    const norm = !!opt.norm, scaleOf = (i) => (norm && rawTot[i] > 0 ? 100 / rawTot[i] : 1);
    const tot = norm ? rawTot.map((t) => (t > 0 ? 100 : 0)) : rawTot;
    const x = d3.scaleBand().domain(A.map((r) => r.month)).range([m.l, W - m.r]).padding(0.2);
    const y = d3.scaleLinear().domain([0, norm ? 108 : (opt.ymax || Math.ceil((d3.max(tot) || 10) / 10) * 10 + (opt.total ? 6 : 0))]).range([H - m.b, m.t]);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(W - m.l - m.r)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickFormat((mo) => fmtMon(parseDate(mo + '-01'))).tickSizeOuter(0));
    const spec = (q) => (q.hatch && !striped(q.c) ? baseCol(q.c) + '|45' : q.c);
    A.forEach((r, ri) => {
      let acc = 0; const k = scaleOf(ri);
      for (const q of series) {
        const v = Math.max(0, q.f(r) || 0) * k; if (v <= 0) continue;
        svg.append('rect').attr('x', x(r.month)).attr('width', x.bandwidth()).attr('y', y(acc + v)).attr('height', Math.max(0, y(acc) - y(acc + v))).style('fill', svgFill(svg, spec(q))).style('stroke', striped(spec(q)) ? baseCol(spec(q)) : '#fff').style('stroke-width', striped(spec(q)) ? 0.8 : 0.5);
        if (v >= 3.5 && x.bandwidth() > 22 && y(acc) - y(acc + v) > 11) svg.append('text').attr('x', x(r.month) + x.bandwidth() / 2).attr('y', y(acc + v / 2)).attr('dy', '0.35em').attr('text-anchor', 'middle').text(f0(v)).style('fill', q.dark || striped(spec(q)) ? '#111' : '#fff').style('font-size', '9.5px').style('paint-order', 'stroke').style('stroke', striped(spec(q)) ? '#fff' : 'none').style('stroke-width', striped(spec(q)) ? 2.5 : 0).style('pointer-events', 'none');
        acc += v;
      }
      if (opt.total) svg.append('text').attr('x', x(r.month) + x.bandwidth() / 2).attr('y', y(acc) - 4).attr('text-anchor', 'middle').text(norm ? '= ' + f0(rawTot[ri]) + '% of NAV' : f0(acc) + '%').style('font-weight', 700).style('font-size', '10px').style('fill', 'var(--color-fg)');
      svg.append('rect').attr('x', x(r.month) - 2).attr('width', x.bandwidth() + 4).attr('y', m.t).attr('height', H - m.t - m.b).style('fill', 'transparent')
        .on('pointerenter pointermove', (ev) => {
          tip.attr('hidden', null).html('');
          tip.append('div').text(fmtMon(r.date) + ' · AUM ₹' + f0(r.aum_cr) + ' cr').style('font-weight', 600);
          tip.append('div').text(norm ? 'Share of this sleeve (and of total NAV)' : '% of total NAV').style('color', 'var(--color-fg-muted)').style('font-size', '11px');
          for (const q of series) { const v = q.f(r) || 0; if (Math.abs(v) < 0.05) continue; const a1 = tip.append('div').attr('class', 'row'); a1.append('span').text(q.l); a1.append('span').text(norm ? f1(v * scaleOf(ri)) + '% (' + f1(v) + '% of NAV)' : f1(v) + '% of NAV'); }
          if (opt.total) { const a2 = tip.append('div').attr('class', 'row'); a2.append('span').text('Sleeve total').style('font-weight', 600); a2.append('span').text(f1(rawTot[ri]) + '% of NAV').style('font-weight', 600); }
          const [px] = d3.pointer(ev, el); const tw = tip.node().offsetWidth; tip.style('left', Math.max(0, Math.min(px + 12, W - tw - 4)) + 'px').style('top', '10px');
        }).on('pointerleave', () => tip.attr('hidden', ''));
    });
    legendInto(el, series.map((q) => [q.c, q.l, q.hatch]));
  }
  // lines over time, labelled at the right end (labels pushed apart so they stay readable)
  function drawLines(el, items, opt = {}) {
    const H = opt.h || 320; const { svg, tip, W } = chartFrame(el, H);
    const wide = W > 520; const m = { t: 12, r: wide ? 172 : 10, b: 28, l: 46 };
    const all = items.flatMap((it) => it.pts); if (!all.length) { failNote(el, 'ok'); return; }
    const monthly = all.every((p) => p.m);
    const MK = monthly ? [...new Set(all.map((p) => p.m))].sort() : null;
    const xs = monthly ? d3.scalePoint().domain(MK).range([m.l, W - m.r]).padding(0.3) : d3.scaleTime().domain(d3.extent(all, (p) => p.date)).range([m.l, W - m.r]);
    const x = (d) => (monthly ? xs(d.m) : xs(d));
    const vals = all.map((p) => p.v).filter((v) => Number.isFinite(v) && (!opt.log || v > 0));
    const y = (opt.log ? d3.scaleLog().domain([d3.min(vals) * 0.8, d3.max(vals) * 1.15]) : d3.scaleLinear().domain([Math.min(0, d3.min(vals)), d3.max(vals) * 1.08]).nice()).range([H - m.b, m.t]);
    const ax = d3.axisLeft(y).ticks(opt.log ? 5 : 6, opt.log ? d3.format(',.0f') : undefined);
    svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(W - m.l - m.r)).tickFormat(''));
    svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(ax);
    if (monthly) { const step = W < 520 ? 3 : 1; svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(xs).tickValues(MK.filter((k, i) => i % step === 0 || i === MK.length - 1)).tickFormat((k) => fmtMon(parseDate(k + '-01'))).tickSizeOuter(0)); }
    else svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(xs).ticks(W < 520 ? 4 : 8).tickFormat(fmtMon));
    // smooth monotone curves (no overshoot between month-ends); hovering a line or its label highlights that series
    const ln = d3.line().curve(d3.curveMonotoneX).defined((p) => Number.isFinite(p.v) && (!opt.log || p.v > 0)).x((p) => (monthly ? xs(p.m) : xs(p.date))).y((p) => y(p.v));
    const focus = (i) => svg.selectAll('[data-s]').style('opacity', function () { return i === null || +this.getAttribute('data-s') === i ? 1 : 0.12; });
    items.forEach((it, si) => { svg.append('path').attr('data-s', si).attr('d', ln(it.pts)).style('fill', 'none').style('stroke', it.c).style('stroke-width', it.w || 2.2).style('stroke-dasharray', it.dash || null).style('stroke-linecap', 'round')
        .on('pointerenter', () => focus(si)).on('pointerleave', () => focus(null));
      for (const p of it.pts) if (Number.isFinite(p.v) && (!opt.log || p.v > 0)) svg.append('circle').attr('data-s', si).attr('cx', monthly ? xs(p.m) : xs(p.date)).attr('cy', y(p.v)).attr('r', 2.8).style('fill', it.c)
        .on('pointerenter pointermove', (ev) => { tip.attr('hidden', null).html(''); tip.append('div').text(it.name).style('font-weight', 600); const a1 = tip.append('div').attr('class', 'row'); a1.append('span').text(p.m ? fmtMon(parseDate(p.m + '-01')) : fmtMon(p.date)); a1.append('span').text((opt.fmt || f1)(p.v)); const [px, py] = d3.pointer(ev, el); const tw = tip.node().offsetWidth; tip.style('left', Math.max(0, Math.min(px + 12, W - tw - 4)) + 'px').style('top', (py + 12) + 'px'); })
        .on('pointerleave', () => { tip.attr('hidden', ''); focus(null); }).on('pointerenter.f', () => focus(si)); });
    if (monthly) {
      // one combined hover: guide at the nearest month-end, every series listed highest first, the line nearest the cursor highlighted
      const guide = svg.append('line').attr('y1', m.t).attr('y2', H - m.b).style('stroke', '#94a3b8').style('stroke-dasharray', '3 3').style('display', 'none').style('pointer-events', 'none');
      svg.append('rect').attr('x', m.l).attr('y', m.t).attr('width', Math.max(0, W - m.l - m.r)).attr('height', H - m.t - m.b).style('fill', 'transparent')
        .on('pointermove', (ev) => {
          const [px, py] = d3.pointer(ev, svg.node());
          const mk = MK.reduce((a, b) => (Math.abs(xs(b) - px) < Math.abs(xs(a) - px) ? b : a));
          const rowsAt = items.map((it, si) => { const q = it.pts.find((z) => z.m === mk); return q && Number.isFinite(q.v) ? { it, si, v: q.v } : null; }).filter(Boolean).sort((a, b) => b.v - a.v);
          guide.attr('x1', xs(mk)).attr('x2', xs(mk)).style('display', null);
          const near = rowsAt.length ? rowsAt.reduce((a, b) => (Math.abs(y(b.v) - py) < Math.abs(y(a.v) - py) ? b : a)) : null;
          focus(near ? near.si : null);
          tip.attr('hidden', null).html('');
          tip.append('div').text(fmtMon(parseDate(mk + '-01')) + (rowsAt.length > 1 ? ' · highest first' : '')).style('font-weight', 600);
          for (const r of rowsAt) {
            const d = tip.append('div').attr('class', 'row'); const nm = d.append('span');
            nm.append('i').style('display', 'inline-block').style('width', '9px').style('height', '9px').style('border-radius', '2px').style('margin-right', '6px').style('background', r.it.c);
            nm.append('span').text(r.it.name); d.append('span').text((opt.fmt || f1)(r.v));
            if (near && r.si === near.si) d.style('font-weight', 700);
          }
          if (!rowsAt.length) tip.append('div').text('No data this month').style('color', 'var(--color-fg-muted)');
          const [ex, ey] = d3.pointer(ev, el); const tw = tip.node().offsetWidth, th = tip.node().offsetHeight;
          const left = ex + 16 + tw > el.clientWidth ? ex - tw - 16 : ex + 16;
          tip.style('left', Math.max(0, left) + 'px').style('top', Math.max(0, Math.min(ey - th / 2, H - th)) + 'px');
        })
        .on('pointerleave', () => { tip.attr('hidden', ''); guide.style('display', 'none'); focus(null); });
    }
    if (wide) {
      const ends = items.map((it) => { const p = [...it.pts].reverse().find((q) => Number.isFinite(q.v) && (!opt.log || q.v > 0)); return p ? { it, y: y(p.v) } : null; }).filter(Boolean).sort((a, b) => a.y - b.y);
      for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
      for (const e of ends) svg.append('text').attr('data-s', items.indexOf(e.it)).attr('x', W - m.r + 6).attr('y', e.y).attr('dy', '0.32em').text(e.it.name).style('fill', e.it.c).style('font-size', '11px').style('font-weight', 600).style('cursor', 'default')
        .on('pointerenter', () => focus(items.indexOf(e.it))).on('pointerleave', () => focus(null));
    }
  }
  dash.draw('mNote', (el) => {
    const R = mrows(); if (!R) { el.textContent = '—'; return; }
    const gaps = [...new Set(R.filter((r) => r.deriv_ok === 0).map((r) => r.fund))];
    const ms = R.map((r) => r.month).sort(), mf = (m) => fmtMon(parseDate(m + '-01'));
    const byCat = M_CATS.map((c) => [c, new Set(R.filter((r) => mcat(r) === c).map((r) => r.code || r.fund)).size]).filter((x) => x[1]);
    el.textContent = 'Month-end portfolios ' + mf(ms[0]) + ' – ' + mf(ms[ms.length - 1]) + ' for ' + new Set(R.map((r) => r.code || r.fund)).size + ' strategies (' + byCat.map((x) => x[1] + ' ' + x[0].toLowerCase()).join(', ') + '), one book per strategy per month-end, taken from the AMCs\' own monthly disclosures. Every percentage is of the fund\'s total NAV (the whole fund: shares, bonds and cash together) unless a chart says "within sleeve". ' + (gaps.length ? 'No futures or options rows were captured for ' + gaps.join(', ') + ', so their net equity, arbitrage and option figures are not shown (their cash, debt and cap figures are fine).' : '');
  });
  dash.draw('mCat', (el) => {
    const R = mrows(); if (!R) return; el.replaceChildren();
    for (const c of M_CATS) { const n = new Set(R.filter((r) => mcat(r) === c).map((r) => r.code || r.fund)).size; if (!n) continue;
      const b = document.createElement('button'); b.type = 'button'; b.dataset.mcat = c; b.textContent = c + ' (' + n + ')'; b.className = c === MS.cat ? 'on' : ''; b.setAttribute('aria-pressed', c === MS.cat ? 'true' : 'false'); el.append(b); }
    const h = root && root.querySelector('#m-aum-h'); if (h) h.textContent = 'AUM at each month-end, all ' + MS.cat.toLowerCase() + ' strategies (one line per strategy)';
  });
  dash.draw('mAum', (el) => {
    const F = mfunds(); if (!F.length) { failNote(el, dash.data('monthly').status); return; }
    drawLines(el, F.map((g) => ({ name: mname(g.f), c: mfcol(g.f), dash: mfdash(g.f), pts: g.a.map((r) => ({ date: r.date, m: r.month, v: r.aum_cr })) })), { log: MS.scale === 'log', fmt: (v) => '₹' + f0(v) + ' cr', h: 360 });
  });
  const MLABEL = { nonfno: 'Non-F&O stock', fnoplain: 'F&O stock held plain long', fnostrat: 'F&O stock in a strategy', fi: 'Fixed income incl. arbitrage', fid: 'Debt and cash only', tb: 'T-bills and G-secs', eq: 'Net equity', calls: 'Stocks with options written', arb: 'Arbitrage book', nlg: 'Net large cap (top 100)', nmid: 'Net mid cap (101–250)', nsm: 'Net small cap (251+)' };
  function drawPanels(el, F, key, needDeriv) {
    el.replaceChildren();
    const W0 = el.clientWidth || 900, cols = W0 > 1000 ? 4 : W0 > 700 ? 3 : W0 > 460 ? 2 : 1;
    const grid = document.createElement('div'); grid.style.cssText = `display:grid;grid-template-columns:repeat(${cols},minmax(0,1fr));gap:14px 18px`;
    el.append(grid);
    const MK = [...new Set(F.flatMap((g) => g.a.map((r) => r.month)))].sort();
    const vals = F.flatMap((g) => g.a.filter((r) => !needDeriv || r.deriv_ok === 1).map((r) => r[key])).filter(Number.isFinite);
    const lo = Math.min(0, d3.min(vals) || 0), hi = Math.max(10, Math.ceil((d3.max(vals) || 10) / 10) * 10);
    for (const g of F) {
      const A = g.a.filter((r) => !needDeriv || r.deriv_ok === 1);
      const cell = document.createElement('div'); cell.style.minWidth = '0';
      const h = document.createElement('div'); h.style.cssText = 'font-size:12.5px;font-weight:600;margin-bottom:2px';
      const last = A.length ? A[A.length - 1] : null;
      h.textContent = mname(g.f) + (last ? ' · latest ' + f0(last[key]) + '% of NAV (' + fmtMon(last.date) + ')' : ' · not available');
      cell.append(h); grid.append(cell);
      const box = document.createElement('div'); cell.append(box);
      const W = Math.max(200, (W0 - 18 * (cols - 1)) / cols), H = 170, m = { t: 8, r: 22, b: 22, l: 30 };
      const svg = d3.select(box).append('svg').attr('width', '100%').attr('viewBox', `0 0 ${W} ${H}`).attr('role', 'img').attr('aria-label', g.f + ' ' + MLABEL[MS.metric]);
      if (!A.length) { svg.append('text').attr('x', W / 2).attr('y', H / 2).attr('text-anchor', 'middle').text('No futures or options captured').style('fill', 'var(--color-fg-muted)').style('font-size', '11px'); continue; }
      const x = d3.scalePoint().domain(MK).range([m.l, W - m.r]).padding(0.3), y = d3.scaleLinear().domain([lo, hi]).range([H - m.b, m.t]);
      svg.append('g').attr('class', 'grid').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(-(W - m.l - m.r)).tickFormat(''));
      svg.append('g').attr('class', 'axis').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4));
      svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickValues(MK.filter((k) => /-(01|04|07|10)$/.test(k))).tickFormat((k) => fmtMon(parseDate(k + '-01'))).tickSizeOuter(0));
      svg.append('path').attr('d', d3.line().curve(d3.curveMonotoneX).x((r) => x(r.month)).y((r) => y(r[key]))(A)).style('fill', 'none').style('stroke', '#2563eb').style('stroke-width', 2);
      for (const r of A) svg.append('circle').attr('cx', x(r.month)).attr('cy', y(r[key])).attr('r', 3).style('fill', '#2563eb').append('title').text(fmtMon(r.date) + ': ' + f1(r[key]) + '% · AUM ₹' + f0(r.aum_cr) + ' cr');
    }
  }
  dash.draw('mPeers', (el) => {
    const F = mfunds(); if (!F.length) { failNote(el, dash.data('monthly').status); return; }
    const M = { nonfno: ['nonfno', false], fnoplain: ['fno_plain', true], fnostrat: ['fno_strategy', true], fi: ['fi', false], fid: ['fi_debt', false], tb: ['sov', false], eq: ['net_equity', true], calls: ['calls', true], arb: ['s_arb', true], nlg: ['net_large', true], nmid: ['net_mid', true], nsm: ['net_small', true] }[MS.metric];
    if (MS.layout !== 'together') { drawPanels(el, F, M[0], M[1]); return; }
    drawLines(el, F.map((g) => ({ name: mname(g.f), c: mfcol(g.f), dash: mfdash(g.f), pts: g.a.filter((r) => !M[1] || r.deriv_ok === 1).map((r) => ({ date: r.date, m: r.month, v: r[M[0]] })) })).filter((it) => it.pts.length), { fmt: (v) => f1(v) + '% of total NAV', h: 340 });
  });
  const curFund = () => { const F = mfunds(); if (!F.length) return null; return F.find((g) => g.f === MS.fund) || F[0]; };
  dash.draw('mFundSel', (el) => {
    const F = mfunds(); if (!F.length) return;
    const cur = curFund().f; el.replaceChildren();
    for (const g of F) { const o = document.createElement('option'); o.value = g.f; o.textContent = mname(g.f) + ' · ₹' + f0(g.last.aum_cr) + ' cr'; if (g.f === cur) o.selected = true; el.append(o); }
    el.onchange = () => { MS.fund = el.value; for (const n of ['mFundNote', 'mCash', 'mCap', 'mFno', 'mNet', 'mStrat']) dash.draw(n); };
  });
  dash.draw('mFundNote', (el) => {
    const g = curFund(); if (!g) { el.textContent = '—'; return; }
    const l = g.last, A = g.a;
    el.textContent = mname(g.f) + ': ' + A.length + ' month-ends, ' + fmtMon(A[0].date) + ' – ' + fmtMon(l.date) + '; AUM ₹' + f0(A[0].aum_cr) + ' cr → ₹' + f0(l.aum_cr) + ' cr. ' +
      (l.deriv_ok === 0 ? 'No futures or options captured for this fund: arbitrage, net equity and option shares are understated, treat the strategy chart as incomplete. ' : '') +
      (A.some((r) => /not disclosed/.test(r.opt_note)) ? 'Call-versus-put type was not disclosed in some months (shown as "options written, type not disclosed"). ' : '') +
      'Strategy split by month: ' + A.map((r) => fmtMon(r.date) + ' ' + (r.split_source === 'AMC file' ? 'AMC file' : r.split_source === 'research workbook' ? 'workbook' : 'Groww copy') + (r.deriv_ok === 0 ? ' (no derivatives captured)' : '')).join(', ') + '.';
  });
  dash.draw('mCash', (el) => {
    const g = curFund(); if (!g) { failNote(el, dash.data('monthly').status); return; }
    drawStack(el, g.a, [{ l: 'Corporate bonds and other debt', c: MCOL.corp, f: (r) => r.corp_debt }, { l: 'Cash, TREPS, receivables', c: MCOL.cash, f: (r) => r.treps_cash },
      { l: 'T-bills and G-secs (sovereign)', c: MCOL.tb, f: (r) => r.tbills + r.gsec }, { l: 'Arbitrage (stock + short future of the same stock)', c: MCOL.arb, f: (r) => (r.deriv_ok === 1 ? r.s_arb || 0 : 0) },
      { l: 'Other money market (CP, CD)', c: MCOL.mm, f: (r) => r.mm_other }], { total: true, norm: MS.basis === 'sleeve' });
  });
  dash.draw('mCap', (el) => {
    const g = curFund(); if (!g) { failNote(el, dash.data('monthly').status); return; }
    const band = (b, lab, c) => [{ l: lab + ', F&O stock', c, f: (r) => r['fno_' + b] }, { l: lab + ', non-F&O stock (hatched)', c, hatch: true, f: (r) => r['nonfno_' + b] }];
    drawStack(el, g.a, [...band('large', 'Large cap (top 100)', MCOL.large), ...band('mid', 'Mid cap (101–250)', MCOL.mid), ...band('small', 'Small cap (251+)', MCOL.small),
      ...band('unclassified', 'Unclassified (listed after Jun 2026)', MCOL.uncl)], { total: true, norm: MS.basis === 'sleeve' });
  });
  dash.draw('mFno', (el) => {
    const g = curFund(); if (!g) { failNote(el, dash.data('monthly').status); return; }
    drawStack(el, g.a, [{ l: 'F&O stock in a strategy (own future sold, or options written / bought on it)', c: MCOL.fnostrat, f: (r) => r.fno_strategy },
      { l: 'F&O stock held plain long (no own future, call or put)', c: MCOL.fnoplain, f: (r) => r.fno_plain },
      { l: 'F&O stock, hedging not captured (no derivative lines in the source that month)', c: MCOL.nocap, dark: true, f: (r) => r.fno_nocap },
      { l: 'Non-F&O stock (no stock futures or options exist: unhedgeable stock by stock)', c: MCOL.nonfno, f: (r) => r.nonfno }], { total: true, norm: MS.basis === 'sleeve' });
  });
  dash.draw('mNet', (el) => {
    const g = curFund(); if (!g) { failNote(el, dash.data('monthly').status); return; }
    const A = g.a.filter((r) => r.deriv_ok === 1);
    if (!A.length) { el.replaceChildren(); const p = document.createElement('p'); p.className = 'note'; p.textContent = 'Not shown: futures were not captured for this fund, so net exposure cannot be computed.'; el.append(p); return; }
    drawLines(el, [{ name: 'Net large cap (top 100)', c: MCOL.large, pts: A.map((r) => ({ date: r.date, m: r.month, v: r.net_large })) }, { name: 'Net mid cap (101–250)', c: MCOL.mid, pts: A.map((r) => ({ date: r.date, m: r.month, v: r.net_mid })) },
      { name: 'Net small cap (251+)', c: MCOL.small, pts: A.map((r) => ({ date: r.date, m: r.month, v: r.net_small })) }, ...(A.some((r) => Math.abs(r.net_unclassified) > 0.05) ? [{ name: 'Net unclassified', c: MCOL.uncl, pts: A.map((r) => ({ date: r.date, m: r.month, v: r.net_unclassified })) }] : []),
      { name: 'Total net equity', c: '#111827', dash: '5 4', pts: A.map((r) => ({ date: r.date, m: r.month, v: r.net_equity })) }, { name: 'Arbitrage book', c: MCOL.arb, w: 1.4, pts: A.map((r) => ({ date: r.date, m: r.month, v: r.s_arb })) }], { fmt: (v) => f1(v) + '% of total NAV', h: 300 });
  });
  dash.draw('mStrat', (el) => {
    const g = curFund(); if (!g) { failNote(el, dash.data('monthly').status); return; }
    const S1 = [{ l: 'Covered call (calls written on held stock)', c: MCOL.calls, f: (r) => r.s_calls },
      { l: 'Calls and puts written / collar / protective put', c: MCOL.both, f: (r) => r.s_both }, { l: 'Options written, type not disclosed', c: MCOL.untyped, dark: true, f: (r) => r.s_untyped },
      { l: 'IPO / new listing', c: MCOL.ipo, dark: true, f: (r) => r.s_ipo }, { l: 'Plain stock, no hedge', c: MCOL.plain, f: (r) => r.s_plain },
      { l: 'Stock, hedging not captured (no futures or options lines in the source for that month)', c: MCOL.nocap, dark: true, f: (r) => r.s_nocap },
      { l: 'Corporate bonds and other debt', c: MCOL.corp, f: (r) => r.corp_debt }, { l: 'Arbitrage (stock + short future; fixed income)', c: MCOL.arb, f: (r) => r.s_arb },
      { l: 'T-bills and G-secs', c: MCOL.tb, f: (r) => r.tbills + r.gsec }, { l: 'Cash and TREPS', c: MCOL.cash, f: (r) => r.treps_cash }, { l: 'Other money market', c: MCOL.mm, f: (r) => r.mm_other },
      { l: 'Units of other funds', c: MCOL.units, f: (r) => r.units || 0 }, { l: 'REITs / InvITs', c: MCOL.reit, f: (r) => r.reit }];
    drawStack(el, g.a, S1, { h: 380, ymax: 100 });
  });
  // ---------- Ledgers (view #ledgers): IPOs, SIF IPO calls, merger arbitrage, workbook IPO ledger ----------
  const LS = { tab: 'ipo', q: '', sort: null };
  const pctf = (v, frac) => (Number.isFinite(v) ? (frac ? v * 100 : v) : NaN);
  const LCONF = { 'confirmed pair': '#16a34a', probable: '#ca8a04' };
  function lCols() {
    const n = (k, l, f, o = {}) => ({ k, l, f, ...o });
    const p1 = (v) => (Number.isFinite(v) ? sg1(v) + '%' : '–'), c0 = (v) => (Number.isFinite(v) ? '₹' + f0(v) : '–'), x1 = (v) => (Number.isFinite(v) ? f1(v) + '×' : '–');
    if (LS.tab === 'ipo') return [n('listing_date', 'Listed', (v) => v || 'pending'), n('company', 'Company', null, { w: 1 }), n('type', 'Type'), n('issue_size_cr', 'Issue ₹ cr', c0, { num: 1 }),
      n('qib_sub_x', 'QIB sub.', x1, { num: 1 }), n('listing_gain_pct', 'Listing gain', p1, { num: 1 }), n('ret_d30_pct', 'Day 30', p1, { num: 1 }), n('ret_d90_pct', 'Day 90', p1, { num: 1 }),
      n('n_sif_participants', 'SIFs in', f0, { num: 1 }), n('n_live_sif_strategies', 'SIFs live', f0, { num: 1 }), n('sif_strategies_in_anchor_with_rs_cr', 'SIF anchor tickets', (v) => (v || '–').replace(/ \(SIF-\d+\)/g, ''), { w: 1 }),
      n('sif_nonanchor_evidence', 'Non-anchor evidence', (v) => v || '', { w: 1 })];
    if (LS.tab === 'sif') return [n('brand', 'Platform'), n('scheme', 'Strategy', null, { w: 1 }), n('category', 'Family'), n('first_nav_date', 'First NAV'), n('ipos_in_window_since_first_nav', 'IPOs since launch', f0, { num: 1 }),
      n('ipos_taken_anchor', 'Taken as anchor', f0, { num: 1 }), n('ipos_taken_nonanchor_evidence', 'Non-anchor', f0, { num: 1 }), n('take_rate_pct', 'Take rate', (v) => (Number.isFinite(v) ? f0(v) + '%' : '–'), { num: 1 }),
      n('anchor_total_cr', 'Anchor ₹ cr', (v) => (Number.isFinite(v) ? '₹' + f1(v) : '–'), { num: 1 }), n('avg_listing_gain_taken_pct', 'Avg listing gain, taken', p1, { num: 1 }), n('avg_listing_gain_all_opportunity_pct', 'Avg listing gain, all IPOs', p1, { num: 1 }),
      n('hit_rate_d30_pct', 'Day-30 hit rate', (v) => (Number.isFinite(v) ? f0(v) + '%' : '–'), { num: 1 }), n('skipped_big_winner_names', 'Big winners skipped', (v) => v || '–', { w: 1 })];
    if (LS.tab === 'merger') return [n('category', 'Type'), n('target', 'Target', null, { w: 1 }), n('acquirer', 'Acquirer / offerer', null, { w: 1 }), n('terms', 'Terms', null, { w: 1 }), n('announcement_date', 'Announced'),
      n('status', 'Status', (v) => (v || '').replace(/\s*\(.*$/, '')), n('spread_entry', 'Spread at entry', (v) => (Number.isFinite(v) ? f1(v * 100) + '%' : '–'), { num: 1 }),
      n('ann_spread_to_completion', 'Annualised to completion', (v) => (Number.isFinite(v) ? f1(v * 100) + '%' : '–'), { num: 1 }), n('realised_hedged_ret', 'Realised hedged', (v) => (Number.isFinite(v) ? sg1(v * 100) + '%' : '–'), { num: 1 }),
      n('both_legs_listed_and_futures_hedgeable', 'Hedgeable'), n('_sifs', 'SIFs seen (confidence)', null, { w: 1, html: 1 })];
    return [n('fund', 'Fund'), n('ipo', 'IPO', null, { w: 1 }), n('route', 'Route (as claimed)', null, { w: 1 }), n('listed', 'Listed'), n('amount_cr', 'Amount ₹ cr', (v) => (Number.isFinite(v) ? f1(v) : '–'), { num: 1 }),
      n('listing_gain_pct', 'Listing gain', p1, { num: 1 }), n('evidence', 'Evidence (as claimed)', null, { w: 1 }), n('_check', 'Check against exchange letters', null, { w: 1, html: 1 })];
  }
  function lRows() {
    const raw = { ipo: 'ipo_master', sif: 'ipo_summary', merger: 'merger', wb: 'ipo_workbook' }[LS.tab];
    const d = rows(raw); if (!d) return null;
    const numify = (r) => { const o = { ...r }; for (const k of Object.keys(r)) { const v = num(r[k]); if (r[k] !== '' && Number.isFinite(v) && !/date|listed|symbol|isin|code|month/.test(k)) o[k] = v; } return o; };
    let R = d.map(numify);
    if (LS.tab === 'merger') {
      const P = rows('merger_pos') || [];
      const rank = (c) => (c === 'confirmed pair' ? 3 : c === 'probable' ? 2 : 1);
      R = R.map((r) => { const by = d3.rollups(P.filter((p) => p.deal_id === r.deal_id), (v) => v.sort((a, b) => rank(b.confidence) - rank(a.confidence))[0].confidence, (p) => p.fund.replace(/ Long[ -]Short Fund$| Long Short Fund$/i, ''))
        .sort((a, b) => rank(b[1]) - rank(a[1]));
        return { ...r, _sifs: by.map(([f, c]) => '<span class="pill" style="background:' + (LCONF[c] ? LCONF[c] + '22;color:' + LCONF[c] : '#e5e7eb;color:#374151') + '">' + c + '</span> ' + f.replace(/[<>&]/g, '')).join('<br>'), _sifn: by.length }; });
    }
    if (LS.tab === 'wb') {
      // check each anchor claim against the anchor rows parsed from the exchange letters (ipo_part), by platform + family + symbol
      const fam = (t) => { t = String(t || '').toLowerCase(); return /hybrid/.test(t) ? 'hyb' : /ex.?\s?top/.test(t) ? 'x100' : /asset/.test(t) ? 'aaa' : /sector/.test(t) ? 'sr' : 'eq'; };
      const P = (rows('ipo_part') || []).filter((p) => /anchor/i.test(p.route));
      const sk = (sym, name) => { const t = String(sym || '').toUpperCase().split(/[\s(]/)[0]; return t || String(name || '').toLowerCase().replace(/[^a-z ]/g, '').split(' ').slice(0, 2).join(' '); };
      const keysOf = (p) => [sk(p.symbol, ''), sk('', p.company)];
      const have = new Set(P.flatMap((p) => keysOf(p).map((k) => (p.brand || '').toLowerCase() + '|' + fam(p.scheme_registry) + '|' + k)));
      const anyBrand = new Set(P.flatMap((p) => keysOf(p).map((k) => k + '|' + (p.brand || '').toLowerCase())));
      R = R.map((r) => {
        const brand = String(r.fund || '').split(' ')[0].toLowerCase(), sym = sk(r.symbol, r.ipo);
        let chk = 'Not an anchor claim: not checkable from the letters';
        if (/anchor/i.test(r.route || '')) chk = have.has(brand + '|' + fam(r.fund) + '|' + sym) ? '<span style="color:#16a34a">Matches the exchange anchor letter</span>'
          : anyBrand.has(sym + '|' + brand) ? '<b style="color:#dc2626">Wrong scheme: the letter names a different ' + r.fund.split(' ')[0] + ' strategy</b>' : '<b style="color:#dc2626">Not found in the exchange anchor letter</b>';
        return { ...r, _check: chk };
      });
    }
    return R;
  }
  dash.draw('lNote', (el) => {
    const t = {
      ipo: 'Snapshot of 23 Nov 2026, not refreshed nightly: later listings and portfolios after 30 Sep are not in it. Every mainboard IPO, InvIT and REIT listed 1 Aug 2025 – 22 Nov 2026 (189). "SIFs in" counts strategies named in the exchange-filed anchor allocation letter plus hybrid funds proven to hold the stock at a month-end before or at listing; "SIFs live" counts strategies with a NAV by the anchor date. No SIF existed before 8 Oct 2025. QIB multiples: Groww (excluding anchor). Returns from the issue price.',
      sif: 'Snapshot of 23 Nov 2026, not refreshed nightly. One row per SIF strategy. Same-house schemes often split one anchor ticket across Equity, Ex-Top 100, Hybrid and Asset-allocator funds, so per-strategy counts overstate independent decisions. Non-anchor (regular QIB book) participation is visible only for hybrid funds, from month-end holdings.',
      merger: 'Snapshot of 23 Nov 2026, not refreshed nightly; SIF positions are as of the 31 Oct month-end. Stock-swap mergers, hedgeable demergers, open offers, delistings and tender buybacks, Aug 2025 – Nov 2026 (76). Not a census: SEBI open-offer tables stop at Feb 2025 and NSE/BSE refused automated access. SIF positions are inferred from month-end holdings: "confirmed pair" = long target against a short acquirer future at a sensible hedge ratio; "probable" = consistent with the trade; "holding only" = the stock was held, intent unknown. Apex, Platinum and RedHex hedges are not visible in our data.',
      wb: 'The research workbook\'s own IPO ledger, shown as claimed. Checked against exchange anchor letters: 91 of its 94 anchor claims match exactly; the three that do not are flagged. Its "inferred regular book" claims could not be verified.' }[LS.tab];
    el.textContent = t;
  });
  dash.draw('lTable', (el) => {
    let R = lRows(); if (!R) { failNote(el, 'loading'); return; }
    const C = lCols();
    if (LS.q) { const q = LS.q.toLowerCase(); R = R.filter((r) => Object.values(r).some((v) => String(v).toLowerCase().includes(q))); }
    const sk = LS.sort || { ipo: { k: 'listing_date', d: -1 }, sif: { k: 'ipos_taken_anchor', d: -1 }, merger: { k: '_sifn', d: -1 }, wb: { k: 'listed', d: -1 } }[LS.tab];
    R.sort((a, b) => { const x = a[sk.k], y = b[sk.k]; const nx = Number.isFinite(x), ny = Number.isFinite(y); if (nx && ny) return (x - y) * sk.d; if (nx !== ny) return nx ? -1 : 1; return String(x || '').localeCompare(String(y || '')) * sk.d; });
    const tbl = document.createElement('table'), tr0 = tbl.createTHead().insertRow(), tb = tbl.createTBody();
    for (const c of C) { const th = document.createElement('th'); th.textContent = c.l + (sk.k === c.k ? (sk.d > 0 ? ' ▲' : ' ▼') : ''); if (!c.num) th.className = 'l'; th.onclick = () => { LS.sort = { k: c.k, d: sk.k === c.k ? -sk.d : (c.num ? -1 : 1) }; dash.draw('lTable'); }; tr0.append(th); }
    for (const r of R) { const tr = tb.insertRow(); for (const c of C) { const td = tr.insertCell(); const v = r[c.k]; td.className = c.w ? 'w' : (c.num ? 'n' : 'l');
      if (c.html) td.innerHTML = v || '–'; else td.textContent = c.f ? c.f(v) : (v === undefined || v === '' ? '–' : String(v)); } }
    const cnt = document.createElement('p'); cnt.className = 'note'; cnt.textContent = R.length + ' rows' + (LS.q ? ' match "' + LS.q + '"' : '') + '. Click a column header to sort.';
    el.replaceChildren(cnt, tbl);
  });
  // ---------- Where the return came from (view #attribution): static export of the master attribution workbook ----------
  // Drill path: fund > group > strategy > item (stock, deal or line) > its trades. Charts: heatmap (all funds), waterfall / ranked bars (one fund), monthly bars.
  const AS = { unit: 'pts', dfund: 'all', dkind: 'all', fund: '', path: [], q: '', sort: { k: 'nav_pts', d: -1 } };
  const A_DOC = 'Special Opportunity (documented)', A_EST = 'Special Opportunity (estimated)';
  const A_KINDS = ['IPO: anchor', 'IPO: non-anchor', 'QIP', 'Partly-paid shares', 'Merger trades', 'Demerger trades', 'Buybacks'];
  const A_GROUPS = [A_DOC, A_EST, 'Writing options on shares', 'Shares held without options', 'Market hedge', 'Interest and arbitrage income', 'Share trades between month-ends', 'Cannot be seen'];
  const A_POS = '#257de0', A_NEG = '#ec4647', A_TOT = '#5b6474', A_MID = '#efefef';
  const aNum = (d, keep) => d.map((r) => { const o = { ...r }; for (const k of Object.keys(r)) if (!keep.includes(k)) o[k] = num(r[k]); return o; });
  function aData() {
    const m = rows('attr_meta'), s = rows('attr_strat'), dl = rows('attr_deals'); if (!m || !s || !dl) return null;
    if (cache.has(s)) return cache.get(s);
    const meta = aNum(m, ['fund', 'first', 'last']), strat = aNum(s, ['fund', 'group', 'strat', 'meaning', 'proof']), deals = aNum(dl, ['fund', 'group', 'strat', 'deal', 'symbol', 'date', 'proof']);
    const FU = meta.map((r) => r.fund), ret = new Map(meta.map((r) => [r.fund, r.ret]));
    const out = { meta, strat, deals, FU, ret }; cache.set(s, out); return out;
  }
  function aLog() {
    const d = rows('attr_log'); if (!d) return null;
    if (cache.has(d)) return cache.get(d);
    // bond and cash buckets carry the month's holding count in their name ("AAA (13 lines)"): strip it so each bucket is one row, keep the count
    const LN = /\s*\((\d+) lines?\)\s*$/;
    const out = d.map((r) => { const m = LN.exec(r.name || ''), name = m ? r.name.replace(LN, '') : r.name;
      return { ...r, name, lines: m ? +m[1] : NaN, strike: num(r.strike), qty: num(r.qty), value_cr: num(r.value_cr), pnl_cr: num(r.pnl_cr), nav_pts: num(r.nav_pts), item: r.deal || r.symbol || name || '(unnamed)', mon: (r.to || '').slice(0, 7) }; });
    cache.set(d, out); return out;
  }
  const aFmt = { pts: d3.format('+.2f'), share: d3.format('+.0%'), cr: d3.format('+,.1f') };
  const aUnitName = () => ({ pts: 'points of NAV', share: "of the fund's return", cr: '₹ crore' }[AS.unit]);
  const aV = (A, f, pts, cr) => (AS.unit === 'cr' ? cr : AS.unit === 'share' ? pts / A.ret.get(f) : pts);
  const aSum = (R, k) => d3.sum(R, (r) => r[k]);
  const aNorm = (t) => String(t || '').toLowerCase().replace(/\b(ltd|limited)\b|[^a-z0-9]/g, '');
  // tooltip
  let tipEl = null;
  function tip(ev, html) { if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'a-tip'; document.body.append(tipEl); } if (!html) { tipEl.style.display = 'none'; return; }
    tipEl.innerHTML = html; tipEl.style.display = 'block'; const w = tipEl.offsetWidth, h = tipEl.offsetHeight; let x = ev.clientX + 14, y = ev.clientY + 14; if (x + w > innerWidth - 8) x = ev.clientX - w - 14; if (y + h > innerHeight - 8) y = ev.clientY - h - 14; tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px'; }
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const aW = (el) => Math.max(320, el.clientWidth || (root && root.clientWidth - 40) || 900);
  function aGo(fund, path, scroll) {
    if (fund !== AS.fund) A_OPEN.clear(); AS.fund = fund; AS.q = ''; AS.sort = { k: 'nav_pts', d: -1 }; const qi = root && root.querySelector('#a-tq'); if (qi) qi.value = '';
    // open every drawer on the way down to the target row
    const L = aLog(), F = L ? L.filter((r) => r.fund === fund) : []; let row = [];
    if (path.length) { const [g, s, it] = path, one = aStrats(F, g).length === 1; A_OPEN.add(aKey([g])); row = [g];
      if (s && one && !it) path = [g];
      if (s && !one) { A_OPEN.add(aKey([g, s])); row = [g, s]; }
      if (s && it) { const o = aItems(F, g, s); if (!o.head.some((n) => n.label === it)) A_OPEN.add(aKey([g, s, A_MORE])); A_OPEN.add(aKey([g, s, it])); row = [g, s, it]; } }
    AS.path = path;
    for (const n of ['aFundSeg', 'aTrFund', 'aCrumb', 'aDrill', 'aMonTitle', 'aMonthly', 'aTrTitle', 'aTrades']) dash.draw(n);
    if (scroll && root) { const k = aKey(row), r = [...root.querySelectorAll('.a-tree .a-row[data-key]')].find((e) => e.dataset.key === k) || root.querySelector('#a-drill-h'); if (r) r.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }
  function aSel() { const L = aLog(); if (!L) return null; const [g, s, it] = AS.path; return L.filter((r) => r.fund === AS.fund && (!g || r.group === g) && (!s || r.strat === s) && (!it || r.item === it)); }
  dash.draw('aNote', (el) => {
    const A = aData(); if (!A) { failNote(el, 'loading'); return; }
    el.textContent = 'Each fund from its first NAV to ' + fmtDate(parseDate(A.meta[0].last)) + ': ' + A.meta.map((r) => r.fund + ' from ' + fmtDate(parseDate(r.first)) + ' (' + d3.format('.2f')(r.ret) + '% return, ' + r.files + ' portfolio files)').join('; ') + '. Special opportunities are split in two: documented (an exchange filing or a portfolio file proves the deal) and estimated (no filing shows the shares; NAV rose on days IPOs listed well, after removing everything the holdings explain).';
  });
  // ---- 1. heatmap: groups x funds, colour = share of the fund's return (diverging blue/red, grey midpoint)
  dash.draw('aHeat', (el) => {
    const A = aData(); if (!A) { failNote(el, 'loading'); return; }
    const W = aW(el), lw = Math.min(250, W * 0.34), cw = (W - lw) / A.FU.length, rh = 34, top = 26, H = top + rh * (A_GROUPS.length + 1) + 4;
    const col = (sh) => { const t = Math.min(1, Math.abs(sh) / 0.5); return d3.interpolateLab(A_MID, sh >= 0 ? A_POS : A_NEG)(t); };
    const ink = (c) => (d3.lab(c).l < 62 ? '#ffffff' : '#111827');
    const svg = d3.create('svg').attr('viewBox', `0 0 ${W} ${H}`).attr('role', 'img').attr('aria-label', 'Return by group of strategies for each fund');
    A.FU.forEach((f, j) => svg.append('text').attr('class', 'a-lbl').attr('x', lw + cw * j + cw / 2).attr('y', 16).attr('text-anchor', 'middle').style('font-weight', 600).text(f));
    const rowsG = [...A_GROUPS, 'TOTAL'];
    rowsG.forEach((g, i) => {
      const y = top + rh * i, tot = g === 'TOTAL';
      svg.append('text').attr('class', 'a-lbl').attr('x', 0).attr('y', y + rh / 2 + 4).style('font-weight', tot ? 600 : 400).text(tot ? (AS.unit === 'cr' ? 'Total profit' : "Fund's NAV return (AMFI)") : g);
      A.FU.forEach((f, j) => {
        const R = A.strat.filter((r) => r.fund === f && (tot || r.group === g)); const pts = aSum(R, 'pts'), cr = aSum(R, 'cr'), sh = pts / A.ret.get(f), v = aV(A, f, pts, cr), has = R.length > 0;
        const x = lw + cw * j, c = tot ? '#ffffff' : has ? col(sh) : '#fafafa';
        const gg = svg.append('g').style('cursor', has ? 'pointer' : 'default');
        gg.append('rect').attr('x', x + 1).attr('y', y + 1).attr('width', cw - 2).attr('height', rh - 2).attr('rx', 4).attr('fill', c).attr('stroke', tot ? '#c9d1dc' : 'none');
        gg.append('text').attr('class', 'a-val').attr('x', x + cw / 2).attr('y', y + rh / 2 + 4).attr('text-anchor', 'middle').style('fill', tot ? '#111827' : ink(c)).style('font-weight', tot ? 600 : 500).text(has ? (AS.unit === 'share' ? aFmt.share(v) : aFmt[AS.unit](v) + '  (' + d3.format('.0%')(sh) + ')') : '–');
        if (has) gg.on('mousemove', (ev) => tip(ev, `<b>${esc(f)} · ${esc(tot ? 'whole fund' : g)}</b><br>${d3.format('+.2f')(pts)} points of NAV · ${d3.format('.0%')(sh)} of the fund's return · ₹${d3.format(',.1f')(cr)} cr<br><i>Click to open</i>`)).on('mouseleave', () => tip())
          .on('click', () => { tip(); aGo(f, tot ? [] : [g], true); });
      });
    });
    el.replaceChildren(svg.node());
  });
  // ---- 2. fund buttons, breadcrumb
  dash.draw('aFundSeg', (el) => {
    const A = aData(); if (!A) return; if (!AS.fund) AS.fund = A.FU[0];
    el.replaceChildren(...A.FU.map((f) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = f; b.className = f === AS.fund ? 'on' : ''; b.setAttribute('aria-pressed', f === AS.fund ? 'true' : 'false'); b.onclick = () => aGo(f, []); return b; }));
  });
  dash.draw('aTrFund', (el) => {
    const A = aData(); if (!A) return; if (!AS.fund) AS.fund = A.FU[0];
    el.replaceChildren(...A.FU.map((f) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = f; b.className = f === AS.fund ? 'on' : ''; b.setAttribute('aria-pressed', f === AS.fund ? 'true' : 'false'); b.onclick = () => aGo(f, []); return b; }));
  });
  // ---- 2. one fund as a tree of drawers: a row opens in place to show its parts; the row itself, its siblings and the fund total stay on screen
  const A_OPEN = new Set(), A_MORE = '\u0000more', A_TOP = 15;
  const aKey = (p) => JSON.stringify(p);
  const aStrats = (F, g) => [...new Set(F.filter((r) => r.group === g).map((r) => r.strat))];
  const aSumR = (R) => ({ pts: aSum(R, 'nav_pts'), cr: aSum(R, 'pnl_cr'), n: R.length });
  function aItems(F, g, s) {
    const S = F.filter((r) => r.group === g && r.strat === s);
    const by = d3.rollups(S, (R) => ({ ...aSumR(R), nm: R.find((r) => r.name)?.name || '' }), (r) => r.item).map(([k, o]) => ({ k, ...o })).sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts));
    const node = (o) => ({ path: [g, s, o.k], label: o.k, sub: (o.nm && aNorm(o.nm) !== aNorm(o.k) && !/ call,| put,| future,/.test(o.nm) ? o.nm + ' · ' : '') + o.n + (o.n > 1 ? ' trades' : ' trade'), pts: o.pts, cr: o.cr, kids: 1 });
    return { head: by.slice(0, A_TOP).sort((a, b) => b.pts - a.pts).map(node), rest: by.slice(A_TOP).sort((a, b) => b.pts - a.pts).map(node), isDeal: !!(S[0] && S[0].deal) };
  }
  // children of a row (null for a trades drawer)
  function aKids(F, A, path) {
    const [g, s, it] = path;
    if (!g) return A_GROUPS.map((G) => { const R = F.filter((r) => r.group === G); if (!R.length) return null; const S = aStrats(F, G);
      const sub = S.length === 1 ? aItems(F, G, S[0]) : null;
      return { path: [G], label: G, sub: S.length === 1 ? ((n) => n + (sub.isDeal ? ' deal' : ' stock or line') + (n === 1 ? '' : 's'))(sub.head.length + sub.rest.length) : S.length + ' strategies', ...aSumR(R), kids: 1, cls: G === A_DOC ? 'doc' : G === A_EST ? 'est' : '' }; }).filter(Boolean);
    const list = (o) => { const out = o.head.slice(); if (o.rest.length) out.push({ path: [g, o.s, A_MORE], label: 'All other ' + o.rest.length, sub: 'each smaller than those above; open to list them', pts: d3.sum(o.rest, (d) => d.pts), cr: d3.sum(o.rest, (d) => d.cr), kids: 1 }); return out; };
    if (path.length === 1) { const S = aStrats(F, g);
      if (S.length === 1) return list({ ...aItems(F, g, S[0]), s: S[0] });
      return S.map((x) => { const R = F.filter((r) => r.group === g && r.strat === x), o = aItems(F, g, x); return { path: [g, x], label: x, sub: (A.strat.find((r) => r.strat === x) || {}).meaning || '', ...aSumR(R), kids: 1, n2: o.head.length + o.rest.length }; }).sort((a, b) => b.pts - a.pts); }
    if (path.length === 2) return list({ ...aItems(F, g, s), s });
    if (it === A_MORE) return aItems(F, g, s).rest;
    return null;
  }
  const aFocusOf = (p) => (p[2] === A_MORE ? p.slice(0, 2) : p);
  function aFocus(path) {
    AS.path = aFocusOf(path); AS.q = ''; AS.sort = { k: 'nav_pts', d: -1 }; const qi = root && root.querySelector('#a-tq'); if (qi) qi.value = '';
    const k = aKey(path); for (const r of root.querySelectorAll('.a-tree .a-row[data-key]')) r.classList.toggle('focus', r.dataset.key === k);
    for (const n of ['aCrumb', 'aMonTitle', 'aMonthly', 'aTrTitle', 'aTrades']) dash.draw(n);
  }
  function aTradeTable(R) {
    R = R.slice().sort((a, b) => (a.to > b.to ? -1 : a.to < b.to ? 1 : a.frm > b.frm ? -1 : a.frm < b.frm ? 1 : b.nav_pts - a.nav_pts));
    const p4 = d3.format('+.4f'), c2 = d3.format(',.2f'), fd = (d) => (d ? fmtDate(parseDate(d)) : '');
    const C = [['instrument', 'Instrument', 'l'], ['side', 'Side', 'l'], ['strike', 'Strike', 'n', d3.format(',.2~f')], ['expiry', 'Expiry', 'd'], ['frm', 'From', 'd'], ['to', 'To', 'd'], ['qty', 'Quantity', 'n', d3.format(',.0f')], ['value_cr', 'Value ₹ cr', 'n', c2], ['pnl_cr', 'Profit ₹ cr', 'n', c2], ['nav_pts', 'Points of NAV', 'n', p4], ['trust', 'How we know', 'l'], ['why', 'Note', 'w']];
    const tbl = document.createElement('table'), tr0 = tbl.createTHead().insertRow(), tb = tbl.createTBody();
    for (const [, l, c] of C) { const th = document.createElement('th'); th.textContent = l; if (c !== 'n') th.className = 'l'; tr0.append(th); }
    for (const r of R.slice(0, 300)) { const tr = tb.insertRow(); for (const [k, , c, fm] of C) { const td = tr.insertCell(), v = r[k]; td.className = c === 'd' ? 'l' : c;
      td.textContent = c === 'n' ? (Number.isFinite(v) ? fm(v) : '') : c === 'd' ? fd(v) : k === 'instrument' && r.lines ? (v ? v + ' · ' : '') + r.lines + (r.lines > 1 ? ' holdings' : ' holding') : (v || ''); if (c === 'n' && v < 0 && k !== 'strike' && k !== 'qty') td.classList.add('neg'); } }
    const tot = tb.insertRow(); tot.className = 'tot'; C.forEach(([k, , c], i) => { const td = tot.insertCell(); td.className = c === 'n' ? 'n' : 'l';
      td.textContent = i === 0 ? 'Total of ' + R.length + (R.length > 1 ? ' trades' : ' trade') : k === 'pnl_cr' ? c2(aSum(R, 'pnl_cr')) : k === 'nav_pts' ? p4(aSum(R, 'nav_pts')) : ''; });
    const w = document.createElement('div'); w.className = 'sif-tablewrap a-trw'; w.append(tbl);
    { const n = document.createElement('p'); n.className = 'a-foot'; n.textContent = (R.length > 300 ? 'Showing the latest 300 of ' + R.length + ' trades; the total covers all. Full list in "7. Trade book" at the end of the page.' : R.length + (R.length > 1 ? ' trades' : ' trade')) + ', latest first.'; w.prepend(n); }
    return w;
  }
  // one level of rows: a waterfall on a scale local to this drawer, so the last bar ends at the parent's total
  function aLevel(host, nodes, depth, F, A, parent) {
    const f = AS.fund, fm = aFmt[AS.unit];
    const it = nodes.map((d) => ({ ...d, v: aV(A, f, d.pts, d.cr) }));
    let run = 0; for (const d of it) { if (d.total) { d.a = 0; d.b = d.v; } else { d.a = run; run += d.v; d.b = run; } }
    const lo = d3.min(it, (d) => Math.min(d.a, d.b, 0)), hi = d3.max(it, (d) => Math.max(d.a, d.b, 0));
    const x = d3.scaleLinear().domain([lo, hi === lo ? lo + 1 : hi]).nice().range([0, 100]);
    const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; };
    const base = parent ? parent.pts : A.ret.get(f), showPct = !(AS.unit === 'share' && !parent), pc = d3.format('.0%');
    const ax = mk('div', 'a-row a-ax'), axT = mk('div', 'trk'); ax.append(mk('div', 'nm'), axT, mk('div', 'val', showPct ? (parent ? AS.unit === 'pts' ? 'points · % of row above' : '% of row above' : AS.unit === 'pts' ? "points · % of fund's return" : "% of fund's return") : ''));
    for (const t of x.ticks(5)) { const s = mk('span', '', AS.unit === 'share' ? d3.format('.0%')(t) : d3.format('~g')(t)); s.style.left = x(t) + '%'; axT.append(s); }
    host.append(ax);
    for (const d of it) {
      const row = mk('div', 'a-row' + (d.total ? ' tot' : '') + (d.cls ? ' ' + d.cls : '')), nm = mk('div', 'nm'), tx = mk('div', 't'), trk = mk('div', 'trk');
      nm.append(mk('span', 'chev', d.kids ? '▶' : '')); tx.append(mk('b', '', d.label)); if (d.sub) tx.append(mk('small', '', d.sub)); nm.append(tx);
      const z = mk('span', 'z'); z.style.left = x(0) + '%'; trk.append(z);
      const bar = mk('span', 'bar ' + (d.total ? 'tot' : d.v >= 0 ? 'pos' : 'neg')); bar.style.left = x(Math.min(d.a, d.b)) + '%'; bar.style.width = Math.max(0.3, x(Math.max(d.a, d.b)) - x(Math.min(d.a, d.b))) + '%'; trk.append(bar);
      if (!d.total && parent) { const e = mk('span', 'end'); e.style.left = x(d.b) + '%'; trk.append(e); }
      const vc = mk('div', 'val' + (d.v < 0 ? ' neg' : '')); vc.append(mk('span', '', fm(d.v)));
      if (showPct && Math.abs(base) > 1e-9) vc.append(mk('small', '', pc(d.pts / base))); row.append(nm, trk, vc);
      const ofp = parent && Math.abs(parent.pts) > 1e-9 ? '<br>' + d3.format('.0%')(d.pts / parent.pts) + ' of ' + esc(parent.label) : '';
      row.addEventListener('mousemove', (ev) => tip(ev, `<b>${esc(d.label)}</b>${d.sub ? '<br>' + esc(d.sub) : ''}<br>${d3.format('+.3f')(d.pts)} points of NAV · ${d3.format('.0%')(d.pts / A.ret.get(f))} of the fund's return · ₹${d3.format(',.2f')(d.cr)} cr${ofp}${d.kids ? '<br><i>Click to ' + (A_OPEN.has(aKey(d.path)) ? 'close' : 'open') + '</i>' : ''}`));
      row.addEventListener('mouseleave', () => tip());
      host.append(row);
      if (!d.kids) continue;
      const key = aKey(d.path); row.dataset.key = key; row.tabIndex = 0; row.setAttribute('role', 'button');
      const kind = d.path.length === 3 && d.path[2] !== A_MORE ? 'k-tr' : d.path.length === 1 && aStrats(F, d.path[0]).length > 1 ? 'k-st' : 'k-it';
      row.classList.add(kind); const dr = mk('div', 'a-dr ' + kind), inn = mk('div', 'a-in'), box = mk('div', 'a-box'); inn.append(box); dr.append(inn); host.append(dr);
      const fill = () => { if (box.childElementCount) return; const K = aKids(F, A, d.path);
        if (K) aLevel(box, K, depth + 1, F, A, d);
        else { const R = F.filter((r) => r.group === d.path[0] && r.strat === d.path[1] && r.item === d.path[2]); box.append(aTradeTable(R)); } };
      const set = (open, anim) => { row.classList.toggle('on', open); row.setAttribute('aria-expanded', open ? 'true' : 'false');
        // animate, then pin the end state (guards against a browser that pauses the transition)
        if (!anim) { dr.classList.add('done'); dr.classList.toggle('open', open); return; }
        dr.classList.remove('done'); void dr.offsetHeight; dr.classList.toggle('open', open); clearTimeout(dr._t); dr._t = setTimeout(() => dr.classList.add('done'), 380); };
      const toggle = () => { tip(); const open = !A_OPEN.has(key);
        if (open) { A_OPEN.add(key); fill(); set(true, 1); aFocus(d.path); }
        else { A_OPEN.delete(key); set(false, 1); aFocus(d.path.length > 1 ? d.path.slice(0, -1) : []); } };
      row.addEventListener('click', toggle); row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      if (A_OPEN.has(key)) { fill(); set(true); } else set(false);
      if (aKey(AS.path) === key) row.classList.add('focus');
    }
    if (parent) { const p = mk('p', 'a-foot', 'These add up to ' + fm(aV(A, f, parent.pts, parent.cr)) + ', the "' + parent.label + '" row above.'); host.append(p); }
  }
  dash.draw('aCrumb', (el) => {
    const A = aData(); if (!A) return; if (!AS.fund) AS.fund = A.FU[0];
    const mk = (t, fn, cur) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = t; if (cur) b.setAttribute('aria-current', 'true'); else if (fn) b.onclick = fn; return b; };
    const lab = document.createElement('span'); lab.className = 'sep'; lab.textContent = 'Selected (sets the monthly chart and the trades below):';
    const out = [lab]; const P = AS.path;
    const parts = [[AS.fund + ', whole fund', []], ...P.map((p, i) => [p, P.slice(0, i + 1)])].filter(([l], i) => !(i === 2 && l === P[0]));
    parts.forEach(([l, pth], i) => { if (i) { const s = document.createElement('span'); s.className = 'sep'; s.textContent = '›'; out.push(s); } out.push(mk(l, () => aFocus(pth), i === parts.length - 1)); });
    const sp = document.createElement('span'); sp.style.flex = '1'; out.push(sp);
    out.push(mk('Open all groups', () => { const L = aLog(); for (const G of A_GROUPS) if (L.some((r) => r.fund === AS.fund && r.group === G)) A_OPEN.add(aKey([G])); dash.draw('aDrill'); }));
    out.push(mk('Close all', () => { A_OPEN.clear(); dash.draw('aDrill'); aFocus([]); }));
    el.replaceChildren(...out);
  });
  dash.draw('aDrill', (el) => {
    const A = aData(), L = aLog(); if (!A || !L) { failNote(el, 'loading'); return; }
    if (!AS.fund) AS.fund = A.FU[0];
    const f = AS.fund, F = L.filter((r) => r.fund === f);
    const tree = document.createElement('div'); tree.className = 'a-tree'; tree.setAttribute('aria-label', f + ': return by group, strategy, stock or deal, and trade');
    const nodes = aKids(F, A, []); nodes.push({ label: "Fund's NAV return (official AMFI)", ...aSumR(F), total: 1 });
    aLevel(tree, nodes, 0, F, A, null);
    const cap = document.createElement('p'); cap.className = 'note';
    cap.textContent = 'How ' + f + "'s return was built (" + aUnitName() + '). Each bar starts where the one above ended, so the bars add up to the grey total. Click a row to open it in place; open as many as you like, click again to close. Inside each drawer the bars add up to the row it opened from. The last level shows the actual trades.';
    el.replaceChildren(cap, tree);
  });
  // ---- month by month for the current selection: bars per month, line = running total (same axis)
  dash.draw('aMonTitle', (el) => { el.textContent = 'Month by month: ' + (AS.path.length ? AS.path[AS.path.length - 1] : AS.fund + ', whole fund') + ' (bars = each month, line = running total)'; });
  dash.draw('aMonthly', (el) => {
    const A = aData(), R = aSel(); if (!A || !R) { failNote(el, 'loading'); return; }
    const f = AS.fund, by = d3.rollups(R, (v) => ({ pts: aSum(v, 'nav_pts'), cr: aSum(v, 'pnl_cr') }), (r) => r.mon).filter(([m]) => m).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (!by.length) { el.replaceChildren(); return; }
    let run = 0; const D = by.map(([m, o]) => { const v = aV(A, f, o.pts, o.cr); run += v; return { m, v, c: run, ...o }; });
    const W = aW(el), H = 230, ml = 48, mr = 12, mt = 12, mb = 28;
    const x = d3.scaleBand().domain(D.map((d) => d.m)).range([ml, W - mr]).padding(0.25), lo = d3.min(D, (d) => Math.min(d.v, d.c, 0)), hi = d3.max(D, (d) => Math.max(d.v, d.c, 0));
    const y = d3.scaleLinear().domain([lo, hi === lo ? lo + 1 : hi]).nice().range([H - mb, mt]);
    const svg = d3.create('svg').attr('viewBox', `0 0 ${W} ${H}`).attr('role', 'img').attr('aria-label', 'Monthly contribution and running total');
    y.ticks(5).forEach((t) => { svg.append('line').attr('x1', ml).attr('x2', W - mr).attr('y1', y(t)).attr('y2', y(t)).attr('stroke', t === 0 ? '#9aa4b2' : '#edf0f5');
      svg.append('text').attr('class', 'a-sub').attr('x', ml - 6).attr('y', y(t) + 4).attr('text-anchor', 'end').text(AS.unit === 'share' ? d3.format('.0%')(t) : d3.format('~g')(t)); });
    const step = Math.ceil(D.length / Math.max(1, Math.floor((W - ml) / 52)));
    D.forEach((d, i) => { if (i % step === 0) svg.append('text').attr('class', 'a-sub').attr('x', x(d.m) + x.bandwidth() / 2).attr('y', H - 8).attr('text-anchor', 'middle').text(fmtMon(parseDate(d.m + '-01'))); });
    D.forEach((d) => svg.append('rect').attr('x', x(d.m)).attr('y', y(Math.max(0, d.v))).attr('width', x.bandwidth()).attr('height', Math.max(1, Math.abs(y(d.v) - y(0)))).attr('rx', 3).attr('fill', d.v >= 0 ? A_POS : A_NEG));
    svg.append('path').attr('d', d3.line().x((d) => x(d.m) + x.bandwidth() / 2).y((d) => y(d.c))(D)).attr('fill', 'none').attr('stroke', '#111827').attr('stroke-width', 2);
    D.forEach((d) => svg.append('circle').attr('cx', x(d.m) + x.bandwidth() / 2).attr('cy', y(d.c)).attr('r', 4).attr('fill', '#111827').attr('stroke', '#fff').attr('stroke-width', 2));
    const last = D[D.length - 1]; svg.append('text').attr('class', 'a-val').attr('x', Math.min(W - mr, x(last.m) + x.bandwidth())).attr('y', y(last.c) - 9).attr('text-anchor', 'end').style('font-weight', 600).text('Total ' + aFmt[AS.unit](last.c));
    D.forEach((d) => svg.append('rect').attr('class', 'a-hit nod').attr('x', x(d.m) - x.step() * x.paddingInner() / 2).attr('y', mt).attr('width', x.step()).attr('height', H - mt - mb)
      .on('mousemove', (ev) => tip(ev, `<b>${fmtMon(parseDate(d.m + '-01'))}</b><br>This month: ${aFmt[AS.unit](d.v)} ${aUnitName()} (₹${d3.format(',.2f')(d.cr)} cr)<br>Running total: ${aFmt[AS.unit](d.c)}`)).on('mouseleave', () => tip()));
    el.replaceChildren(svg.node());
  });
  // ---- trades table for the current selection
  dash.draw('aTrTitle', (el) => { el.textContent = '7. Trade book: ' + AS.fund + (AS.path.length ? ' › ' + [...new Set(AS.path)].join(' › ') : ', all strategies'); });
  dash.draw('aTrades', (el) => {
    let R = aSel(); if (!R) { failNote(el, 'loading'); return; }
    const q = AS.q.toLowerCase(); if (q) R = R.filter((r) => [r.symbol, r.name, r.deal, r.instrument, r.strat, r.why].some((v) => String(v || '').toLowerCase().includes(q)));
    const sk = AS.sort; R = R.slice().sort((a, b) => { const x = a[sk.k], y = b[sk.k]; const nx = Number.isFinite(x), ny = Number.isFinite(y); if (nx && ny) return (x - y) * sk.d; if (nx !== ny) return nx ? -1 : 1; return String(x || '').localeCompare(String(y || '')) * sk.d; });
    const MAX = 600, p4 = d3.format('+.4f'), c2 = d3.format(',.2f');
    const C = [['strat', 'Strategy', 'l'], ['item', 'Stock / deal', 'l'], ['nav_pts', 'Points of NAV', 'n'], ['pnl_cr', 'Profit ₹ cr', 'n'], ['instrument', 'Instrument', 'l'], ['side', 'Side', 'l'], ['strike', 'Strike', 'n'], ['expiry', 'Expiry', 'l'], ['frm', 'From', 'l'], ['to', 'To', 'l'], ['qty', 'Quantity', 'n'], ['value_cr', 'Value ₹ cr', 'n'], ['trust', 'How we know', 'l'], ['why', 'Note', 'w']];
    const tbl = document.createElement('table'), tr0 = tbl.createTHead().insertRow(), tb = tbl.createTBody();
    for (const [k, l, cls] of C) { const th = document.createElement('th'); th.textContent = l + (sk.k === k ? (sk.d > 0 ? ' ▲' : ' ▼') : ''); th.className = cls === 'n' ? '' : 'l'; th.style.cursor = 'pointer'; th.onclick = () => { AS.sort = { k, d: sk.k === k ? -sk.d : (cls === 'n' ? -1 : 1) }; dash.draw('aTrades'); }; tr0.append(th); }
    const cell = (tr, v, cls, fm) => { const td = tr.insertCell(); td.className = cls; td.textContent = cls === 'n' ? (Number.isFinite(v) ? fm(v) : (v === '' ? '' : '–')) : v === '' ? '' : v || '–'; if (cls === 'n' && v < 0 && fm !== d3.format(',.2~f')) td.classList.add('neg'); return td; };
    const tot = tb.insertRow(); tot.className = 'tot';
    for (const [k] of C) { if (k === 'nav_pts' || k === 'pnl_cr') cell(tot, aSum(R, k), 'n', k === 'nav_pts' ? p4 : c2); else cell(tot, k === 'strat' ? 'Total of ' + R.length + ' rows' : '', 'l'); }
    for (const r of R.slice(0, MAX)) { const tr = tb.insertRow(); tr.className = r.group === A_EST ? 'est' : r.group === A_DOC ? 'doc' : '';
      for (const [k, , cls] of C) { const v = r[k]; if (cls === 'n') cell(tr, v, 'n', k === 'nav_pts' ? p4 : k === 'qty' ? d3.format(',.0f') : k === 'strike' ? d3.format(',.2~f') : c2); else cell(tr, (k === 'frm' || k === 'to' || k === 'expiry') && v ? fmtDate(parseDate(v)) : v, cls); } }
    const note = document.createElement('p'); note.className = 'note';
    note.textContent = (R.length > MAX ? 'Showing the first ' + MAX + ' of ' + R.length + ' rows; the total covers all of them. ' : '') + 'Sorted by points, largest gain first; click a column header to sort. The total equals the bar you clicked.';
    el.replaceChildren(note, tbl);
  });
  // ---- tables kept for reference (special opportunities by kind, deals, every group and strategy)
  function aCell(tr, v, fmt, pick) {
    const td = tr.insertCell(); td.className = 'n';
    if (!Number.isFinite(v) || Math.abs(v) < 0.005) { td.textContent = '–'; return td; }
    const t = fmt(v);
    if (pick) { const b = document.createElement('button'); b.type = 'button'; b.className = 'pick'; b.textContent = t; b.dataset.afund = pick[0]; b.dataset.apath = JSON.stringify(pick[1]); b.title = 'Open it in the chart'; td.append(b); }
    else td.textContent = t;
    if (v < 0) td.classList.add('neg');
    return td;
  }
  function aHead(tbl, cols) { const tr = tbl.createTHead().insertRow(); for (const [l, cls] of cols) { const th = document.createElement('th'); th.textContent = l; if (cls) th.className = cls; tr.append(th); } }
  function aTxt(tr, t, cls) { const td = tr.insertCell(); td.className = cls || 'l'; td.textContent = t; return td; }
  const gOf = (k) => (A_KINDS.includes(k) ? A_DOC : A_EST);
  dash.draw('aSpecial', (el) => {
    const A = aData(); if (!A) { failNote(el, 'loading'); return; }
    const tbl = document.createElement('table'), tb = tbl.createTBody(), fm = aFmt[AS.unit];
    aHead(tbl, [['Kind of deal', 'l'], ['Proof', 'l'], ...A.FU.map((f) => [f])]);
    const row = (label, cls, proof, pth, filt) => { const tr = tb.insertRow(); if (cls) tr.className = cls; aTxt(tr, label); aTxt(tr, proof);
      for (const f of A.FU) { const R = A.strat.filter((r) => r.fund === f && filt(r)); aCell(tr, R.length ? aV(A, f, aSum(R, 'pts'), aSum(R, 'cr')) : NaN, fm, pth ? [f, pth] : null); } };
    const proofOf = (k) => (A.strat.find((r) => r.strat === k) || {}).proof || '';
    for (const k of A_KINDS) row(k, '', proofOf(k), [A_DOC, k], (r) => r.strat === k);
    row(A_DOC, 'tot doc', '', [A_DOC], (r) => r.group === A_DOC);
    row(A_EST, 'est', proofOf(A_EST), [A_EST], (r) => r.group === A_EST);
    row('All special opportunities (documented + estimated)', 'tot', '', null, (r) => r.group === A_DOC || r.group === A_EST);
    if (AS.unit !== 'share') { const tr = tb.insertRow(); aTxt(tr, "Share of the fund's return"); aTxt(tr, ''); for (const f of A.FU) { const R = A.strat.filter((r) => r.fund === f && (r.group === A_DOC || r.group === A_EST)); aCell(tr, aSum(R, 'pts') / A.ret.get(f), d3.format('.0%')); } }
    const tr = tb.insertRow(); aTxt(tr, 'Documented deals, number'); aTxt(tr, ''); for (const f of A.FU) aCell(tr, A.deals.filter((d) => d.fund === f && d.group === A_DOC).length, d3.format('d'));
    el.replaceChildren(tbl);
  });
  dash.draw('aGroups', (el) => {
    const A = aData(); if (!A) { failNote(el, 'loading'); return; }
    const tbl = document.createElement('table'), tb = tbl.createTBody(), fm = aFmt[AS.unit];
    aHead(tbl, [['Group of strategies', 'l'], ...A.FU.map((f) => [f])]);
    for (const g of A_GROUPS) { const tr = tb.insertRow(); if (g === A_DOC) tr.className = 'doc'; if (g === A_EST) tr.className = 'est'; aTxt(tr, g);
      for (const f of A.FU) { const R = A.strat.filter((r) => r.fund === f && r.group === g); aCell(tr, R.length ? aV(A, f, aSum(R, 'pts'), aSum(R, 'cr')) : NaN, fm, [f, [g]]); } }
    const tr = tb.insertRow(); tr.className = 'tot'; aTxt(tr, AS.unit === 'cr' ? 'Total profit' : "Fund's NAV return (official AMFI)");
    for (const f of A.FU) { const R = A.strat.filter((r) => r.fund === f); aCell(tr, aV(A, f, aSum(R, 'pts'), aSum(R, 'cr')), fm, [f, []]); }
    el.replaceChildren(tbl);
  });
  dash.draw('aStrats', (el) => {
    const A = aData(); if (!A) { failNote(el, 'loading'); return; }
    const tbl = document.createElement('table'), tb = tbl.createTBody(), fm = aFmt[AS.unit];
    aHead(tbl, [['Strategy', 'l'], ['What it is', 'l'], ...A.FU.map((f) => [f])]);
    for (const g of A_GROUPS) { const G = A.strat.filter((r) => r.group === g); if (!G.length) continue;
      const tr = tb.insertRow(); tr.className = 'grp' + (g === A_DOC ? ' doc' : g === A_EST ? ' est' : ''); aTxt(tr, g); aTxt(tr, '');
      for (const f of A.FU) { const R = G.filter((r) => r.fund === f); aCell(tr, R.length ? aV(A, f, aSum(R, 'pts'), aSum(R, 'cr')) : NaN, fm, [f, [g]]); }
      for (const s of [...new Set(G.map((r) => r.strat))]) { const S = G.filter((r) => r.strat === s), t = tb.insertRow(); aTxt(t, s); aTxt(t, S[0].meaning || '', 'w');
        for (const f of A.FU) { const R = S.filter((r) => r.fund === f); aCell(t, R.length ? aV(A, f, aSum(R, 'pts'), aSum(R, 'cr')) : NaN, fm, [f, [g, s]]); } } }
    el.replaceChildren(tbl);
  });
  function aSelOpts(el, opts, cur) { el.replaceChildren(...opts.map(([v, l]) => { const o = document.createElement('option'); o.value = v; o.textContent = l; o.selected = v === cur; return o; })); }
  dash.draw('aDFundSel', (el) => { const A = aData(); if (!A) return; aSelOpts(el, [['all', 'All funds'], ...A.FU.map((f) => [f, f])], AS.dfund); });
  dash.draw('aDKindSel', (el) => { aSelOpts(el, [['all', 'All kinds'], ['g:' + A_DOC, A_DOC + ', all kinds'], ...A_KINDS.map((k) => ['s:' + k, '  ' + k]), ['g:' + A_EST, A_EST]], AS.dkind); });
  dash.draw('aDeals', (el) => {
    const A = aData(); if (!A) { failNote(el, 'loading'); return; }
    const kOrd = (s) => (s === A_EST ? 99 : A_KINDS.indexOf(s));
    const R = A.deals.filter((d) => (AS.dfund === 'all' || d.fund === AS.dfund) && (AS.dkind === 'all' || (AS.dkind.startsWith('g:') ? d.group === AS.dkind.slice(2) : d.strat === AS.dkind.slice(2))))
      .sort((a, b) => A.FU.indexOf(a.fund) - A.FU.indexOf(b.fund) || kOrd(a.strat) - kOrd(b.strat) || b.pts - a.pts);
    const tbl = document.createElement('table'), tb = tbl.createTBody(), p2 = d3.format('.2f'), p3 = d3.format('.3f'), c1 = d3.format(',.1f');
    aHead(tbl, [['Fund', 'l'], ['Kind', 'l'], ['Deal', 'l'], ['Date', 'l'], ['Amount ₹ cr'], ['% of AUM'], ['Points, total'], ['of which first day'], ['of which later'], ['Listing-day gain'], ['Profit ₹ cr'], ['Proof', 'l'], ['', 'l']]);
    for (const d of R) { const tr = tb.insertRow(); tr.className = d.group === A_EST ? 'est' : 'doc'; aTxt(tr, d.fund); aTxt(tr, d.strat); aTxt(tr, d.deal, 'w'); aTxt(tr, d.date ? fmtDate(parseDate(d.date)) : '–');
      aCell(tr, d.cost_cr, c1); aCell(tr, d.pct_aum, p2); aCell(tr, d.pts, p3); aCell(tr, d.day1, p3); aCell(tr, d.later, p3); aCell(tr, d.r_day1 / 100, d3.format('+.0%')); aCell(tr, d.cr, c1); aTxt(tr, d.proof || '');
      const td = tr.insertCell(); const b = document.createElement('button'); b.type = 'button'; b.className = 'pick'; b.textContent = 'See trades'; b.dataset.afund = d.fund; b.dataset.apath = JSON.stringify([d.group, d.strat, d.deal]); td.append(b); }
    const tr = tb.insertRow(); tr.className = 'tot'; aTxt(tr, R.length + ' rows'); for (let i = 0; i < 5; i++) aTxt(tr, ''); aCell(tr, aSum(R, 'pts'), p3); aTxt(tr, ''); aTxt(tr, ''); aTxt(tr, ''); aCell(tr, aSum(R, 'cr'), c1); aTxt(tr, ''); aTxt(tr, '');
    el.replaceChildren(tbl);
  });
  // ---- does it last as the fund grows? month by month since launch (attr_monthly, from the master workbook)
  const AT = { mode: 'share' };
  const AT_S = [['doc', 'Documented special opportunities only', '#2a78d6'], ['est', 'Estimated special opportunities only', '#eb6834'], ['fi', 'Fixed income only', '#1baf7a'], ['total', 'Whole fund return', '#5b6474']];
  function atData() {
    const d = rows('attr_monthly'); if (!d) return null;
    if (cache.has(d)) return cache.get(d);
    const by = d3.group(d.map((r) => ({ fund: r.fund, date: parseDate(r.month), days: num(r.days), aum: num(r.aum), aum_avg: num(r.aum_avg), doc: num(r.doc), est: num(r.est), fi: num(r.fi), other: num(r.other), total: num(r.total), deals: num(r.deals_cr) })), (r) => r.fund);
    for (const [, a] of by) {
      a.sort((p, q) => p.date - q.date);
      const c = { doc: 0, est: 0, fi: 0, other: 0, total: 0, deals: 0 };
      for (const r of a) { for (const k in c) c[k] += r[k]; r.cum = { ...c }; }
    }
    cache.set(d, by); return by;
  }
  // value of series k at month row r in the chosen measure (NaN = not shown: too early to be meaningful)
  const atVal = (r, k) => (AT.mode === 'pace' ? (r.days >= 60 ? r.cum[k] * 365 / r.days : NaN) : AT.mode === 'share' ? (r.cum.total >= 1 && k !== 'total' ? r.cum[k] / r.cum.total : NaN) : r.cum[k]);
  const atFmt = (v) => (!Number.isFinite(v) ? '–' : AT.mode === 'share' ? d3.format('.0%')(v) : d3.format('.2f')(v));
  dash.draw('aTime', (el) => {
    const D = atData(); if (!D) { failNote(el, 'loading'); return; }
    // one fund per row, so the full line names fit beside the lines; on a narrow screen they go under the chart instead
    const W = aW(el), float = W >= 720;
    const all = [...D.values()].flat(), R = float ? 330 : 60, x = d3.scaleUtc().domain(d3.extent(all, (r) => r.date)).range([34, W - R]), plot = W - 34 - R;
    el.replaceChildren();
    for (const [fund, a] of D) {
      const box = document.createElement('div'); box.className = 'a-tpanel'; box.style.width = '100%';
      const h = document.createElement('div'); h.className = 'a-thead';
      h.innerHTML = `<b>${esc(fund)}</b> <span>fund size ₹${f0(a[0].aum)} cr → ₹${f0(a[a.length - 1].aum)} cr</span>`;
      box.append(h);
      const series = AT_S.filter(([k]) => !(AT.mode === 'share' && k === 'total') && (k !== 'est' || a.some((r) => Math.abs(r.cum.est) > 0.005)));
      const H = 176, vals = series.flatMap(([k]) => a.map((r) => atVal(r, k))).filter(Number.isFinite);
      const svg = d3.create('svg').attr('viewBox', `0 0 ${W} ${H + 66}`).attr('width', '100%').attr('role', 'img').attr('aria-label', fund + ': return sources month by month, and fund size');
      const y = d3.scaleLinear().domain([Math.min(0, d3.min(vals) ?? 0), Math.max(AT.mode === 'share' ? 0.5 : 1, d3.max(vals) ?? 1)]).nice().range([H - 18, 8]);
      for (const t of y.ticks(4)) { svg.append('line').attr('x1', 34).attr('x2', W - R).attr('y1', y(t)).attr('y2', y(t)).attr('stroke', t === 0 ? '#aab2bf' : '#eceff3'); svg.append('text').attr('x', 30).attr('y', y(t) + 3).attr('text-anchor', 'end').text(AT.mode === 'share' ? d3.format('.0%')(t) : t); }
      const ends = [];
      for (const [k, name, c] of series) {
        const pts = a.filter((r) => Number.isFinite(atVal(r, k))); if (!pts.length) continue;
        svg.append('path').attr('fill', 'none').attr('stroke', c).attr('stroke-width', 2).attr('stroke-dasharray', k === 'total' ? '5 3' : null).attr('d', d3.line().x((r) => x(r.date)).y((r) => y(atVal(r, k)))(pts));
        const last = pts[pts.length - 1];
        svg.append('circle').attr('cx', x(last.date)).attr('cy', y(atVal(last, k))).attr('r', 3.5).attr('fill', c).attr('stroke', '#fff').attr('stroke-width', 1.5);
        ends.push({ y: y(atVal(last, k)), dot: y(atVal(last, k)), t: name + ': ' + atFmt(atVal(last, k)), c, x: x(last.date) });
      }
      // a short label floating at the end of each line, pushed apart so none overlap
      ends.sort((p, q) => p.y - q.y); const gap = 18;
      ends.forEach((e, i) => { e.y = Math.max(e.y, i ? ends[i - 1].y + gap : 9); });
      for (let i = ends.length - 1; i >= 0; i--) ends[i].y = Math.min(ends[i].y, i < ends.length - 1 ? ends[i + 1].y - gap : H - 12);
      for (const e of float ? ends : []) {
        const lx = e.x + 11, w = 18 + e.t.length * 6.7;
        svg.append('path').attr('fill', 'none').attr('stroke', e.c).attr('stroke-width', 1).attr('d', `M${e.x + 4},${e.dot}L${lx},${e.y}`);
        svg.append('rect').attr('x', lx).attr('y', e.y - 8).attr('width', w).attr('height', 16).attr('rx', 4).attr('fill', '#fff').attr('stroke', e.c).attr('stroke-width', 1.5);
        svg.append('rect').attr('x', lx + 4).attr('y', e.y - 4).attr('width', 4).attr('height', 8).attr('rx', 1).attr('fill', e.c);
        svg.append('text').attr('class', 'a-tag').attr('x', lx + 11).attr('y', e.y + 4).text(e.t);
      }
      // fund size: its own small panel below, never on the return axis
      const top = H + 8, ya = d3.scaleLinear().domain([0, d3.max(a, (r) => r.aum)]).range([top + 40, top + 6]), bw = Math.max(5, Math.min(18, plot / 16));
      for (const r of a) svg.append('rect').attr('x', x(r.date) - bw / 2).attr('y', ya(r.aum)).attr('width', bw).attr('height', Math.max(1, top + 40 - ya(r.aum))).attr('rx', 2).attr('fill', '#b9c0cb');
      svg.append('text').attr('x', 0).attr('y', top + 4).text('Fund size');
      svg.append('text').attr('x', x(a[a.length - 1].date) + 10).attr('y', top + 40).text('₹' + d3.format(',.0f')(a[a.length - 1].aum));
      for (const t of x.ticks(d3.utcMonth.every(plot < 300 ? 4 : plot < 520 ? 3 : 2))) svg.append('text').attr('x', x(t)).attr('y', H + 62).attr('text-anchor', 'middle').text(fmtMon(t));
      // crosshair
      const line = svg.append('line').attr('y1', 8).attr('y2', top + 40).attr('stroke', '#8d95a3').attr('stroke-dasharray', '2 3').style('display', 'none');
      svg.append('rect').attr('x', 34).attr('y', 0).attr('width', W - 34 - R).attr('height', top + 40).attr('fill', 'transparent')
        .on('mousemove', (ev) => {
          const mx = x.invert(d3.pointer(ev)[0]), r = d3.least(a, (p) => Math.abs(p.date - mx)); if (!r) return;
          line.attr('x1', x(r.date)).attr('x2', x(r.date)).style('display', null);
          tip(ev, `<b>${esc(fund)} · launch to ${fmtDate(r.date)}</b><br>fund size ₹${f0(r.aum)} cr<br>` + series.map(([k, l, c]) => `<i style="display:inline-block;width:8px;height:8px;background:${c};border-radius:2px"></i> ${l}: ${atFmt(atVal(r, k))}`).join('<br>') + `<br>this month alone: special (documented + estimated) ${d3.format('+.2f')(r.doc + r.est)}, fixed income ${d3.format('+.2f')(r.fi)} points`);
        })
        .on('mouseleave', () => { line.style('display', 'none'); tip(); });
      box.append(svg.node()); el.append(box);
      if (!float) { const ul = document.createElement('ul'); ul.className = 'a-under'; ul.innerHTML = ends.map((e) => `<li><i style="background:${e.c}"></i>${esc(e.t)}</li>`).join(''); box.append(ul); }
    }
  });
  dash.draw('aTimeNote', (el) => {
    const D = atData(); if (!D) return;
    const out = [];
    for (const [fund, a] of D) {
      const ok = a.filter((r) => r.days >= 90); if (ok.length < 2) { out.push([fund, 'too short to judge']); continue; }
      const m = ok[0], z = ok[ok.length - 1];
      const p = (r, ks) => d3.sum(ks, (k) => r.cum[k]) * 365 / r.days;
      const s0 = p(m, ['doc', 'est']), s1 = p(z, ['doc', 'est']), f0_ = p(m, ['fi']), f1_ = p(z, ['fi']);
      const word = s1 < s0 * 0.8 ? 'fell' : s1 > s0 * 1.2 ? 'rose' : 'held about steady';
      out.push([fund, `special-opportunity pace ${word}: ${d3.format('.1f')(s0)} to ${d3.format('.1f')(s1)} points a year (${fmtMon(m.date)} to ${fmtMon(z.date)}), while fund size went ₹${f0(m.aum)} to ₹${f0(z.aum)} cr; fixed income only ${d3.format('.1f')(f0_)} to ${d3.format('.1f')(f1_)}`]);
    }
    const p = document.createElement('p'), ul = document.createElement('ul'); ul.className = 'a-how';
    p.innerHTML = '<b>What the data shows</b> (points a year; special = documented + estimated together; first month-end after 90 days against the latest)';
    ul.append(...out.map(([fund, text]) => { const li = document.createElement('li'), n = document.createElement('b'); n.textContent = fund + ': '; li.append(n, text); return li; }));
    const q = document.createElement('p'); q.textContent = 'Records are short, and deal timing and the market also move these numbers, so a fall is not proof that size caused it.';
    el.replaceChildren(p, ul, q);
  });
  dash.draw('aTimeTbl', (el) => {
    const D = atData(); if (!D) return;
    const tbl = document.createElement('table'); tbl.className = 'sif';
    const head = ['Fund', 'Launch to', 'Fund size ₹ cr', 'Documented special opportunities only', 'Estimated special opportunities only', 'Fixed income only', 'Whole fund', 'Share: documented + estimated', 'Documented + estimated, this month', 'IPO and QIP money this month, % of fund'];
    const tr0 = tbl.createTHead().insertRow(); head.forEach((t, i) => { const th = document.createElement('th'); th.textContent = t; th.className = i > 1 ? '' : 'l'; tr0.append(th); });
    const tb = tbl.createTBody(), f2_ = d3.format('.2f'), p1 = d3.format('.1%');
    for (const [fund, a] of D) for (const r of a) {
      const tr = tb.insertRow();
      [fund, fmtDate(r.date), f0(r.aum), f2_(r.cum.doc), f2_(r.cum.est), f2_(r.cum.fi), f2_(r.cum.total), r.cum.total >= 1 ? d3.format('.0%')((r.cum.doc + r.cum.est) / r.cum.total) : '–', f2_(r.doc + r.est), r.aum_avg ? p1(r.deals / r.aum_avg) : '–']
        .forEach((v, i) => { const td = tr.insertCell(); td.textContent = v; td.className = i > 1 ? 'n' : ''; });
    }
    el.replaceChildren(tbl);
  });
  // ---- filing reading PDFs: every documented QIP and IPO anchor allotment, one file per fund
  dash.draw('aFilings', (el) => {
    const F = rows('filings'); if (!F) { failNote(el, 'loading'); return; }
    el.replaceChildren(...F.map((r) => {
      const a = document.createElement('a'); a.className = 'a-pdf';
      const file = window.SIF_FILES && window.SIF_FILES[r.fund];
      a.href = file ? URL.createObjectURL(new Blob([Uint8Array.from(atob(file), (c) => c.charCodeAt(0))], { type: 'application/pdf' })) : 'filings/' + r.fund + '.pdf';
      a.target = '_blank'; a.rel = 'noopener';
      const b = document.createElement('b'); b.textContent = r.fund + ' (PDF)';
      const s = document.createElement('span');
      s.textContent = `${r.deals} allotments (${r.qip} QIP), to ${fmtDate(parseDate(r.upto))}` + (r.share ? ` · ${r.share}% of return` : ' · not yet in the attribution');
      a.append(b, s); return a;
    }));
  });
  root && root.addEventListener('click', (ev) => {
    const u = ev.target.closest('button[data-aunit]');
    if (u) { AS.unit = u.dataset.aunit; for (const x of root.querySelectorAll('#a-unit button')) { x.classList.toggle('on', x === u); x.setAttribute('aria-pressed', x === u ? 'true' : 'false'); } for (const n of ['aHeat', 'aDrill', 'aMonthly', 'aSpecial', 'aGroups', 'aStrats']) dash.draw(n); return; }
    const jp = ev.target.closest('button[data-jump]');
    if (jp) { const h = root.querySelector('#' + jp.dataset.jump); if (h) h.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    const tm = ev.target.closest('button[data-tmode]');
    if (tm) { AT.mode = tm.dataset.tmode; for (const x of root.querySelectorAll('#a-tmode button')) { x.classList.toggle('on', x === tm); x.setAttribute('aria-pressed', x === tm ? 'true' : 'false'); } const key = root.querySelector('#a-tkey-total'); if (key) key.hidden = AT.mode === 'share'; dash.draw('aTime'); return; }
    const p = ev.target.closest('button.pick[data-afund]'); if (!p) return;
    const pth = JSON.parse(p.dataset.apath || '[]'); aGo(p.dataset.afund, pth, true);
  });
  if (root) {
    const on = (id, ev, fn) => { const e = root.querySelector(id); if (e) e.addEventListener(ev, fn); };
    on('#a-dfund', 'change', (e) => { AS.dfund = e.target.value; dash.draw('aDeals'); });
    on('#a-dkind', 'change', (e) => { AS.dkind = e.target.value; dash.draw('aDeals'); });
    let t = null; on('#a-tq', 'input', (e) => { clearTimeout(t); t = setTimeout(() => { AS.q = e.target.value.trim(); dash.draw('aTrades'); }, 200); });
  }
  // ---------- Strategy map (view #strategies): structures decoded from each month-end book (monitor/structures.py) ----------
  const SS = { fam: 'Hybrid long-short', mon: '', fund: '', val: 'gross', sl: 'all', q: '', sort: null };
  const S_GROUPS = [
    ['Hedged, market-neutral', ['Arbitrage', 'Merger arbitrage', 'Relative-value pair', 'Commodity arbitrage']],
    ['Options on the long', ['Covered call', 'Collar', 'Protected long']],
    ['Long-short book', ['Long-short: long leg (futures)', 'Long-short: short leg (futures)']],
    ['Directional and other', ['Cash long (no derivative)', 'Directional long via futures', 'Futures hedge on held stock', 'Option selling on stocks', 'Option buying on stocks', 'Index overlay', 'Commodity exposure', 'Other']]];
  const S_ALL = S_GROUPS.flatMap((g) => g[1]);
  const S_SHORT = { 'Long-short: long leg (futures)': 'L/S long leg', 'Long-short: short leg (futures)': 'L/S short leg', 'Cash long (no derivative)': 'Cash long, no derivative',
    'Directional long via futures': 'Long via futures', 'Futures hedge on held stock': 'Futures hedge on held stock', 'Option selling on stocks': 'Option selling', 'Option buying on stocks': 'Option buying' };
  const sName = (sl) => S_SHORT[sl] || sl;
  const S_FAMS = ['Hybrid long-short', 'Equity long-short', 'Ex-top 100 long-short', 'Active asset allocator', 'Sector rotation'];
  function sData() {
    const b = rows('strat_book'), s = rows('strat_sleeves'), l = rows('strat_lines'), n = rows('strat_notes'); if (!b || !s || !l) return null;
    if (cache.has(b)) return cache.get(b);
    const B = b.map((r) => { const o = { ...r }; for (const k of ['nav_cr', 'n_long', 'long_gross', 'n_short', 'short_gross', 'ls_dollar_net', 'ls_beta_net', 'sector_matched_share', 'sector_net_abs', 'n_both', 'stock_net_delta', 'index_delta', 'total_net_delta', 'commodity_delta', 'n_deriv_lines', 'arb_gross']) o[k] = num(r[k]); o.fb = r.futures_book === 'True'; o.mon = (r.asof || '').slice(0, 7); return o; });
    const S = s.map((r) => ({ ...r, gross: num(r.gross), delta: num(r.delta), n: num(r.n), mon: (r.asof || '').slice(0, 7) }));
    const key = (f, a) => f + '|' + a;
    const bySl = d3.group(S, (r) => key(r.fund, r.asof));
    const byLn = d3.group(l, (r) => key(r.fund, r.asof));
    const out = { B, S, bySl, byLn, notes: n || [], key }; cache.set(b, out); return out;
  }
  const sBooks = (D) => {   // one book per strategy in the family: the chosen month-end, or each one's latest
    const F = D.B.filter((r) => r.category === SS.fam);
    const by = d3.group(F, (r) => r.fund);
    return [...by.values()].map((v) => (SS.mon ? v.find((r) => r.mon === SS.mon) : v.slice().sort((a, b) => (a.asof < b.asof ? 1 : -1))[0])).filter(Boolean)
      .sort((a, b) => (b.nav_cr || 0) - (a.nav_cr || 0));
  };
  const sLabel = (r) => r.brand + (r.source === 'official' ? '' : ' (Groww copy)');
  const sShade = (v, max, isDelta) => {
    if (!Number.isFinite(v) || Math.abs(v) < 0.05) return '';
    const a = Math.min(1, Math.abs(v) / (max || 1)) * 0.55 + 0.06;
    const c = isDelta ? (v >= 0 ? '37,125,224' : '236,70,71') : '47,111,214';
    return 'background:rgba(' + c + ',' + a.toFixed(3) + ')';
  };
  dash.draw('sNote', (el) => {
    const D = sData(); if (!D) { failNote(el, dash.data('strat_book').status); return; }
    const last = d3.max(D.B, (r) => r.asof);
    el.textContent = 'Each month-end book is decoded underlying by underlying: shares, the same stock\u2019s futures and its options (type, strike and expiry matched to the NSE bhavcopy where the file allows), and index lines. ' +
      'Each underlying is then split into the sleeves it belongs to, so one stock can sit in two (for example a collar on the shares and a short future in a long-short book). Gross = notional the sleeve controls; delta = share-equivalent market exposure. ' +
      D.B.length + ' books, latest ' + fmtDate(parseDate(last)) + '. Groww copies give values only (no quantities): their option sizes are estimates and are marked as such line by line.';
  });
  dash.draw('sFam', (el) => {
    const D = sData(); if (!D) return;
    const have = new Set(D.B.map((r) => r.category));
    el.replaceChildren(...S_FAMS.filter((f) => have.has(f)).map((f) => { const b = document.createElement('button'); b.type = 'button'; b.dataset.sfam = f; b.textContent = f.replace(' long-short', ''); b.className = f === SS.fam ? 'on' : ''; b.setAttribute('aria-pressed', f === SS.fam ? 'true' : 'false'); return b; }));
  });
  dash.draw('sMon', (el) => {
    const D = sData(); if (!D) return;
    const mons = [...new Set(D.B.filter((r) => r.category === SS.fam).map((r) => r.mon))].sort().reverse();
    if (SS.mon && !mons.includes(SS.mon)) SS.mon = '';
    el.replaceChildren(); const o0 = document.createElement('option'); o0.value = ''; o0.textContent = 'Latest book of each fund'; el.append(o0);
    for (const m of mons) { const o = document.createElement('option'); o.value = m; o.textContent = fmtMon(parseDate(m + '-01')) + ' month-end'; if (m === SS.mon) o.selected = true; el.append(o); }
    el.onchange = () => { SS.mon = el.value; for (const n of ['sMap', 'sFundSel', 'sFund', 'sHist', 'sSlSel', 'sLines']) dash.draw(n); };
  });
  dash.draw('sMap', (el) => {
    const D = sData(); if (!D) { failNote(el, dash.data('strat_book').status); return; }
    const R = sBooks(D); if (!R.length) { failNote(el, 'empty'); return; }
    const val = SS.val, isD = val === 'delta';
    const cell = (r, sl) => { const x = (D.bySl.get(D.key(r.fund, r.asof)) || []).find((q) => q.sleeve === sl); return x ? x[val] : NaN; };
    const used = S_ALL.filter((sl) => R.some((r) => Math.abs(cell(r, sl) || 0) >= 0.05));
    const max = d3.max(R, (r) => d3.max(used, (sl) => Math.abs(cell(r, sl) || 0))) || 1;
    const tbl = document.createElement('table'); tbl.className = 's-map';
    const th = tbl.createTHead(), g = th.insertRow(); g.className = 's-grp';
    const c0 = document.createElement('th'); c0.colSpan = 5; g.append(c0);
    for (const [name, list] of S_GROUPS) { const k = list.filter((x) => used.includes(x)).length; if (!k) continue; const t = document.createElement('th'); t.colSpan = k; t.textContent = name; g.append(t); }
    const t2 = document.createElement('th'); t2.colSpan = 3; t2.textContent = 'Delta by source'; g.append(t2);
    const h = th.insertRow();
    for (const [t, l] of [['Fund', 1], ['Book', 1], ['AUM \u20b9 cr', 0], ['Net delta', 0], ['Long-short book', 1], ...used.map((u) => [sName(u), 0]), ['Stocks', 0], ['Index', 0], ['Commodity', 0]]) { const c = document.createElement('th'); c.textContent = t; if (l) c.className = 'l'; h.append(c); }
    const tb = tbl.createTBody();
    for (const r of R) {
      const tr = tb.insertRow(); tr.dataset.sfund = r.fund; if (r.fund === SS.fund) tr.className = 'sel';
      const add = (txt, cls, st, title) => { const td = tr.insertCell(); td.textContent = txt; td.className = cls; if (st) td.style.cssText = st; if (title) td.title = title; return td; };
      add(sLabel(r), 'l'); add(fmtMon(parseDate(r.asof)), 'l'); add(fx(r.nav_cr, f0), 'n'); add(Number.isFinite(r.total_net_delta) ? sg1(r.total_net_delta) : '', 'n', sShade(r.total_net_delta, 60, true), 'shares + futures + options + index, % of NAV');
      add(r.ls_verdict + (r.fb ? ' (' + r.n_long + ' long, ' + r.n_short + ' short)' : r.n_short ? ' (' + r.n_short + ')' : ''), 'w', '', r.data_note || '');
      for (const sl of used) { const v = cell(r, sl); add(Number.isFinite(v) && Math.abs(v) >= 0.05 ? (isD ? sg1(v) : f1(v)) : '', 'n', sShade(v, max, isD), sl); }
      for (const [k, d] of [['stock_net_delta', 1], ['index_delta', 1], ['commodity_delta', 1]]) add(Number.isFinite(r[k]) && Math.abs(r[k]) >= 0.05 ? sg1(r[k]) : '', 'n', sShade(r[k], 60, d));
      if (r.data_note) tr.cells[4].textContent += ' \u26a0';
    }
    tbl.onclick = (ev) => { const tr = ev.target.closest('tr[data-sfund]'); if (!tr) return; SS.fund = tr.dataset.sfund; SS.sl = 'all';
      for (const n of ['sMap', 'sFundSel', 'sFund', 'sHist', 'sSlSel', 'sLines']) dash.draw(n); const h2 = root && root.querySelector('#s-fund-h'); if (h2) h2.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    const note = document.createElement('p'); note.className = 'note';
    note.textContent = R.length + ' strategies. ' + (isD ? 'Delta: share-equivalent exposure, + long, \u2212 short.' : 'Gross: notional each sleeve controls; a hedged pair counts both legs.') + ' \u26a0 = data gap in that month\u2019s source (hover the verdict).';
    el.replaceChildren(tbl, note);
  });
  const sCur = (D) => { const R = sBooks(D); let r = R.find((x) => x.fund === SS.fund); if (!r) { r = R[0]; SS.fund = r ? r.fund : ''; } return r; };
  dash.draw('sFundSel', (el) => {
    const D = sData(); if (!D) return; const R = sBooks(D); const cur = sCur(D); el.replaceChildren();
    for (const r of R) { const o = document.createElement('option'); o.value = r.fund; o.textContent = sLabel(r) + ' \u00b7 ' + fmtMon(parseDate(r.asof)) + ' \u00b7 \u20b9' + fx(r.nav_cr, f0) + ' cr'; if (cur && r.fund === cur.fund) o.selected = true; el.append(o); }
    el.onchange = () => { SS.fund = el.value; SS.sl = 'all'; for (const n of ['sMap', 'sFund', 'sHist', 'sSlSel', 'sLines']) dash.draw(n); };
  });
  dash.draw('sFund', (el) => {
    const D = sData(); if (!D) { failNote(el, dash.data('strat_book').status); return; } const r = sCur(D); if (!r) { failNote(el, 'empty'); return; }
    const p = document.createElement('p'); p.className = 'note';
    p.innerHTML = '<b>' + esc(r.brand + ' ' + r.category) + '</b>, book of ' + esc(fmtDate(parseDate(r.asof))) + ' (' + (r.source === 'official' ? 'AMC file' : 'Groww copy of the disclosure') + '), AUM \u20b9' + fx(r.nav_cr, f0) + ' cr. <b>Structure:</b> ' + esc(r.structure || '\u2013') + '.' + (r.data_note ? ' <b>Data gap:</b> ' + esc(r.data_note) + '.' : '');
    const T = document.createElement('div'); T.className = 'sif-tiles';
    const tile = (lab, v, sub) => { const d = document.createElement('div'); d.className = 'tile'; d.innerHTML = '<span>' + esc(lab) + '</span><b>' + esc(v) + '</b>' + (sub ? '<span>' + esc(sub) + '</span>' : ''); T.append(d); };
    tile('Single-stock futures book', r.fb ? 'Yes' : 'No', r.ls_verdict);
    tile('Long leg (futures)', r.n_long ? f1(r.long_gross) + '%' : '\u2013', r.n_long ? r.n_long + ' stocks' : '');
    tile('Short leg (futures)', r.n_short ? f1(r.short_gross) + '%' : '\u2013', r.n_short ? r.n_short + ' stocks' : '');
    if (r.n_long && r.n_short) {
      tile('Long minus short', sg1(r.ls_dollar_net) + '%', 'beta-adjusted ' + sg1(r.ls_beta_net) + '%');
      tile('Matched within sector', Number.isFinite(r.sector_matched_share) ? f0(r.sector_matched_share * 100) + '%' : '\u2013', 'of the smaller leg; \u03a3|sector net| ' + f1(r.sector_net_abs) + '%');
    }
    tile('Net delta: stocks', sg1(r.stock_net_delta) + '%', 'index ' + sg1(r.index_delta) + '%');
    tile('Net delta: total', sg1(r.total_net_delta) + '%', Math.abs(r.commodity_delta) >= 0.05 ? 'commodity ' + sg1(r.commodity_delta) + '%' : 'shares + futures + options');
    const N = D.notes.filter((n) => n.fund === r.fund && n.asof === r.asof);
    const ul = document.createElement('p'); ul.className = 'note';
    ul.textContent = N.length ? 'Lines read differently from their label: ' + N.map((n) => n.note).join(' | ') : '';
    el.replaceChildren(p, T, ul);
  });
  dash.draw('sHist', (el) => {
    const D = sData(); if (!D) { failNote(el, dash.data('strat_book').status); return; } const r = sCur(D); if (!r) { failNote(el, 'empty'); return; }
    const books = D.B.filter((b) => b.fund === r.fund).sort((a, b) => (a.asof < b.asof ? -1 : 1));
    const get = (b, sl) => (D.bySl.get(D.key(b.fund, b.asof)) || []).find((q) => q.sleeve === sl);
    const used = S_ALL.filter((sl) => books.some((b) => { const x = get(b, sl); return x && (Math.abs(x.gross) >= 0.05 || Math.abs(x.delta) >= 0.05); }));
    const max = d3.max(books, (b) => d3.max(used, (sl) => Math.abs((get(b, sl) || {}).gross || 0))) || 1;
    const tbl = document.createElement('table'), h = tbl.createTHead().insertRow(), tb = tbl.createTBody();
    const c0 = document.createElement('th'); c0.className = 'l'; c0.textContent = 'Sleeve'; h.append(c0);
    for (const b of books) { const c = document.createElement('th'); c.textContent = fmtMon(parseDate(b.asof)) + (b.source === 'official' ? '' : '*'); h.append(c); }
    for (const sl of used) { const tr = tb.insertRow(); const a = tr.insertCell(); a.className = 'l'; a.textContent = sName(sl);
      for (const b of books) { const x = get(b, sl), td = tr.insertCell(); td.className = 'n'; if (x && Math.abs(x.gross) >= 0.05) { td.textContent = f1(x.gross); td.style.cssText = sShade(x.gross, max); td.title = sl + ': gross ' + f2(x.gross) + '%, delta ' + sg1(x.delta) + '%, ' + x.n + ' underlying(s)'; } else if (x && Math.abs(x.delta) >= 0.05) { td.textContent = '\u0394' + sg1(x.delta); td.title = sl + ': delta ' + sg1(x.delta) + '% (size not disclosed)'; } } }
    for (const [lab, k] of [['Net delta: stocks', 'stock_net_delta'], ['Net delta: index', 'index_delta'], ['Net delta: total', 'total_net_delta']]) { const tr = tb.insertRow(); const a = tr.insertCell(); a.className = 'l'; a.innerHTML = '<b>' + lab + '</b>';
      for (const b of books) { const td = tr.insertCell(); td.className = 'n'; td.textContent = Number.isFinite(b[k]) ? sg1(b[k]) : ''; td.style.cssText = sShade(b[k], 60, true); } }
    const note = document.createElement('p'); note.className = 'note'; note.textContent = '* Groww copy of the disclosure (values only; option sizes estimated). Other months: AMC file. Hover a cell for its delta and count.';
    el.replaceChildren(tbl, note);
  });
  const sLinesOf = (D) => { const r = sCur(D); if (!r) return []; return (D.byLn.get(D.key(r.fund, r.asof)) || []).map((x) => {
    const comps = String(x.components || '').split(' ;; ').filter(Boolean).map((c) => { const [sl, g, d, w] = c.split('|'); return { sl, g: num(g), d: num(d), w }; });
    return { ...x, comps, shares: num(x.shares_pct), fut: num(x.fut_pct), od: num(x.opt_delta_pct), net: num(x.net_delta_pct), beta: num(x.beta), size: d3.sum(comps, (c) => c.g) }; }); };
  dash.draw('sSlSel', (el) => {
    const D = sData(); if (!D) return; const L = sLinesOf(D);
    const have = S_ALL.filter((sl) => L.some((x) => x.comps.some((c) => c.sl === sl)));
    if (SS.sl !== 'all' && !have.includes(SS.sl)) SS.sl = 'all';
    el.replaceChildren(); const o0 = document.createElement('option'); o0.value = 'all'; o0.textContent = 'All sleeves (' + L.length + ' underlyings)'; el.append(o0);
    for (const sl of have) { const o = document.createElement('option'); o.value = sl; o.textContent = sName(sl) + ' (' + L.filter((x) => x.comps.some((c) => c.sl === sl)).length + ')'; if (sl === SS.sl) o.selected = true; el.append(o); }
    el.onchange = () => { SS.sl = el.value; dash.draw('sLines'); };
  });
  dash.draw('sLines', (el) => {
    const D = sData(); if (!D) { failNote(el, dash.data('strat_lines').status); return; }
    let L = sLinesOf(D);
    if (SS.sl !== 'all') L = L.filter((x) => x.comps.some((c) => c.sl === SS.sl));
    if (SS.q) { const q = SS.q.toLowerCase(); L = L.filter((x) => [x.underlying, x.sector, x.options, x.how, x.label, ...x.comps.map((c) => c.sl + ' ' + c.w)].some((v) => String(v || '').toLowerCase().includes(q))); }
    const C = [['underlying', 'Underlying', 0], ['sector', 'Sector', 0], ['comps', 'Components: sleeve, gross % / delta %', 0], ['shares', 'Shares %', 1], ['fut', 'Futures %', 1], ['od', 'Option delta %', 1], ['net', 'Net delta %', 1], ['beta', 'Beta', 1], ['options', 'Options on the name', 0], ['how', 'How identified', 0]];
    const sk = SS.sort || { k: 'size', d: -1 };
    L.sort((a, b) => { const x = a[sk.k], y = b[sk.k]; const nx = Number.isFinite(x), ny = Number.isFinite(y); if (nx && ny) return (x - y) * sk.d; if (nx !== ny) return nx ? -1 : 1; return String(x || '').localeCompare(String(y || '')) * sk.d; });
    const tbl = document.createElement('table'), h = tbl.createTHead().insertRow(), tb = tbl.createTBody();
    for (const [k, l, n] of C) { const th = document.createElement('th'); th.textContent = l + (sk.k === k ? (sk.d > 0 ? ' \u25b2' : ' \u25bc') : ''); if (!n) th.className = 'l'; th.onclick = () => { SS.sort = { k: k === 'comps' ? 'size' : k, d: sk.k === k ? -sk.d : (n ? -1 : 1) }; dash.draw('sLines'); }; h.append(th); }
    const pc = (v) => (Number.isFinite(v) && Math.abs(v) >= 0.005 ? f2(v) : '');
    for (const x of L) { const tr = tb.insertRow();
      const a = tr.insertCell(); a.className = 'l'; a.textContent = x.underlying + (x.is_index === 'True' ? ' (index)' : '');
      const b = tr.insertCell(); b.className = 'l'; b.textContent = x.sector || '';
      const c = tr.insertCell(); c.className = 'w'; c.innerHTML = x.comps.map((q) => '<span class="s-chip" title="' + esc(q.w) + '">' + esc(sName(q.sl)) + '<i>' + (Math.abs(q.g) >= 0.005 ? f2(q.g) : '\u2013') + ' / ' + sg1(q.d) + '</i></span>').join('');
      for (const k of ['shares', 'fut', 'od', 'net']) { const td = tr.insertCell(); td.className = 'n'; td.textContent = pc(x[k]); }
      const be = tr.insertCell(); be.className = 'n'; be.textContent = Number.isFinite(x.beta) ? f2(x.beta) : '';
      const o = tr.insertCell(); o.className = 'w'; o.textContent = x.options || '';
      const w = tr.insertCell(); w.className = 'w'; w.textContent = x.how || ''; }
    const cnt = document.createElement('p'); cnt.className = 'note'; cnt.textContent = L.length + ' underlyings' + (SS.q ? ' match "' + SS.q + '"' : '') + '. Moneyness in "Options" is strike against the same-expiry future (+ above, \u2212 below); "x0.50 of shares" = option quantity / shares held. Hover a component for what it is.';
    el.replaceChildren(cnt, tbl);
  });
  dash.draw('sMethod', (el) => {
    el.innerHTML = [
      '<b>Identification.</b> Options: unit price (value / quantity) matched to the NSE F&amp;O bhavcopy close or settlement of that month-end, which gives type, strike and expiry; where the file rounds values, a wider match is accepted only if it is unique. Groww copies have no quantities: a strike written in the line name is checked against the NSE chain and the quantity is value / NSE close. Written options with no type and no quantity on a held stock are read as at-the-money front-month calls, sized from the premium (basis: Apex\u2019s untyped options matched NSE call prices). Delta: Black-76 at the implied volatility, on the same-expiry future.',
      '<b>Label checks.</b> Lines named after the exchange (\u201cNational Stock Exchange of India Ltd.\u201d) that price exactly as a Nifty or Bank Nifty contract are read as index options (Eminence, Magnum, Altiva). A written option whose implied notional would exceed SEBI\u2019s 25% cap on unhedged shorts is read as a future (Groww\u2019s 30 Sep 2026 \u201cPUT NIFTY 27-Oct-2026 24000\u201d lines). Files whose option values are the underlying notional rather than the premium (median value / shares held \u2265 0.5) are read as notional. Gold, silver and other commodity lines are kept out of equity.',
      '<b>Sleeves.</b> Arbitrage: shares fully hedged by the same stock\u2019s future (quantity within 2%). Long-short book: the fund holds at least 10 futures-only longs and 10 futures-only shorts; then all single-stock futures belong to the book, even on stocks also held in cash. Without such a book, short futures on a held stock are a hedge on it and only the excess is a short leg. Covered call / collar / protected long: the part of the long that the written calls or bought puts cover; calls or puts beyond the long are option selling or buying. Merger arbitrage: target long against acquirer short from the sourced deal list; a same-industry long against a similar-size short future with no sourced deal is a relative-value pair.',
      '<b>Limits.</b> Month-end snapshots only. Groww option sizes are estimates. Betas are 6-month daily betas to the Nifty 50 from the monitor\u2019s price files.'].map((t) => '<p>' + t + '</p>').join('');
  });
  const sq = root && root.querySelector('#s-q'); if (sq) { let t = null; sq.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { SS.q = sq.value.trim(); dash.draw('sLines'); }, 200); }); }
  root && root.addEventListener('click', (ev) => {
    const fb = ev.target.closest('button[data-sfam]');
    if (fb) { SS.fam = fb.dataset.sfam; SS.fund = ''; SS.sl = 'all'; for (const n of ['sFam', 'sMon', 'sMap', 'sFundSel', 'sFund', 'sHist', 'sSlSel', 'sLines']) dash.draw(n); return; }
    const vb = ev.target.closest('button[data-sval]');
    if (vb) { SS.val = vb.dataset.sval; for (const x of root.querySelectorAll('#s-val button')) { x.classList.toggle('on', x === vb); x.setAttribute('aria-pressed', x === vb ? 'true' : 'false'); } dash.draw('sMap'); }
  });
  // ---------- Strategy insight (view #insight): motive, engines and stock profile per strategy (monitor/insight.py) ----------
  const IS = { fam: 'Hybrid long-short', mon: '', fund: '' };
  const I_ENG = [['Carry (arbitrage)', 'Carry (arbitrage)'], ['Option income', 'Option income'], ['Directional equity', 'Directional equity'],
    ['Long-short book', 'Long-short book'], ['Event / special situations', 'Event / special'], ['Option buying', 'Option buying'], ['Commodity', 'Commodity']];
  const I_GRP = [['long', 'Long stock book (ex-arbitrage)'], ['options', 'Stocks with options written or bought'], ['lslong', 'Long-short book: longs'],
    ['shorts', 'Shorts beyond shares held'], ['arb', 'Arbitrage stocks (hedged, no view)'], ['unhedged', 'Unhedged part of the long book']];
  const I_SIZE = ['Large (1-100)', 'Mid (101-250)', 'Small (251-500)', 'Small (501+)', 'Not on AMFI list'];
  const iShort = (h) => (h || '').split(':')[0];
  function iData() {
    const b = rows('insight_book'), p = rows('insight_prof'), c = rows('insight_cover'); if (!b) return null;
    if (cache.has(b)) return cache.get(b);
    const B = b.map((r) => { const o = { ...r, mon: (r.asof || '').slice(0, 7) }; for (const k of Object.keys(r)) if (/^(g_|d_)|_delta$|^nav_cr$|^unhedged_short$|^turnover$|\|/.test(k) || ['equity', 'debt', 'money_market', 'cash_residual', 'reit', 'fund_units', 'n_stocks', 'eff_n', 'top10_share', 'top100_long', 'recent_ipo_long', 'nonfno_long', 'active_share_sector'].includes(k)) o[k] = num(r[k]); return o; });
    const P = d3.group(p || [], (r) => r.fund + '|' + r.asof);
    const out = { B, P, C: c || [] }; cache.set(b, out); return out;
  }
  const iBooks = (D) => {
    const by = d3.group(D.B.filter((r) => r.category === IS.fam), (r) => r.fund);
    return [...by.values()].map((v) => (IS.mon ? v.find((r) => r.mon === IS.mon) : v.slice().sort((a, b) => (a.asof < b.asof ? 1 : -1))[0])).filter(Boolean)
      .sort((a, b) => (b.nav_cr || 0) - (a.nav_cr || 0));
  };
  const iCur = (D) => { const R = iBooks(D); let r = R.find((x) => x.fund === IS.fund); if (!r) { r = R[0]; IS.fund = r ? r.fund : ''; } return r; };
  const iLabel = (r) => r.brand + (r.source === 'official' ? '' : ' (Groww copy)');
  const iRedraw = (list) => { for (const n of list || ['iFam', 'iMon', 'iCover', 'iCmp', 'iFundSel', 'iCard', 'iProf', 'iBets', 'iHist']) dash.draw(n); };
  const iProfOf = (D, r) => D.P.get(r.fund + '|' + r.asof) || [];
  dash.draw('iNote', (el) => {
    const D = iData(); if (!D) { failNote(el, dash.data('insight_book').status); return; }
    const last = d3.max(D.B, (r) => r.asof);
    el.textContent = 'Built on the line-by-line decomposition of each month-end book (Strategy map). For every strategy: the return engines it runs and their size, its market exposure (net and beta-adjusted delta), the stocks behind each engine (NSE sector, AMFI size band, F&O eligibility, point-in-time beta, momentum and volatility ranks among Nifty 500 names, recent listings), its sector bets against the Nifty 500, and what changed since the previous book. ' +
      'The last line of each card, marked Inferred, reads the motive from those numbers; everything else is measured. ' + D.B.length + ' books, latest ' + fmtDate(parseDate(last)) + '.';
  });
  dash.draw('iCover', (el) => {
    const D = iData(); if (!D || !D.C.length) { failNote(el, dash.data('insight_cover').status); return; }
    const cats = S_FAMS.filter((f) => D.C.some((r) => r.category === f)).concat([...new Set(D.C.map((r) => r.category))].filter((f) => !S_FAMS.includes(f)));
    const fams = d3.rollups(D.C, (v) => ({ n: new Set(v.map((r) => r.category)).size, aum: d3.sum(v, (r) => num(r.aum_cr) || 0), amc: v[0].amc }), (r) => r.family)
      .sort((a, b) => b[1].n - a[1].n || b[1].aum - a[1].aum);
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const [t, l] of [['House (brand)', 1], ['Sponsor', 1], ['Families', 0], ...cats.map((c) => [c, 1])]) { const th = document.createElement('th'); th.textContent = t; if (l) th.className = 'l'; h.append(th); }
    const tb = tbl.createTBody();
    for (const [fam, m] of fams) {
      const tr = tb.insertRow();
      const a = (t, c) => { const td = tr.insertCell(); td.textContent = t; td.className = c; return td; };
      a(fam, 'l'); a(m.amc, 'l'); a(String(m.n), 'n');
      for (const c of cats) {
        const x = D.C.filter((r) => r.family === fam && r.category === c);
        const td = tr.insertCell(); td.className = 'c';
        if (!x.length) { td.textContent = ''; td.style.cursor = 'default'; continue; }
        const lines = x.map((r) => r.fund && r.book ? (iShort(r.headline) + ' \u00b7 net ' + sg1(num(r.net_delta)) + '% \u00b7 \u20b9' + fx(num(r.aum_cr), f0) + ' cr') : ('Launched ' + (r.first_nav || '') + ', no book read yet'));
        td.textContent = lines.join(' | ');
        const f = x.find((r) => r.fund && r.book); if (f) { td.dataset.ifund = f.fund; td.dataset.icat = c; } else td.style.cursor = 'default';
        if (f && f.fund === IS.fund) td.style.background = 'rgba(37,125,224,.10)';
      }
    }
    tbl.onclick = (ev) => { const td = ev.target.closest('td[data-ifund]'); if (!td) return; IS.fam = td.dataset.icat; IS.fund = td.dataset.ifund; IS.mon = ''; iRedraw();
      const h2 = root && root.querySelector('#i-card-h'); if (h2) h2.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    const n = document.createElement('p'); n.className = 'note';
    n.textContent = fams.length + ' houses, ' + D.C.length + ' strategies (AMFI scheme list). Cell: the strategy\u2019s archetype from its latest book, net delta (% of NAV) and AUM.';
    el.replaceChildren(tbl, n);
  });
  dash.draw('iFam', (el) => {
    const D = iData(); if (!D) return; const have = new Set(D.B.map((r) => r.category));
    el.replaceChildren(...S_FAMS.filter((f) => have.has(f)).map((f) => { const b = document.createElement('button'); b.type = 'button'; b.dataset.ifam = f; b.textContent = f.replace(' long-short', ''); b.className = f === IS.fam ? 'on' : ''; b.setAttribute('aria-pressed', f === IS.fam ? 'true' : 'false'); return b; }));
  });
  dash.draw('iMon', (el) => {
    const D = iData(); if (!D) return;
    const mons = [...new Set(D.B.filter((r) => r.category === IS.fam).map((r) => r.mon))].sort().reverse();
    if (IS.mon && !mons.includes(IS.mon)) IS.mon = '';
    el.replaceChildren(); const o0 = document.createElement('option'); o0.value = ''; o0.textContent = 'Latest book of each fund'; el.append(o0);
    for (const m of mons) { const o = document.createElement('option'); o.value = m; o.textContent = fmtMon(parseDate(m + '-01')) + ' month-end'; if (m === IS.mon) o.selected = true; el.append(o); }
    el.onchange = () => { IS.mon = el.value; iRedraw(['iCmp', 'iFundSel', 'iCard', 'iProf', 'iBets', 'iHist']); };
  });
  dash.draw('iCmp', (el) => {
    const D = iData(); if (!D) { failNote(el, dash.data('insight_book').status); return; }
    const R = iBooks(D); if (!R.length) { failNote(el, 'empty'); return; }
    const sz = (r, b) => { const x = iProfOf(D, r).find((q) => q.group === 'long' && q.dim === 'Size' && q.bucket === b); return x ? num(x.share) * 100 : NaN; };
    const fno = (r) => { const x = iProfOf(D, r).find((q) => q.group === 'long' && q.dim === 'F&O' && q.bucket === 'Not F&O'); return x ? num(x.share) * 100 : 0; };
    const eng = I_ENG.filter(([k]) => R.some((r) => (r['g_' + k] || 0) >= 0.5));
    const cols = [['Strategy', 'l', (r) => iLabel(r)], ['Book', 'l', (r) => fmtMon(parseDate(r.asof))], ['AUM \u20b9 cr', 'n', (r) => fx(r.nav_cr, f0)], ['Archetype', 'w', (r) => iShort(r.headline)],
      ['Net delta', 'n', (r) => fx(r.net_delta, sg1), 'shares + futures + options + index, % of NAV'], ['Beta-adj.', 'n', (r) => fx(r.beta_adj_delta, sg1), 'each stock\u2019s delta x its 120-day beta to the Nifty 50, plus index delta'],
      ...eng.map(([k, lab]) => [lab, 'n', (r) => ((r['g_' + k] || 0) >= 0.05 ? f1(r['g_' + k]) : ''), 'gross % of NAV']),
      ['Index delta', 'n', (r) => (Math.abs(r.index_delta || 0) >= 0.05 ? sg1(r.index_delta) : '')], ['Short use of 25%', 'n', (r) => fx(r.unhedged_short, f1), 'approximate: short futures beyond shares, written options not covering a long, index shorts'],
      ['Large', 'n', (r) => fx(sz(r, 'Large (1-100)'), f0), 'long stock book, % by AMFI rank'], ['Mid', 'n', (r) => fx(sz(r, 'Mid (101-250)'), f0)], ['Small', 'n', (r) => fx((sz(r, 'Small (251-500)') || 0) + (sz(r, 'Small (501+)') || 0), f0)],
      ['Unlisted / new', 'n', (r) => fx(sz(r, 'Not on AMFI list'), f0)], ['Beta', 'n', (r) => fx(r['Long stock book|beta'], f2)], ['Momentum pct', 'n', (r) => fx(Number.isFinite(r['Long stock book|mom6_pct']) ? r['Long stock book|mom6_pct'] : r['Long stock book|mom3_pct'], f0), '6-month (else 3-month) momentum percentile among Nifty 500 names, weighted'],
      ['Vol pct', 'n', (r) => fx(r['Long stock book|vol60_pct'], f0), '60-day volatility percentile among Nifty 500 names'], ['No F&O', 'n', (r) => fx(fno(r), f0), '% of the long book in stocks without F&O'],
      ['New listings', 'n', (r) => ((r.recent_ipo_long || 0) >= 0.05 ? f1(r.recent_ipo_long) : ''), '% of NAV listed in the last 12 months'],
      ['Biggest sector bet', 'w', (r) => (r.over || '').split(', ')[0] + ((r.under || '') ? ' / ' + (r.under || '').split(', ')[0] : '')], ['Turnover', 'n', (r) => fx(r.turnover, f0), 'one-way, % of NAV, vs previous book']];
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const [t, c, , tip] of cols) { const th = document.createElement('th'); th.textContent = t; if (c !== 'n') th.className = 'l'; if (tip) th.title = tip; h.append(th); }
    const tb = tbl.createTBody();
    for (const r of R) { const tr = tb.insertRow(); tr.dataset.ifund = r.fund; if (r.fund === IS.fund) tr.className = 'sel'; for (const [, c, f] of cols) { const td = tr.insertCell(); td.textContent = f(r); td.className = c; } }
    tbl.onclick = (ev) => { const tr = ev.target.closest('tr[data-ifund]'); if (!tr) return; IS.fund = tr.dataset.ifund; iRedraw(['iCover', 'iCmp', 'iFundSel', 'iCard', 'iProf', 'iBets', 'iHist']);
      const h2 = root && root.querySelector('#i-card-h'); if (h2) h2.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    const n = document.createElement('p'); n.className = 'note'; n.textContent = R.length + ' strategies. Engines in gross % of NAV; size, style and F&O columns describe the long stock book outside arbitrage. Hover a header for its definition; click a row to read the strategy in full.';
    el.replaceChildren(tbl, n);
  });
  dash.draw('iFundSel', (el) => {
    const D = iData(); if (!D) return; const R = iBooks(D); const cur = iCur(D); el.replaceChildren();
    for (const r of R) { const o = document.createElement('option'); o.value = r.fund; o.textContent = iLabel(r) + ' \u00b7 ' + fmtMon(parseDate(r.asof)) + ' \u00b7 \u20b9' + fx(r.nav_cr, f0) + ' cr'; if (cur && r.fund === cur.fund) o.selected = true; el.append(o); }
    el.onchange = () => { IS.fund = el.value; iRedraw(['iCover', 'iCmp', 'iCard', 'iProf', 'iBets', 'iHist']); };
  });
  dash.draw('iCard', (el) => {
    const D = iData(); if (!D) { failNote(el, dash.data('insight_book').status); return; } const r = iCur(D); if (!r) { failNote(el, 'empty'); return; }
    const box = document.createElement('div'); box.className = 'i-card';
    const hd = document.createElement('div'); hd.className = 'i-head'; hd.textContent = r.brand + ' ' + r.category + ': ' + r.headline; box.append(hd);
    const sub = document.createElement('p'); sub.className = 'note'; sub.textContent = 'Book of ' + fmtDate(parseDate(r.asof)) + ' (' + (r.source === 'official' ? 'AMC file' : 'Groww copy of the disclosure: values only, option sizes estimated') + '), AUM \u20b9' + fx(r.nav_cr, f0) + ' cr.'; box.append(sub);
    const dl = document.createElement('dl');
    for (const [k, lab] of [['engine', 'Return engines'], ['exposure', 'Market exposure'], ['stocks', 'What it buys'], ['shorts', 'Shorts'], ['options', 'Options'], ['bets', 'Sector bets'], ['change', 'What changed'], ['motive', 'Motive']]) {
      if (!r[k]) continue; const dt = document.createElement('dt'); dt.textContent = lab; const dd = document.createElement('dd'); dd.textContent = r[k]; if (k === 'motive') dd.className = 'mot'; dl.append(dt, dd);
    }
    box.append(dl); el.replaceChildren(box);
  });
  dash.draw('iProf', (el) => {
    const D = iData(); if (!D) return; const r = iCur(D); if (!r) { el.replaceChildren(); return; }
    const P = iProfOf(D, r); const boxes = [];
    for (const [g, title] of I_GRP) {
      const G = P.filter((q) => q.group === g); if (!G.length) continue;
      const names = G.find((q) => q.dim === 'Names');
      const b = document.createElement('div'); b.className = 'i-box';
      const h = document.createElement('h3'); h.textContent = title + (names ? ': ' + f1(num(names.pct_nav)) + '% of NAV, ' + names.share + ' stocks' : ''); b.append(h);
      if (names) { const p = document.createElement('p'); p.className = 'note'; p.textContent = 'Largest: ' + names.bucket; b.append(p); }
      const t = document.createElement('table'); const tb = t.createTBody();
      const row = (a, v, s) => { const tr = tb.insertRow(); const c1 = tr.insertCell(); c1.textContent = a; c1.className = 'l'; const c2 = tr.insertCell(); c2.textContent = v; c2.className = 'n'; const c3 = tr.insertCell(); c3.textContent = s || ''; c3.className = 'n'; };
      const sec = G.filter((q) => q.dim === 'Sector').sort((a, c) => num(c.pct_nav) - num(a.pct_nav));
      if (sec.length) { row('Sector', '% NAV', 'share'); for (const q of sec.slice(0, 6)) row('  ' + q.bucket, f1(num(q.pct_nav)), f0(num(q.share) * 100) + '%'); if (sec.length > 6) row('  ' + (sec.length - 6) + ' other sectors', f1(d3.sum(sec.slice(6), (q) => num(q.pct_nav))), f0(d3.sum(sec.slice(6), (q) => num(q.share)) * 100) + '%'); }
      const sz = G.filter((q) => q.dim === 'Size'); if (sz.length) { row('Size (AMFI rank)', '', ''); for (const s of I_SIZE) { const q = sz.find((x) => x.bucket === s); if (q) row('  ' + s, f1(num(q.pct_nav)), f0(num(q.share) * 100) + '%'); } }
      const fo = G.filter((q) => q.dim === 'F&O'); for (const q of fo) row(q.bucket === 'F&O' ? 'Has F&O' : 'No F&O', f1(num(q.pct_nav)), f0(num(q.share) * 100) + '%');
      const li = G.find((q) => q.dim === 'Listing'); if (li && num(li.pct_nav) >= 0.05) row('Listed in last 12 months', f1(num(li.pct_nav)), f0(num(li.share) * 100) + '%');
      const st = G.filter((q) => q.dim === 'Style'); const lab = { beta: 'Beta (120-day, vs Nifty 50)', mom3_pct: '3-month momentum pct', mom6_pct: '6-month momentum pct', vol60_pct: '60-day volatility pct' };
      for (const q of st) { const v = num(q.pct_nav); if (Number.isFinite(v)) row(lab[q.bucket] || q.bucket, q.bucket === 'beta' ? f2(v) : f0(v), 'covers ' + f0(num(q.share) * 100) + '%'); }
      b.append(t); boxes.push(b);
    }
    if (!boxes.length) { const p = document.createElement('p'); p.className = 'note'; p.textContent = 'No stock book in this month.'; boxes.push(p); }
    el.replaceChildren(...boxes);
  });
  dash.draw('iBets', (el) => {
    const D = iData(); if (!D) return; const r = iCur(D); if (!r) { el.replaceChildren(); return; }
    const A = iProfOf(D, r).filter((q) => q.group === 'net' && q.dim === 'Sector active').map((q) => ({ s: q.bucket, a: num(q.pct_nav), w: num(q.share) })).filter((q) => Number.isFinite(q.a)).sort((x, y) => y.a - x.a);
    if (!A.length || (r.net_delta || 0) <= 5) { const p = document.createElement('p'); p.className = 'note'; p.textContent = 'Net exposure is too small for sector bets to matter in this book.'; el.replaceChildren(p); return; }
    const mx = d3.max(A, (q) => Math.abs(q.a)) || 1;
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const [t, l] of [['Sector (NSE)', 1], ['Fund net delta, % NAV', 0], ['Active vs Nifty 500, pts', 0], ['', 1]]) { const th = document.createElement('th'); th.textContent = t; if (l) th.className = 'l'; h.append(th); }
    const tb = tbl.createTBody();
    for (const q of A) {
      const tr = tb.insertRow(); const c1 = tr.insertCell(); c1.textContent = q.s; c1.className = 'l';
      const c2 = tr.insertCell(); c2.textContent = fx(q.w, f1); c2.className = 'n'; const c3 = tr.insertCell(); c3.textContent = sg1(q.a); c3.className = 'n';
      const c4 = tr.insertCell(); c4.className = 'l'; const w = Math.round(Math.abs(q.a) / mx * 120);
      c4.innerHTML = '<span style="display:inline-block;width:120px;text-align:right">' + (q.a < 0 ? '<i class="i-bar" style="width:' + w + 'px;background:#ec4647"></i>' : '') + '</span><span style="display:inline-block;width:1px;height:12px;background:#5b6474;vertical-align:middle"></span>' + (q.a > 0 ? '<i class="i-bar" style="width:' + w + 'px;background:#257de0"></i>' : '');
    }
    const n = document.createElement('p'); n.className = 'note'; n.textContent = 'Active = the fund\u2019s net delta in the sector minus the Nifty 500 sector weight times the fund\u2019s total net delta. Nifty 500 weights from full average market cap (AMFI list), not free float. Sectors under 0.3 pts are left out. Active share across sectors: ' + fx(r.active_share_sector, f0) + '%.';
    el.replaceChildren(tbl, n);
  });
  dash.draw('iHist', (el) => {
    const D = iData(); if (!D) return; const r = iCur(D); if (!r) { el.replaceChildren(); return; }
    const H = D.B.filter((x) => x.fund === r.fund).sort((a, b) => (a.asof < b.asof ? -1 : 1));
    const eng = I_ENG.concat([['Index overlay', 'Index overlay'], ['Stock hedges', 'Stock hedges']]).filter(([k]) => H.some((x) => (x['g_' + k] || 0) >= 0.5));
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const t of ['Book', 'Source', 'Archetype', ...eng.map((e) => e[1]), 'Net delta', 'Beta-adj.', 'Turnover']) { const th = document.createElement('th'); th.textContent = t; if (['Book', 'Source', 'Archetype'].includes(t)) th.className = 'l'; h.append(th); }
    const tb = tbl.createTBody();
    for (const x of H) {
      const tr = tb.insertRow(); if (x.asof === r.asof) tr.className = 'sel';
      const a = (t, c, tip) => { const td = tr.insertCell(); td.textContent = t; td.className = c; if (tip) td.title = tip; };
      a(fmtMon(parseDate(x.asof)), 'l'); a(x.source === 'official' ? 'AMC file' : 'Groww', 'l'); a(iShort(x.headline), 'w');
      for (const [k] of eng) a((x['g_' + k] || 0) >= 0.05 ? f1(x['g_' + k]) : '', 'n', 'delta ' + fx(x['d_' + k], sg1));
      a(fx(x.net_delta, sg1), 'n'); a(fx(x.beta_adj_delta, sg1), 'n'); a(fx(x.turnover, f0), 'n');
    }
    el.replaceChildren(tbl);
  });
  dash.draw('iMethod', (el) => {
    el.innerHTML = [
      '<b>Engines.</b> Each component from the Strategy map is assigned to one engine: carry (shares fully hedged by the same stock\u2019s future, and commodity cash-futures), option income (covered calls, collars, written options not covering a long), directional equity (unhedged shares, long futures, protected longs), long-short book (single-stock futures books and inferred relative-value pairs), event (merger arbitrage from the sourced deal list), option buying, index overlay. Partly hedged stock counts its hedged part as a stock hedge with no delta.',
      '<b>Stocks.</b> Sector: NSE industry from the Nifty 500, Nifty Total Market and Nifty Microcap 250 constituent lists; for other stocks, the fund\u2019s own industry label, mapped to the NSE sector most often seen with that label in the books. Size: rank in AMFI\u2019s Jan\u2013Jun 2026 average market-cap list (1\u2013100 large, 101\u2013250 mid, 251+ small). F&O: NSE F&O list of that month. Style: 120-day beta to the Nifty 50, 3- and 6-month price momentum and 60-day volatility, each as a percentile among Nifty 500 names with prices, all measured up to the book date. New listings: listed within 12 months of the book date.',
      '<b>Exposure.</b> Net delta = shares + futures + option deltas (Black-76 at implied volatility) + index lines. Beta-adjusted delta weights each stock by its beta (1.0 where no price history). Unhedged short use is an approximation of SEBI\u2019s 25% limit: short futures beyond shares held, written options beyond the long they cover, and net index shorts. For ex-top-100 strategies, top-100 exposure = stocks ranked 1\u2013100 plus long index futures.',
      '<b>Motive.</b> The last line of each card is a reading, labelled Inferred: it states what the measured mix is built to earn and what it gives up. It is not the fund\u2019s own statement; the stated allocation from the AMFI scheme document is quoted where the family sets limits.',
      '<b>Limits.</b> Month-end snapshots. Groww copies have no quantities, so their option sizes are estimates. Price history starts on 1 Jun 2026, so momentum is 3- and 6-month only and 12-month momentum is not available.'].map((t) => '<p>' + t + '</p>').join('');
  });
  root && root.addEventListener('click', (ev) => {
    const fb = ev.target.closest('button[data-ifam]');
    if (fb) { IS.fam = fb.dataset.ifam; IS.fund = ''; iRedraw(); }
  });
  // ---------- Robustness checks (view #checks): every month-end book tested (monitor/audit.py) ----------
  const CS = { fam: 'Hybrid long-short', book: '', st: 'issues' };
  const C_WHAT = { A1: 'Exactly one book per strategy and month-end, so month-by-month lines never mix strategies',
    A2: 'The book is a month-end snapshot (last trading days of the month)',
    B1: 'Lines add up to 100% of NAV (AMC files: cash-type lines plus option premiums; Groww copies: every line)',
    B2: 'Rupee market values add up to the net assets the file states',
    B3: 'Each line\u2019s % of NAV equals its market value / net assets',
    B4: 'Stocks mapped to an AMFI size band; unranked stock split into new listings, pre-listing/unlisted, and unmatched names',
    C1: 'Derivative lines present when the neighbouring books are hedged',
    C2: 'Option lines sized from NSE prices rather than an assumption',
    D1: 'Net assets agree with Groww\u2019s record of the same portfolio date',
    D2: 'The AUM path agrees with the NAV path (implied net flows are plausible)',
    E1: 'Unhedged short within SEBI\u2019s 25% of NAV',
    E2: 'Asset mix inside the family\u2019s SEBI band',
    F1: 'Net exposure does not jump more than 25 points month on month without a reason',
    G1: 'The book\u2019s beta-adjusted exposure matches the NAV\u2019s daily beta to the Nifty 50 over the following sessions',
    G2: 'The book, replayed on its own stocks\u2019 daily prices, tracks the NAV (slope near 1)' };
  const C_ICON = { ok: '\u2713 OK', warn: '! Warn', fail: '\u2715 Fail', 'n/a': '\u2013' };
  const C_COL = { ok: 'var(--color-ok)', warn: 'var(--color-warn)', fail: 'var(--color-bad)', 'n/a': 'var(--color-fg-muted)' };
  function cData() {
    const c = rows('audit_checks'), b = rows('audit_books'), v = rows('audit_cover'); if (!c || !b) return null;
    if (cache.has(c)) return cache.get(c);
    const out = { C: c, B: b.map((r) => ({ ...r, mon: String(r.asof).slice(0, 7), n_warn: num(r.n_warn), n_fail: num(r.n_fail) })), V: v || [], by: d3.group(c, (r) => r.code + '|' + r.asof) };
    cache.set(c, out); return out;
  }
  const cTag = (el, st, txt) => { const s = document.createElement('span'); s.textContent = txt || C_ICON[st] || st; s.style.color = C_COL[st] || ''; s.style.fontWeight = st === 'ok' || st === 'n/a' ? 400 : 700; el.append(s); return s; };
  dash.draw('cNote', (el) => {
    const D = cData(); if (!D) { failNote(el, dash.data('audit_checks').status); return; }
    const n = (s) => D.C.filter((r) => r.status === s).length;
    el.textContent = D.B.length + ' month-end books (' + new Set(D.B.map((r) => r.code)).size + ' strategies) tested with ' + Object.keys(C_WHAT).length + ' checks: ' + n('ok') + ' passed, ' + n('warn') + ' warnings, ' + n('fail') + ' failures (' + n('n/a') + ' not applicable). ' +
      'The checks test each file against itself (totals, values), against independent records (AMFI category AUM, Groww, the daily NAV) and against SEBI\u2019s limits. The strongest test is G2: the book, held still, is replayed on its stocks\u2019 daily prices and compared with the NAV the fund actually reported.';
  });
  dash.draw('cSum', (el) => {
    const D = cData(); if (!D) { failNote(el, dash.data('audit_checks').status); return; }
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const [t, l] of [['Check', 1], ['What it tests', 1], ['Books tested', 0], ['OK', 0], ['Warn', 0], ['Fail', 0]]) { const th = document.createElement('th'); th.textContent = t; if (l) th.className = 'l'; h.append(th); }
    const tb = tbl.createTBody();
    for (const k of Object.keys(C_WHAT)) {
      const x = D.C.filter((r) => r.check === k && r.status !== 'n/a'); if (!x.length) continue;
      const tr = tb.insertRow(); const a = (t, c) => { const td = tr.insertCell(); td.className = c; td.textContent = t; return td; };
      a(k, 'l'); const w = a(C_WHAT[k], 'l w'); w.style.whiteSpace = 'normal'; a(String(x.length), 'n');
      for (const s of ['ok', 'warn', 'fail']) { const td = tr.insertCell(); td.className = 'n'; const c = x.filter((r) => r.status === s).length; if (c) cTag(td, s, String(c)); else td.textContent = '0'; }
    }
    el.replaceChildren(tbl);
  });
  dash.draw('cCover', (el) => {
    const D = cData(); if (!D || !D.V.length) { failNote(el, dash.data('audit_cover').status); return; }
    const fams = [...new Set(D.V.map((r) => r.family))], mons = [...new Set(D.V.map((r) => r.month))].sort().filter((m) => D.V.some((r) => r.month === m && num(r.amfi_aum_cr) > 0));
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    const th0 = document.createElement('th'); th0.textContent = 'Family'; th0.className = 'l'; h.append(th0);
    for (const m of mons) { const th = document.createElement('th'); th.textContent = fmtMon(parseDate(m + '-01')); h.append(th); }
    const tb = tbl.createTBody();
    for (const f of fams) {
      const tr = tb.insertRow(); const td0 = tr.insertCell(); td0.className = 'l'; td0.textContent = f;
      for (const m of mons) {
        const r = D.V.find((x) => x.family === f && x.month === m); const td = tr.insertCell(); td.className = 'n';
        if (!r || !(num(r.amfi_aum_cr) > 0)) { td.textContent = ''; continue; }
        if (!(num(r.books) > 0)) { td.textContent = 'no book'; td.style.color = 'var(--color-fg-muted)'; td.title = 'none of the ' + r.schemes + ' strategies’ books for this month is held (not disclosed yet, or the AMC publishes every other month)'; continue; }
        cTag(td, r.status, f0(num(r.cover_pct)) + '%');
        td.title = r.books + ' of ' + r.schemes + ' strategies held; books \u20b9' + f0(num(r.held_cr)) + ' cr vs AMFI \u20b9' + f0(num(r.amfi_aum_cr)) + ' cr';
      }
    }
    const n = document.createElement('p'); n.className = 'note';
    n.textContent = 'Net assets of the books we hold, as % of AMFI\u2019s own category AUM for that month-end. About 100% means every strategy is held and its net assets are read right; below means books are missing that month (hover for counts); above 103% would mean a book counted twice or a units error.';
    el.replaceChildren(tbl, n);
  });
  dash.draw('cFam', (el) => {
    const D = cData(); if (!D) return; const have = new Set(D.B.map((r) => r.category));
    el.replaceChildren(...S_FAMS.filter((f) => have.has(f)).map((f) => { const b = document.createElement('button'); b.type = 'button'; b.dataset.cfam = f; b.textContent = f.replace(' long-short', ''); b.className = f === CS.fam ? 'on' : ''; b.setAttribute('aria-pressed', f === CS.fam ? 'true' : 'false'); return b; }));
  });
  dash.draw('cGrid', (el) => {
    const D = cData(); if (!D) { failNote(el, dash.data('audit_books').status); return; }
    const B = D.B.filter((r) => r.category === CS.fam); const mons = [...new Set(B.map((r) => r.mon))].sort();
    const strat = d3.groups(B, (r) => r.code).sort((a, b) => (a[1][0].brand < b[1][0].brand ? -1 : 1));
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    const th0 = document.createElement('th'); th0.textContent = 'Strategy'; th0.className = 'l'; h.append(th0);
    for (const m of mons) { const th = document.createElement('th'); th.textContent = fmtMon(parseDate(m + '-01')); h.append(th); }
    const tb = tbl.createTBody();
    for (const [code, v] of strat) {
      const tr = tb.insertRow(); const td0 = tr.insertCell(); td0.className = 'l'; td0.textContent = v[0].brand + ' \u00b7 ' + code;
      for (const m of mons) {
        const r = v.find((x) => x.mon === m); const td = tr.insertCell(); td.className = 'n';
        if (!r) { td.textContent = ''; continue; }
        const txt = r.status === 'ok' ? C_ICON.ok : (r.n_fail ? '\u2715 ' + r.n_fail + ' fail' : '') + (r.n_fail && r.n_warn ? ', ' : '') + (r.n_warn ? '! ' + r.n_warn + ' warn' : '');
        cTag(td, r.status, txt); td.dataset.cbook = r.code + '|' + r.asof; td.style.cursor = 'pointer';
        if (r.source !== 'official') { const g = document.createElement('span'); g.textContent = ' G'; g.title = 'Groww copy of the AMC disclosure'; g.style.color = 'var(--color-fg-muted)'; td.append(g); }
        if (CS.book === td.dataset.cbook) td.style.background = 'rgba(37,125,224,.10)';
      }
    }
    const n = document.createElement('p'); n.className = 'note'; n.textContent = 'Click a cell for every check on that book. G = read from Groww\u2019s copy of the AMC disclosure (no quantities), not the AMC file.';
    el.replaceChildren(tbl, n);
  });
  dash.draw('cBook', (el) => {
    const D = cData(); if (!D) return;
    const cand = D.B.filter((r) => r.category === CS.fam);
    if (!CS.book || !D.by.has(CS.book)) { const w = cand.filter((r) => r.status !== 'ok').sort((a, b) => b.n_fail - a.n_fail || b.n_warn - a.n_warn)[0] || cand[0]; CS.book = w ? w.code + '|' + w.asof : ''; }
    const X = D.by.get(CS.book) || []; if (!X.length) { el.textContent = '\u2014'; return; }
    const hd = document.createElement('p'); hd.className = 'note'; hd.style.fontWeight = 600;
    hd.textContent = X[0].brand + ' \u00b7 ' + X[0].category + ' \u00b7 ' + X[0].code + ' \u00b7 book of ' + fmtDate(parseDate(X[0].asof)) + ' \u00b7 ' + (X[0].source === 'official' ? 'AMC file' : 'Groww copy of the AMC disclosure');
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const [t, l] of [['Check', 1], ['Status', 1], ['Value', 0], ['Limit', 1], ['Finding', 1]]) { const th = document.createElement('th'); th.textContent = t; if (l) th.className = 'l'; h.append(th); }
    const tb = tbl.createTBody();
    for (const r of X.slice().sort((a, b) => (a.check < b.check ? -1 : 1))) {
      const tr = tb.insertRow(); const a = (t, c) => { const td = tr.insertCell(); td.className = c; td.textContent = t == null ? '' : String(t); return td; };
      a(r.check + ' ' + r.name, 'l'); const s = tr.insertCell(); s.className = 'l'; cTag(s, r.status); a(r.value, 'n'); a(r.limit, 'l'); const w = a(r.detail, 'l w'); w.style.whiteSpace = 'normal';
    }
    el.replaceChildren(hd, tbl);
  });
  dash.draw('cList', (el) => {
    const D = cData(); if (!D) { failNote(el, dash.data('audit_checks').status); return; }
    const X = D.C.filter((r) => (CS.st === 'fail' ? r.status === 'fail' : r.status === 'fail' || r.status === 'warn')).sort((a, b) => (a.status === b.status ? (a.check < b.check ? -1 : a.check > b.check ? 1 : a.asof < b.asof ? 1 : -1) : a.status === 'fail' ? -1 : 1));
    const tbl = document.createElement('table'); const h = tbl.createTHead().insertRow();
    for (const [t, l] of [['Status', 1], ['Check', 1], ['Strategy', 1], ['Family', 1], ['Book', 1], ['Source', 1], ['Finding', 1]]) { const th = document.createElement('th'); th.textContent = t; if (l) th.className = 'l'; h.append(th); }
    const tb = tbl.createTBody();
    for (const r of X) {
      const tr = tb.insertRow(); const a = (t, c) => { const td = tr.insertCell(); td.className = c; td.textContent = t == null ? '' : String(t); return td; };
      const s = tr.insertCell(); s.className = 'l'; cTag(s, r.status); a(r.check + ' ' + r.name, 'l'); a(r.brand + ' \u00b7 ' + r.code, 'l'); a(r.category, 'l'); a(fmtMon(parseDate(r.asof)), 'l'); a(r.source === 'official' ? 'AMC file' : 'Groww', 'l');
      const w = a(r.detail, 'l w'); w.style.whiteSpace = 'normal';
    }
    const n = document.createElement('p'); n.className = 'note'; n.textContent = X.length + ' findings.';
    el.replaceChildren(tbl, n);
  });
  root && root.addEventListener('click', (ev) => {
    const fb = ev.target.closest('button[data-cfam]');
    if (fb) { CS.fam = fb.dataset.cfam; CS.book = ''; for (const n of ['cFam', 'cGrid', 'cBook']) dash.draw(n); return; }
    const cb = ev.target.closest('td[data-cbook]');
    if (cb) { CS.book = cb.dataset.cbook; dash.draw('cGrid'); dash.draw('cBook'); const h2 = root.querySelector('#c-book-h'); if (h2) h2.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    const sb = ev.target.closest('button[data-cst]');
    if (sb) { CS.st = sb.dataset.cst; for (const x of root.querySelectorAll('#c-st button')) { x.classList.toggle('on', x === sb); x.setAttribute('aria-pressed', x === sb ? 'true' : 'false'); } dash.draw('cList'); }
  });
  // view switch: #summary shows the family summary; anything else shows the dashboard (redrawn so charts size to the page)
  function setView() {
    if (!root) return;
    const v = location.hash === '#summary' ? 'summary' : location.hash === '#monthly' ? 'monthly' : location.hash === '#ledgers' ? 'ledgers' : location.hash === '#attribution' ? 'attribution' : location.hash === '#strategies' ? 'strategies' : location.hash === '#insight' ? 'insight' : location.hash === '#checks' ? 'checks' : '';
    const was = root.dataset.view || '';
    if (v) root.dataset.view = v; else delete root.dataset.view;
    if (was === v) return;
    if (!v) { const names = new Set([...root.querySelectorAll('[data-draw]')].map((e) => e.dataset.draw)); for (const n of names) dash.draw(n); }
    if (v === 'attribution') for (const n of ['aTime', 'aHeat', 'aDrill', 'aMonthly']) dash.draw(n);
    if (v === 'checks') for (const n of ['cNote', 'cSum', 'cCover', 'cFam', 'cGrid', 'cBook', 'cList']) dash.draw(n);
    if (v === 'insight') for (const n of ['iNote', 'iCover', 'iFam', 'iMon', 'iCmp', 'iFundSel', 'iCard', 'iProf', 'iBets', 'iHist', 'iMethod']) dash.draw(n);
    if (v === 'strategies') for (const n of ['sNote', 'sFam', 'sMon', 'sMap', 'sFundSel', 'sFund', 'sHist', 'sSlSel', 'sLines', 'sMethod']) dash.draw(n);
    if (v === 'monthly') for (const n of ['mCat', 'mAum', 'mPeers', 'mFundSel', 'mFundNote', 'mCash', 'mCap', 'mFno', 'mNet', 'mStrat']) dash.draw(n);
    window.scrollTo(0, 0);
  }
  root && root.addEventListener('click', (ev) => {
    const lt = ev.target.closest('button[data-ltab]');
    if (lt) { LS.tab = lt.dataset.ltab; LS.sort = null; for (const x of root.querySelectorAll('#l-tab button')) { x.classList.toggle('on', x === lt); x.setAttribute('aria-pressed', x === lt ? 'true' : 'false'); } dash.draw('lNote'); dash.draw('lTable'); return; }
    const mc = ev.target.closest('button[data-mcat]');
    if (mc) { MS.cat = mc.dataset.mcat; MS.fund = null; for (const n of ['mCat', 'mAum', 'mPeers', 'mFundSel', 'mFundNote', 'mCash', 'mCap', 'mFno', 'mNet', 'mStrat']) dash.draw(n); return; }
    const mb = ev.target.closest('button[data-mbasis]');
    if (mb) { MS.basis = mb.dataset.mbasis; for (const x of root.querySelectorAll('#m-basis button')) { x.classList.toggle('on', x === mb); x.setAttribute('aria-pressed', x === mb ? 'true' : 'false'); } dash.draw('mCash'); dash.draw('mCap'); return; }
    const ml = ev.target.closest('button[data-mlayout]');
    if (ml) { MS.layout = ml.dataset.mlayout; for (const x of root.querySelectorAll('#m-layout button')) { x.classList.toggle('on', x === ml); x.setAttribute('aria-pressed', x === ml ? 'true' : 'false'); } dash.draw('mPeers'); return; }
    const b = ev.target.closest('button[data-mscale]');
    if (b) { MS.scale = b.dataset.mscale; for (const x of root.querySelectorAll('#m-scale button')) { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); } dash.draw('mAum'); return; }
    const a = ev.target.closest('a[data-view]'); if (!a) return;
    ev.preventDefault();
    if (a.dataset.view !== 'dashboard') location.hash = a.dataset.view;
    else history.pushState('', document.title, location.pathname + location.search), setView();
  });
  const lq = root && root.querySelector('#l-q'); if (lq) { let t = null; lq.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { LS.q = lq.value.trim(); dash.draw('lTable'); }, 200); }); }
  const mm = root && root.querySelector('#m-metric'); if (mm) mm.addEventListener('change', () => { MS.metric = mm.value; dash.draw('mPeers'); });
  window.addEventListener('hashchange', setView);
  setView();
})();
