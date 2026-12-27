// OneTap: pagina (DEV e Marechal), publicacao de versoes (DEV) e API de atualizacao do programa.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PAGE = require('./onetap-page');

module.exports = ({ app, auth, need, roleOf, dataDir }) => {
  const DIR = path.join(dataDir, 'onetap');
  const LIST = path.join(DIR, 'releases.json');
  const KEYF = path.join(DIR, 'key.txt');
  const VER_RE = /^\$VERSAO = "(\d{1,3}\.\d{1,3}\.\d{1,3})"/m;
  const cargo = (req) => (req.user ? roleOf(req.user.username, req.user.role) : null);
  const team = (req) => ['dev', 'marechal'].includes(cargo(req));
  const releases = () => { try { return JSON.parse(fs.readFileSync(LIST, 'utf8')); } catch (e) { return []; } };
  const latest = () => releases()[0] || null;
  function key() {
    try { return fs.readFileSync(KEYF, 'utf8').trim(); } catch (e) {
      fs.mkdirSync(DIR, { recursive: true });
      const k = crypto.randomBytes(24).toString('base64url');
      fs.writeFileSync(KEYF, k);
      return k;
    }
  }
  const keyOk = (req) => {
    const a = Buffer.from(String(req.get('x-onetap-key') || '')); const b = Buffer.from(key());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  // o programa entregue ja sai com o endereco do site e a chave preenchidos
  function build(req, rel) {
    const host = String(req.get('host') || '').replace(/[^A-Za-z0-9.:\-]/g, '');
    const proto = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? 'http' : 'https';
    const src = fs.readFileSync(path.join(DIR, `v-${rel.version}.bat`), 'utf8');
    return Buffer.from(src.replace('__SERVIDOR__', `${proto}://${host}`).replace('__CHAVE__', key()), 'utf8');
  }
  const newer = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
  const attach = (res, buf) => res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="OneTap.bat"', 'Cache-Control': 'no-store' }).send(buf);

  app.get('/onetap', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!team(req)) return res.status(404).type('text').send('Página não encontrada.');
    res.type('html').send(PAGE);
  });
  app.get('/onetap/download', auth, (req, res) => {
    const rel = latest();
    if (!team(req) || !rel) return res.status(404).type('text').send('Página não encontrada.');
    attach(res, build(req, rel));
  });
  app.get('/api/onetap/info', auth, need, (req, res) => {
    if (!team(req)) return res.status(404).json({ error: 'nao_encontrado' });
    res.json({ canPublish: cargo(req) === 'dev', releases: releases() });
  });
  app.post('/api/onetap/publish', auth, need, (req, res) => {
    if (cargo(req) !== 'dev') return res.status(403).json({ error: 'sem_permissao', message: 'Só o DEV publica versões.' });
    const content = (req.body || {}).content;
    const notes = String((req.body || {}).notes || '').trim().slice(0, 600);
    if (typeof content !== 'string' || !content.includes('#PS#') || !content.includes('__SERVIDOR__') || !content.includes('__CHAVE__')) {
      return res.status(400).json({ error: 'dados_invalidos', message: 'Este arquivo não é o OneTap.bat original (não use o baixado do site).' });
    }
    const m = VER_RE.exec(content);
    if (!m) return res.status(400).json({ error: 'dados_invalidos', message: 'Não achei a linha $VERSAO = "x.y.z".' });
    const version = m[1]; const list = releases();
    if (list[0] && !newer(version, list[0].version)) return res.status(400).json({ error: 'versao', message: `A versão precisa ser maior que ${list[0].version}.` });
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(path.join(DIR, `v-${version}.bat`), content);
      list.unshift({ version, notes, at: Date.now(), size: Buffer.byteLength(content) });
      fs.writeFileSync(LIST, JSON.stringify(list.slice(0, 20)));
      res.json({ ok: true, version });
    } catch (e) { console.error('onetap publish:', e.message); res.status(500).json({ error: 'erro', message: 'Não foi possível salvar.' }); }
  });
  app.get('/api/onetap/version', (req, res) => {
    const rel = latest();
    if (!keyOk(req) || !rel) return res.status(404).json({ error: 'nao_encontrado' });
    res.json({ version: rel.version, notes: rel.notes, sha256: crypto.createHash('sha256').update(build(req, rel)).digest('hex') });
  });
  app.get('/api/onetap/file', (req, res) => {
    const rel = latest();
    if (!keyOk(req) || !rel) return res.status(404).json({ error: 'nao_encontrado' });
    attach(res, build(req, rel));
  });
};
