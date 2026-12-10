'use strict';
// Construtor de páginas: menus, abas e páginas livres, mais edições de texto. Somente quem tem a tag de Editor grava.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function ({ app, auth, need, db, roleOf, isEditor, cleanText, clen, hasProfanity, dataDir }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS site_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS site_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grp TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  ord INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT,
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS site_hist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  by_user TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS site_hist_page ON site_hist(page_id, id DESC);
CREATE TABLE IF NOT EXISTS site_edits (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  by_user TEXT,
  at INTEGER NOT NULL
);
`);

  // ---------- limpeza do HTML (lista de permissões) ----------
  const TAGS = new Set(['p', 'h2', 'h3', 'h4', 'b', 'strong', 'i', 'em', 'u', 's', 'ul', 'ol', 'li', 'br', 'hr', 'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'blockquote', 'div', 'span', 'code', 'small', 'sub', 'sup']);
  const VOID = new Set(['br', 'hr', 'img']);
  const OKCOLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$/;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  function okUrl(u, img) {
    u = unesc(u).trim();
    if (u.length > 500) return null;
    if (img) return /^\/uploads\/[a-f0-9]{16,40}\.(png|jpg|gif|webp)$/.test(u) || /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : null;
    if (/^(https?:\/\/|mailto:)[^\s"'<>]+$/i.test(u) || /^#[A-Za-z0-9_\-\/]*$/.test(u)) return u;
    return null;
  }
  function cleanStyle(v) {
    const out = [];
    for (const part of unesc(v).split(';')) {
      const m = part.split(':'); if (m.length !== 2) continue;
      const k = m[0].trim().toLowerCase(), val = m[1].trim();
      if (k === 'text-align' && /^(left|center|right|justify)$/.test(val)) out.push(k + ':' + val);
      else if ((k === 'color' || k === 'background-color') && OKCOLOR.test(val)) out.push(k + ':' + val);
    }
    return out.join(';');
  }
  function sanitize(html, max) {
    html = String(html == null ? '' : html).slice(0, max || 120000).replace(/<(script|style|iframe|object|embed|svg|math)\b[\s\S]*?(<\/\1\s*>|$)/gi, '');
    const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
    let out = '', last = 0, m; const stack = [];
    const text = (t) => t.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    while ((m = re.exec(html))) {
      out += text(html.slice(last, m.index)); last = re.lastIndex;
      if (!m[2]) continue;
      const close = m[1] === '/', tag = m[2].toLowerCase();
      if (!TAGS.has(tag)) continue;
      if (close) {
        if (VOID.has(tag)) continue;
        const i = stack.lastIndexOf(tag); if (i < 0) continue;
        while (stack.length > i) out += '</' + stack.pop() + '>';
        continue;
      }
      let attrs = '';
      const ar = /([a-zA-Z\-:]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g; let a;
      while ((a = ar.exec(m[3]))) {
        const k = a[1].toLowerCase(), v = a[2] != null ? a[2] : a[3] != null ? a[3] : a[4] != null ? a[4] : '';
        if (k === 'href' && tag === 'a') { const u = okUrl(v); if (u) attrs += ' href="' + esc(u) + '" rel="noopener noreferrer"' + (/^https?:/i.test(u) ? ' target="_blank"' : ''); }
        else if (k === 'src' && tag === 'img') { const u = okUrl(v, true); if (u) attrs += ' src="' + esc(u) + '"'; }
        else if (k === 'alt' && tag === 'img') attrs += ' alt="' + esc(unesc(v).slice(0, 200)) + '"';
        else if (k === 'style') { const s = cleanStyle(v); if (s) attrs += ' style="' + esc(s) + '"'; }
        else if ((k === 'colspan' || k === 'rowspan') && (tag === 'td' || tag === 'th') && /^[1-9]\d?$/.test(v)) attrs += ' ' + k + '="' + v + '"';
        else if (k === 'class' && /^(callout|ok|warn)$/.test(v.trim())) attrs += ' class="' + v.trim() + '"';
      }
      if (tag === 'img' && attrs.indexOf(' src=') < 0) continue;
      if (VOID.has(tag)) { out += '<' + tag + attrs + '>'; continue; }
      if (stack.length > 40) continue;
      stack.push(tag); out += '<' + tag + attrs + '>';
    }
    out += text(html.slice(last));
    while (stack.length) out += '</' + stack.pop() + '>';
    return out;
  }
  const plain = (h) => unesc(String(h).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

  const editorOnly = (req, res, next) => (isEditor(req.user) ? next() : res.status(403).json({ error: 'proibido', message: 'Somente quem tem a tag de Editor pode fazer isso.' }));
  const title = (t) => cleanText(String(t == null ? '' : t)).replace(/\s+/g, ' ').trim().slice(0, 60);
  const bad = (res, m) => res.status(400).json({ error: 'dados_invalidos', message: m });
  const groupRef = (g) => (/^b:.{1,40}$/.test(g) || (/^g:\d+$/.test(g) && db.prepare('SELECT id FROM site_groups WHERE id = ?').get(Number(g.slice(2))))) ? g : null;

  // ---------- leitura (todos) ----------
  app.get('/api/site/all', auth, (req, res) => {
    const ed = isEditor(req.user);
    const groups = db.prepare('SELECT id, title, ord, hidden FROM site_groups ORDER BY ord, id').all().filter((g) => ed || !g.hidden).map((g) => ({ id: g.id, title: g.title, hidden: !!g.hidden }));
    const pages = db.prepare('SELECT id, grp, title, ord, hidden FROM site_pages ORDER BY ord, id').all().filter((p) => ed || !p.hidden).map((p) => ({ id: p.id, grp: p.grp, title: p.title, hidden: !!p.hidden }));
    const edits = {}; for (const r of db.prepare('SELECT k, v FROM site_edits').all()) edits[r.k] = r.v;
    res.set('Cache-Control', 'no-store');
    res.json({ groups, pages, edits });
  });
  app.get('/api/site/page/:id', auth, (req, res) => {
    const p = db.prepare('SELECT id, title, body, hidden FROM site_pages WHERE id = ?').get(parseInt(req.params.id, 10) || 0);
    if (!p || (p.hidden && !isEditor(req.user))) return res.status(404).json({ error: 'nao_encontrado' });
    res.set('Cache-Control', 'no-store');
    res.json({ id: p.id, title: p.title, body: p.body });
  });

  // ---------- menus ----------
  app.post('/api/site/group', auth, need, editorOnly, (req, res) => {
    const t = title((req.body || {}).title);
    if (clen(t) < 2) return bad(res, 'Dê um nome ao menu (de 2 a 60 caracteres).');
    if (hasProfanity(t)) return res.status(422).json({ error: 'palavrao', message: 'O nome contém palavras não permitidas.' });
    const n = db.prepare('SELECT COALESCE(MAX(ord),0)+1 AS n FROM site_groups').get().n;
    const r = db.prepare('INSERT INTO site_groups (title, ord) VALUES (?, ?)').run(t, Number(n));
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });
  app.put('/api/site/group/:id', auth, need, editorOnly, (req, res) => {
    const id = parseInt(req.params.id, 10) || 0, g = db.prepare('SELECT * FROM site_groups WHERE id = ?').get(id);
    if (!g) return res.status(404).json({ error: 'nao_encontrado' });
    const b = req.body || {};
    if (typeof b.title === 'string') { const t = title(b.title); if (clen(t) < 2) return bad(res, 'O nome deve ter de 2 a 60 caracteres.'); if (hasProfanity(t)) return res.status(422).json({ error: 'palavrao', message: 'O nome contém palavras não permitidas.' }); db.prepare('UPDATE site_groups SET title = ? WHERE id = ?').run(t, id); }
    if (typeof b.hidden === 'boolean') db.prepare('UPDATE site_groups SET hidden = ? WHERE id = ?').run(b.hidden ? 1 : 0, id);
    if (b.move === 'up' || b.move === 'down') {
      const all = db.prepare('SELECT id FROM site_groups ORDER BY ord, id').all().map((x) => x.id), i = all.indexOf(id), j = b.move === 'up' ? i - 1 : i + 1;
      if (j >= 0 && j < all.length) { [all[i], all[j]] = [all[j], all[i]]; all.forEach((x, k) => db.prepare('UPDATE site_groups SET ord = ? WHERE id = ?').run(k + 1, x)); }
    }
    res.json({ ok: true });
  });

  // ---------- páginas ----------
  app.post('/api/site/page', auth, need, editorOnly, (req, res) => {
    const b = req.body || {}, t = title(b.title), g = typeof b.grp === 'string' ? groupRef(b.grp) : null;
    if (clen(t) < 2) return bad(res, 'Dê um nome à aba (de 2 a 60 caracteres).');
    if (!g) return bad(res, 'Escolha em qual menu a aba fica.');
    if (hasProfanity(t)) return res.status(422).json({ error: 'palavrao', message: 'O nome contém palavras não permitidas.' });
    const n = db.prepare('SELECT COALESCE(MAX(ord),0)+1 AS n FROM site_pages').get().n;
    const r = db.prepare('INSERT INTO site_pages (grp, title, body, ord, updated_by, updated_at) VALUES (?,?,?,?,?,?)').run(g, t, '<p>Escreva aqui.</p>', Number(n), req.user.display, Date.now());
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });
  const dropPage = (id) => { db.prepare('DELETE FROM site_hist WHERE page_id = ?').run(id); try { db.prepare('DELETE FROM comments WHERE page = ?').run('p' + id); } catch (e) { /* sem comentários */ } db.prepare('DELETE FROM site_pages WHERE id = ?').run(id); };
  app.delete('/api/site/page/:id', auth, need, editorOnly, (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    if (!db.prepare('SELECT id FROM site_pages WHERE id = ?').get(id)) return res.status(404).json({ error: 'nao_encontrado' });
    dropPage(id); res.json({ ok: true });
  });
  app.delete('/api/site/group/:id', auth, need, editorOnly, (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    if (!db.prepare('SELECT id FROM site_groups WHERE id = ?').get(id)) return res.status(404).json({ error: 'nao_encontrado' });
    for (const p of db.prepare('SELECT id FROM site_pages WHERE grp = ?').all('g:' + id)) dropPage(p.id);
    db.prepare('DELETE FROM site_groups WHERE id = ?').run(id); res.json({ ok: true });
  });
  app.put('/api/site/page/:id', auth, need, editorOnly, (req, res) => {
    const id = parseInt(req.params.id, 10) || 0, p = db.prepare('SELECT * FROM site_pages WHERE id = ?').get(id);
    if (!p) return res.status(404).json({ error: 'nao_encontrado' });
    const b = req.body || {}; let nt = p.title, nb = p.body;
    if (typeof b.title === 'string') { nt = title(b.title); if (clen(nt) < 2) return bad(res, 'O nome deve ter de 2 a 60 caracteres.'); if (hasProfanity(nt)) return res.status(422).json({ error: 'palavrao', message: 'O nome contém palavras não permitidas.' }); }
    if (typeof b.body === 'string') {
      nb = sanitize(b.body);
      if (hasProfanity(plain(nb))) return res.status(422).json({ error: 'palavrao', message: 'O texto contém palavras não permitidas.' });
    }
    if (nt !== p.title || nb !== p.body) {
      db.prepare('INSERT INTO site_hist (page_id, title, body, by_user, at) VALUES (?,?,?,?,?)').run(id, p.title, p.body, p.updated_by, p.updated_at || Date.now());
      db.prepare('DELETE FROM site_hist WHERE page_id = ? AND id NOT IN (SELECT id FROM site_hist WHERE page_id = ? ORDER BY id DESC LIMIT 30)').run(id, id);
      db.prepare('UPDATE site_pages SET title = ?, body = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(nt, nb, req.user.display, Date.now(), id);
    }
    if (typeof b.hidden === 'boolean') db.prepare('UPDATE site_pages SET hidden = ? WHERE id = ?').run(b.hidden ? 1 : 0, id);
    if (typeof b.grp === 'string') { const g = groupRef(b.grp); if (g) db.prepare('UPDATE site_pages SET grp = ? WHERE id = ?').run(g, id); }
    if (b.move === 'up' || b.move === 'down') {
      const all = db.prepare('SELECT id FROM site_pages WHERE grp = (SELECT grp FROM site_pages WHERE id = ?) ORDER BY ord, id').all(id).map((x) => x.id), i = all.indexOf(id), j = b.move === 'up' ? i - 1 : i + 1;
      if (j >= 0 && j < all.length) { const a = db.prepare('SELECT ord FROM site_pages WHERE id = ?').get(all[i]).ord, c = db.prepare('SELECT ord FROM site_pages WHERE id = ?').get(all[j]).ord; const A = a === c ? a + 1 : a; db.prepare('UPDATE site_pages SET ord = ? WHERE id = ?').run(c, all[i]); db.prepare('UPDATE site_pages SET ord = ? WHERE id = ?').run(A, all[j]); }
    }
    res.json({ ok: true, body: nb });
  });
  app.get('/api/site/page/:id/history', auth, need, editorOnly, (req, res) => {
    const rows = db.prepare('SELECT id, title, by_user, at FROM site_hist WHERE page_id = ? ORDER BY id DESC LIMIT 30').all(parseInt(req.params.id, 10) || 0);
    res.json({ versions: rows });
  });
  app.post('/api/site/page/:id/restore', auth, need, editorOnly, (req, res) => {
    const id = parseInt(req.params.id, 10) || 0, v = db.prepare('SELECT * FROM site_hist WHERE id = ? AND page_id = ?').get(parseInt((req.body || {}).version, 10) || 0, id), p = db.prepare('SELECT * FROM site_pages WHERE id = ?').get(id);
    if (!v || !p) return res.status(404).json({ error: 'nao_encontrado' });
    db.prepare('INSERT INTO site_hist (page_id, title, body, by_user, at) VALUES (?,?,?,?,?)').run(id, p.title, p.body, p.updated_by, p.updated_at || Date.now());
    db.prepare('UPDATE site_pages SET title = ?, body = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(v.title, v.body, req.user.display, Date.now(), id);
    res.json({ ok: true });
  });

  // ---------- edições de texto e nomes de itens que já existem no site ----------
  app.put('/api/site/edit', auth, need, editorOnly, (req, res) => {
    const b = req.body || {};
    if (typeof b.key !== 'string' || !/^(nav|grp|el|img):[A-Za-z0-9_ \-\u00C0-\u017F:.]{1,80}$/.test(b.key)) return bad(res, 'Item inválido.');
    if (b.html === null) { db.prepare('DELETE FROM site_edits WHERE k = ?').run(b.key); return res.json({ ok: true }); }
    if (typeof b.html !== 'string') return bad(res, 'Texto inválido.');
    let v;
    if (/^img:/.test(b.key)) { if (!/^img:(lp|home)$/.test(b.key) || !/^\/uploads\/[a-f0-9]{24}\.(png|jpg|gif|webp)$/.test(b.html)) return bad(res, 'Imagem inválida.'); v = b.html; }
    else if (/^(nav|grp):/.test(b.key)) { v = title(plain(b.html)); if (clen(v) < 1) return bad(res, 'O nome não pode ficar vazio.'); if (hasProfanity(v)) return res.status(422).json({ error: 'palavrao', message: 'O nome contém palavras não permitidas.' }); }
    else { v = sanitize(b.html, 20000); if (!plain(v) && v.indexOf('<img') < 0) return bad(res, 'O texto não pode ficar vazio.'); if (hasProfanity(plain(v))) return res.status(422).json({ error: 'palavrao', message: 'O texto contém palavras não permitidas.' }); const o = typeof b.orig === 'string' ? b.orig.slice(0, 60) : ''; v = JSON.stringify({ o, h: v }); }
    db.prepare('INSERT INTO site_edits (k, v, by_user, at) VALUES (?,?,?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, by_user = excluded.by_user, at = excluded.at').run(b.key, v, req.user.display, Date.now());
    res.json({ ok: true });
  });

  // ---------- imagens ----------
  const upDir = path.join(dataDir, 'uploads');
  try { fs.mkdirSync(upDir, { recursive: true }); } catch (e) { console.error('Pasta de imagens:', e.message); }
  const MAGIC = [['png', Buffer.from([0x89, 0x50, 0x4e, 0x47])], ['jpg', Buffer.from([0xff, 0xd8, 0xff])], ['gif', Buffer.from('GIF8')]];
  app.post('/api/site/img', auth, need, editorOnly, (req, res) => {
    const m = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String((req.body || {}).data || ''));
    if (!m) return bad(res, 'Envie uma imagem PNG, JPG, GIF ou WebP.');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 1.5 * 1024 * 1024) return bad(res, 'A imagem passa de 1,5 MB. Reduza o tamanho e tente de novo.');
    let ext = (MAGIC.find(([, sig]) => buf.slice(0, sig.length).equals(sig)) || [])[0];
    if (!ext && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') ext = 'webp';
    if (!ext) return bad(res, 'O arquivo não parece uma imagem válida.');
    if (fs.readdirSync(upDir).length > 400) return bad(res, 'Limite de imagens atingido. Peça ao DEV para limpar.');
    const name = crypto.randomBytes(12).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(upDir, name), buf);
    res.json({ ok: true, url: '/uploads/' + name });
  });
  app.get('/uploads/:name', (req, res) => {
    const n = String(req.params.name);
    if (!/^[a-f0-9]{16,40}\.(png|jpg|gif|webp)$/.test(n)) return res.status(404).end();
    res.set({ 'Cache-Control': 'public, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
    res.sendFile(path.join(upDir, n), (e) => { if (e && !res.headersSent) res.status(404).end(); });
  });
};
