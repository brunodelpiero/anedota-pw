// Uso: node scripts/reset-password.js <usuario> <nova-senha>
// Redefine a senha de um jogador (não há recuperação por e-mail). Encerra as sessões dele.
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');
const [user, pw] = process.argv.slice(2);
if (!user || !pw || pw.length < 8) { console.error('Uso: node scripts/reset-password.js <usuario> <nova-senha (min. 8)>'); process.exit(1); }
const db = new Database(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'anedota.db'));
const u = db.prepare('SELECT id FROM users WHERE username = ?').get(user);
if (!u) { console.error('Usuário não encontrado.'); process.exit(1); }
const salt = crypto.randomBytes(16);
const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(`scrypt$${salt.toString('hex')}$${key.toString('hex')}`, u.id);
db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
console.log('Senha redefinida para', user);
