# Anedota PW — servidor com login

Site estático + API de login e progresso (Node 20+, Express, SQLite). Uma única pasta, um único processo.

- Cadastro com **usuário + senha** (senha com scrypt, nunca guardada em texto).
- Sessão por cookie `HttpOnly` + `SameSite=Lax` (+ `Secure` em produção). 30 dias.
- O progresso (títulos e mapa) é salvo na conta automaticamente. Sem conta, o site funciona como antes, salvando só no navegador; ao entrar, o progresso local é somado ao da conta.
- Limite de tentativas de login (6 por usuário e 30 por IP a cada 15 min), validação de origem (CSRF), cabeçalhos de segurança.
- **Não há recuperação de senha por e-mail.** Para redefinir a de um jogador: `node scripts/reset-password.js usuario novasenha`.

## Rodar no seu computador
```
npm install
npm start          # http://localhost:3000
```

## Hospedar (opção 1: VPS com Docker, recomendada)
Qualquer VPS Linux barato (Hetzner, Contabo, DigitalOcean, Oracle Free etc.):
```
# no servidor
git clone <seu repo> ou envie esta pasta (scp/rsync)
cd server
docker compose up -d --build
```
HTTPS: instale o Caddy (`apt install caddy`), coloque o `Caddyfile` em `/etc/caddy/Caddyfile` com seu domínio e rode `systemctl reload caddy`. O Compose já expõe a porta só em `127.0.0.1`, então o acesso público passa pelo HTTPS do Caddy.

## Hospedar (opção 2: Render, Railway, Fly.io)
- Crie um serviço web a partir desta pasta (Dockerfile incluído) ou com `npm install` / `npm start`.
- **Anexe um disco/volume persistente** montado em `/app/data` (no Render: *Disk*; no Railway: *Volume*; no Fly: *volume*). Sem isso o banco some a cada deploy.
- Variáveis: `NODE_ENV=production`, `TRUST_PROXY=1`.
- Planos gratuitos que "dormem" ou não têm disco **não servem** para guardar contas.

## Backup
Todo o dado está em `data/anedota.db`. Faça cópia periódica, por exemplo:
```
sqlite3 data/anedota.db ".backup 'backup-$(date +%F).db'"
```

## Atualizar o conteúdo do site
O site inteiro é o arquivo `public/index.html`. Quando houver uma versão nova, substitua esse arquivo (não precisa reiniciar o servidor) ou refaça o build da imagem.

## Estrutura
```
server.js            API + arquivos estáticos
public/index.html    o site (com a tela de login embutida)
scripts/             utilitários (reset de senha)
data/                banco SQLite (criado sozinho; fica fora do Git)
```

## Comentários e fórum
- Cada página do site tem a seção **Comentários** (máx. 1000 caracteres). Qualquer pessoa lê; **só quem tem conta** comenta, cria tópicos e responde.
- O **Fórum** (`#forum`) permite criar tópicos (título 3–100, texto até 2000) e respostas (até 1000).
- **Filtro de palavrões** no servidor (`profanity.js`): ignora acentos, maiúsculas, letras repetidas e disfarces como `p0rr4`, `p.o.r.r.a`, `p u t a`. Para incluir/remover palavras, edite as listas `WORDS` e `SUBSTR` no arquivo e reinicie.
- Limites: 1 comentário a cada 15 s (10 por hora), 1 tópico a cada 30 s (5 por hora), 1 resposta a cada 10 s (20 por hora).
- **Moderação:** cada autor apaga o que escreveu. Para dar poder de apagar qualquer item, defina a variável `ADMINS` com os usuários separados por vírgula, por exemplo `ADMINS=seuusuario,outrousuario`.
