'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { hasProfanity } = require('./profanity');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PROD = process.env.NODE_ENV === 'production';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'anedota.db');
const SESSION_DAYS = 30;
const MAX_PROGRESS_BYTES = 200 * 1024;
const KEY_RE = /^anedotapw\.[a-z0-9._-]{1,40}$/;

process.on('uncaughtException', e => { console.error('ERRO FATAL:', e && e.stack || e); process.exit(1); });
process.on('unhandledRejection', e => console.error('PROMESSA REJEITADA:', e));
// Compatibilidade: usa better-sqlite3 quando carrega; senao cai para o SQLite embutido do Node (node:sqlite, Node >= 22.5)
function envolver(d) {
  return {
    pragma: x => d.exec('PRAGMA ' + x),
    exec: x => d.exec(x),
    close: () => d.close(),
    prepare: sql => {
      const st = d.prepare(sql);
      return {
        run: (...a) => { const r = st.run(...a); return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }; },
        get: (...a) => st.get(...a),
        all: (...a) => st.all(...a)
      };
    }
  };
}
function abrirUm(p) {
  if (!process.env.FORCE_NODE_SQLITE) {
    try { const D = require('better-sqlite3'); const d = new D(p); console.log('Motor de banco: better-sqlite3'); return d; }
    catch (e) { console.error('better-sqlite3 indisponivel:', String(e.message).split('\n')[0]); }
  }
  const { DatabaseSync } = require('node:sqlite');
  console.log('Motor de banco: node:sqlite (Node ' + process.version + ')');
  return envolver(new DatabaseSync(p));
}
function abrirBanco() {
  const os = require('os');
  const cand = [process.env.DB_PATH, path.join(__dirname, 'data', 'anedota.db'), path.join(os.homedir(), 'anedota-data', 'anedota.db'), path.join(os.tmpdir(), 'anedota.db')].filter(Boolean);
  for (const p of cand) {
    try { fs.mkdirSync(path.dirname(p), { recursive: true }); const d = abrirUm(p); console.log('Banco aberto em', p); return { d, p }; }
    catch (e) { console.error('Falha ao abrir banco em', p, '->', e.message); }
  }
  throw new Error('Nenhum local gravavel para o banco');
}
const _b = abrirBanco();
const db = _b.d;
try { db.pragma('journal_mode = WAL'); } catch (e) { console.error('WAL indisponivel:', e.message); }
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display TEXT NOT NULL,
  pass TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS topics_last ON topics(last_at DESC);
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS replies_topic ON replies(topic_id, id);
CREATE INDEX IF NOT EXISTS comments_page ON comments(page, id DESC);
CREATE TABLE IF NOT EXISTS progress (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

try {
  const cols = db.prepare('PRAGMA table_info(users)').all();
  if (!cols.some((c) => c.name === 'role')) db.exec('ALTER TABLE users ADD COLUMN role TEXT');
} catch (e) { console.error('Migracao de cargos falhou:', e.message); }
try {
  const cols2 = db.prepare('PRAGMA table_info(users)').all();
  if (!cols2.some((c) => c.name === 'last_seen')) db.exec('ALTER TABLE users ADD COLUMN last_seen INTEGER');
} catch (e) { console.error('Migracao last_seen falhou:', e.message); }
try {
  const cols3 = db.prepare('PRAGMA table_info(users)').all();
  if (!cols3.some((c) => c.name === 'editor')) db.exec('ALTER TABLE users ADD COLUMN editor INTEGER NOT NULL DEFAULT 0');
} catch (e) { console.error('Migracao editor falhou:', e.message); }
db.exec('CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
const _gs = db.prepare('SELECT v FROM settings WHERE k = ?'), _ss = db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
const _sc = new Map();
function setting(k, d) { if (_sc.has(k)) return _sc.get(k); const r = _gs.get(k); const v = r ? r.v : String(d); _sc.set(k, v); return v; }
function setSetting(k, v) { v = String(v); _ss.run(k, v); _sc.set(k, v); }

db.exec(`
CREATE TABLE IF NOT EXISTS suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_by INTEGER,
  decided_at INTEGER,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_sug_status ON suggestions(status, id);
`);

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  insUser: db.prepare('INSERT INTO users (username, display, pass, created_at) VALUES (?,?,?,?)'),
  setPass: db.prepare('UPDATE users SET pass = ? WHERE id = ?'),
  delUser: db.prepare('DELETE FROM users WHERE id = ?'),
  insSess: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)'),
  getSess: db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?'),
  delSess: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  delUserSess: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  delOtherSess: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
  purge: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  insCom: db.prepare('INSERT INTO comments (page, user_id, text, created_at) VALUES (?,?,?,?)'),
  listCom: db.prepare('SELECT c.id, c.user_id, c.text, c.created_at, u.display, u.username AS uname, u.role, u.editor FROM comments c JOIN users u ON u.id = c.user_id WHERE c.page = ? AND (? IS NULL OR c.id < ?) ORDER BY c.id DESC LIMIT ?'),
  countCom: db.prepare('SELECT COUNT(*) AS n FROM comments WHERE page = ?'),
  getCom: db.prepare('SELECT id, user_id FROM comments WHERE id = ?'),
  delCom: db.prepare('DELETE FROM comments WHERE id = ?'),
  insTopic: db.prepare('INSERT INTO topics (user_id, title, body, created_at, last_at) VALUES (?,?,?,?,?)'),
  listTopics: db.prepare('SELECT t.id, t.user_id, t.title, t.created_at, t.last_at, u.display, u.username AS uname, u.role, u.editor, (SELECT COUNT(*) FROM replies r WHERE r.topic_id = t.id) AS n FROM topics t JOIN users u ON u.id = t.user_id WHERE (? IS NULL OR t.last_at < ?) ORDER BY t.last_at DESC LIMIT ?'),
  getTopic: db.prepare('SELECT t.id, t.user_id, t.title, t.body, t.created_at, u.display, u.username AS uname, u.role, u.editor FROM topics t JOIN users u ON u.id = t.user_id WHERE t.id = ?'),
  topicReplies: db.prepare('SELECT r.id, r.user_id, r.text, r.created_at, u.display, u.username AS uname, u.role, u.editor FROM replies r JOIN users u ON u.id = r.user_id WHERE r.topic_id = ? ORDER BY r.id ASC LIMIT 500'),
  insReply: db.prepare('INSERT INTO replies (topic_id, user_id, text, created_at) VALUES (?,?,?,?)'),
  touchTopic: db.prepare('UPDATE topics SET last_at = ? WHERE id = ?'),
  getReply: db.prepare('SELECT id, user_id FROM replies WHERE id = ?'),
  delReply: db.prepare('DELETE FROM replies WHERE id = ?'),
  delTopic: db.prepare('DELETE FROM topics WHERE id = ?'),
  getProg: db.prepare('SELECT data, updated_at FROM progress WHERE user_id = ?'),
  putProg: db.prepare('INSERT INTO progress (user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'),
};
setInterval(() => q.purge.run(Date.now()), 60 * 60 * 1000).unref();
q.purge.run(Date.now());

// ---------- senha (scrypt) ----------
const scrypt = (pw, salt) => new Promise((res, rej) =>
  crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
async function hashPass(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
async function checkPass(pw, stored) {
  const [alg, s, h] = String(stored).split('$');
  if (alg !== 'scrypt' || !s || !h) return false;
  const key = await scrypt(pw, Buffer.from(s, 'hex'));
  const want = Buffer.from(h, 'hex');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}
const DUMMY = hashPass('dummy-password-for-timing'); // evita revelar se o usuário existe

// ---------- limite de tentativas (memória) ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  return false;
}
function hit(key) { const a = hits.get(key) || []; a.push(Date.now()); hits.set(key, a); }
function clearHits(key) { hits.delete(key); }
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { const f = v.filter((t) => now - t < 3600e3); f.length ? hits.set(k, f) : hits.delete(k); } }, 10 * 60 * 1000).unref();

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : isNaN(+process.env.TRUST_PROXY) ? process.env.TRUST_PROXY : +process.env.TRUST_PROXY);

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(), camera=(), microphone=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src https://www.youtube-nocookie.com https://www.youtube.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  if (PROD) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use('/api/dev/site', express.json({ limit: '25mb' }));
app.use('/api/site/img', express.json({ limit: '4mb' }));
app.use('/api/site', express.json({ limit: '600kb' }));
app.use('/api', express.json({ limit: '256kb' }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method)) {
    // proteção CSRF: mesma origem + JSON
    const origin = req.get('origin');
    if (origin) { try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'origem_invalida' }); } catch { return res.status(403).json({ error: 'origem_invalida' }); } }
    if (!req.is('application/json')) return res.status(415).json({ error: 'json_necessario' });
  }
  next();
});

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function setSessionCookie(res, token) {
  const parts = [`apw_sid=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${SESSION_DAYS * 86400}`];
  if (PROD) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
function clearSessionCookie(res) {
  res.append('Set-Cookie', `apw_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${PROD ? '; Secure' : ''}`);
}
function newSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  q.insSess.run(sha(token), userId, Date.now() + SESSION_DAYS * 86400e3);
  try { db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), userId); } catch (e) { /* ignore */ }
  setSessionCookie(res, token);
}
function auth(req, res, next) {
  const t = parseCookies(req).apw_sid;
  if (t) {
    const h = sha(t); const s = q.getSess.get(h);
    if (s && s.expires_at > Date.now()) { const u = q.userById.get(s.user_id); if (u) { req.user = u; req.sessHash = h; const nw = Date.now(); if (!u.last_seen || nw - u.last_seen > 120e3) { try { db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nw, u.id); u.last_seen = nw; } catch (e) { /* ignore */ } } return next(); } }
  }
  req.user = null; next();
}
const need = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'nao_autenticado' }));

const USER_RE = /^[A-Za-z0-9_]{3,16}$/;
function validCreds(u, p) {
  if (typeof u !== 'string' || !USER_RE.test(u)) return 'Usuário: de 3 a 16 caracteres (letras, números e _).';
  if (typeof p !== 'string' || p.length < 1 || p.length > 128) return 'Informe uma senha (até 128 caracteres).';
  return null;
}
// ---------- cargos ----------
const DEVS = new Set((process.env.DEV_USERS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const RANK = { dev: 4, marechal: 3, general: 2, major: 1 };
const LIMITS = { marechal: 1, general: 1, major: 4 };
const roleOf = (username, role) => (DEVS.has(String(username || '').toLowerCase()) ? 'dev' : (LIMITS[role] ? role : null));
const ADMINS = new Set((process.env.ADMINS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const rankOf = (u) => { if (!u) return 0; const r = roleOf(u.username, u.role); return r ? RANK[r] : (ADMINS.has(String(u.username).toLowerCase()) ? 1 : 0); };
const canMod = (me, authorId) => { if (!me) return false; if (me.id === authorId) return true; const a = q.userById.get(authorId); return rankOf(me) > 0 && rankOf(me) > rankOf(a); };
const edOf = (uname, role, editor) => !!Number(editor) && roleOf(uname, role) !== 'dev';
const isEditor = (u) => !!u && (roleOf(u.username, u.role) === 'dev' || !!Number(u.editor));
const canGrantEditor = (u) => { const r = u && roleOf(u.username, u.role); return r === 'dev' || r === 'marechal'; };
const pub = (u) => ({ username: u.display, role: roleOf(u.username, u.role), ed: edOf(u.username, u.role, u.editor), editor: isEditor(u), grant_editor: canGrantEditor(u) });

app.get('/healthz', (req, res) => res.type('text').send('ok'));

app.get('/api/me', auth, (req, res) => res.json({ user: req.user ? pub(req.user) : null }));

app.post('/api/register', auth, async (req, res) => {
  const { username, password } = req.body || {};
  if (setting('registrations', '1') === '0') return res.status(403).json({ error: 'fechado', message: 'Os cadastros estão temporariamente fechados.' });
  const bad = validCreds(username, password);
  if (bad) return res.status(400).json({ error: 'dados_invalidos', message: bad });
  if (limited('reg:' + req.ip, 5, 3600e3)) return res.status(429).json({ error: 'muitas_tentativas', message: 'Muitos cadastros deste endereço. Tente mais tarde.' });
  if (q.userByName.get(username)) return res.status(409).json({ error: 'usuario_existe', message: 'Esse nome de usuário já existe.' });
  hit('reg:' + req.ip);
  try {
    const info = q.insUser.run(username, username, await hashPass(password), Date.now());
    newSession(res, info.lastInsertRowid);
    res.json({ user: pub(q.userById.get(Number(info.lastInsertRowid))) });
  } catch (e) {
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'usuario_existe', message: 'Esse nome de usuário já existe.' });
    console.error(e); res.status(500).json({ error: 'erro' });
  }
});

app.post('/api/login', auth, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > 128)
    return res.status(400).json({ error: 'dados_invalidos', message: 'Informe usuário e senha.' });
  const kU = 'lu:' + username.toLowerCase(), kI = 'li:' + req.ip;
  if (limited(kU, 6, 15 * 60e3) || limited(kI, 30, 15 * 60e3))
    return res.status(429).json({ error: 'muitas_tentativas', message: 'Muitas tentativas. Aguarde 15 minutos.' });
  const u = q.userByName.get(username);
  const ok = u ? await checkPass(password, u.pass) : (await checkPass(password, await DUMMY), false);
  if (!ok) { hit(kU); hit(kI); return res.status(401).json({ error: 'credenciais', message: 'Usuário ou senha incorretos.' }); }
  clearHits(kU);
  newSession(res, u.id);
  res.json({ user: pub(u) });
});

app.post('/api/logout', auth, (req, res) => {
  if (req.sessHash) q.delSess.run(req.sessHash);
  clearSessionCookie(res); res.json({ ok: true });
});

app.get('/api/progress', auth, need, (req, res) => {
  const r = q.getProg.get(req.user.id);
  res.json({ data: r ? JSON.parse(r.data) : {}, updated_at: r ? r.updated_at : null });
});

function validProgress(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const ks = Object.keys(d);
  if (ks.length > 20) return false;
  return ks.every((k) => KEY_RE.test(k) && d[k] && typeof d[k] === 'object' && !Array.isArray(d[k]));
}
app.put('/api/progress', auth, need, (req, res) => {
  const d = req.body && req.body.data;
  if (!validProgress(d)) return res.status(400).json({ error: 'dados_invalidos' });
  const s = JSON.stringify(d);
  if (Buffer.byteLength(s) > MAX_PROGRESS_BYTES) return res.status(413).json({ error: 'grande_demais' });
  const now = Date.now();
  q.putProg.run(req.user.id, s, now);
  res.json({ ok: true, updated_at: now });
});

app.post('/api/password', auth, need, async (req, res) => {
  const { current, next } = req.body || {};
  if (typeof current !== 'string' || typeof next !== 'string') return res.status(400).json({ error: 'dados_invalidos' });
  if (next.length < 1 || next.length > 128) return res.status(400).json({ error: 'dados_invalidos', message: 'Informe a senha nova (até 128 caracteres).' });
  if (limited('pw:' + req.user.id, 5, 15 * 60e3)) return res.status(429).json({ error: 'muitas_tentativas', message: 'Muitas tentativas. Aguarde 15 minutos.' });
  if (!(await checkPass(current, req.user.pass))) { hit('pw:' + req.user.id); return res.status(401).json({ error: 'credenciais', message: 'Senha atual incorreta.' }); }
  q.setPass.run(await hashPass(next), req.user.id);
  q.delOtherSess.run(req.user.id, req.sessHash);
  res.json({ ok: true });
});

app.delete('/api/account', auth, need, async (req, res) => {
  const { password } = req.body || {};
  if (typeof password !== 'string') return res.status(400).json({ error: 'dados_invalidos' });
  if (limited('del:' + req.user.id, 5, 15 * 60e3)) return res.status(429).json({ error: 'muitas_tentativas' });
  if (!(await checkPass(password, req.user.pass))) { hit('del:' + req.user.id); return res.status(401).json({ error: 'credenciais', message: 'Senha incorreta.' }); }
  q.delUser.run(req.user.id);
  clearSessionCookie(res); res.json({ ok: true });
});


// ---------- comentários ----------
const PAGES0 = new Set(['mapa','reino','titulos','anedotas','runas','armas','armaduras','acessorios','instancias','refinos','quedanunca','saga','ceus','norte','eventos','crescimento','baus']);
const PAGES = { has: (p) => PAGES0.has(p) || (/^p\d+$/.test(p) && !!db.prepare('SELECT 1 AS x FROM site_pages WHERE id = ? AND hidden = 0').get(Number(p.slice(1)))) };
const MAX_COMMENT = 1000;
const shapeCom = (c, me) => ({ id: c.id, user: c.display, role: roleOf(c.uname, c.role), ed: edOf(c.uname, c.role, c.editor), text: c.text, at: c.created_at, mine: !!me && me.id === c.user_id, can_delete: canMod(me, c.user_id) });

app.get('/api/comments', auth, (req, res) => {
  const page = String(req.query.page || '');
  if (!PAGES.has(page)) return res.status(400).json({ error: 'pagina_invalida' });
  const lim = Math.min(Math.max(parseInt(req.query.limit || '30', 10) || 30, 1), 50);
  const before = req.query.before ? parseInt(req.query.before, 10) : null;
  const rows = q.listCom.all(page, before, before, lim + 1);
  res.json({ comments: rows.slice(0, lim).map((c) => shapeCom(c, req.user)), more: rows.length > lim, total: q.countCom.get(page).n });
});

app.post('/api/comments', auth, need, (req, res) => {
  if (setting('posting', '1') === '0' && rankOf(req.user) === 0) return res.status(403).json({ error: 'fechado', message: 'As postagens estão temporariamente pausadas.' });
  const { page, text } = req.body || {};
  if (!PAGES.has(page)) return res.status(400).json({ error: 'pagina_invalida', message: 'Página inválida.' });
  if (typeof text !== 'string') return res.status(400).json({ error: 'dados_invalidos', message: 'Escreva um comentário.' });
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const len = Array.from(clean).length;
  if (len < 1) return res.status(400).json({ error: 'dados_invalidos', message: 'Escreva um comentário.' });
  if (len > MAX_COMMENT) return res.status(400).json({ error: 'muito_longo', message: `O comentário passa de ${MAX_COMMENT} caracteres.` });
  if (hasProfanity(clean)) return res.status(422).json({ error: 'palavrao', message: 'Seu comentário contém palavras não permitidas. Reescreva sem palavrões.' });
  const k = 'cm:' + req.user.id;
  if (rankOf(req.user) === 0 && (limited(k, 10, 3600e3) || limited(k + ':s', 1, 15e3))) return res.status(429).json({ error: 'muitas_tentativas', message: 'Você está comentando rápido demais. Aguarde alguns segundos.' });
  hit(k); hit(k + ':s');
  const now = Date.now();
  const info = q.insCom.run(page, req.user.id, clean, now);
  res.json({ comment: shapeCom({ id: info.lastInsertRowid, user_id: req.user.id, text: clean, created_at: now, display: req.user.display, uname: req.user.username, role: req.user.role, editor: req.user.editor }, req.user) });
});

app.delete('/api/comments/:id', auth, need, (req, res) => {
  const c = q.getCom.get(parseInt(req.params.id, 10) || 0);
  if (!c) return res.status(404).json({ error: 'nao_encontrado' });
  if (!canMod(req.user, c.user_id)) return res.status(403).json({ error: 'proibido', message: 'Você só pode apagar os seus comentários.' });
  q.delCom.run(c.id);
  res.json({ ok: true });
});


// ---------- fórum ----------
function cleanText(t) {
  return String(t).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const clen = (s) => Array.from(s).length;
const MAX_TOPIC_BODY = 2000;
const shapeReply = (r, me) => ({ id: r.id, user: r.display, role: roleOf(r.uname, r.role), ed: edOf(r.uname, r.role, r.editor), text: r.text, at: r.created_at, mine: !!me && me.id === r.user_id, can_delete: canMod(me, r.user_id) });

app.get('/api/forum/topics', auth, (req, res) => {
  const lim = Math.min(Math.max(parseInt(req.query.limit || '20', 10) || 20, 1), 50);
  const before = req.query.before ? parseInt(req.query.before, 10) : null;
  const rows = q.listTopics.all(before, before, lim + 1);
  res.json({ topics: rows.slice(0, lim).map((t) => ({ id: t.id, title: t.title, user: t.display, role: roleOf(t.uname, t.role), ed: edOf(t.uname, t.role, t.editor), at: t.created_at, last: t.last_at, replies: t.n })), more: rows.length > lim });
});

app.get('/api/forum/topics/:id', auth, (req, res) => {
  const t = q.getTopic.get(parseInt(req.params.id, 10) || 0);
  if (!t) return res.status(404).json({ error: 'nao_encontrado', message: 'Tópico não encontrado.' });
  res.json({
    topic: { id: t.id, title: t.title, text: t.body, user: t.display, role: roleOf(t.uname, t.role), ed: edOf(t.uname, t.role, t.editor), at: t.created_at, mine: !!req.user && req.user.id === t.user_id, can_delete: canMod(req.user, t.user_id) },
    replies: q.topicReplies.all(t.id).map((r) => shapeReply(r, req.user)),
  });
});

app.post('/api/forum/topics', auth, need, (req, res) => {
  if (setting('posting', '1') === '0' && rankOf(req.user) === 0) return res.status(403).json({ error: 'fechado', message: 'As postagens estão temporariamente pausadas.' });
  const { title, text } = req.body || {};
  if (typeof title !== 'string' || typeof text !== 'string') return res.status(400).json({ error: 'dados_invalidos', message: 'Preencha o título e o texto.' });
  const tt = cleanText(title).replace(/\s+/g, ' '), tx = cleanText(text);
  if (clen(tt) < 3 || clen(tt) > 100) return res.status(400).json({ error: 'dados_invalidos', message: 'O título deve ter de 3 a 100 caracteres.' });
  if (clen(tx) < 1) return res.status(400).json({ error: 'dados_invalidos', message: 'Escreva o texto do tópico.' });
  if (clen(tx) > MAX_TOPIC_BODY) return res.status(400).json({ error: 'muito_longo', message: `O texto passa de ${MAX_TOPIC_BODY} caracteres.` });
  if (hasProfanity(tt) || hasProfanity(tx)) return res.status(422).json({ error: 'palavrao', message: 'Seu tópico contém palavras não permitidas. Reescreva sem palavrões.' });
  const k = 'tp:' + req.user.id;
  if (rankOf(req.user) === 0 && (limited(k, 5, 3600e3) || limited(k + ':s', 1, 30e3))) return res.status(429).json({ error: 'muitas_tentativas', message: 'Você está criando tópicos rápido demais. Aguarde um pouco.' });
  hit(k); hit(k + ':s');
  const now = Date.now();
  const info = q.insTopic.run(req.user.id, tt, tx, now, now);
  res.json({ id: Number(info.lastInsertRowid) });
});

app.post('/api/forum/topics/:id/replies', auth, need, (req, res) => {
  if (setting('posting', '1') === '0' && rankOf(req.user) === 0) return res.status(403).json({ error: 'fechado', message: 'As postagens estão temporariamente pausadas.' });
  const t = q.getTopic.get(parseInt(req.params.id, 10) || 0);
  if (!t) return res.status(404).json({ error: 'nao_encontrado', message: 'Tópico não encontrado.' });
  const tx = cleanText((req.body || {}).text || '');
  if (clen(tx) < 1) return res.status(400).json({ error: 'dados_invalidos', message: 'Escreva uma resposta.' });
  if (clen(tx) > MAX_COMMENT) return res.status(400).json({ error: 'muito_longo', message: `A resposta passa de ${MAX_COMMENT} caracteres.` });
  if (hasProfanity(tx)) return res.status(422).json({ error: 'palavrao', message: 'Sua resposta contém palavras não permitidas. Reescreva sem palavrões.' });
  const k = 'rp:' + req.user.id;
  if (rankOf(req.user) === 0 && (limited(k, 20, 3600e3) || limited(k + ':s', 1, 10e3))) return res.status(429).json({ error: 'muitas_tentativas', message: 'Você está respondendo rápido demais. Aguarde alguns segundos.' });
  hit(k); hit(k + ':s');
  const now = Date.now();
  const info = q.insReply.run(t.id, req.user.id, tx, now);
  q.touchTopic.run(now, t.id);
  res.json({ reply: shapeReply({ id: info.lastInsertRowid, user_id: req.user.id, text: tx, created_at: now, display: req.user.display, uname: req.user.username, role: req.user.role, editor: req.user.editor }, req.user) });
});

app.delete('/api/forum/topics/:id', auth, need, (req, res) => {
  const t = q.getTopic.get(parseInt(req.params.id, 10) || 0);
  if (!t) return res.status(404).json({ error: 'nao_encontrado' });
  if (!canMod(req.user, t.user_id)) return res.status(403).json({ error: 'proibido', message: 'Você só pode apagar os seus tópicos.' });
  q.delTopic.run(t.id); res.json({ ok: true });
});
app.delete('/api/forum/replies/:id', auth, need, (req, res) => {
  const r = q.getReply.get(parseInt(req.params.id, 10) || 0);
  if (!r) return res.status(404).json({ error: 'nao_encontrado' });
  if (!canMod(req.user, r.user_id)) return res.status(403).json({ error: 'proibido', message: 'Você só pode apagar as suas respostas.' });
  q.delReply.run(r.id); res.json({ ok: true });
});

// ---------- equipe ----------
// DEV: atribui qualquer cargo. Marechal: General e Major. General: Major. Major: nenhum.
const NOMES = { marechal: 'Marechal', general: 'General', major: 'Major' };
const CAN_GIVE = { dev: ['marechal', 'general', 'major'], marechal: ['general', 'major'], general: ['major'] };
const giveList = (u) => CAN_GIVE[roleOf(u.username, u.role)] || [];
const staffOnly = (req, res, next) => (giveList(req.user).length ? next() : res.status(403).json({ error: 'proibido', message: 'Você não tem permissão para gerenciar a equipe.' }));
app.get('/api/staff', auth, need, staffOnly, (req, res) => {
  const rows = db.prepare('SELECT username, display, role FROM users WHERE role IS NOT NULL').all().filter((u) => LIMITS[u.role] && !DEVS.has(String(u.username).toLowerCase()));
  const devs = [...DEVS].map((n) => q.userByName.get(n)).filter(Boolean).map((u) => ({ user: u.display, role: 'dev', can_remove: false }));
  const me = rankOf(req.user);
  const staff = devs.concat(rows.map((u) => ({ user: u.display, role: u.role, can_remove: RANK[u.role] < me && giveList(req.user).includes(u.role) })))
    .sort((a, b) => RANK[b.role] - RANK[a.role] || a.user.localeCompare(b.user));
  const eds = db.prepare('SELECT username, display, role FROM users WHERE editor = 1').all().filter((u) => !DEVS.has(String(u.username).toLowerCase()))
    .map((u) => ({ user: u.display, role: roleOf(u.username, u.role), can_remove: canGrantEditor(req.user) })).sort((a, b) => a.user.localeCompare(b.user));
  res.json({ staff, limits: LIMITS, can_give: giveList(req.user), editors: eds, can_editor: canGrantEditor(req.user) });
});
app.post('/api/staff/editor', auth, need, (req, res) => {
  if (!canGrantEditor(req.user)) return res.status(403).json({ error: 'proibido', message: 'Somente o DEV e o Marechal podem dar ou tirar o cargo de Editor.' });
  const { username, editor } = req.body || {};
  if (typeof username !== 'string' || typeof editor !== 'boolean') return res.status(400).json({ error: 'dados_invalidos', message: 'Informe o usuário.' });
  const u = q.userByName.get(username.trim());
  if (!u) return res.status(404).json({ error: 'usuario_nao_encontrado', message: 'Não existe usuário com esse nome.' });
  if (DEVS.has(String(u.username).toLowerCase())) return res.status(400).json({ error: 'dados_invalidos', message: 'O DEV já tem todos os poderes.' });
  db.prepare('UPDATE users SET editor = ? WHERE id = ?').run(editor ? 1 : 0, u.id);
  res.json({ ok: true });
});
app.post('/api/staff', auth, need, staffOnly, (req, res) => {
  const { username, role } = req.body || {};
  const give = giveList(req.user);
  if (typeof username !== 'string' || !(role === null || LIMITS[role])) return res.status(400).json({ error: 'dados_invalidos', message: 'Informe o usuário e um cargo válido.' });
  const u = q.userByName.get(username.trim());
  if (!u) return res.status(404).json({ error: 'usuario_nao_encontrado', message: 'Não existe usuário com esse nome.' });
  if (DEVS.has(String(u.username).toLowerCase())) return res.status(400).json({ error: 'dados_invalidos', message: 'O cargo DEV não pode ser alterado.' });
  if (u.id === req.user.id) return res.status(403).json({ error: 'proibido', message: 'Você não pode alterar o seu próprio cargo.' });
  const alvoAtual = roleOf(u.username, u.role);
  if (alvoAtual && !give.includes(alvoAtual)) return res.status(403).json({ error: 'proibido', message: 'Você não pode alterar o cargo dessa pessoa.' });
  if (role && !give.includes(role)) return res.status(403).json({ error: 'proibido', message: `Você não pode dar o cargo de ${NOMES[role]}.` });
  if (role) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM users WHERE role = ? AND id != ?').get(role, u.id).n;
    if (Number(n) >= LIMITS[role]) return res.status(409).json({ error: 'cargo_ocupado', message: `Todas as vagas de ${NOMES[role]} já estão ocupadas (máximo ${LIMITS[role]}). Remova o cargo de alguém antes.` });
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, u.id);
  res.json({ ok: true });
});

// ---------- edição (equipe e autor) ----------
function editarTexto(req, res, getter, setter, max, rotulo) {
  const row = getter.get(parseInt(req.params.id, 10) || 0);
  if (!row) return res.status(404).json({ error: 'nao_encontrado' });
  if (!canMod(req.user, row.user_id)) return res.status(403).json({ error: 'proibido', message: 'Você não pode editar isto.' });
  const tx = cleanText((req.body || {}).text || '');
  if (clen(tx) < 1) return res.status(400).json({ error: 'dados_invalidos', message: 'O texto não pode ficar vazio.' });
  if (clen(tx) > max) return res.status(400).json({ error: 'muito_longo', message: `O ${rotulo} passa de ${max} caracteres.` });
  if (hasProfanity(tx)) return res.status(422).json({ error: 'palavrao', message: 'O texto contém palavras não permitidas.' });
  setter.run(tx, row.id);
  res.json({ ok: true, text: tx });
}
app.put('/api/comments/:id', auth, need, (req, res) => editarTexto(req, res, q.getCom, db.prepare('UPDATE comments SET text = ? WHERE id = ?'), MAX_COMMENT, 'comentário'));
app.put('/api/forum/replies/:id', auth, need, (req, res) => editarTexto(req, res, q.getReply, db.prepare('UPDATE replies SET text = ? WHERE id = ?'), MAX_COMMENT, 'texto'));
app.put('/api/forum/topics/:id', auth, need, (req, res) => {
  const t = q.getTopic.get(parseInt(req.params.id, 10) || 0);
  if (!t) return res.status(404).json({ error: 'nao_encontrado' });
  if (!canMod(req.user, t.user_id)) return res.status(403).json({ error: 'proibido', message: 'Você não pode editar este tópico.' });
  const b = req.body || {};
  const tt = typeof b.title === 'string' ? cleanText(b.title).replace(/\s+/g, ' ') : t.title;
  const tx = typeof b.text === 'string' ? cleanText(b.text) : t.body;
  if (clen(tt) < 3 || clen(tt) > 100) return res.status(400).json({ error: 'dados_invalidos', message: 'O título deve ter de 3 a 100 caracteres.' });
  if (clen(tx) < 1 || clen(tx) > MAX_TOPIC_BODY) return res.status(400).json({ error: 'dados_invalidos', message: `O texto deve ter de 1 a ${MAX_TOPIC_BODY} caracteres.` });
  if (hasProfanity(tt) || hasProfanity(tx)) return res.status(422).json({ error: 'palavrao', message: 'O texto contém palavras não permitidas.' });
  db.prepare('UPDATE topics SET title = ?, body = ? WHERE id = ?').run(tt, tx, t.id);
  res.json({ ok: true });
});

// ---------- sugestões de edição (estilo Wikipédia) ----------
const KINDS = { errada: 'Informação errada', incompleta: 'Informação incompleta', outro: 'Outra sugestão' };
const anyStaff = (req, res, next) => (rankOf(req.user) > 0 ? next() : res.status(403).json({ error: 'proibido', message: 'Somente a equipe pode ver as sugestões.' }));
app.post('/api/suggestions', auth, need, (req, res) => {
  const b = req.body || {};
  const target = typeof b.target === 'string' ? cleanText(b.target).slice(0, 60) : '';
  const section = typeof b.section === 'string' ? cleanText(b.section).replace(/\s+/g, ' ').slice(0, 120) : '';
  const kind = KINDS[b.kind] ? b.kind : null;
  const tx = typeof b.text === 'string' ? cleanText(b.text) : '';
  if (!target || !kind) return res.status(400).json({ error: 'dados_invalidos', message: 'Escolha o tipo da sugestão.' });
  if (clen(tx) < 5) return res.status(400).json({ error: 'dados_invalidos', message: 'Descreva a sugestão com pelo menos 5 caracteres.' });
  if (clen(tx) > 1000) return res.status(400).json({ error: 'muito_longo', message: 'A sugestão passa de 1000 caracteres.' });
  if (hasProfanity(tx)) return res.status(422).json({ error: 'palavrao', message: 'O texto contém palavras não permitidas.' });
  const k = 'sg:' + req.user.id;
  if (rankOf(req.user) === 0 && (limited(k, 8, 3600e3) || limited(k + ':s', 1, 20e3))) return res.status(429).json({ error: 'muitas_tentativas', message: 'Você está enviando sugestões rápido demais. Aguarde um pouco.' });
  hit(k); hit(k + ':s');
  db.prepare('INSERT INTO suggestions (user_id, target, section, kind, text, created_at) VALUES (?,?,?,?,?,?)').run(req.user.id, target, section, kind, tx, Date.now());
  res.json({ ok: true });
});
app.get('/api/suggestions/count', auth, need, anyStaff, (req, res) => {
  res.json({ pending: Number(db.prepare("SELECT COUNT(*) AS n FROM suggestions WHERE status = 'pending'").get().n) });
});
app.get('/api/suggestions', auth, need, anyStaff, (req, res) => {
  const st = ['pending', 'accepted', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const rows = db.prepare('SELECT s.id, s.target, s.section, s.kind, s.text, s.status, s.created_at, s.decided_at, s.note, u.display, u.username AS uname, u.role, u.editor, d.display AS decided_by FROM suggestions s JOIN users u ON u.id = s.user_id LEFT JOIN users d ON d.id = s.decided_by WHERE (? IS NULL OR s.status = ?) ORDER BY s.id DESC LIMIT 100').all(st, st);
  res.json({ suggestions: rows.map((r) => ({ id: r.id, target: r.target, section: r.section, kind: r.kind, kind_label: KINDS[r.kind], text: r.text, status: r.status, at: r.created_at, decided_at: r.decided_at, decided_by: r.decided_by, note: r.note, user: r.display, role: roleOf(r.uname, r.role) })) });
});
app.post('/api/suggestions/:id', auth, need, anyStaff, (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  if (!['accepted', 'rejected', 'pending'].includes(b.status)) return res.status(400).json({ error: 'dados_invalidos', message: 'Decisão inválida.' });
  const note = typeof b.note === 'string' ? cleanText(b.note).slice(0, 300) : null;
  const r = db.prepare('UPDATE suggestions SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?').run(b.status, req.user.id, Date.now(), note, id);
  if (!Number(r.changes)) return res.status(404).json({ error: 'nao_encontrado' });
  res.json({ ok: true });
});

require('./site')({ app, auth, need, db, q, roleOf, isEditor, cleanText, clen, hasProfanity, dataDir: path.dirname(_b.p) });
require('./admin')({ app, auth, need, db, q, roleOf, rankOf, RANK, DEVS, ADMINS, cleanText, clen, hashPass, checkPass, limited, hit, setting, setSetting, dbPath: _b.p, engine: (db.constructor && db.constructor.name) || 'sqlite', hasProfanity });

// ---------- página OneTap (só DEV e Marechal) ----------
const ONETAP_HTML = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>OneTap – Nas Ideias</title>
<style>
body{margin:0;background:#120d07;color:#f3e7c6;font-family:system-ui,sans-serif;line-height:1.55}
main{max-width:720px;margin:0 auto;padding:20px 16px 60px}
a{color:#f3d98f}h1{margin:18px 0 4px;color:#f3d98f;font-size:32px}
section{border:1px solid #5a4420;border-radius:14px;background:#1a1408;padding:4px 18px 10px;margin-top:16px}
h2{font-size:18px;color:#d9ad4f}li{margin:4px 0}
</style></head><body><main>
<a href="/">← Voltar ao site</a>
<h1>OneTap</h1><p>Um toque, a PT inteira. Projeto em fase de ideias.</p>
<section><h2>O que ele vai fazer</h2><ul>
<li>Login automático dos personagens no jogo</li>
<li>Gerenciar a PT: teleporte, recall e instâncias</li>
<li>Buffs e combo com a PT toda</li>
<li>Por personagem: tecla de macro (F1, F2) ou sequência de teclas</li>
<li>Somente para a PT (DGs, trial etc.), sem mapa nem extras</li>
</ul></section>
<section><h2>Primeira versão</h2><ul>
<li>Programa offline, sem login, para testar o funcionamento</li>
<li>Senhas do jogo salvas só no PC de cada usuário</li>
</ul></section>
<section><h2>Mais para frente</h2><ul>
<li>Login com autenticação por e-mail</li>
<li>Plano grátis limitado e planos pagos</li>
<li>Botão para o cliente atualizar o programa</li>
</ul></section>
</main></body></html>`;
app.get('/onetap', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const cargo = req.user && roleOf(req.user.username, req.user.role);
  if (cargo !== 'dev' && cargo !== 'marechal') return res.status(404).type('text').send('Página não encontrada.');
  res.type('html').send(ONETAP_HTML);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'nao_encontrado' }));

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: 0, etag: true }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'json_invalido' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'grande_demais' });
  console.error(err); res.status(500).json({ error: 'erro' });
});

const server = app.listen(PORT, () => console.log(`Anedota PW em http://localhost:${PORT}  (banco: ${_b.p})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => { db.close(); process.exit(0); }); });
