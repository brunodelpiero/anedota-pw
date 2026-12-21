'use strict';
// Painel DEV + dashboard + presença online + limpeza de contas inativas.
const fs = require('fs');
const os = require('os');
const path = require('path');

module.exports = function (c) {
  const { app, auth, need, db, q, roleOf, rankOf, RANK, DEVS, ADMINS, cleanText, clen, hashPass, checkPass, limited, hit, setting, setSetting, dbPath, engine, hasProfanity } = c;
  const DAY = 86400e3;
  const J = (res, o) => res.json(o);
  const dayKey = (t) => new Date((t || Date.now()) - 3 * 3600e3).toISOString().slice(0, 10); // dia em horário de Brasília

  db.exec(`
CREATE TABLE IF NOT EXISTS visitors (vid TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS visitor_days (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid));
CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, hits INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL, dow INTEGER NOT NULL, vid TEXT NOT NULL, k TEXT NOT NULL, n TEXT NOT NULL, dev TEXT NOT NULL, lg INTEGER NOT NULL, ref TEXT);
CREATE INDEX IF NOT EXISTS idx_ev_day ON events(day, k);
CREATE TABLE IF NOT EXISTS overrides (sel TEXT PRIMARY KEY, html TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT);
`);

  const staff = (req, res, next) => (rankOf(req.user) > 0 ? next() : res.status(403).json({ error: 'proibido', message: 'Somente a equipe pode ver isto.' }));
  const devMar = (req, res, next) => { const r = roleOf(req.user.username, req.user.role); return r === 'dev' || r === 'marechal' ? next() : res.status(403).json({ error: 'proibido', message: 'Somente o DEV e o Marechal podem usar isto.' }); };
  const isDevAcc = (u) => DEVS.has(String(u.username).toLowerCase());
  const dev = (req, res, next) => (roleOf(req.user.username, req.user.role) === 'dev' ? next() : res.status(403).json({ error: 'proibido', message: 'Somente o DEV pode usar isto.' }));

  // ---------- presença / acessos ----------
  const online = new Map(); // vid -> { t, uid }
  const ONLINE_MS = 75e3;
  let peak = { n: Number(setting('peak_online', '0')) || 0, at: Number(setting('peak_at', '0')) || 0 };
  const VID = /^[A-Za-z0-9-]{8,48}$/;
  function sweep() { const lim = Date.now() - ONLINE_MS; for (const [k, v] of online) if (v.t < lim) online.delete(k); }
  setInterval(sweep, 30e3).unref();

  const insVisitor = db.prepare('INSERT OR IGNORE INTO visitors (vid, first_seen, last_seen, hits) VALUES (?,?,?,0)');
  const updVisitor = db.prepare('UPDATE visitors SET last_seen = ?, hits = hits + ? WHERE vid = ?');
  const insDay = db.prepare('INSERT OR IGNORE INTO visitor_days (day, vid) VALUES (?,?)');
  const incDaily = db.prepare('INSERT INTO daily (day, hits) VALUES (?,1) ON CONFLICT(day) DO UPDATE SET hits = hits + 1');
  const hbLimit = new Map();

  app.post('/api/hb', auth, (req, res) => {
    const b = req.body || {};
    if (typeof b.vid !== 'string' || !VID.test(b.vid)) return res.json({ ok: false });
    const now = Date.now();
    const lastHb = hbLimit.get(b.vid) || 0;
    if (now - lastHb < 8e3 && !b.first) return res.json({ ok: true });
    hbLimit.set(b.vid, now);
    if (hbLimit.size > 5000) { const lim = now - 120e3; for (const [k, v] of hbLimit) if (v < lim) hbLimit.delete(k); }
    try {
      insVisitor.run(b.vid, now, now);
      updVisitor.run(now, b.first ? 1 : 0, b.vid);
      insDay.run(dayKey(now), b.vid);
      if (b.first) incDaily.run(dayKey(now));
    } catch (e) { console.error('hb:', e.message); }
    online.set(b.vid, { t: now, uid: req.user ? req.user.id : null });
    sweep();
    if (online.size > peak.n) { peak = { n: online.size, at: now }; try { setSetting('peak_online', peak.n); setSetting('peak_at', peak.at); } catch (e) { /* ignore */ } }
    res.json({ ok: true });
  });

  // ---------- site público (banner, travas, edições) ----------

  // Status dos servidores do jogo (teste de conexão TCP, com cache de 30 s). Config: "Nome=host:porta;Nome2=host:porta"
  const netm = require('net');
  let stC = { t: 0, v: [] };
  const probe = (host, port) => new Promise((ok) => {
    const s = netm.connect({ host, port, timeout: 3000 });
    const done = (r) => { s.destroy(); ok(r); };
    s.on('connect', () => done(true)); s.on('timeout', () => done(false)); s.on('error', () => done(false));
  });
  app.get('/api/status', async (req, res) => {
    if (Date.now() - stC.t > 30000) {
      const list = String(setting('status_hosts', 'Ophiucus=200.229.54.130:29000;Cassiopeia=200.229.54.147:29000')).split(';').map((x) => x.trim()).filter(Boolean).slice(0, 6).map((x) => {
        const m = /^(?:([^=]+)=)?\s*([\w.\-]+):(\d{1,5})$/.exec(x); return m ? { n: (m[1] || m[2]).trim(), h: m[2], p: +m[3] } : null;
      }).filter(Boolean);
      stC = { t: Date.now(), v: await Promise.all(list.map(async (o) => ({ n: o.n, on: await probe(o.h, o.p) }))) };
    }
    res.set('Cache-Control', 'no-store').json({ servers: stC.v });
  });

  app.get('/api/site', (req, res) => {
    const rows = db.prepare('SELECT sel, html FROM overrides').all();
    res.json({
      banner: { on: setting('banner_on', '0') === '1', text: setting('banner_text', ''), kind: setting('banner_kind', 'info') },
      registrations: setting('registrations', '1') !== '0',
      posting: setting('posting', '1') !== '0',
      overrides: rows
    });
  });

  // ---------- limpeza de contas inativas ----------
  function candidates() {
    const days = Math.max(30, Number(setting('inactive_days', '90')) || 90);
    const cutoff = Date.now() - days * DAY;
    const rows = db.prepare('SELECT id, username, display, role, created_at, last_seen FROM users WHERE role IS NULL AND COALESCE(last_seen, created_at) < ?').all(cutoff);
    return { days, rows: rows.filter((u) => !DEVS.has(String(u.username).toLowerCase()) && !ADMINS.has(String(u.username).toLowerCase())) };
  }
  function cleanInactive(dry) {
    const { days, rows } = candidates();
    if (dry) return { days, count: rows.length, sample: rows.slice(0, 15).map((u) => u.display) };
    const del = db.prepare('DELETE FROM users WHERE id = ?');
    let n = 0;
    for (const u of rows) { try { del.run(u.id); n++; } catch (e) { console.error('limpeza:', e.message); } }
    setSetting('last_clean', JSON.stringify({ at: Date.now(), n, days }));
    console.log('Limpeza de inativas:', n, 'conta(s) removida(s)');
    return { days, count: n };
  }
  function autoClean() { try { if (setting('autoclean', '1') !== '0') cleanInactive(false); } catch (e) { console.error('autoclean:', e.message); } }
  setTimeout(autoClean, 2 * 60e3).unref();
  setInterval(autoClean, 6 * 3600e3).unref();


  // ---------- eventos anônimos (abas vistas, ferramentas, buscas) ----------
  const insEv = db.prepare('INSERT INTO events (ts, day, hour, dow, vid, k, n, dev, lg, ref) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const PAGE_RE = /^[a-z0-9_-]{1,32}$/;
  const refLabel = (h) => {
    h = String(h || '').toLowerCase().replace(/^www\./, '').slice(0, 60);
    if (!h) return 'Link direto';
    if (/(^|\.)(google|bing|duckduckgo|yahoo|ecosia)\./.test(h)) return 'Busca (Google e outros)';
    if (/discord/.test(h)) return 'Discord';
    if (/(facebook|fb\.com|instagram)/.test(h)) return 'Facebook / Instagram';
    if (/(youtube|youtu\.be)/.test(h)) return 'YouTube';
    if (/(whatsapp|wa\.me)/.test(h)) return 'WhatsApp';
    if (/(twitter|t\.co|x\.com)/.test(h)) return 'X / Twitter';
    if (/(^|\.)comunidadenasideias\.com\.br$/.test(h)) return 'Link direto';
    return h;
  };
  app.post('/api/ev', auth, (req, res) => {
    const b = req.body || {};
    if (typeof b.vid !== 'string' || !VID.test(b.vid)) return res.json({ ok: false });
    const k = b.k;
    if (!['view', 'tool', 'search'].includes(k)) return res.json({ ok: false });
    let n = String(b.n == null ? '' : b.n).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (k === 'view') { n = n.toLowerCase(); if (!PAGE_RE.test(n)) return res.json({ ok: false }); }
    else if (k === 'search') { n = n.toLowerCase(); if (n.length < 3) return res.json({ ok: false }); }
    else if (!n) return res.json({ ok: false });
    if (limited('ev:' + b.vid, 120, 60e3) || limited('evip:' + req.ip, 600, 60e3)) return res.json({ ok: false });
    hit('ev:' + b.vid); hit('evip:' + req.ip);
    const now = Date.now(); const br = new Date(now - 3 * 3600e3);
    try { insEv.run(now, dayKey(now), br.getUTCHours(), br.getUTCDay(), b.vid, k, n, b.d === 'm' ? 'm' : 'd', req.user ? 1 : 0, k === 'view' && b.r !== undefined ? refLabel(b.r) : null); } catch (e) { console.error('ev:', e.message); }
    res.json({ ok: true });
  });
  setInterval(() => { try { db.prepare('DELETE FROM events WHERE ts < ?').run(Date.now() - 400 * DAY); } catch (e) { /* ignore */ } }, 6 * 3600e3).unref();

  // ---------- dashboard com filtros (equipe) ----------
  const DAYRE = /^\d{4}-\d{2}-\d{2}$/;
  const addDays = (d, k) => new Date(Date.parse(d + 'T12:00:00Z') + k * DAY).toISOString().slice(0, 10);
  app.get('/api/admin/dash', auth, need, staff, (req, res) => {
    const Q = req.query || {};
    const today = dayKey(Date.now());
    let to = DAYRE.test(Q.to) ? Q.to : today; let from = DAYRE.test(Q.from) ? Q.from : addDays(to, -6);
    if (from > to) from = to;
    if (Date.parse(to) - Date.parse(from) > 366 * DAY) from = addDays(to, -366);
    const len = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
    const F = { dev: ['m', 'd'].includes(Q.dev) ? Q.dev : '', who: ['l', 'v'].includes(Q.who) ? Q.who : '', page: PAGE_RE.test(String(Q.page || '')) ? Q.page : '', day: DAYRE.test(Q.day) && Q.day >= from && Q.day <= to ? Q.day : '' };
    const W = (f, ex, a, b) => {
      let c = 'day >= ? AND day <= ?'; const p = [a, b];
      if (f.dev && ex !== 'dev') { c += ' AND dev = ?'; p.push(f.dev); }
      if (f.who && ex !== 'who') { c += ' AND lg = ?'; p.push(f.who === 'l' ? 1 : 0); }
      if (f.page && ex !== 'page') { c += ' AND n = ?'; p.push(f.page); }
      if (f.day && ex !== 'day') { c += ' AND day = ?'; p.push(f.day); }
      return [c, p];
    };
    const all = (sql, ex, kind, extra) => { const [c, p] = W(F, ex, from, to); return db.prepare(sql.replace('{W}', c + (kind ? " AND k = '" + kind + "'" : ''))).all(...p, ...(extra || [])); };
    const one = (sql, f, a, b, kind) => { const [c, p] = W(f, '', a, b); return db.prepare(sql.replace('{W}', c + (kind ? " AND k = '" + kind + "'" : ''))).get(...p); };
    const nn = (v) => Number(v || 0);
    const pFrom = addDays(from, -len), pTo = addDays(from, -1);
    const kp = (a, b, f) => {
      const v = one("SELECT COUNT(DISTINCT vid) AS u, COUNT(*) AS c FROM events WHERE {W}", f, a, b, 'view');
      const t = one("SELECT COUNT(*) AS c FROM events WHERE {W}", f, a, b, 'tool');
      const s = one("SELECT COUNT(*) AS c FROM events WHERE {W}", f, a, b, 'search');
      const lo = f.day ? f.day : a, hi = f.day ? f.day : b;
      const t0 = Date.parse(lo + 'T00:00:00-03:00'), t1 = Date.parse(hi + 'T00:00:00-03:00') + DAY;
      return { visitors: nn(v.u), views: nn(v.c), per_visit: v.u ? Math.round(v.c / v.u * 10) / 10 : 0, tools: nn(t.c), searches: nn(s.c),
        accounts: nn(db.prepare('SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ?').get(t0, t1).n),
        comments: nn(db.prepare('SELECT COUNT(*) AS n FROM comments WHERE created_at >= ? AND created_at < ?').get(t0, t1).n) + nn(db.prepare('SELECT COUNT(*) AS n FROM replies WHERE created_at >= ? AND created_at < ?').get(t0, t1).n) };
    };
    const cur = kp(from, to, F);
    const prev = F.day ? null : kp(pFrom, pTo, { ...F, day: '' });
    // série diária
    const ser = new Map();
    for (const r of all("SELECT day, COUNT(DISTINCT vid) AS u, COUNT(*) AS c FROM events WHERE {W} GROUP BY day", 'day', 'view')) ser.set(r.day, r);
    const hasEv = new Set(db.prepare('SELECT DISTINCT day FROM events WHERE day >= ? AND day <= ?').all(from, to).map((r) => r.day));
    const filtered = !!(F.dev || F.who || F.page);
    const series = [];
    for (let i = 0; i < len; i++) {
      const d = addDays(from, i); const r = ser.get(d);
      if (!hasEv.has(d) && !filtered) {
        const lu = nn(db.prepare('SELECT COUNT(*) AS n FROM visitor_days WHERE day = ?').get(d).n), lh = nn((db.prepare('SELECT hits FROM daily WHERE day = ?').get(d) || {}).hits);
        series.push({ day: d, visitors: lu, views: lh, legacy: true });
      } else series.push({ day: d, visitors: r ? nn(r.u) : 0, views: r ? nn(r.c) : 0 });
    }
    const pages = all("SELECT n, COUNT(*) AS c, COUNT(DISTINCT vid) AS u FROM events WHERE {W} GROUP BY n ORDER BY c DESC LIMIT 25", 'page', 'view');
    const heat = all("SELECT dow, hour, COUNT(*) AS c FROM events WHERE {W} GROUP BY dow, hour", 'day', 'view');
    const tools = all("SELECT n, COUNT(*) AS c FROM events WHERE {W} GROUP BY n ORDER BY c DESC LIMIT 20", '', 'tool');
    const searches = all("SELECT n, COUNT(*) AS c FROM events WHERE {W} GROUP BY n ORDER BY c DESC LIMIT 20", '', 'search');
    const devs = all("SELECT dev AS n, COUNT(DISTINCT vid) AS u FROM events WHERE {W} GROUP BY dev", 'dev', 'view');
    const whos = all("SELECT lg AS n, COUNT(DISTINCT vid) AS u FROM events WHERE {W} GROUP BY lg", 'who', 'view');
    const refs = all("SELECT ref AS n, COUNT(*) AS c FROM events WHERE {W} AND ref IS NOT NULL GROUP BY ref ORDER BY c DESC LIMIT 12", '', 'view');
    const first = db.prepare('SELECT MIN(day) AS d FROM events').get().d || null;
    res.json({ from, to, len, filters: F, kpi: cur, prev, series, pages, heat, tools, searches, devs, whos, refs, first_event_day: first, now: Date.now() });
  });

  // ---------- dashboard (equipe) ----------
  app.get('/api/admin/stats', auth, need, staff, (req, res) => {
    sweep();
    const now = Date.now();
    const n = (sql, ...a) => Number(db.prepare(sql).get(...a).n);
    const today = dayKey(now);
    const series = [];
    for (let i = 13; i >= 0; i--) {
      const d = dayKey(now - i * DAY);
      series.push({ day: d, uniques: n('SELECT COUNT(*) AS n FROM visitor_days WHERE day = ?', d), hits: (db.prepare('SELECT hits FROM daily WHERE day = ?').get(d) || { hits: 0 }).hits });
    }
    const roles = {};
    for (const r of db.prepare('SELECT username, role FROM users WHERE role IS NOT NULL').all()) { const k = roleOf(r.username, r.role); if (k) roles[k] = (roles[k] || 0) + 1; }
    for (const d of DEVS) { const u = q.userByName.get(d); if (u && !roles.dev) roles.dev = 1; }
    const logged = new Set(); for (const v of online.values()) if (v.uid) logged.add(v.uid);
    const cand = candidates();
    let lastClean = null; try { lastClean = JSON.parse(setting('last_clean', 'null')); } catch (e) { /* ignore */ }
    res.json({
      online: { now: online.size, logged: logged.size, peak: peak.n, peak_at: peak.at },
      visits: { total_hits: n('SELECT COALESCE(SUM(hits),0) AS n FROM daily'), unique_total: n('SELECT COUNT(*) AS n FROM visitors'), unique_today: n('SELECT COUNT(*) AS n FROM visitor_days WHERE day = ?', today), hits_today: (db.prepare('SELECT hits FROM daily WHERE day = ?').get(today) || { hits: 0 }).hits, series },
      accounts: {
        total: n('SELECT COUNT(*) AS n FROM users'),
        new_today: n('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', now - DAY),
        new_7d: n('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', now - 7 * DAY),
        new_30d: n('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', now - 30 * DAY),
        active_7d: n('SELECT COUNT(*) AS n FROM users WHERE COALESCE(last_seen, created_at) >= ?', now - 7 * DAY),
        active_30d: n('SELECT COUNT(*) AS n FROM users WHERE COALESCE(last_seen, created_at) >= ?', now - 30 * DAY),
        inactive: cand.rows.length, inactive_days: cand.days, roles
      },
      content: { comments: n('SELECT COUNT(*) AS n FROM comments'), topics: n('SELECT COUNT(*) AS n FROM topics'), replies: n('SELECT COUNT(*) AS n FROM replies'), suggestions_pending: n("SELECT COUNT(*) AS n FROM suggestions WHERE status = 'pending'"), suggestions_total: n('SELECT COUNT(*) AS n FROM suggestions') },
      cleanup: { auto: setting('autoclean', '1') !== '0', last: lastClean },
      now
    });
  });

  // ---------- ferramentas do DEV ----------
  app.post('/api/dev/clean', auth, need, dev, (req, res) => res.json(cleanInactive(!!(req.body && req.body.dry))));

  const SETTINGS = {
    banner_on: (v) => (v ? '1' : '0'),
    banner_text: (v) => cleanText(String(v)).slice(0, 300),
    banner_kind: (v) => (['info', 'aviso', 'ok'].includes(v) ? v : 'info'),
    registrations: (v) => (v ? '1' : '0'),
    posting: (v) => (v ? '1' : '0'),
    autoclean: (v) => (v ? '1' : '0'),
    terminal: (v) => (v ? '1' : '0'),
    status_hosts: (v) => String(v || '').replace(/[^\w.:;=\- ]/g, '').slice(0, 400),
    inactive_days: (v) => String(Math.min(3650, Math.max(30, parseInt(v, 10) || 90)))
  };
  app.get('/api/dev/settings', auth, need, dev, (req, res) => {
    const o = {}; for (const k of Object.keys(SETTINGS)) o[k] = setting(k, k === 'registrations' || k === 'posting' || k === 'autoclean' ? '1' : (k === 'inactive_days' ? '90' : (k === 'banner_kind' ? 'info' : (k === 'status_hosts' ? 'Ophiucus=200.229.54.130:29000;Cassiopeia=200.229.54.147:29000' : '0'))));
    res.json({ settings: o });
  });
  app.post('/api/dev/settings', auth, need, dev, (req, res) => {
    const b = req.body || {};
    for (const k of Object.keys(b)) if (SETTINGS[k]) setSetting(k, SETTINGS[k](b[k]));
    res.json({ ok: true });
  });

  function cleanHtml(h) {
    return String(h).slice(0, 4000).split(/(<\/?[a-zA-Z0-9]+[^>]*>)/g).map((p) => {
      const m = /^<(\/?)([a-zA-Z0-9]+)[^>]*>$/.exec(p);
      if (m) { const t = m[2].toLowerCase(); if (['b', 'i', 'em', 'strong'].includes(t)) return m[1] ? `</${t}>` : `<${t}>`; if (t === 'br') return '<br>'; return ''; }
      return p.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/&(?!(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
    }).join('').trim();
  }
  app.get('/api/dev/overrides', auth, need, devMar, (req, res) => res.json({ overrides: db.prepare('SELECT sel, html, updated_at, updated_by FROM overrides ORDER BY updated_at DESC LIMIT 500').all() }));
  app.post('/api/dev/override', auth, need, devMar, (req, res) => {
    const b = req.body || {};
    if (typeof b.sel !== 'string' || b.sel.length > 400 || !/^#[\w-]+( > [a-z0-9]+:nth-child\(\d+\))*$/.test(b.sel)) return res.status(400).json({ error: 'dados_invalidos', message: 'Local inválido.' });
    const html = cleanHtml(b.html || '');
    if (!html) return res.status(400).json({ error: 'dados_invalidos', message: 'O texto não pode ficar vazio.' });
    db.prepare('INSERT INTO overrides (sel, html, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(sel) DO UPDATE SET html = excluded.html, updated_at = excluded.updated_at, updated_by = excluded.updated_by').run(b.sel, html, Date.now(), req.user.display);
    res.json({ ok: true, html });
  });
  app.post('/api/dev/override/delete', auth, need, devMar, (req, res) => {
    db.prepare('DELETE FROM overrides WHERE sel = ?').run(String((req.body || {}).sel || ''));
    res.json({ ok: true });
  });

  // usuários
  app.get('/api/dev/users', auth, need, devMar, (req, res) => {
    const s = String(req.query.q || '').trim().slice(0, 16).replace(/[%_]/g, '');
    const col = req.query.sort === 'last' ? 'COALESCE(last_seen, created_at)' : 'created_at';
    const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
    const rows = db.prepare("SELECT id, username, display, role, created_at, last_seen FROM users WHERE (? = '' OR username LIKE ?) ORDER BY " + col + ' ' + dir + ', id ' + dir + ' LIMIT 500').all(s, '%' + s + '%');
    const meDev = roleOf(req.user.username, req.user.role) === 'dev';
    res.json({ users: rows.filter((u) => meDev || !isDevAcc(u)).map((u) => ({ id: u.id, user: u.display, role: roleOf(u.username, u.role), created: u.created_at, last: u.last_seen || u.created_at })) });
  });
  app.post('/api/dev/users/:id/delete', auth, need, devMar, (req, res) => {
    const u = q.userById.get(parseInt(req.params.id, 10) || 0);
    if (!u) return res.status(404).json({ error: 'nao_encontrado' });
    if (isDevAcc(u) || u.id === req.user.id) return res.status(400).json({ error: 'proibido', message: 'Esta conta não pode ser excluída.' });
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    res.json({ ok: true });
  });
  app.post('/api/dev/users/:id/password', auth, need, devMar, async (req, res) => {
    const u = q.userById.get(parseInt(req.params.id, 10) || 0);
    const p = String((req.body || {}).password || '');
    if (!u) return res.status(404).json({ error: 'nao_encontrado' });
    if (isDevAcc(u) && roleOf(req.user.username, req.user.role) !== 'dev') return res.status(403).json({ error: 'proibido', message: 'Você não pode mexer na conta do DEV.' });
    if (p.length < 4 || p.length > 128) return res.status(400).json({ error: 'dados_invalidos', message: 'A senha deve ter de 4 a 128 caracteres.' });
    q.setPass.run(await hashPass(p), u.id);
    q.delUserSess.run(u.id);
    res.json({ ok: true });
  });

  // moderação: itens recentes
  app.get('/api/dev/recent', auth, need, staff, (req, res) => {
    const com = db.prepare('SELECT c.id, c.page, c.text, c.created_at, u.display FROM comments c JOIN users u ON u.id = c.user_id ORDER BY c.id DESC LIMIT 30').all();
    const top = db.prepare('SELECT t.id, t.title, t.created_at, u.display FROM topics t JOIN users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 20').all();
    res.json({ comments: com, topics: top });
  });

  // servidor + backup
  app.get('/api/dev/server', auth, need, dev, (req, res) => {
    let size = 0; try { size = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }
    res.json({ node: process.version, engine, uptime: Math.round(process.uptime()), mem_mb: Math.round(process.memoryUsage().rss / 1048576), db_mb: Math.round(size / 1048576 * 100) / 100, db_path: dbPath, platform: os.platform() });
  });
  app.get('/api/dev/backup', auth, need, dev, (req, res) => {
    const tmp = path.join(os.tmpdir(), `anedota-backup-${Date.now()}.db`);
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const name = `anedota-backup-${dayKey()}.db`;
      res.download(tmp, name, () => { fs.unlink(tmp, () => {}); });
    } catch (e) { console.error('backup:', e.message); res.status(500).json({ error: 'erro', message: 'Não foi possível gerar o backup.' }); }
  });

  // ---------- atualização do site pelo painel (upload do index.html) ----------
  const SITE_DIR = path.join(path.dirname(dbPath), 'site');
  const CUR = path.join(SITE_DIR, 'current.html');
  const KEEP = 6;
  const vid_ = (f) => /^v-\d{10,14}\.html$/.test(f);
  function listVersions() {
    try { return fs.readdirSync(SITE_DIR).filter(vid_).sort().reverse().map((f) => { const st = fs.statSync(path.join(SITE_DIR, f)); return { id: f.slice(2, -5), size: st.size, at: st.mtimeMs }; }); } catch (e) { return []; }
  }
  function activeId() { try { return fs.readFileSync(path.join(SITE_DIR, 'active.txt'), 'utf8').trim(); } catch (e) { return ''; } }
  app.get(['/', '/index.html'], (req, res, next) => {
    if (!fs.existsSync(CUR)) return next();
    res.set('Cache-Control', 'no-cache');
    res.sendFile(CUR, (err) => { if (err && !res.headersSent) next(); });
  });
  app.get('/api/dev/site', auth, need, dev, (req, res) => res.json({ custom: fs.existsSync(CUR), active: activeId(), versions: listVersions() }));
  app.get('/api/dev/site/current', auth, need, dev, (req, res) => {
    const f = fs.existsSync(CUR) ? CUR : path.join(__dirname, 'public', 'index.html');
    res.download(f, 'index.html');
  });
  app.post('/api/dev/site/upload', auth, need, dev, (req, res) => {
    const h = (req.body || {}).html;
    if (typeof h !== 'string' || h.length < 5000) return res.status(400).json({ error: 'dados_invalidos', message: 'Arquivo vazio ou pequeno demais.' });
    if (!/<\/html>\s*$/i.test(h) || !h.includes('anedotaAuth') || !h.includes('/api/')) return res.status(400).json({ error: 'dados_invalidos', message: 'Este arquivo não parece ser o site do Anedota PW (faltam login/API). Nada foi alterado.' });
    try {
      fs.mkdirSync(SITE_DIR, { recursive: true });
      const id = String(Date.now());
      fs.writeFileSync(path.join(SITE_DIR, `v-${id}.html`), h);
      fs.copyFileSync(path.join(SITE_DIR, `v-${id}.html`), CUR);
      fs.writeFileSync(path.join(SITE_DIR, 'active.txt'), id);
      listVersions().slice(KEEP).forEach((v) => { try { fs.unlinkSync(path.join(SITE_DIR, `v-${v.id}.html`)); } catch (e) { /* ignore */ } });
      res.json({ ok: true, id, size: h.length });
    } catch (e) { console.error('upload site:', e.message); res.status(500).json({ error: 'erro', message: 'Não foi possível salvar o arquivo.' }); }
  });
  app.post('/api/dev/site/restore', auth, need, dev, (req, res) => {
    const id = String((req.body || {}).id || '');
    try {
      if (id === 'original') { try { fs.unlinkSync(CUR); } catch (e) { /* ignore */ } try { fs.unlinkSync(path.join(SITE_DIR, 'active.txt')); } catch (e) { /* ignore */ } return res.json({ ok: true }); }
      if (!/^\d{10,14}$/.test(id)) return res.status(400).json({ error: 'dados_invalidos' });
      const f = path.join(SITE_DIR, `v-${id}.html`);
      if (!fs.existsSync(f)) return res.status(404).json({ error: 'nao_encontrado', message: 'Versão não encontrada.' });
      fs.copyFileSync(f, CUR); fs.writeFileSync(path.join(SITE_DIR, 'active.txt'), id);
      res.json({ ok: true });
    } catch (e) { console.error('restore site:', e.message); res.status(500).json({ error: 'erro' }); }
  });

  // ---------- terminal (somente DEV, desligado por padrão) ----------
  db.exec('CREATE TABLE IF NOT EXISTS term_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, cmd TEXT NOT NULL, at INTEGER NOT NULL)');
  const { exec } = require('child_process');
  const APP_DIR = path.resolve(__dirname);
  app.get('/api/dev/term/status', auth, need, dev, (req, res) => res.json({ on: setting('terminal', '0') === '1', cwd: APP_DIR }));
  app.post('/api/dev/term', auth, need, dev, async (req, res) => {
    if (setting('terminal', '0') !== '1') return res.status(403).json({ error: 'desligado', message: 'O terminal está desligado. Ative em “Site”.' });
    const b = req.body || {};
    const k = 'term:' + req.user.id;
    if (limited(k, 10, 600e3)) return res.status(429).json({ error: 'muitas_tentativas', message: 'Muitas tentativas. Aguarde alguns minutos.' });
    if (typeof b.password !== 'string' || !(await checkPass(b.password, req.user.pass))) { hit(k); return res.status(403).json({ error: 'senha', message: 'Senha incorreta.' }); }
    const cmd = typeof b.cmd === 'string' ? b.cmd.slice(0, 4000) : '';
    if (!cmd.trim()) return res.json({ out: '', cwd: b.cwd || APP_DIR, code: 0 });
    const cwd = typeof b.cwd === 'string' && b.cwd.startsWith('/') && b.cwd.length < 500 && !/[\n\r\0]/.test(b.cwd) ? b.cwd : APP_DIR;
    try { db.prepare('INSERT INTO term_log (user_id, cmd, at) VALUES (?,?,?)').run(req.user.id, cmd, Date.now()); } catch (e) { /* ignore */ }
    const wrapped = 'cd "$APW_CWD" 2>/dev/null || cd "$HOME"; ' + cmd + '\n__rc=$?; echo; echo "__APW_PWD__$(pwd)"; exit $__rc';
    const shell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    exec(wrapped, { shell, cwd: APP_DIR, env: Object.assign({}, process.env, { APW_CWD: cwd, TERM: 'dumb' }), timeout: 60e3, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      let out = String(stdout || ''); let ncwd = cwd;
      const m = /\n?__APW_PWD__(.*)\s*$/.exec(out);
      if (m) { ncwd = m[1].trim() || cwd; out = out.slice(0, m.index); }
      out = (out + (stderr ? (out && !out.endsWith('\n') ? '\n' : '') + stderr : '')).slice(-200000);
      const code = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 1)) : 0;
      res.json({ out, cwd: ncwd, code, timeout: !!(err && err.killed) });
    });
  });
  app.get('/api/dev/term/log', auth, need, dev, (req, res) => res.json({ log: db.prepare('SELECT cmd, at FROM term_log ORDER BY id DESC LIMIT 50').all() }));
};
