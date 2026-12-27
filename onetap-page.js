// HTML da pagina /onetap (servida somente para DEV e Marechal)
module.exports = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>OneTap – Nas Ideias</title>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;600;800&display=swap" rel="stylesheet">
<style>
:root{--gold:#f3d98f;--gold2:#d9ad4f;--ink:#f3e7c6;--mut:#b7a67f;--line:#5a4420}
*{box-sizing:border-box}html{background:#0d0a06}
body{margin:0;min-height:100vh;color:var(--ink);font-family:Poppins,system-ui,sans-serif;line-height:1.55;background:radial-gradient(ellipse at 50% 0%,#3b2a12 0%,#1a130a 55%,#0d0a06 100%) fixed}
body:before{content:"";position:fixed;inset:0;pointer-events:none;background-image:linear-gradient(rgba(243,217,143,.07) 1px,transparent 1px),linear-gradient(90deg,rgba(243,217,143,.07) 1px,transparent 1px);background-size:42px 42px;-webkit-mask-image:linear-gradient(#000,transparent 75%);mask-image:linear-gradient(#000,transparent 75%)}
main{position:relative;max-width:860px;margin:0 auto;padding:18px 16px 70px}
a{color:var(--gold)}
header{text-align:center;padding:26px 0 8px}
.orb{width:104px;height:104px;margin:0 auto 14px;border-radius:50%;display:grid;place-items:center;font-size:40px;border:1px solid var(--gold2);box-shadow:0 0 34px rgba(217,173,79,.55),inset 0 0 28px rgba(217,173,79,.35);animation:pulse 2.6s ease-in-out infinite}
@keyframes pulse{50%{box-shadow:0 0 58px rgba(243,217,143,.8),inset 0 0 36px rgba(217,173,79,.55)}}
@media (prefers-reduced-motion:reduce){.orb{animation:none}}
h1{margin:0;font-size:46px;font-weight:800;letter-spacing:.14em;background:linear-gradient(180deg,#fff3cf,#d9ad4f 60%,#8a6a2a);-webkit-background-clip:text;background-clip:text;color:transparent}
header p{margin:2px 0;color:var(--mut)}
.card{margin-top:18px;padding:18px;border:1px solid var(--line);border-radius:4px 18px;background:linear-gradient(160deg,rgba(40,30,12,.92),rgba(20,15,8,.92));box-shadow:0 0 0 1px rgba(243,217,143,.06),0 12px 34px rgba(0,0,0,.45)}
h2{margin:0 0 10px;font-size:14px;letter-spacing:.16em;text-transform:uppercase;color:var(--gold2)}
.ver{font-size:34px;font-weight:800;color:var(--gold)}
.btn{display:inline-block;border:1px solid var(--gold2);border-radius:3px 12px;padding:12px 22px;font:600 15px Poppins,system-ui,sans-serif;text-decoration:none;color:#2a1a05;background:linear-gradient(180deg,#fff3cf,#d9ad4f);cursor:pointer;box-shadow:0 0 18px rgba(217,173,79,.35)}
.btn:disabled{opacity:.5;cursor:default}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(230px,1fr))}
.grid div{border:1px solid var(--line);border-radius:12px;padding:12px;background:rgba(13,10,6,.55)}
.grid b{display:block;color:var(--gold)}
input,textarea{width:100%;margin:6px 0 10px;padding:10px;border-radius:8px;border:1px solid var(--line);background:#0d0a06;color:var(--ink);font:inherit}
ul{list-style:none;padding:0;margin:0}li{border-top:1px solid var(--line);padding:10px 0}small{color:var(--mut)}
#msg{min-height:1.5em;color:var(--gold)}
</style></head><body><main>
<a href="/">← Voltar ao site</a>
<header><div class="orb">⚡</div><h1>ONETAP</h1><p>Um toque, a PT inteira.</p></header>
<section class="card"><h2>Versão atual</h2><div class="ver" id="ver">…</div><p id="notes"></p><a class="btn" id="dl" href="/onetap/download" hidden>⬇ Baixar OneTap</a></section>
<section class="card" id="pub" hidden><h2>Publicar atualização</h2>
<label>Arquivo OneTap.bat<input type="file" id="file" accept=".bat"></label>
<label>O que mudou<textarea id="txt" rows="3" maxlength="600"></textarea></label>
<button class="btn" id="send">🚀 Publicar</button><p id="msg" role="status"></p></section>
<section class="card"><h2>O que ele vai fazer</h2><div class="grid">
<div><b>Login automático</b>Entra com os personagens da PT.</div>
<div><b>Gerenciar a PT</b>Teleporte, recall e instâncias sozinho.</div>
<div><b>Buffs e combo</b>Com a PT toda em um toque.</div>
<div><b>Do seu jeito</b>Tecla de macro ou sequência por personagem.</div>
</div></section>
<section class="card"><h2>Histórico de versões</h2><ul id="hist"></ul></section>
</main><script>
const $ = (id) => document.getElementById(id);
const el = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
async function load() {
  const r = await fetch('/api/onetap/info');
  if (!r.ok) { $('ver').textContent = 'Entre no site novamente'; return; }
  const d = await r.json(); const last = d.releases[0];
  $('pub').hidden = !d.canPublish; $('dl').hidden = !last;
  $('ver').textContent = last ? 'v' + last.version : 'Nenhuma ainda';
  $('notes').textContent = last ? last.notes : '';
  $('hist').replaceChildren(...d.releases.map((x) => {
    const li = el('li', ''); li.append(el('b', 'v' + x.version + ' '), el('small', new Date(x.at).toLocaleString('pt-BR')), el('div', x.notes)); return li;
  }));
}
$('send').onclick = async () => {
  const f = $('file').files[0];
  if (!f) { $('msg').textContent = 'Escolha o arquivo.'; return; }
  $('send').disabled = true; $('msg').textContent = 'Enviando…';
  try {
    const r = await fetch('/api/onetap/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: await f.text(), notes: $('txt').value }) });
    const d = await r.json();
    $('msg').textContent = r.ok ? 'Versão ' + d.version + ' publicada.' : (d.message || 'Falhou.');
    if (r.ok) { $('file').value = ''; $('txt').value = ''; await load(); }
  } catch (e) { $('msg').textContent = 'Sem conexão. Tente de novo.'; }
  $('send').disabled = false;
};
load();
</script></body></html>`;
