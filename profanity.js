'use strict';
// Filtro de palavrões (PT-BR + alguns em inglês). Normaliza acentos, números/símbolos usados como letras,
// letras repetidas e separadores ("p.o.r.r.a", "p u t a", "p0rr4").
const WORDS = [
  'puta','puto','putas','putos','putaria','putinha','putinho','fdp','pqp','vsf','vtnc','vtmnc','tnc','krl','crl','fds',
  'foda','fodase','fodasse','foder','fodido','fodida','fode','fodem','fodo','fodendo',
  'merda','merdas','bosta','porra','porras','caralho','caralhos','carai','caraio','cacete','cacetada',
  'buceta','bucetas','xoxota','xereca','piroca','pirocas','punheta','punheteiro','siririca','cuzao','cuzinho','cu','cus',
  'arrombado','arrombada','escroto','escrota','viado','viada','viadinho','otario','otaria','babaca','retardado','retardada',
  'vagabundo','vagabunda','fuder','fuda','fudido','fudida','boquete','bundao',,
  'fuck','fucking','fucker','shit','bitch','asshole','dick','pussy','cunt','nigger','nigga','faggot','whore','slut','bastard',
  'filhodaputa','filhadaputa','filhodeumaputa'
];
const SUBSTR = ['caralho','buceta','xoxota','punheta','siririca','filhodaputa','filhadaputa','arrombad','fuck','nigger','faggot','cuzao','piroca','porra','merda'];
const LEET = { '0':'o','1':'i','3':'e','4':'a','5':'s','7':'t','@':'a','$':'s','!':'i','€':'e','£':'l' };
const collapse = (s) => s.replace(/(.)\1+/g, '$1');
const SET = new Set(WORDS); const SETC = new Set(WORDS.map(collapse));
const SUB = SUBSTR.map(collapse);
function norm(text) {
  let s = String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  s = s.replace(/[0134579@$!€£]/g, (c) => LEET[c] || c);
  return s;
}
function hasProfanity(text) {
  const s = norm(text);
  // 1) palavras inteiras (separadas por qualquer coisa que não seja letra)
  let toks = s.split(/[^a-z]+/).filter(Boolean);
  // junta letras soltas seguidas: "p u t a" -> "puta"
  const merged = []; let run = '';
  for (const t of toks) { if (t.length === 1) run += t; else { if (run) { merged.push(run); run = ''; } merged.push(t); } }
  if (run) merged.push(run);
  for (const t of merged) { if (SET.has(t) || SETC.has(collapse(t))) return true; }
  // 2) palavras fortes dentro de texto colado ("p.o.r.r.a", "vaitomarnocaralho")
  const squashed = collapse(s.replace(/[^a-z]+/g, ''));
  for (const w of SUB) { if (squashed.includes(w)) return true; }
  return false;
}
module.exports = { hasProfanity };
