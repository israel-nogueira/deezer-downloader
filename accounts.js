// ===== Contas das plataformas: Spotify (OAuth PKCE) e YouTube (cookies.txt) =====
// Mesmo padrão do login do Deezer: estado criptografado em disco (safeStorage),
// status 'ok' | 'expired' | 'unknown' | 'nocfg', cache de 60s.
// Segredos (client secret, tokens, cookies) NUNCA vão para o log.
//
// API pública do módulo:
//   spotify.getState()        -> { clientId, hasSecret, loggedIn, redirectUri, scopes }
//   spotify.saveCredentials({ clientId, clientSecret })
//   spotify.login()           -> { ok } | { ok:false, error }
//   spotify.sessao({forcar})  -> 'ok' | 'expired' | 'unknown' | 'nocfg'
//   spotify.logout()
//   spotify.getAccessToken()  -> string | null   (renova sozinho)
//   spotify.listarFontes()    -> { ok, playlists:[{id,nome,total}], curtidas }  (para a importação)
//   spotify.listarFaixas({tipo:'playlist'|'curtidas', id}) -> { ok, faixas, total, cortado, ignoradas }
//   spotify.casarLote(faixas) -> { ok, resultados:[{ok, id?, titulo?, artista?, capa?}] } (casa com a Deezer)
//   youtube.getState()        -> { hasCookies, count, expiraEm }
//   youtube.importar(texto)   -> { ok, count } | { ok:false, error }
//   youtube.sessao({forcar})  -> 'ok' | 'expired' | 'unknown' | 'nocfg'
//   youtube.logout()
//   youtube.cookiesPath()     -> caminho do arquivo (existindo) | null

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const SPOTIFY_PORT = 8898; // porta preferida do loopback (cadastre no dashboard)
const SPOTIFY_CALLBACK = '/callback';
const SPOTIFY_SCOPES = ['playlist-read-private', 'playlist-read-collaborative', 'user-library-read'];
const LOGIN_TIMEOUT = 5 * 60 * 1000;
const SESSAO_TTL = 60000;

module.exports = ({ userDataDir, keychain, openExternal, log = console }) => {
  // ---------------------------------------------------------------- helpers
  const spotifyFile = path.join(userDataDir, 'spotify.bin');
  const ytFile = path.join(userDataDir, 'youtube-cookies.txt');

  const lerCifrado = (file) => {
    try {
      if (!keychain.available() || !fs.existsSync(file)) return {};
      return JSON.parse(keychain.decrypt(fs.readFileSync(file))) || {};
    } catch (e) {
      return {};
    }
  };
  const gravarCifrado = (file, obj) => {
    if (!keychain.available()) throw new Error('criptografia do sistema indisponível');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(file, keychain.encrypt(JSON.stringify(obj)));
  };
  const apagar = (file) => {
    try { fs.rmSync(file, { force: true }); } catch (e) { /* ok */ }
  };
  const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  // ================================================================ SPOTIFY
  // Estado em spotify.bin: { clientId, clientSecret?, refreshToken? }
  // O Client Secret é opcional: o PKCE não usa. Fica guardado (criptografado)
  // para a etapa de busca pública (Client Credentials), se um dia for preciso.
  let spAccess = { token: null, exp: 0 };
  let spSessao = { at: 0, status: 'unknown' };
  let spBusy = false;

  const spLer = () => lerCifrado(spotifyFile);
  const spRedirect = (port = SPOTIFY_PORT) => `http://127.0.0.1:${port}${SPOTIFY_CALLBACK}`;

  const spotify = {
    getState() {
      const s = spLer();
      return {
        clientId: s.clientId || '',
        hasSecret: !!s.clientSecret,
        loggedIn: !!s.refreshToken,
        redirectUri: spRedirect(),
        scopes: SPOTIFY_SCOPES
      };
    },

    saveCredentials({ clientId, clientSecret } = {}) {
      const id = String(clientId || '').trim();
      if (!/^[a-f0-9]{32}$/i.test(id)) return { ok: false, error: 'Client ID inválido (32 caracteres, letras e números)' };
      const atual = spLer();
      const novo = { ...atual, clientId: id };
      const sec = String(clientSecret || '').trim();
      if (sec) novo.clientSecret = sec; // vazio = mantém o que já existe
      // trocou o app: o refresh token antigo não vale mais
      if (atual.clientId && atual.clientId !== id) delete novo.refreshToken;
      try {
        gravarCifrado(spotifyFile, novo);
      } catch (e) {
        return { ok: false, error: e.message };
      }
      spAccess = { token: null, exp: 0 };
      spSessao = { at: 0, status: 'unknown' };
      return { ok: true };
    },

    async login() {
      if (spBusy) return { ok: false, error: 'login já em andamento' };
      const s = spLer();
      if (!s.clientId) return { ok: false, error: 'informe e salve o Client ID primeiro' };
      spBusy = true;
      let server = null;
      try {
        const verifier = b64url(crypto.randomBytes(64));
        const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
        const state = b64url(crypto.randomBytes(16));

        // servidor loopback temporário
        let resolveCode;
        const codigo = new Promise((res) => { resolveCode = res; });
        server = http.createServer((req, res) => {
          let u;
          try { u = new URL(req.url, 'http://127.0.0.1'); } catch (e) { res.writeHead(400); return res.end(); }
          if (u.pathname !== SPOTIFY_CALLBACK) { res.writeHead(404); return res.end(); }
          const err = u.searchParams.get('error');
          const code = u.searchParams.get('code');
          const okState = u.searchParams.get('state') === state;
          const pagina = (titulo, msg) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><meta charset="utf-8"><title>${titulo}</title>` +
              `<body style="font-family:system-ui;background:#121212;color:#fff;text-align:center;padding-top:20vh">` +
              `<h2>${titulo}</h2><p style="color:#aaa">${msg}</p></body>`);
          };
          if (!okState) { pagina('Falhou', 'Resposta inválida. Volte ao app e tente de novo.'); return resolveCode({ error: 'state inválido' }); }
          if (err || !code) { pagina('Cancelado', 'Você pode fechar esta aba.'); return resolveCode({ error: err === 'access_denied' ? 'acesso negado' : (err || 'sem código') }); }
          pagina('Conectado ao Spotify ✅', 'Pode fechar esta aba e voltar ao app.');
          resolveCode({ code });
        });

        let port = SPOTIFY_PORT;
        const ouvir = (p) => new Promise((res, rej) => {
          server.once('error', rej);
          server.listen(p, '127.0.0.1', () => { server.removeListener('error', rej); res(); });
        });
        try {
          await ouvir(port);
        } catch (e) {
          await ouvir(0); // porta ocupada: usa qualquer uma (o Spotify aceita porta diferente em loopback)
          port = server.address().port;
        }
        const redirect = spRedirect(port);

        const authUrl = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
          client_id: s.clientId,
          response_type: 'code',
          redirect_uri: redirect,
          code_challenge_method: 'S256',
          code_challenge: challenge,
          scope: SPOTIFY_SCOPES.join(' '),
          state
        }).toString();

        const o = await openExternal(authUrl);
        if (o && o.ok === false) return { ok: false, error: 'não consegui abrir o navegador' };

        let timer;
        const r = await Promise.race([
          codigo,
          new Promise((res) => { timer = setTimeout(() => res({ error: 'tempo esgotado' }), LOGIN_TIMEOUT); })
        ]);
        clearTimeout(timer);
        if (r.error) return { ok: false, error: r.error };

        const tk = await tokenRequest({
          grant_type: 'authorization_code',
          code: r.code,
          redirect_uri: redirect,
          client_id: s.clientId,
          code_verifier: verifier
        });
        if (!tk.ok) return { ok: false, error: tk.error };

        gravarCifrado(spotifyFile, { ...spLer(), refreshToken: tk.data.refresh_token });
        spAccess = { token: tk.data.access_token, exp: Date.now() + (tk.data.expires_in - 60) * 1000 };
        spSessao = { at: 0, status: 'unknown' };
        log.info && log.info('spotify: login concluído');
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e.message };
      } finally {
        if (server) { try { server.close(); } catch (e) { /* ok */ } }
        spBusy = false;
      }
    },

    async getAccessToken() {
      if (spAccess.token && Date.now() < spAccess.exp) return spAccess.token;
      const s = spLer();
      if (!s.clientId || !s.refreshToken) return null;
      const tk = await tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: s.refreshToken,
        client_id: s.clientId
      });
      if (!tk.ok) {
        if (tk.revoked) { // refresh token morto: pede novo login
          const n = spLer(); delete n.refreshToken;
          try { gravarCifrado(spotifyFile, n); } catch (e) { /* ok */ }
          spAccess = { token: null, exp: 0 };
        }
        return null;
      }
      if (tk.data.refresh_token && tk.data.refresh_token !== s.refreshToken) {
        try { gravarCifrado(spotifyFile, { ...s, refreshToken: tk.data.refresh_token }); } catch (e) { /* ok */ }
      }
      spAccess = { token: tk.data.access_token, exp: Date.now() + (tk.data.expires_in - 60) * 1000 };
      return spAccess.token;
    },

    // Fontes importáveis: playlists do usuário + total de curtidas.
    async listarFontes() {
      const playlists = [];
      let url = 'https://api.spotify.com/v1/me/playlists?limit=50';
      let voltas = 0;
      while (url && voltas++ < 20) {
        const r = await spGet(url);
        if (!r.ok) return r;
        for (const p of (r.data.items || [])) {
          playlists.push({ id: p.id, nome: p.name || '(sem nome)', total: (p.tracks && p.tracks.total) || 0 });
        }
        url = r.data.next || null;
      }
      const curt = await spGet('https://api.spotify.com/v1/me/tracks?limit=1');
      if (!curt.ok) return curt;
      return { ok: true, playlists, curtidas: (curt.data && curt.data.total) || 0 };
    },

    // Faixas de uma fonte (só metadados: nome, artistas, duração). Teto de 2000 por importação.
    async listarFaixas({ tipo, id } = {}) {
      const campos = encodeURIComponent('items(track(id,name,artists(name),duration_ms)),total,next');
      let url = null;
      if (tipo === 'curtidas') url = `https://api.spotify.com/v1/me/tracks?limit=50&fields=${campos}`;
      else if (tipo === 'playlist' && id) url = `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/tracks?limit=100&fields=${campos}`;
      if (!url) return { ok: false, error: 'fonte inválida' };
      const faixas = [];
      let ignoradas = 0;
      let total = 0;
      let cortado = false;
      while (url) {
        const r = await spGet(url);
        if (!r.ok) return r;
        total = (r.data && r.data.total) || total;
        for (const it of ((r.data && r.data.items) || [])) {
          const t = it && it.track;
          if (!t || !t.name) { ignoradas++; continue; }
          if (faixas.length >= MAX_SP_FAIXAS) { cortado = true; break; }
          faixas.push({
            nome: t.name,
            artistas: (t.artists || []).map((a) => a.name).filter(Boolean),
            duracaoMs: Number(t.duration_ms) || 0
          });
        }
        if (cortado) break;
        url = (r.data && r.data.next) || null;
      }
      return { ok: true, faixas, total, cortado, ignoradas };
    },

    // Casa um lote (até 25) com o catálogo da Deezer. Chamadas sequenciais e espaçadas de propósito.
    async casarLote(faixas) {
      const lista = Array.isArray(faixas) ? faixas.slice(0, 25) : [];
      const resultados = [];
      for (const f of lista) {
        resultados.push(await spCasarUma(f));
        await new Promise((r) => setTimeout(r, 120));
      }
      return { ok: true, resultados };
    },

    async sessao({ forcar = false } = {}) {
      const s = spLer();
      if (!s.clientId) return 'nocfg';
      if (!s.refreshToken) return 'expired';
      const agora = Date.now();
      if (!forcar && agora - spSessao.at < SESSAO_TTL) return spSessao.status;
      let status = 'unknown';
      try {
        const token = await spotify.getAccessToken();
        if (!token) {
          status = spLer().refreshToken ? 'unknown' : 'expired'; // sem token por rede vs. revogado
        } else {
          const res = await fetch('https://api.spotify.com/v1/me', {
            headers: { Authorization: 'Bearer ' + token },
            signal: AbortSignal.timeout(10000)
          });
          if (res.ok) status = 'ok';
          else if (res.status === 401) { spAccess = { token: null, exp: 0 }; status = 'expired'; }
          else if (res.status === 403) status = 'expired'; // fora da allowlist do modo dev
          else status = 'unknown';
        }
      } catch (e) {
        status = 'unknown';
      }
      spSessao = { at: agora, status };
      return status;
    },

    logout() {
      const s = spLer();
      if (s.clientId) {
        delete s.refreshToken;
        try { gravarCifrado(spotifyFile, s); } catch (e) { apagar(spotifyFile); }
      }
      spAccess = { token: null, exp: 0 };
      spSessao = { at: 0, status: 'unknown' };
      return { ok: true };
    }
  };

  // ===== Importação do Spotify =====
  const MAX_SP_FAIXAS = 2000;

  // GET na API do Spotify com o token da conta. Em 401 tenta renovar 1x; em 429 espera e tenta 1x.
  async function spGet(url) {
    for (let tent = 0; tent < 2; tent++) {
      const tk = await spotify.getAccessToken();
      if (!tk) return { ok: false, error: 'sessão do Spotify vencida — entre de novo' };
      let res;
      try {
        res = await fetch(url, {
          headers: { Authorization: 'Bearer ' + tk },
          signal: AbortSignal.timeout(15000)
        });
      } catch (e) {
        return { ok: false, error: 'não consegui falar com o Spotify (' + e.message + ')' };
      }
      if (res.status === 401) { spAccess = { token: null, exp: 0 }; continue; }
      if (res.status === 429) {
        const espera = Math.min(15000, (Number(res.headers.get('retry-after')) || 2) * 1000);
        await new Promise((r) => setTimeout(r, espera));
        continue;
      }
      if (!res.ok) return { ok: false, error: `Spotify respondeu HTTP ${res.status}` };
      return { ok: true, data: await res.json().catch(() => ({})) };
    }
    return { ok: false, error: 'sessão do Spotify vencida — entre de novo' };
  }

  // Normaliza para comparar (minúsculas, sem acento, só letras/números).
  const spNorm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  // Aceita o candidato da Deezer? Exato+exato sempre; parcial só com duração compatível (±5s).
  function spAceitar(c, nt, artistasSp, durMs) {
    if (!c || !c.artist) return false;
    const naDz = spNorm(c.artist.name);
    const artistaExato = artistasSp.includes(naDz);
    const artistaParcial = !artistaExato && artistasSp.some((a) => naDz.startsWith(a + ' ') || a.startsWith(naDz + ' '));
    if (!artistaExato && !artistaParcial) return false;
    const t1 = spNorm(c.title);
    const t2 = spNorm(c.title_short);
    const exato = t1 === nt || (!!t2 && t2 === nt);
    const parcial = !exato && (t1.startsWith(nt + ' ') || nt.startsWith(t1 + ' ') ||
      (!!t2 && (t2.startsWith(nt + ' ') || nt.startsWith(t2 + ' '))));
    if (!exato && !parcial) return false;
    if (artistaExato && exato) return true;
    const durOk = !(durMs > 0) || Math.abs(Number(c.duration || 0) * 1000 - durMs) <= 5000;
    if (!durOk) return false;
    return (artistaExato && parcial) || (artistaParcial && exato);
  }

  // Casa UMA faixa do Spotify com a busca pública da Deezer (consulta exata + alternativa).
  async function spCasarUma(f) {
    const vazio = { ok: false };
    const nome = String((f && f.nome) || '').trim();
    const nomesArt = ((f && f.artistas) || []).map((a) => String(a || '').trim()).filter(Boolean);
    const nt = spNorm(nome);
    const artistas = nomesArt.map(spNorm).filter(Boolean);
    const durMs = Number((f && f.duracaoMs) || 0);
    if (!nt || !artistas.length) return vazio;
    const principal = nomesArt[0];
    const buscas = [
      `https://api.deezer.com/search/track?limit=10&q=${encodeURIComponent(`artist:"${principal}" track:"${nome}"`)}`,
      `https://api.deezer.com/search/track?limit=10&q=${encodeURIComponent(`${principal} ${nome}`)}`
    ];
    for (const url of buscas) {
      let lista = [];
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) continue;
        lista = ((await res.json()).data) || [];
      } catch (e) { continue; }
      const achada = lista.find((c) => spAceitar(c, nt, artistas, durMs));
      if (achada) {
        return {
          ok: true,
          id: String(achada.id),
          titulo: achada.title || nome,
          artista: (achada.artist && achada.artist.name) || principal,
          capa: (achada.album && achada.album.cover_small) || ''
        };
      }
    }
    return vazio;
  }

  async function tokenRequest(params) {
    try {
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(15000)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // loga só o código do erro, nunca o corpo da requisição
        log.warn && log.warn(`spotify: token HTTP ${res.status} ${data.error || ''}`);
        return { ok: false, error: data.error_description || data.error || `HTTP ${res.status}`, revoked: data.error === 'invalid_grant' };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ================================================================ YOUTUBE
  // Guarda só as linhas de cookies de youtube.com / google.com, em userData.
  const DOMINIO_OK = /(^|\.)(youtube\.com|google\.com)$/i;
  const COOKIES_LOGIN = new Set(['SID', 'HSID', 'SSID', 'SAPISID', 'APISID', '__Secure-1PSID', '__Secure-3PSID', 'LOGIN_INFO']);

  const ytParse = (texto) => {
    const linhas = [];
    let total = 0;
    for (const bruta of String(texto || '').split(/\r?\n/)) {
      const l = bruta.trimEnd();
      if (!l || (l.startsWith('#') && !l.startsWith('#HttpOnly_'))) continue;
      const c = l.split('\t');
      if (c.length < 7) continue;
      total++;
      const dominio = c[0].replace(/^#HttpOnly_/, '').replace(/^\./, '');
      if (!DOMINIO_OK.test(dominio)) continue;
      linhas.push({ linha: l, nome: c[5], exp: Number(c[4]) || 0 });
    }
    return { linhas, total };
  };

  const youtube = {
    importar(texto) {
      const { linhas, total } = ytParse(texto);
      if (!total) return { ok: false, error: 'arquivo não está no formato cookies.txt (Netscape)' };
      if (!linhas.length) return { ok: false, error: 'nenhum cookie de youtube.com / google.com no arquivo' };
      if (!linhas.some((x) => COOKIES_LOGIN.has(x.nome))) {
        return { ok: false, error: 'não achei cookies de login (exporte com a conta logada no YouTube)' };
      }
      try {
        fs.mkdirSync(userDataDir, { recursive: true });
        fs.writeFileSync(ytFile, '# Netscape HTTP Cookie File\n' + linhas.map((x) => x.linha).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch (e) {
        return { ok: false, error: 'não consegui salvar: ' + e.message };
      }
      log.info && log.info(`youtube: cookies importados (${linhas.length} entradas)`);
      return { ok: true, count: linhas.length };
    },

    getState() {
      if (!fs.existsSync(ytFile)) return { hasCookies: false, count: 0, expiraEm: null };
      const { linhas } = ytParse(fs.readFileSync(ytFile, 'utf8'));
      const login = linhas.filter((x) => COOKIES_LOGIN.has(x.nome) && x.exp > 0);
      const maior = login.length ? Math.max(...login.map((x) => x.exp)) : 0;
      return { hasCookies: true, count: linhas.length, expiraEm: maior ? maior * 1000 : null };
    },

    // Sem rede: confere só a validade dos cookies de login gravados no arquivo.
    // (Cookie de sessão do Google costuma morrer antes da data; por isso 'ok' = "importado e não vencido".)
    async sessao() {
      if (!fs.existsSync(ytFile)) return 'nocfg';
      const { linhas } = ytParse(fs.readFileSync(ytFile, 'utf8'));
      const login = linhas.filter((x) => COOKIES_LOGIN.has(x.nome));
      if (!login.length) return 'expired';
      const agora = Date.now() / 1000;
      // exp 0 = cookie de sessão (sem data): considera válido
      const vivo = login.some((x) => x.exp === 0 || x.exp > agora);
      return vivo ? 'ok' : 'expired';
    },

    logout() {
      apagar(ytFile);
      return { ok: true };
    },

    cookiesPath() {
      return fs.existsSync(ytFile) ? ytFile : null;
    }
  };

  return { spotify, youtube, youtubeCookiesFile: ytFile };
};
