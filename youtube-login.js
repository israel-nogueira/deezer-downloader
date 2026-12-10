// ===== Login do YouTube/Google numa janela do app =====
// Abre uma janela com sessão própria (em memória), deixa o usuário entrar na
// conta Google, exporta os cookies de youtube.com/google.com no formato
// Netscape e entrega ao accounts.youtube.importar(). Depois fecha a janela e
// apaga a sessão. A janela se apresenta como um Chrome comum (UA, client hints,
// idioma, window.chrome) para o Google não barrar por "navegador inseguro".
// Cookies são credenciais: nada disso vai para o log.

const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?service=youtube&hl=pt-BR&continue=' +
  encodeURIComponent('https://www.youtube.com/signin?action_handle_signin=true&app=desktop&hl=pt-BR&next=%2F');

const TIMEOUT = 10 * 60 * 1000;
const DOMINIO_OK = /(^|\.)(youtube\.com|google\.com)$/i;

// Monta a identidade de um Chrome estável a partir do Chromium real do Electron
// (a versão tem que bater com o motor, senão os client hints se contradizem).
function identidadeChrome(process, app) {
  const full = process.versions.chrome; // ex.: 142.0.7444.52
  const major = full.split('.')[0];
  const reduzida = `${major}.0.0.0`; // formato "reduced UA" do Chrome atual
  const arm = process.arch === 'arm64';
  let so, plataforma, plat, platVer, arch;
  if (process.platform === 'win32') {
    so = 'Windows NT 10.0; Win64; x64'; plataforma = 'Win32'; plat = 'Windows'; platVer = '10.0.0'; arch = 'x86';
  } else if (process.platform === 'darwin') {
    so = 'Macintosh; Intel Mac OS X 10_15_7'; plataforma = 'MacIntel'; plat = 'macOS'; platVer = '14.0.0'; arch = arm ? 'arm' : 'x86';
  } else {
    so = 'X11; Linux x86_64'; plataforma = 'Linux x86_64'; plat = 'Linux'; platVer = '6.5.0'; arch = 'x86';
  }
  const userAgent = `Mozilla/5.0 (${so}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reduzida} Safari/537.36`;
  const marcas = (v) => [
    { brand: 'Chromium', version: v },
    { brand: 'Google Chrome', version: v },
    { brand: 'Not_A Brand', version: v === major ? '24' : '24.0.0.0' }
  ];
  const loc = String(app.getLocale() || 'pt-BR');
  const base = loc.split('-')[0];
  const acceptLanguage = base === loc ? `${loc},en;q=0.8` : `${loc},${base};q=0.9,en;q=0.8`;
  return {
    userAgent,
    acceptLanguage,
    platform: plataforma,
    userAgentMetadata: {
      brands: marcas(major),
      fullVersionList: marcas(full),
      fullVersion: full,
      platform: plat,
      platformVersion: platVer,
      architecture: arch,
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false
    }
  };
}

// Cookies do Electron -> texto Netscape (o que o yt-dlp lê)
function cookiesParaNetscape(lista) {
  const linhas = ['# Netscape HTTP Cookie File'];
  for (const c of lista) {
    const dom = String(c.domain || '');
    if (!DOMINIO_OK.test(dom.replace(/^\./, ''))) continue;
    const sub = dom.startsWith('.') ? 'TRUE' : 'FALSE';
    const exp = c.expirationDate ? Math.floor(c.expirationDate) : 0;
    linhas.push([
      (c.httpOnly ? '#HttpOnly_' : '') + dom,
      sub,
      c.path || '/',
      c.secure ? 'TRUE' : 'FALSE',
      String(exp),
      c.name,
      c.value
    ].join('\t'));
  }
  return linhas.join('\n') + '\n';
}

module.exports = ({ electron, importar, log = console }) => {
  const { BrowserWindow, app, shell } = electron;
  let busy = false;
  return async function loginYoutube(parent) {
    if (busy) return { ok: false, error: 'login já em andamento' };
    busy = true;
    try {
      return await new Promise((resolve) => {
        let done = false;
        let timerChk = null;
        let timerMax = null;
        const id = identidadeChrome(process, app);

        const path = require('path');
        const fs = require('fs');
        const preloadPath = path.join(__dirname, 'youtube-login-preload.js');

        const win = new BrowserWindow({
          width: 520,
          height: 780,
          parent: parent || undefined,
          title: 'Entrar no YouTube',
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          icon: path.join(__dirname, 'renderer', 'favicon.png'),
          webPreferences: {
            partition: 'youtube-login', // em memória (sem "persist:")
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            ...(fs.existsSync(preloadPath) ? { preload: preloadPath } : {})
          }
        });
        const wc = win.webContents;
        const ses = wc.session;

        const limpar = async () => {
          try { await ses.clearStorageData(); } catch (e) { /* ok */ }
          try { await ses.clearCache(); } catch (e) { /* ok */ }
        };
        const finish = (res) => {
          if (done) return;
          done = true;
          clearTimeout(timerChk);
          clearTimeout(timerMax);
          limpar().finally(() => {
            if (!win.isDestroyed()) win.close();
            resolve(res);
          });
        };

        // --- identidade de navegador comum
        ses.setUserAgent(id.userAgent, id.acceptLanguage);
        wc.setUserAgent(id.userAgent);
        ses.setPermissionRequestHandler((w, perm, cb) => cb(false));
        wc.setWindowOpenHandler(({ url }) => {
          if (/^https:\/\//i.test(url)) shell.openExternal(url).catch(() => { });
          return { action: 'deny' };
        });

        // --- client hints coerentes com o Chrome (sem CDP)
        const md = id.userAgentMetadata;
        const fmt = (lista) => lista.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
        const hints = {
          'sec-ch-ua': fmt(md.brands),
          'sec-ch-ua-mobile': '?0',
          'sec-ch-ua-platform': `"${md.platform}"`,
          'sec-ch-ua-full-version-list': fmt(md.fullVersionList),
          'sec-ch-ua-platform-version': `"${md.platformVersion}"`,
          'sec-ch-ua-arch': `"${md.architecture}"`,
          'sec-ch-ua-bitness': `"${md.bitness}"`,
          'sec-ch-ua-model': '""',
          'sec-ch-ua-wow64': '?0'
        };
        const baixos = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'];
        ses.webRequest.onBeforeSendHeaders(
          { urls: ['*://*.google.com/*', '*://*.youtube.com/*', '*://*.gstatic.com/*', '*://*.googleapis.com/*'] },
          (details, cb) => {
            const h = details.requestHeaders;
            const existentes = {};
            for (const k of Object.keys(h)) existentes[k.toLowerCase()] = k;
            for (const [nome, valor] of Object.entries(hints)) {
              // baixa entropia: sempre; alta entropia: só se o navegador já a enviaria
              if (baixos.includes(nome) || existentes[nome]) {
                h[existentes[nome] || nome] = valor;
              }
            }
            cb({ requestHeaders: h });
          }
        );

        // --- detecta sucesso: voltou para o YouTube e já há cookies de login
        const checar = async () => {
          if (done) return;
          try {
            const todos = await ses.cookies.get({});
            const r = importar(cookiesParaNetscape(todos));
            if (r && r.ok) {
              log.info && log.info(`youtube-login: concluído (${r.count} cookies)`);
              finish({ ok: true, count: r.count });
            }
          } catch (e) { /* tenta de novo na próxima navegação */ }
        };
        const agendar = (url) => {
          let host = '';
          try { host = new URL(url).hostname; } catch (e) { return; }
          if (/\/signin\/rejected|\/v3\/signin\/rejected/i.test(url)) {
            log.warn && log.warn('youtube-login: Google recusou a janela');
            return finish({ ok: false, error: 'O Google bloqueou o login nesta janela. Use "Importar cookies.txt".' });
          }
          if (!/(^|\.)youtube\.com$/i.test(host)) return;
          clearTimeout(timerChk);
          timerChk = setTimeout(checar, 2500); // espera os cookies assentarem
        };
        // --- diagnóstico (URLs sem query/hash; nunca cookies)
        const semQuery = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch (e) { return '?'; } };
        wc.on('did-start-navigation', (e, url, inPage, isMain) => { if (isMain) log.info && log.info('youtube-login: navegando ' + semQuery(url)); });
        wc.on('did-finish-load', () => log.info && log.info('youtube-login: carregou ' + semQuery(wc.getURL())));
        wc.on('console-message', (e, level, msg, line, src) => {
          if (level >= 2) log.warn && log.warn(`youtube-login: console[${level}] ${String(msg).slice(0, 200)} (${semQuery(src)}:${line})`);
        });
        wc.on('render-process-gone', (e, d) => log.warn && log.warn('youtube-login: render caiu ' + d.reason));
        wc.on('before-input-event', (e, i) => {
          if (i.type === 'keyDown' && (i.key === 'F12' || (i.control && i.shift && i.key.toLowerCase() === 'i'))) wc.toggleDevTools();
        });

        wc.on('did-navigate', (e, url) => agendar(url));
        wc.on('did-navigate-in-page', (e, url) => agendar(url));
        wc.on('did-fail-load', (e, code, desc, url, isMain) => {
          log.warn && log.warn(`youtube-login: falha ${code} ${desc} ${isMain ? semQuery(url) : ''}`);
          if (isMain && code !== -3) { // -3 = navegação cancelada (normal)
            finish({ ok: false, error: 'Sem conexão com o Google (' + desc + ')' });
          }
        });

        win.on('closed', () => finish({ ok: false, error: 'cancelado' }));
        timerMax = setTimeout(() => finish({ ok: false, error: 'tempo esgotado' }), TIMEOUT);

        win.loadURL(LOGIN_URL).catch(() => { /* tratado em did-fail-load */ });
      });
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      busy = false;
    }
  };

  
};

module.exports.cookiesParaNetscape = cookiesParaNetscape;
module.exports.identidadeChrome = identidadeChrome;
