// ===== Processo principal do Electron =====
// Janela sem borda + IPC (janela, servidor, API pública, config, login,
// biblioteca, capas). O servidor nativo vive em server.js; a organização
// dos downloads (índice, capas, .m3u8, retry) vive em organizer.js.

const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, screen, Tray, Menu, nativeImage, protocol, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const createOrganizer = require('./organizer');
const createServer = require('./server');
const { ensureRuntime } = require('./runtime');
const createAccounts = require('./accounts');
const createYoutubeLogin = require('./youtube-login');
const { identidadeChrome } = require('./youtube-login');
const createLogger = require('./logger');
const { resolverUserDataDir } = require('./user-data-dir');

const userDataDirPadrao = path.join(app.getPath('appData'), 'OpenSound');
const userDataDirEfetivo = resolverUserDataDir(process.argv, userDataDirPadrao) || userDataDirPadrao;
app.setPath('userData', userDataDirEfetivo);
if (userDataDirEfetivo !== userDataDirPadrao) console.log(`[main] perfil alternativo: ${userDataDirEfetivo}`);

const LOG = createLogger(path.join(app.getPath('userData'), 'logs'));
const lg = LOG.child('main');
const dlg = LOG.child('download');
// [DIAG] registra no log todo handler IPC que passar de 300ms (inclui espera de rede). Remover depois de achar o gargalo.
{
  const _handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (canal, fn) =>
    _handle(canal, async (...args) => {
      const t0 = Date.now();
      try {
        return await fn(...args);
      } finally {
        const ms = Date.now() - t0;
        if (ms >= 300) lg.warn(`[diag] ipc ${canal} levou ${ms}ms`);
      }
    });
}
lg.info('logs em ' + LOG.arquivo());
// Aba Processos: repassa cada linha de log (info/warn/error) à janela, ao vivo
LOG.ouvir((e) => {
  try {
    if (janelaPrincipal && !janelaPrincipal.isDestroyed()) janelaPrincipal.webContents.send('log:linha', e);
  } catch (err) { /* janela fechando */ }
});
app.on('child-process-gone', (e, d) => lg.error('child-process-gone', d));
// Vigia do processo principal: avisa se o loop de eventos ficar bloqueado (I/O síncrono, travamento)
let _vigiaT = Date.now();
setInterval(() => {
  const agora = Date.now();
  const atraso = agora - _vigiaT - 1000;
  _vigiaT = agora;
  if (atraso > 1500) lg.warn(`processo principal bloqueado por ~${atraso}ms`);
}, 1000);
process.on('uncaughtException', (e) => lg.error('uncaughtException', e));
process.on('unhandledRejection', (e) => lg.error('unhandledRejection', e instanceof Error ? e : String(e)));

// ===== Protocolo dtmedia:// (áudio com CORS para o Web Audio: equalizador e visualizador) =====
// dtmedia://local/?p=<file:///...>   -> arquivo dentro da basePath (com Range)
// dtmedia://remote/?u=<https://*.dzcdn.net/...> -> preview do Deezer repassada com CORS
protocol.registerSchemesAsPrivileged([
  { scheme: 'dtmedia', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: true } }
]);

const MEDIA_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
};
const MEDIA_MIME = { '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.webm': 'audio/webm' };
const mediaErro = (status, msg) => new Response(msg || '', { status, headers: MEDIA_CORS });

function mediaLocal(u, request) {
  const { Readable } = require('stream');
  const { fileURLToPath } = require('url');
  const alvo = u.searchParams.get('p') || '';
  if (!/^file:/i.test(alvo)) return mediaErro(400);
  const base = getBasePath();
  if (!base) return mediaErro(403);
  const abs = path.resolve(fileURLToPath(alvo));
  const rel = path.relative(path.resolve(base), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return mediaErro(403);
  const mime = MEDIA_MIME[path.extname(abs).toLowerCase()];
  if (!mime) return mediaErro(403);
  let st;
  try { st = fs.statSync(abs); } catch (e) { return mediaErro(404); }
  if (!st.isFile()) return mediaErro(404);

  const size = st.size;
  let start = 0;
  let end = size - 1;
  let status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (m && (m[1] !== '' || m[2] !== '')) {
    if (m[1] === '') {
      start = Math.max(0, size - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
    }
    if (start > end || start >= size) return new Response('', { status: 416, headers: { ...MEDIA_CORS, 'Content-Range': `bytes */${size}` } });
    status = 206;
  }
  if (size === 0) return new Response('', { status: 200, headers: { ...MEDIA_CORS, 'Content-Type': mime, 'Content-Length': '0' } });

  const stream = fs.createReadStream(abs, { start, end });
  if (request.signal) request.signal.addEventListener('abort', () => stream.destroy(), { once: true });
  const headers = { ...MEDIA_CORS, 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(Readable.toWeb(stream), { status, headers });
}

async function mediaRemoto(u, request) {
  let alvo;
  try { alvo = new URL(u.searchParams.get('u') || ''); } catch (e) { return mediaErro(400); }
  if (alvo.protocol !== 'https:' || !/(^|\.)dzcdn\.net$/i.test(alvo.hostname)) return mediaErro(403);
  const headers = {};
  const range = request.headers.get('range');
  if (range) headers.Range = range;
  const resp = await net.fetch(alvo.href, { headers, signal: request.signal });
  const h = new Headers(MEDIA_CORS);
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = resp.headers.get(k);
    if (v) h.set(k, v);
  }
  return new Response(resp.body, { status: resp.status, headers: h });
}

// Cache de áudio do YouTube (userData/yt-cache): serve o arquivo já baixado com suporte a Range
const ytCacheDir = () => path.join(app.getPath('userData'), 'yt-cache');
const YT_MIME = { '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.webm': 'audio/webm', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg' };

function mediaYtCache(u, request) {
  const { Readable } = require('stream');
  const nome = u.searchParams.get('f') || '';
  if (!/^[\w-]{11}\.(m4a|mp4|webm|opus|ogg|mp3)$/i.test(nome)) return mediaErro(400);
  const abs = path.join(ytCacheDir(), nome);
  const mime = YT_MIME[path.extname(abs).toLowerCase()];
  let st;
  try { st = fs.statSync(abs); } catch (e) { return mediaErro(404); }
  if (!st.isFile() || st.size === 0) return mediaErro(404);
  const size = st.size;
  let start = 0;
  let end = size - 1;
  let status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (m && (m[1] !== '' || m[2] !== '')) {
    if (m[1] === '') {
      start = Math.max(0, size - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
    }
    if (start > end || start >= size) return new Response('', { status: 416, headers: { ...MEDIA_CORS, 'Content-Range': `bytes */${size}` } });
    status = 206;
  }
  const stream = fs.createReadStream(abs, { start, end });
  if (request.signal) request.signal.addEventListener('abort', () => stream.destroy(), { once: true });
  const headers = { ...MEDIA_CORS, 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(Readable.toWeb(stream), { status, headers });
}

async function tratarDtmedia(request) {
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MEDIA_CORS });
    const u = new URL(request.url);
    if (u.hostname === 'local') return mediaLocal(u, request);
    if (u.hostname === 'remote') return await mediaRemoto(u, request);
    if (u.hostname === 'ytcache') return mediaYtCache(u, request);
    return mediaErro(404);
  } catch (e) {
    lg.warn('dtmedia: ' + (e && e.message ? e.message : e));
    return mediaErro(500);
  }
}

const MINI_W = 640;
const MINI_H = 48;
const MINI_LISTA_H = 280;
const NORMAL_MIN_W = 900;
const NORMAL_MIN_H = 600;
const NORMAL_W = 1280;
const NORMAL_H = 800;

const DEEZER_API = 'https://api.deezer.com';
const API_TIMEOUT = 15000;
const MAX_TRACKS = 5000;

app.on('before-quit', () => { encerrando = true; try { histSalvar(true); } catch (e) { } LOG.fechar(); });

let janelaPrincipal = null;
let tray = null;
let encerrando = false; // true só quando o usuário escolhe "Fechar" na bandeja
let servidor = null;
let organizerRef = null;

let modoMini = false;
let miniListaAberta = false;
let estadoAntesDeCompactar = null;
let miniSaveTimer = null;
let miniTopmostTimer = null;

const SPLASH_MIN_MS = 5000; // tempo mínimo que o splash fica visível

let splashWin = null;
let splashStartAt = 0;

function createSplash() {
  console.log('[splash] criando…');
  splashStartAt = Date.now();
  splashWin = new BrowserWindow({
    width: 360,
    height: 480,
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#0b0b0d',
    icon: path.join(__dirname, 'renderer', 'favicon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  splashWin.loadFile(path.join(__dirname, 'renderer', 'splash.html'));
  splashWin.once('ready-to-show', () => {
    console.log('[splash] ready-to-show');
    splashWin && splashWin.show();
  });
  splashWin.webContents.on('did-fail-load', (e, code, desc) => {
    console.log('[splash] did-fail-load:', code, desc);
  });
  splashWin.on('closed', () => { console.log('[splash] closed'); splashWin = null; });
  return splashWin;
}

function splashSet(pct, msg) {
  if (!splashWin || splashWin.isDestroyed()) return;
  try {
    splashWin.webContents.executeJavaScript(
      `window.splashSet && window.splashSet(${Number(pct) || 0}, ${JSON.stringify(String(msg || ''))})`
    );
  } catch (e) { /* splash sumiu */ }
}

function fecharSplash() {
  const restante = SPLASH_MIN_MS - (Date.now() - splashStartAt);
  const espera = Math.max(0, restante);
  console.log(`[splash] fechar em ${espera}ms`);
  setTimeout(() => {
    console.log('[splash] fechando agora');
    if (splashWin && !splashWin.isDestroyed()) splashWin.close();
    splashWin = null;
    if (janelaPrincipal && !janelaPrincipal.isDestroyed()) {
      janelaPrincipal.show();
      janelaPrincipal.focus();
    }
  }, espera);
}

// ===== Janela: compactar/descompactar =====
function compactarJanela(win) {
  if (!win || modoMini) return;

  const maximized = win.isMaximized();
  const bounds = win.getBounds();
  estadoAntesDeCompactar = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized
  };

  if (maximized) win.unmaximize();

  const cfg = readConfig();
  const display = screen.getDisplayMatching(bounds);
  const wa = display.workArea;

  let x = Number.isFinite(Number(cfg.miniX)) ? Number(cfg.miniX) : wa.x + wa.width - MINI_W - 12;
  let y = Number.isFinite(Number(cfg.miniY)) ? Number(cfg.miniY) : wa.y + wa.height - MINI_H - 12;

  if (x < wa.x - MINI_W || x > wa.x + wa.width) x = wa.x + wa.width - MINI_W - 12;
  if (x + MINI_W > wa.x + wa.width) x = wa.x + wa.width - MINI_W - 12;
  if (y < wa.y - MINI_H || y > wa.y + wa.height) y = wa.y + wa.height - MINI_H - 12;

  win.setMinimumSize(0, 0);

  win.setSize(MINI_W, MINI_H, false);
  win.setPosition(x, y, false);
  win.setAlwaysOnTop(true, 'screen-saver');

  win.setResizable(false);
  win.setMaximizable(false);
  win.setMinimizable(false);
  win.setSkipTaskbar(true);
  miniListaAberta = false;

  if (miniTopmostTimer) clearInterval(miniTopmostTimer);
  miniTopmostTimer = setInterval(() => {
    if (modoMini && janelaPrincipal && !janelaPrincipal.isDestroyed()) {
      try {
        janelaPrincipal.setAlwaysOnTop(true, 'screen-saver');
      } catch (e) {
        /* janela sumiu no meio: ignora */
      }
    }
  }, 1500);

  modoMini = true;
  writeConfig({ modoMini: true, miniX: x, miniY: y });

  if (janelaPrincipal) janelaPrincipal.webContents.send('win:modoMini', true);
}

function descompactarJanela(win) {
  if (!win || !modoMini) return;

  if (miniTopmostTimer) {
    clearInterval(miniTopmostTimer);
    miniTopmostTimer = null;
  }

  win.setAlwaysOnTop(false);
  win.setSkipTaskbar(false);
  setTimeout(atualizarThumbar, 300);
  miniListaAberta = false;
  win.setResizable(true);
  win.setMaximizable(true);
  win.setMinimizable(true);

  const e = estadoAntesDeCompactar;
  if (e) {
    win.setSize(e.width, e.height, false);
    win.setPosition(e.x, e.y, false);
    if (e.maximized) win.maximize();
    estadoAntesDeCompactar = null;
  } else {
    win.setSize(NORMAL_W, NORMAL_H, false);
    win.center();
  }

  win.setMinimumSize(NORMAL_MIN_W, NORMAL_MIN_H);

  modoMini = false;
  writeConfig({ modoMini: false });

  if (janelaPrincipal) janelaPrincipal.webContents.send('win:modoMini', false);
}

// ===== Bandeja do sistema =====
function mostrarApp() {
  const w = janelaPrincipal;
  if (!w || w.isDestroyed()) return null;
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  return w;
}

function criarTray() {
  if (tray) return;
  // No Linux sem bandeja (GNOME puro sem AppIndicator) o new Tray() lança:
  // o app segue normal, só sem o ícone.
  try {
    const icone = nativeImage
      .createFromPath(path.join(__dirname, 'renderer', 'favicon.png'))
      .resize({ width: 16, height: 16 });
    tray = new Tray(icone);
  tray.setToolTip('OpenSound');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Abrir APP',
        click: () => {
          const w = mostrarApp();
          if (w && modoMini) descompactarJanela(w);
        }
      },
      {
        label: 'Abrir mini-player',
        click: () => {
          const w = mostrarApp();
          if (w && !modoMini) compactarJanela(w);
        }
      },
      { type: 'separator' },
      {
        label: 'Fechar',
        click: () => {
          encerrando = true;
          app.quit();
        }
      }
    ])
  );
  tray.on('click', () => {
    const w = mostrarApp();
    if (w && modoMini) descompactarJanela(w);
  });
  } catch (e) {
    tray = null;
    lg.warn('bandeja indisponível: ' + (e && e.message ? e.message : e));
  }
}

// ===== IPC: janela =====
ipcMain.on('win:control', (event, action) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;

  if (action === 'min') win.minimize();
  else if (action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === 'close') win.close();
});

ipcMain.handle('win:compactar', () => {
  if (!janelaPrincipal) return { ok: false };
  compactarJanela(janelaPrincipal);
  return { ok: true };
});

ipcMain.handle('win:descompactar', () => {
  if (!janelaPrincipal) return { ok: false };
  descompactarJanela(janelaPrincipal);
  return { ok: true };
});

ipcMain.handle('win:estadoMini', () => ({ modoMini }));

// ===== Miniatura da barra de tarefas: botões anterior / play-pause / próxima =====
const THUMB_B64 = {
  prev: ['iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABBUlEQVR42r2TvUoDQRSFv5OsP2ClIIgWPkOKVKI+grWdtQ+hhWBpaWVl61uIhZDaztLSxsJCTfJZZBaWJRsFwQMDc+bee+bMYRf+iDSJ2i9n0yTTdrMaIPNqP0Lt/abpVD1XD5pDalVzddBw09jM9i/OcFn4cnkW6q76oN41Rdu2XoEx8K72k3wmmagnwAjYA96aA1VLoKpXGdwCroBjQGAC9BcJ1PhQj4BrYLsMToGldmNXsgKbZdV8LroEVpPcAAPgvjhNcbFQYFJCHJcQn5IcAmel1iv1ToH1cttaCXFFTZILYB94BjYWhXgL7ACPhX8lUa2SjNQhMGy4/fun/H8/Uxe+AfxUkUZJIjk5AAAAAElFTkSuQmCC', 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAB3UlEQVR42u2WMWvWYBSFn5PELiJOFtdOooO4CE511L9Q6aA/wf4AB91VUBA3cXF1dRMni9BBEJdCVym00En4THIcvIHwlS/Jm7RI6XchvCEvuffc856cXFjGeQ8t2rB9bE+Sz1R3tmU7H8vARWCl9aiWdJRQPJdUxX0mqR76YhHra9uHtn/Fut11PHNdNzku2X5l+3oDJAXAe/+LKtbdPgDtArbXbf+Id68tAtCFqAQM/GmtncAl1bYv2H4KfAZuRJ6FUfToY/5a2LWk0vZN4C1wB6gDeFcNsokqLyTV0flj4GsULwNwb/5irH+Eskvba8Ab4F7sVZF3kGdkI7rOo+vK9kPgWxSvomiekq9INZYovAq8BDZaXedjqExhQEH9JrATxUd1PVWEq8CVhpSpdp0CwIAlPQduAV/iCBWf3OkzIMkhwp+S7gJPwqCyPsM5sSMIEeYhyGfAOvA92KhT2RhrRHWwUUhqzOdF5EtiY5IThhHlkn5L2gLuA3vBRjVEpNkA4XWqPY5EAeQTcBt41xJoOQVA54+oLc5GG5IOJD0CHgD7fbacDfz8UgTasPEh2Pg4N1l1j2Shbtu+ClwOAAJmkvZGjmQrkmb/YyjNusa3IWO55iiuWcYyTjj+AgDkHQUC/Lz2AAAAAElFTkSuQmCC'],
  play: ['iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAA6UlEQVR42rWTPUrFUBCFv2OC+jZhYWtj5RIEN2JrIwhipytwB/bWijsQXiluwcIVqLzks/AGQsgzBnVguMy9M2fOnR/4D1GrvwCJujE7q3qinvbuazU/AajLeeWXPKj7U98ao/gBNMAh8KheqoskjVoN2YwBBKiAd2ALuACW6lGSJolTAJ1UgMAK2APu1Ft1txQ4UwAdmz7lHWDRe/sWoC1aAa/AcZKDJM8ASVqAeqwhpYibxb4BzpO8dHPRBa8DqIo+AWdJ7rs2J1kNnetBZkr1r0vwW+l/Oxa8bqC2f70TYwMza4nm+H8CK62ApZ/fGMMAAAAASUVORK5CYII=', 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABE0lEQVR42u2WOwoCMRCGZ33UPgqxF/EU4jE8gTfwInoFe29g7y0ESwVBrNR1P5sEw7KuETIRZP8mgQ37f0wmMyNSqZKHgBpQ+5V53dk3YhonZu0BK2BUBBUDoA08gAswt+ZAw57RBugAB17aAmP1aOQATkAG3AxEBiyBrlqSFgBY44dZAXbAVCVJSwCs7s5+DQyDXosHACYaqdmfgyapJ4BVGjxJvwSw3+65JO3EikD+Wuy5PTAD6u9eiVZ9z8zaE5G+iCSxIpB/GQP3X5oA4WuDJ0BR4oWpjh4AqWp/+FCKdYrPF81Ip/yWABwdY70G9AagBVyN+UK1BZeMZBtgEnUkc8yarrHqGOY7Hf/CPJFK/6onlpBka/rdqMAAAAAASUVORK5CYII='],
  pause: ['iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAqklEQVR42s2TTQrCQAyFv9cWt/XvAgXvf4/eQegFRNBlxT43qdQyg4oKvk3CN5lMEiZiJtsafUnOsa9Jidfr4IOkU/AaKCLsLOmaLNv20vbe9tF2Ozlvgx1s74IVAFWiom1UsZ7wDbAK/+FOlWjrAjjsnA1h7yoyc9FsPimWTfCW/jeBM8yvJlCGFZ+24GdfuQQaoAR6SV3wBlhEWCep/80yTf94rO6QY6Nu/khSupNMhQYAAAAASUVORK5CYII=', 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAA9ElEQVR42u2XzQrCMBCEZ2rwIv6BB8/iI/t8ehXBgoKXWh0vK5S62liFKmQhkHa/bKYbSnaBZB0bmwBJLkNSbbj/yoB91djhCpKnGjsA0HfCHEle3lJ1T6ekiaS1pFzSXtLO5ivzB0nB5ivz7YzNbSzNn3l7hYgMzQAMa+9HDjsCMH13jxCRkDMA2bjYmtLhSmNKAL3KselTAawEY+3Z414xD5Z1/RckAUlAEpAEJAFJQIjkVLlW1cA1XsFtr2NaYEaw2TePQE4WYrP1cVHaA7BwhB5Ibu+1I0lJmlsBW7cNyeKvGxPvmPSkMaHTmFxT//fTdgMFgn3iZmw3wQAAAABJRU5ErkJggg=='],
  next: ['iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABD0lEQVR42qWTPUoEQRCFv7czrCKCGnkDE9HYRFOPIRiaG5spaCRewCuYab4s7IbiDdRAMDEw8Gf6GVgDYzO7jExB09Vdr97rruqGnqbmwvYAsCTnwIjV8Woua4C7m23FvGV7OfyySWZ7z/aJ7aM2ghp8YfvB9nadbHsY/ql/7akpnB/1DdgExraPJSVJn7YL4B34Bl6bCTlBASRgETi3fWt7I4pWAGWMmQT1Xgq1fWBq+xBorfygQ3tXgPW85fMIHCcogXtgV9LZLLF8swqlIXAF7EgaRRGruNafq5QZwSrwAhxIuotWLUj6sL0U+LU2ghTzDXAp6TFUE/AVsQlwDTx3eZlFn8+EpNTrM/3HfgAS+JJFanZopwAAAABJRU5ErkJggg==', 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAB30lEQVR42u2WP2sVURDFf2ffPiWN/wpBUwUE6yCIWNja6ecIaLCxyBewsNVYWMbCVrCIdhYqaGltk0ZCEMEiBJLdPRaZhWV9ebt3w3spkoHlXnb3zj33zLkzA2d22k2zcGr7P7+SPMRRZjs7EQZsZ5KqmI8klQnALwJN4PuSdpPos33V9mvbizWISdROot32N9t/bG/H+DLe5ykALvnQftl+2Pg+6gHgZ6wtY9w4CkDWEZ4d4BrwzvYr2xcklbbzaWwAB4AbY3HUj10CGzccrADfbd+TVEjyFIFqwjMIQO1sFCBuAp9sP7M9llT1iusUS7liOVDFfA34bHtZUhFMZLMGUP+vYOM28MX2U0lVrY1ZA2iyUQILwHPbH2zfCDY0DwCELmqB3g+BPgnhzgVAO5NeBq6n1pfjKLhq+PgBrEj6Oq8QFLE2A14Ad2LzPLXqpTLgOHkObMWpN+s0K6mY5S0oG0npDXBL0majSJVDr1OfUxeh7t/AqqS37TKdGvu+AIo49Rh4DzyWtBUVseroEdwak0NQAVeAPeCRpAexeS6p7CG2zkLUBeA88BG4K2m9bs8SheaURNJuMMaSDoYo3PYScC4ACPgradu2kq6pbZ1YU3rMtrwN2oPa8jM7FfYPEG4mI3/yR3cAAAAASUVORK5CYII='],
};
const thumbIcones = {};
function thumbIcone(nome) {
  if (thumbIcones[nome]) return thumbIcones[nome];
  const [b16, b32] = THUMB_B64[nome];
  const img = nativeImage.createFromBuffer(Buffer.from(b16, 'base64'));
  img.addRepresentation({ scaleFactor: 2.0, buffer: Buffer.from(b32, 'base64') });
  thumbIcones[nome] = img;
  return img;
}

let thumbTocando = false;

function atualizarThumbar() {
  const w = janelaPrincipal;
  const tl = LOG.child('thumbar');
  if (process.platform !== 'win32') return;
  if (!w || w.isDestroyed()) return;
  const enviar = (cmd) => {
    tl.info('clique no botão da miniatura: ' + cmd);
    if (!w.isDestroyed()) w.webContents.send('player:cmd', cmd);
  };
  try {
    const icPrev = thumbIcone('prev');
    const icMid = thumbIcone(thumbTocando ? 'pause' : 'play');
    const icNext = thumbIcone('next');
    if (icPrev.isEmpty() || icMid.isEmpty() || icNext.isEmpty()) tl.warn('ícone vazio (PNG inválido)');
    const ok = w.setThumbarButtons([
      { tooltip: 'Anterior', icon: icPrev, click: () => enviar('prev') },
      { tooltip: thumbTocando ? 'Pausar' : 'Tocar', icon: icMid, click: () => enviar('toggle') },
      { tooltip: 'Próxima', icon: icNext, click: () => enviar('next') }
    ]);
    tl.info(`setThumbarButtons -> ${ok} (visível=${w.isVisible()}, tocando=${thumbTocando})`);
  } catch (e) {
    tl.warn('falhou: ' + e.message);
  }
}

ipcMain.on('player:capa', () => { /* recurso desligado */ });

ipcMain.on('player:estado', (event, tocando) => {
  thumbTocando = !!tocando;
  atualizarThumbar();
});

const thumbHookados = new WeakSet();

function ligarThumbar(win) {
  if (!win) return;
  // DIAGNÓSTICO: loga se o Windows entrega o clique do botão da miniatura (WM_COMMAND / THBN_CLICKED)
  if (process.platform === 'win32' && !thumbHookados.has(win)) {
    thumbHookados.add(win);
    try {
      win.hookWindowMessage(0x0111, (wParam) => {
        const wp = wParam.readUInt32LE(0);
        if (((wp >>> 16) & 0xffff) === 0x1800) {
          LOG.child('thumbar').info('Windows entregou o clique (THBN_CLICKED) id=' + (wp & 0xffff));
        }
      });
    } catch (e) {
      LOG.child('thumbar').warn('hookWindowMessage falhou: ' + e.message);
    }
  }
  // o botão da barra de tarefas só existe depois que a janela é exibida: repete algumas vezes
  const agendar = () => {
    atualizarThumbar();
    setTimeout(atualizarThumbar, 1000);
    setTimeout(atualizarThumbar, 4000);
  };
  win.webContents.on('did-finish-load', agendar);
  win.on('show', agendar);
  win.on('restore', atualizarThumbar);
}

ipcMain.handle('win:miniLista', (event, aberto) => {
  const win = janelaPrincipal;
  if (!win || win.isDestroyed() || !modoMini) return { ok: false };
  aberto = !!aberto;
  if (aberto === miniListaAberta) return { ok: true };

  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  let y;
  let h;
  if (aberto) {
    h = MINI_H + MINI_LISTA_H;
    y = Math.max(wa.y, b.y + b.height - h);
  } else {
    h = MINI_H;
    y = b.y + b.height - MINI_H;
  }

  win.setResizable(true);
  win.setBounds({ x: b.x, y, width: MINI_W, height: h }, false);
  win.setResizable(false);
  miniListaAberta = aberto;
  return { ok: true };
});

ipcMain.handle('shell:open', async (event, url) => {
  const target = String(url || '');
  if (!/^https?:\/\//i.test(target)) {
    return { ok: false, error: 'protocolo não permitido' };
  }
  try {
    await shell.openExternal(target);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

async function apiCall(route, body) {
  const base = servidor ? servidor.apiBase() : 'http://127.0.0.1:5000';
  try {
    const res = await fetch(base + route, {
      ...(body === undefined
        ? {}
        : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }),
      signal: AbortSignal.timeout(API_TIMEOUT)
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      return { ok: false, error: 'o servidor não respondeu (timeout)' };
    }
    return { ok: false, error: e.message };
  }
}

// ===== Fila local persistente =====
// Todo download entra primeiro nesta fila (salva em disco: fila-local.json) e só FILA_JANELA por vez
// vão para o servidor Python. O renderer enxerga os ids da fila local ("lid"); o id real do servidor fica em `tid`.
const FILA_JANELA = 3;
const FILA_RETENCAO = 1500; // concluídas/erros mantidos em memória para a lista de Downloads
const filaArquivo = () => path.join(app.getPath('userData'), 'fila-local.json');
let filaItens = null;
let filaSessao = 's' + Date.now(); // muda a cada servidor novo (ids de tarefa do servidor não valem entre processos)
let filaSeq = 0;
let filaGen = 0; // sobe ao cancelar: interrompe um despacho em andamento
let filaTicking = false;
let filaPausaAte = 0;

function filaLer() {
  if (filaItens) return filaItens;
  filaItens = [];
  try {
    const j = JSON.parse(fs.readFileSync(filaArquivo(), 'utf8'));
    if (Array.isArray(j)) {
      for (const x of j) {
        if (!x || !x.lid || !x.route || !x.body) continue;
        // o que sobrou da última vez fica pendente até o usuário clicar em Retomar
        filaItens.push({ lid: String(x.lid), route: x.route, body: x.body, state: 'wait', em: x.em || Date.now(), antigo: true });
      }
    }
  } catch (e) { /* sem arquivo: fila vazia */ }
  return filaItens;
}

function filaGravar() {
  try {
    const pend = (filaItens || [])
      .filter((i) => i.state === 'wait' || i.state === 'run')
      .map((i) => ({ lid: i.lid, route: i.route, body: i.body, em: i.em }));
    fs.writeFileSync(filaArquivo(), JSON.stringify(pend));
  } catch (e) { dlg.warn('fila: não salvou fila-local.json', e); }
}

function filaPodar() {
  const itens = filaLer();
  const fim = itens.filter((i) => i.state === 'done' || i.state === 'err');
  if (fim.length <= FILA_RETENCAO) return;
  const sair = new Set(fim.slice(0, fim.length - FILA_RETENCAO));
  for (let k = itens.length - 1; k >= 0; k--) if (sair.has(itens[k])) itens.splice(k, 1);
}

function filaAdd(route, body) {
  const itens = filaLer();
  const chave = JSON.stringify(body);
  const dup = itens.find((i) => (i.state === 'wait' || i.state === 'run') && i.route === route && JSON.stringify(i.body) === chave);
  if (dup) {
    if (dup.antigo) { dup.antigo = false; filaGravar(); }
    return dup;
  }
  const it = { lid: 'L' + Date.now().toString(36) + (filaSeq++).toString(36), route, body, state: 'wait', em: Date.now(), antigo: false };
  itens.push(it);
  filaPodar();
  filaGravar();
  setTimeout(() => filaTick().catch(() => { }), 50);
  return it;
}

// Sincroniza o estado dos itens em andamento com o servidor e despacha o que couber na janela
async function filaTick(despachar = true) {
  if (filaTicking) return;
  filaTicking = true;
  try {
    const itens = filaLer();
    if (!itens.some((i) => i.state === 'run' || (i.state === 'wait' && !i.antigo))) return;
    if (Date.now() < filaPausaAte) return;
    const gen = filaGen;
    const q = await apiCall('/queue');
    if (gen !== filaGen) return;
    if (!q.ok || !Array.isArray(q.data)) return; // servidor fora: tenta de novo no próximo ciclo

    const porTid = new Map(q.data.map((t) => [String(t.id), t]));
    let mudou = false;
    for (const i of itens) {
      if (i.state !== 'run') continue;
      const t = i.s === filaSessao ? porTid.get(String(i.tid)) : null;
      if (!t) { i.state = 'wait'; i.tid = null; mudou = true; } // servidor reiniciou: volta para a fila
      else if (t.state === 'mission accomplished') { i.state = 'done'; mudou = true; }
      else if (t.state === 'failed') { i.state = 'err'; i.exc = t.exception || ''; mudou = true; }
    }

    if (despachar) {
      let rodando = itens.filter((i) => i.state === 'run').length;
      for (const i of itens) {
        if (rodando >= FILA_JANELA) break;
        if (i.state !== 'wait' || i.antigo) continue;
        const r = await apiCall(i.route, i.body);
        if (gen !== filaGen) return;
        if (r.ok && r.data && r.data.task_id != null) {
          i.state = 'run'; i.tid = String(r.data.task_id); i.s = filaSessao; rodando++; mudou = true;
          continue;
        }
        const erro = String(r.error || '');
        i.falhas = (i.falhas || 0) + 1;
        if (/^HTTP 4/.test(erro) || (/^HTTP/.test(erro) && i.falhas >= 5)) {
          i.state = 'err'; i.exc = erro; mudou = true;
          continue;
        }
        filaPausaAte = Date.now() + 5000; // servidor/rede com problema: espera um pouco
        break;
      }
    }
    if (mudou) filaGravar();
  } finally {
    filaTicking = false;
  }
}
setInterval(() => {
  const t0 = Date.now();
  filaTick().catch(() => { }).then(() => {
    const ms = Date.now() - t0;
    if (ms > 300) LOG.child('perf').warn(`filaTick levou ${ms}ms`);
  });
}, 1500).unref();

function filaAlvo(i) {
  const b = i.body || {};
  if (i.route === '/playlist/deezer') {
    const mm = /playlist\/(\d+)/.exec(String(b.playlist_url || ''));
    return { type: 'playlist', id: mm ? mm[1] : '' };
  }
  return { type: b.type || 'track', id: String(b.music_id || '') };
}

// Tarefa "de mentira" para o que ainda não foi ao servidor (o formato segue o que o renderer já entende)
function filaSintetica(i, alvo) {
  const campo = alvo.type === 'album' ? 'album_id' : alvo.type === 'playlist' ? 'playlist_url' : 'track_id';
  const valor = alvo.type === 'playlist' ? `'${(i.body && i.body.playlist_url) || ''}'` : alvo.id;
  return {
    id: i.lid,
    state: { wait: 'queued', run: 'active', done: 'mission accomplished', err: 'failed' }[i.state] || 'queued',
    description: `Download ${alvo.type} ${alvo.id}`,
    args: `{'${campo}': ${valor}}`,
    result: i.state === 'done' ? 'OK' : '',
    exception: i.state === 'err' ? (i.exc || 'falha no download') : '',
    progress: [0, 0],
    alvo
  };
}

// Lista que o renderer vê: itens da fila local (com o id local) + tarefas do servidor que não são da fila
function filaMesclar(tarefasServidor) {
  const porTid = new Map(tarefasServidor.map((t) => [String(t.id), t]));
  const usados = new Set();
  const out = [];
  for (const i of filaLer()) {
    if (i.antigo) continue; // pendentes da última vez: só aparecem na barra até o Retomar
    const alvo = filaAlvo(i);
    const t = i.state !== 'wait' && i.s === filaSessao ? porTid.get(String(i.tid)) : null;
    if (t) { usados.add(String(i.tid)); out.push({ ...t, id: i.lid, alvo }); }
    else out.push(filaSintetica(i, alvo));
  }
  for (const t of tarefasServidor) if (!usados.has(String(t.id))) out.push(t);
  return out;
}

// Chamado pelo server.js sempre que um processo novo do servidor fica pronto
function filaAoSubirServidor() {
  filaSessao = 's' + Date.now();
}

// Pendentes = itens de antes de fechar o app, esperando o Retomar (faixa que já está offline é descartada)
function filaPendentes() {
  const itens = filaLer();
  const antigos = itens.filter((i) => i.antigo && i.state === 'wait');
  if (!antigos.length) return 0;
  const off = new Set(organizerRef ? organizerRef.idsOffline().map(String) : []);
  let n = 0;
  let mudou = false;
  for (const i of antigos) {
    const b = i.body || {};
    if (i.route === '/download' && b.type === 'track' && off.has(String(b.music_id))) {
      itens.splice(itens.indexOf(i), 1);
      mudou = true;
      continue;
    }
    n++;
  }
  if (mudou) filaGravar();
  return n;
}

ipcMain.handle('fila:estado', () => ({ pendentes: filaPendentes() }));

ipcMain.handle('fila:retomar', () => {
  const n = filaPendentes();
  for (const i of filaLer()) if (i.antigo) i.antigo = false;
  filaGravar();
  setTimeout(() => filaTick().catch(() => { }), 50);
  return { ok: true, n };
});

// Cancelar: limpa a fila local e, se havia algo rodando, reinicia o servidor (único jeito de matar o que já está nele)
ipcMain.handle('fila:cancelar', async () => {
  const itens = filaLer();
  const havia = itens.some((i) => i.state === 'run');
  filaGen++;
  itens.length = 0;
  filaGravar();
  if (!havia || !servidor) return { ok: true };
  try {
    const r = await servidor.restart();
    return { ok: !r || r.ok !== false, error: r && r.error };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('api:search', (event, { type, query }) =>
  apiCall('/search', { type, query })
);

ipcMain.handle('api:searchYoutube', async (event, { query }) => {
  try {
    if (!servidor || typeof servidor.buscarYoutube !== 'function') {
      return { ok: false, error: 'servidor não inicializado' };
    }
    return await servidor.buscarYoutube(query, 15);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ---- YouTube (youtubei.js): resolve a URL do áudio de um vídeo para tocar no player do app ----
let ytInnertube = null;
const ytEmAndamento = new Map(); // id -> Promise (evita baixar duas vezes)

function ytCliente() {
  if (!ytInnertube) {
    // youtubei.js é só ESM: import() dinâmico funciona no CommonJS
    ytInnertube = import('youtubei.js')
      .then(({ Innertube, Log }) => {
        try { Log.setLevel(Log.Level.NONE); } catch (e) { } // silencia os avisos de parser da lib
        return Innertube.create();
      })
      .catch((e) => { ytInnertube = null; throw e; });
  }
  return ytInnertube;
}

// pré-aquece o youtubei.js (carregar o player leva segundos) para o primeiro play ser rápido
app.whenReady().then(() => setTimeout(() => { ytCliente().catch(() => { }); }, 6000));

// Baixa o áudio para o cache: 1º youtubei.js (clientes em ordem), 2º yt-dlp como reserva
async function ytBaixarComLib(vid, client) {
  const yt = await ytCliente();
  const info = await yt.getBasicInfo(vid, { client });
  const fmt = info.chooseFormat({ type: 'audio', quality: 'best', format: 'any' });
  const ext = /webm/i.test(fmt.mime_type || '') ? '.webm' : '.m4a';
  const stream = await info.download({ type: 'audio', quality: 'best', format: 'any' });
  fs.mkdirSync(ytCacheDir(), { recursive: true });
  const final = path.join(ytCacheDir(), vid + ext);
  const tmp = final + '.part';
  const ws = fs.createWriteStream(tmp);
  try {
    for await (const chunk of stream) {
      if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r));
    }
    await new Promise((res, rej) => { ws.once('error', rej); ws.end(res); });
  } catch (e) {
    try { ws.destroy(); fs.unlinkSync(tmp); } catch (x) { }
    throw e;
  }
  if (fs.statSync(tmp).size === 0) { fs.unlinkSync(tmp); throw new Error('arquivo vazio'); }
  fs.renameSync(tmp, final);
  lg.info(`youtube cache ${vid}: cliente=${client} itag=${fmt.itag} tipo=${fmt.mime_type}`);
  return final;
}

function ytArquivoEmCache(vid) {
  try {
    const f = fs.readdirSync(ytCacheDir()).find((n) => n.startsWith(vid + '.') && !n.endsWith('.part'));
    return f ? path.join(ytCacheDir(), f) : null;
  } catch (e) { return null; }
}

function ytLimparCacheAntigo() {
  try {
    const limite = Date.now() - 24 * 60 * 60 * 1000;
    for (const n of fs.readdirSync(ytCacheDir())) {
      const p = path.join(ytCacheDir(), n);
      try { if (fs.statSync(p).mtimeMs < limite) fs.unlinkSync(p); } catch (e) { }
    }
  } catch (e) { }
}

async function ytGarantirAudio(vid) {
  const ja = ytArquivoEmCache(vid);
  if (ja) return ja;
  let ultimo = 'nenhum formato de áudio disponível';
  for (const client of ['IOS', 'ANDROID', 'TV']) {
    try { return await ytBaixarComLib(vid, client); } catch (e) {
      ultimo = `cliente ${client}: ${e && e.message ? e.message : e}`;
      lg.warn('youtube: ' + ultimo);
    }
  }
  if (servidor && typeof servidor.baixarAudioYoutube === 'function') {
    const r = await servidor.baixarAudioYoutube(vid, ytCacheDir());
    if (r && r.ok) { lg.info(`youtube cache ${vid}: yt-dlp`); return r.data.file; }
    ultimo += ' | yt-dlp: ' + ((r && r.error) || 'falhou');
  }
  throw new Error(ultimo);
}

ipcMain.handle('api:youtubeStream', async (event, { id }) => {
  const vid = String(id || '');
  if (!/^[\w-]{11}$/.test(vid)) return { ok: false, error: 'id de vídeo inválido' };
  try {
    ytLimparCacheAntigo();
    if (!ytEmAndamento.has(vid)) {
      ytEmAndamento.set(vid, ytGarantirAudio(vid).finally(() => ytEmAndamento.delete(vid)));
    }
    const arq = await ytEmAndamento.get(vid);
    return { ok: true, data: { url: 'dtmedia://ytcache/?f=' + encodeURIComponent(path.basename(arq)) } };
  } catch (e) {
    lg.warn('youtube: sem áudio para ' + vid + ' (' + (e && e.message ? e.message : e) + ')');
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// Nome seguro p/ pasta/arquivo no Windows (mesma regra do organizer)
function ytNomeSeguro(s) {
  let n = String(s || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 120);
  if (n && /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
  return n;
}

// Casa (artista + título) com uma faixa da Deezer, para a música salva aparecer como offline
const ytNormTxt = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function ytCasarDeezer(artista, titulo, artistId) {
  const nt = ytNormTxt(titulo);
  const na = ytNormTxt(artista);
  if (!nt) return null;
  const buscas = [
    `https://api.deezer.com/search/track?limit=15&q=${encodeURIComponent(`artist:"${artista}" track:"${titulo}"`)}`,
    `https://api.deezer.com/search/track?limit=15&q=${encodeURIComponent(`${artista} ${titulo}`)}`
  ];
  for (const url of buscas) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) continue;
      const json = await res.json();
      const lista = (json && json.data) || [];
      const doArtista = lista.filter((t) => t.artist && ((artistId && String(t.artist.id) === String(artistId)) || ytNormTxt(t.artist.name) === na));
      const exata = doArtista.find((t) => ytNormTxt(t.title) === nt || ytNormTxt(t.title_short) === nt);
      const parcial = doArtista.find((t) => ytNormTxt(t.title).startsWith(nt + ' '));
      const achada = exata || parcial;
      if (achada) return achada;
    } catch (e) { /* tenta a próxima busca */ }
  }
  return null;
}

// Id próprio (>= 1e15, nunca colide com a Deezer) p/ faixas que só existem no YouTube
const ytIdProprio = (vid) => String(1e15 + parseInt(require('crypto').createHash('sha1').update('yt:' + vid).digest('hex').slice(0, 11), 16));

// Avatar do canal (youtubei.js); se não vier, usa a thumb do vídeo
async function ytAvatarCanal(canalId, vid) {
  try {
    if (canalId) {
      const yt = await ytCliente();
      const ch = await Promise.race([
        yt.getChannel(canalId),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000))
      ]);
      const pick = (a) => (Array.isArray(a) && a.length ? a[a.length - 1].url : '');
      let url = pick(ch && ch.metadata && ch.metadata.avatar)
        || (ch && ch.header && ch.header.author && ch.header.author.best_thumbnail && ch.header.author.best_thumbnail.url)
        || '';
      if (url) {
        if (url.startsWith('//')) url = 'https:' + url;
        return url.replace(/=s\d+/, '=s400');
      }
    }
  } catch (e) {
    lg.warn('youtube avatar do canal: ' + (e && e.message ? e.message : e));
  }
  return vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : '';
}

// Salva o áudio do YouTube na biblioteca: <base>\Artistas\<artista>\<título>.<ext>
ipcMain.handle('api:youtubeSalvar', async (event, { id, artist, title, artistId, canalId }) => {
  const vid = String(id || '');
  if (!/^[\w-]{11}$/.test(vid)) return { ok: false, error: 'id de vídeo inválido' };
  const base = getBasePath();
  if (!base) return { ok: false, error: 'nenhuma pasta de downloads escolhida' };
  const artista = ytNomeSeguro(artist);
  const titulo = ytNomeSeguro(title);
  if (!artista || !titulo) return { ok: false, error: 'artista e título são obrigatórios' };
  try {
    ytLimparCacheAntigo();
    if (!ytEmAndamento.has(vid)) {
      ytEmAndamento.set(vid, ytGarantirAudio(vid).finally(() => ytEmAndamento.delete(vid)));
    }
    const origem = await ytEmAndamento.get(vid);
    const ext = path.extname(origem).toLowerCase();
    const pasta = path.join(base, 'Artistas', artista);
    fs.mkdirSync(pasta, { recursive: true });
    const faixa = await ytCasarDeezer(artist, title, artistId);
    const trackId = faixa ? String(faixa.id) : ytIdProprio(vid);
    const destino = path.join(pasta, `${titulo}__${trackId}${ext}`);
    if (fs.existsSync(destino)) return { ok: false, error: `já existe: ${artista}\\${titulo}__${trackId}${ext}` };
    await fs.promises.copyFile(origem, destino, fs.constants.COPYFILE_EXCL);
    const rel = path.relative(base, destino);
    if (organizerRef && typeof organizerRef.registrarFaixaYoutube === 'function') {
      await organizerRef.registrarFaixaYoutube({
        id: trackId,
        rel,
        albumId: faixa && faixa.album ? faixa.album.id : '',
        artistId: (faixa && faixa.artist && faixa.artist.id) || artistId || '',
        artistNome: artista,
        yt: vid,
        obterAvatar: () => ytAvatarCanal(canalId, vid),
        thumbUrls: [`https://i.ytimg.com/vi/${vid}/maxresdefault.jpg`, `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`]
      });
    }
    lg.info(`youtube salvo: ${vid} -> ${rel}${faixa ? ' (deezer ' + faixa.id + ')' : ' (id próprio ' + trackId + ')'}`);
    return { ok: true, data: { rel, vinculado: !!faixa } };
  } catch (e) {
    lg.warn('youtube salvar: ' + (e && e.message ? e.message : e));
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// ===== Faixas defeituosas (referência existe, arquivo ausente/minúsculo) =====
let faixasReparando = false;

function faixasHistOffline() {
  const h = histCarregar();
  const ids = [...new Set(h.plays.filter((p) => p.o).map((p) => String(p.id)))];
  const info = {};
  for (const id of ids) if (h.tracks[id]) info[id] = { t: h.tracks[id].t, a: h.tracks[id].a };
  return { ids, info };
}

function histRemoverIds(ids) {
  const s = new Set(ids.map(String));
  const h = histCarregar();
  for (const id of s) delete h.tracks[id];
  h.plays = h.plays.filter((p) => !s.has(String(p.id)));
  histSalvar(true);
}

async function faixasDiagnosticar() {
  if (!organizerRef) return { ok: false, error: 'organizer indisponível' };
  const ho = faixasHistOffline();
  const r = await organizerRef.faixasDefeituosas({ histOffline: ho.ids, histInfo: ho.info });
  if (r.semBase) return { ok: false, error: 'Escolha a pasta base primeiro.' };
  const rede = (await deezerPublic('/infos')).ok;
  return { ok: true, rede, itens: r.itens };
}

// 'ok' (existe), 'retirada' (a Deezer respondeu que não existe mais) ou 'rede' (sem resposta confiável)
async function deezerStatusFaixa(id) {
  try {
    const res = await fetch(`${DEEZER_API}/track/${id}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return 'rede';
    const j = await res.json();
    if (j && j.error) {
      return Number(j.error.code) === 800 || String(j.error.type || '') === 'DataException' ? 'retirada' : 'rede';
    }
    return j && j.id ? 'ok' : 'rede';
  } catch (e) {
    return 'rede';
  }
}

async function ytRebaixar(it) {
  const base = getBasePath();
  if (!base || !it.rel || !it.yt) throw new Error('sem caminho ou id do vídeo');
  if (!ytEmAndamento.has(it.yt)) {
    ytEmAndamento.set(it.yt, ytGarantirAudio(it.yt).finally(() => ytEmAndamento.delete(it.yt)));
  }
  const origem = await ytEmAndamento.get(it.yt);
  const ext = path.extname(origem).toLowerCase();
  const extAntiga = path.extname(it.rel).toLowerCase();
  const relNovo = ext === extAntiga ? it.rel : it.rel.slice(0, it.rel.length - extAntiga.length) + ext;
  const destino = path.resolve(base, relNovo);
  if (!destino.startsWith(path.resolve(base) + path.sep)) throw new Error('caminho fora da pasta base');
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  await fs.promises.copyFile(origem, destino);
  if (relNovo !== it.rel) {
    await organizerRef.religarFaixa(it.id, relNovo, it.rel);
    try { fs.unlinkSync(path.join(base, it.rel)); } catch (e) { /* já não existe */ }
  }
  lg.info(`faixas/reparar: ${it.id} rebaixada do YouTube (${it.yt}) -> ${relNovo}`);
}

ipcMain.handle('faixas:diagnostico', () => faixasDiagnosticar());

ipcMain.handle('faixas:reparar', async (event, { remover = [] } = {}) => {
  if (faixasReparando) return { ok: false, error: 'Já existe um reparo em andamento.' };
  faixasReparando = true;
  try {
    const d = await faixasDiagnosticar();
    if (!d.ok) return d;
    if (!d.rede) return { ok: false, error: 'Sem conexão: por enquanto só dá para diagnosticar.' };
    const base = getBasePath();
    const limpar = new Set();
    let baixando = 0;
    let retiradas = 0;
    let semResposta = 0;

    const deezer = d.itens.filter((i) => i.origem === 'deezer');
    for (let k = 0; k < deezer.length; k += 5) {
      const lote = deezer.slice(k, k + 5);
      const st = await Promise.all(lote.map((i) => deezerStatusFaixa(i.id)));
      lote.forEach((i, j) => {
        if (st[j] === 'retirada') { limpar.add(i.id); retiradas++; return; }
        if (st[j] !== 'ok') { semResposta++; return; }
        if (i.motivo === 'zerado' && i.rel) { try { fs.unlinkSync(path.join(base, i.rel)); } catch (e) { /* segue */ } }
        filaAdd('/download', { type: 'track', music_id: Number(i.id), add_to_playlist: false, create_zip: false });
        baixando++;
      });
    }

    const confirmadas = new Set((remover || []).map(String));
    for (const i of d.itens) if (i.origem === 'nenhuma' && confirmadas.has(i.id)) limpar.add(i.id);

    const yts = d.itens.filter((i) => i.origem === 'youtube');
    if (yts.length) {
      (async () => {
        let ok = 0;
        for (const i of yts) {
          try { await ytRebaixar(i); ok++; } catch (e) { lg.warn(`faixas/reparar: youtube ${i.yt}: ${e && e.message ? e.message : e}`); }
        }
        lg.info(`faixas/reparar: ${ok}/${yts.length} faixa(s) do YouTube rebaixada(s)`);
      })();
    }

    let removidas = 0;
    if (limpar.size) {
      const ids = [...limpar];
      const r = await organizerRef.removerReferenciasFaixas(ids);
      histRemoverIds(ids);
      removidas = ids.length;
      lg.info(`faixas/reparar: ${removidas} faixa(s) sem origem limpa(s) (${r.indice} no índice, ${r.linhas} linha(s) de .m3u8)`);
    }

    const partes = [];
    if (baixando) partes.push(`${baixando} enfileirada(s) na Deezer`);
    if (yts.length) partes.push(`${yts.length} do YouTube baixando em segundo plano`);
    if (removidas) partes.push(`${removidas} referência(s) removida(s)${retiradas ? ` (${retiradas} retirada(s) da Deezer)` : ''}`);
    if (semResposta) partes.push(`${semResposta} sem resposta da Deezer (nada removido)`);
    return { ok: true, msg: partes.length ? partes.join(' · ') + '.' : 'Nada a reparar.' };
  } catch (e) {
    lg.warn('faixas/reparar: ' + (e && e.stack ? e.stack : e));
    return { ok: false, error: e && e.message ? e.message : String(e) };
  } finally {
    faixasReparando = false;
  }
});

// Álbuns que o usuário mandou baixar como álbum (diferente dos álbuns "distribuídos" das faixas soltas)
const albumsBaixadosArquivo = () => path.join(app.getPath('userData'), 'albuns-baixados.json');
function albumsBaixadosLer() {
  try {
    const a = JSON.parse(fs.readFileSync(albumsBaixadosArquivo(), 'utf8'));
    return Array.isArray(a) ? a.map(String) : [];
  } catch (e) { return []; }
}
function albumsBaixadosMarcar(id) {
  try {
    const l = albumsBaixadosLer();
    const sid = String(id);
    if (l.includes(sid)) return;
    l.push(sid);
    fs.writeFileSync(albumsBaixadosArquivo(), JSON.stringify(l));
  } catch (e) { /* silencioso */ }
}

// Entram na fila local (persistente); o id devolvido é o id local, que o renderer usa para acompanhar
ipcMain.handle('api:download', async (event, { type, musicId, createZip = false }) => {
  const it = filaAdd('/download', {
    type,
    music_id: Number(musicId),
    add_to_playlist: false,
    create_zip: !!createZip
  });
  if (type === 'album') albumsBaixadosMarcar(musicId);
  return { ok: true, data: { task_id: it.lid } };
});

ipcMain.handle('api:playlist', (event, { url, createZip = false }) => {
  const it = filaAdd('/playlist/deezer', {
    playlist_url: url,
    add_to_playlist: false,
    create_zip: !!createZip
  });
  return { ok: true, data: { task_id: it.lid } };
});

// Metadados (faixa/artista/capa) das tarefas iniciadas pelo próprio main (favoritos, playlists...)
let taskMeta = null;
const taskMetaArquivo = () => path.join(app.getPath('userData'), 'dl-meta-main.json');
function taskMetaLer() {
  if (taskMeta) return taskMeta;
  try { taskMeta = JSON.parse(fs.readFileSync(taskMetaArquivo(), 'utf8')) || {}; } catch (e) { taskMeta = {}; }
  return taskMeta;
}
async function registrarTaskMeta(taskId, fid) {
  try {
    const r = await deezerPublic(`/track/${fid}`);
    if (!r.ok || !r.data) return;
    const d = r.data;
    const cover = d.album && d.album.cover_medium && !String(d.album.cover_medium).includes('d41d8cd98f00b204e9800998ecf8427e')
      ? d.album.cover_medium : '';
    const m = taskMetaLer();
    const entrada = { id: String(fid), type: 'track', title: d.title || '', artist: (d.artist && d.artist.name) || '', cover };
    m[String(taskId)] = entrada;
    const chaves = Object.keys(m);
    if (chaves.length > 1500) chaves.slice(0, chaves.length - 1500).forEach((k) => delete m[k]);
    fs.writeFileSync(taskMetaArquivo(), JSON.stringify(m));
    return entrada;
  } catch (e) { /* silencioso */ }
  return null;
}

// Blindagem de 404: o objeto é criado dentro do app.whenReady (precisa do organizer/ensureOfflineId)
let recuperacao404 = null;

ipcMain.handle('api:queue', async () => {
  const q = await apiCall('/queue');
  if (q && q.ok && Array.isArray(q.data)) {
    try {
      if (recuperacao404) q.data = recuperacao404.processar(q.data);
    } catch (e) { dlg.warn('recuperação 404: falhou ao processar a fila', e); }
    try { q.data = filaMesclar(q.data); } catch (e) { dlg.warn('fila: falhou ao mesclar a fila local', e); }
    const m = taskMetaLer();
    q.data = q.data.map((t) => (m[String(t.id)] ? { ...t, meta: m[String(t.id)] } : t));
  }
  return q;
});

ipcMain.handle('api:searchPlaylists', async (event, { query }) => {
  try {
    const res = await fetch('https://api.deezer.com/search/playlist?limit=10&q=' + encodeURIComponent(query));
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
    return { ok: true, data: json.data || [] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('api:searchAlbums', async (event, { query }) => {
  try {
    const res = await fetch('https://api.deezer.com/search/album?limit=10&q=' + encodeURIComponent(query));
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
    return { ok: true, data: json.data || [] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Álbuns removidos/indisponíveis no catálogo público respondem "no data"
// (DataException 800), mas continuam na biblioteca da conta. Nesses casos
// caímos no gw-light (autenticado pelo ARL), como já é feito nas playlists privadas.
ipcMain.handle('api:albumTracks', async (event, { id }) => {
  if (!/^\d+$/.test(String(id))) return { ok: false, error: 'id de álbum inválido' };
  let erroPublico = '';
  try {
    const faixas = [];
    for (let index = 0; ; index += 100) {
      const res = await fetch(`https://api.deezer.com/album/${id}/tracks?limit=100&index=${index}`);
      if (!res.ok) { erroPublico = `HTTP ${res.status}`; break; }
      const json = await res.json();
      if (json.error) { erroPublico = json.error.message || 'erro do Deezer'; break; }
      faixas.push(...(json.data || []));
      if (!json.next || !(json.data || []).length) return { ok: true, data: faixas };
    }
  } catch (e) {
    erroPublico = e.message;
  }

  try {
    const g = await gwAlbum(id);
    if (g.tracks.length) {
      await completarFaixas(g.tracks);
      // Sem preview mesmo após procurar versão equivalente: a faixa não existe no
      // catálogo público (o downloader também leva 404), então marcamos indisponível.
      for (const t of g.tracks) {
        if (!t.preview) t.indisponivel = true;
      }
      return { ok: true, data: g.tracks };
    }
    return { ok: false, error: `${erroPublico} | gw: álbum sem faixas` };
  } catch (e) {
    return { ok: false, error: `${erroPublico} | gw: ${gwMascarar(e && e.message ? e.message : e)}` };
  }
});

ipcMain.handle('api:albumInfo', async (event, { id }) => {
  if (!/^\d+$/.test(String(id))) return { ok: false, error: 'id de álbum inválido' };
  let erroPublico = '';
  try {
    const res = await fetch(`https://api.deezer.com/album/${id}`);
    if (!res.ok) {
      erroPublico = `HTTP ${res.status}`;
    } else {
      const json = await res.json();
      if (json.error) erroPublico = json.error.message || 'erro do Deezer';
      else return { ok: true, data: json };
    }
  } catch (e) {
    erroPublico = e.message;
  }

  try {
    const g = await gwAlbum(id);
    return { ok: true, data: g.info };
  } catch (e) {
    return { ok: false, error: `${erroPublico} | gw: ${gwMascarar(e && e.message ? e.message : e)}` };
  }
});

ipcMain.handle('api:artistPage', async (event, { id }) => {
  if (!/^\d+$/.test(String(id))) return { ok: false, error: 'id de artista inválido' };
  try {
    const base = `https://api.deezer.com/artist/${id}`;
    const info = await fetch(base).then((r) => r.json());
    if (info.error) return { ok: false, error: info.error.message || 'erro do Deezer' };

    // top: até o teto da API (100)
    const top = [];
    for (let index = 0; index < 100; index += 50) {
      const j = await fetch(`${base}/top?limit=50&index=${index}`).then((r) => r.json());
      if (j.error) break;
      top.push(...(j.data || []));
      if (!j.next || !(j.data || []).length) break;
    }

    // álbuns: até o fim
    const albums = [];
    for (let index = 0; index < 5000; index += 100) {
      const j = await fetch(`${base}/albums?limit=100&index=${index}`).then((r) => r.json());
      if (j.error) break;
      albums.push(...(j.data || []));
      if (!j.next || !(j.data || []).length) break;
    }

    return { ok: true, data: { info, top, albums } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('api:trackInfo', async (event, { id }) => {
  if (!/^\d+$/.test(String(id))) return { ok: false, error: 'id de faixa inválido' };
  try {
    const res = await fetch(`https://api.deezer.com/track/${id}`);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
    return { ok: true, data: json };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('api:artistByName', async (event, { name }) => {
  const nome = String(name || '').trim();
  if (!nome) return { ok: false, error: 'nome vazio' };
  try {
    const res = await fetch('https://api.deezer.com/search/artist?limit=5&q=' + encodeURIComponent(nome));
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
    const lista = json.data || [];
    if (!lista.length) return { ok: false, error: 'artista não encontrado' };
    const achado = lista.find((a) => String(a.name).toLowerCase() === nome.toLowerCase()) || lista[0];
    return { ok: true, data: { id: achado.id, name: achado.name } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('api:searchArtists', async (event, { query }) => {
  const termo = String(query || '').trim();
  if (!termo) return { ok: true, data: [] };
  try {
    const res = await fetch('https://api.deezer.com/search/artist?limit=6&q=' + encodeURIComponent(termo));
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
    const data = (json.data || []).map((a) => ({
      id: a.id,
      name: a.name,
      picture: a.picture_small || a.picture || ''
    }));
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Leitura pela API pública (playlist pública). Falha em playlist privada.
async function playlistTracksPublica(id) {
  if (!/^\d+$/.test(String(id))) return { ok: false, error: 'id de playlist inválido' };
  try {
    const base = `https://api.deezer.com/playlist/${id}`;
    const info = await fetch(base).then((r) => r.json());
    if (info.error) return { ok: false, error: info.error.message || 'erro do Deezer' };

    const tracks = [];
    for (let index = 0; index < MAX_TRACKS; index += 100) {
      const json = await fetch(`${base}/tracks?limit=100&index=${index}`).then((r) => r.json());
      if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
      const page = json.data || [];
      tracks.push(...page);
      if (!json.next || !page.length) break;
    }

    return {
      ok: true,
      data: {
        title: info.title,
        releaseDate: info.creation_date || '',
        tracks: tracks.map((t) => ({
          id: t.id,
          title: t.title,
          artist: (t.artist && t.artist.name) || '',
          artistId: (t.artist && t.artist.id) || 0,
          album: (t.album && t.album.title) || '',
          albumId: (t.album && t.album.id) || 0,
          cover: (t.album && t.album.cover_small) || '',
          duration: t.duration || 0,
          preview: t.preview || ''
        }))
      }
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Playlist privada: cai no gw-light (autenticado pelo ARL).
ipcMain.handle('api:playlistTracks', async (event, { id }) => {
  const r = await playlistTracksPublica(id);
  if (r.ok) {
    await completarFaixas(r.data.tracks);
    return r;
  }
  if (!/^\d+$/.test(String(id))) return r;
  try {
    const data = await gwPlaylistTracks(id);
    await completarFaixas(data.tracks);
    return { ok: true, data };
  } catch (e) {
    const m = gwMascarar(e && e.message ? e.message : e);
    return { ok: false, error: `${r.error} | gw: ${m}` };
  }
});

// Álbum via gw, no mesmo formato da API pública (info + faixas), para o renderer
// não precisar saber de onde veio.
// 1) deezer.pageAlbum  2) song.getListByAlbum (se a 1ª falhar ou vier sem faixas)
async function gwAlbum(id) {
  const aid = String(id);
  let d = null;
  let lista = [];

  try {
    const r = await gwCall('deezer.pageAlbum', { alb_id: aid, lang: 'en', nb: 500, start: 0, tags: true });
    d = (r && r.DATA) || null;
    lista = (r && r.SONGS && r.SONGS.data) || [];
  } catch (e) {
    d = null;
    lista = [];
  }

  if (!lista.length) {
    const r = await gwCall('song.getListByAlbum', { alb_id: aid, nb: 500, start: 0 });
    lista = (r && r.data) || [];
  }
  if (!d && !lista.length) throw new Error('álbum inacessível');

  const ref = d || lista[0] || {};
  const capaHash = ref.ALB_PICTURE || (lista[0] && lista[0].ALB_PICTURE) || '';
  const artNome = ref.ART_NAME || (lista[0] && lista[0].ART_NAME) || '';
  const artId = ref.ART_ID || (lista[0] && lista[0].ART_ID) || 0;
  const albTitulo = ref.ALB_TITLE || (lista[0] && lista[0].ALB_TITLE) || '';
  const data = ((d && (d.PHYSICAL_RELEASE_DATE || d.ORIGINAL_RELEASE_DATE || d.DIGITAL_RELEASE_DATE)) || '')
    .toString().slice(0, 10);
  const nb = Number(d && d.NUMBER_TRACK) || lista.length;

  const info = {
    id: Number(aid),
    title: albTitulo,
    cover_big: dzImg('cover', capaHash, 500),
    cover_medium: dzImg('cover', capaHash, 250),
    nb_tracks: nb,
    release_date: data,
    artist: { id: Number(artId) || 0, name: artNome }
  };

  const tracks = lista.map((t, i) => ({
    id: String(t.SNG_ID),
    title: (t.SNG_TITLE || '') + (t.VERSION ? ' ' + t.VERSION : ''),
    artist: { id: Number(t.ART_ID) || 0, name: t.ART_NAME || artNome },
    album: { id: Number(aid), title: t.ALB_TITLE || albTitulo },
    track_position: Number(t.TRACK_NUMBER) || i + 1,
    disk_number: Number(t.DISK_NUMBER) || 1,
    duration: Number(t.DURATION) || 0,
    preview: ''          // o gw não traz o preview de 30s: completarFaixas() busca depois
  }));

  return { info, tracks };
}

// Capa de verdade x placeholder do CDN: para hash sem imagem o CDN responde 200 com um
// quadrado cinza, que o <img> considera "carregado". Aqui baixamos os bytes (o renderer não
// pode: CORS) e rejeitamos o que for igual ao placeholder daquele tamanho ou minúsculo.
const capaValidaCache = new Map();   // url -> boolean
const capaPlaceholder = new Map();   // "250x250" -> Buffer | null

async function placeholderDoTamanho(tam) {
  if (capaPlaceholder.has(tam)) return capaPlaceholder.get(tam);
  let buf = null;
  try {
    const url = `https://cdn-images.dzcdn.net/images/cover/00000000000000000000000000000000/${tam}-000000-80-0-0.jpg`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (res.ok) buf = Buffer.from(await res.arrayBuffer());
  } catch (e) { /* sem placeholder de referência: vale só o tamanho mínimo */ }
  capaPlaceholder.set(tam, buf);
  return buf;
}

async function capaValida(url) {
  const u = String(url || '');
  if (!/^https:\/\/cdn-images\.dzcdn\.net\/images\//.test(u)) return false;
  if (capaValidaCache.has(u)) return capaValidaCache.get(u);
  let ok = false;
  try {
    const res = await fetch(u, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      const tam = (u.match(/\/(\d+x\d+)-/) || [])[1] || '250x250';
      const ph = await placeholderDoTamanho(tam);
      ok = buf.length > 2000 && !(ph && ph.equals(buf));
    }
  } catch (e) { ok = false; }
  capaValidaCache.set(u, ok);
  return ok;
}

ipcMain.handle('cover:valida', async (event, { url }) => capaValida(url));

// DEBUG (só fora do app empacotado): resposta crua do gw para uma faixa.
// No Console do DevTools:  await window.api.debugGwTrack("3404945441")
ipcMain.handle('debug:gwTrack', async (event, { id }) => {
  if (app.isPackaged) return { ok: false, error: 'só em modo dev' };
  if (!/^\d+$/.test(String(id))) return { ok: false, error: 'id inválido' };
  try {
    const r = await gwCall('song.getListData', { sng_ids: [String(id)] });
    const t = r && r.data && r.data[0];
    if (!t) return { ok: true, data: null };
    const { TRACK_TOKEN, ...resto } = t;   // não expõe o token
    return { ok: true, data: resto };
  } catch (e) {
    return perfilErro(e);
  }
});

// Faixas de uma playlist via gw (mesmo formato do api:playlistTracks).
// 1) deezer.pagePlaylist  2) playlist.getSongs (se a 1ª falhar ou vier vazia)
async function gwPlaylistTracks(id) {
  const pid = String(id);
  let titulo = '';
  let lista = [];

  try {
    const vistos = new Set();
    let total = Infinity;
    for (let start = 0; start < MAX_TRACKS && vistos.size < total; start += 100) {
      const r = await gwCall('deezer.pagePlaylist', { playlist_id: pid, lang: 'en', nb: 100, start, tags: true });
      if (start === 0) titulo = (r && r.DATA && r.DATA.TITLE) || '';
      const songs = (r && r.SONGS) || {};
      const pagina = songs.data || [];
      total = Number(songs.total) || pagina.length;
      const antes = vistos.size;
      for (const t of pagina) {
        if (vistos.has(String(t.SNG_ID))) continue;
        vistos.add(String(t.SNG_ID));
        lista.push(t);
      }
      if (!pagina.length || vistos.size === antes) break;   // fim, ou o gw ignorou `start`
    }
  } catch (e) {
    lista = [];
  }

  if (!lista.length) {
    const r = await gwCall('playlist.getSongs', { playlist_id: pid, nb: 2000, start: 0 });
    lista = (r && r.data) || [];
  }
  if (!titulo) {
    const p = perfilCache.playlists && perfilCache.playlists.itens.find((x) => x.id === pid);
    titulo = (p && p.title) || '';
  }
  if (!lista.length && !titulo) throw new Error('playlist vazia ou inacessível');

  const tracks = lista.map(mapTrackGw).map((t) => ({
    id: t.id,
    title: t.title,
    artist: t.artist,
    artistId: t.artistId || 0,
    album: t.album,
    albumId: t.albumId || 0,
    cover: t.cover,
    duration: t.duration,
    preview: ''          // o gw não traz o preview de 30s: completarFaixas() busca depois
  }));
  return { title: titulo, releaseDate: '', tracks };
}

// Completa as faixas SEM preview. A faixa é pública mesmo que a playlist seja privada:
//  1) busca o preview em /track/{id};
//  2) se a faixa está indisponível (readable:false, sem preview), procura outra
//     versão tocável pelo ISRC (/track/isrc:XXXX) e substitui id/álbum/capa/preview;
//  3) sem versão tocável, marca `indisponivel: true`.
const normTxt = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Troca a faixa pela versão tocável encontrada (mantém o álbum original quando
// a faixa já vem no formato { album: {id,title} }).
function aplicarAlt(t, alt) {
  t.id = String(alt.id);
  t.preview = alt.preview;
  t.substituida = true;
  delete t.indisponivel;
  if (alt.album && !(t.album && typeof t.album === 'object')) {
    t.album = alt.album.title || t.album;
    t.albumId = alt.album.id || t.albumId;
    t.cover = alt.album.cover_medium || alt.album.cover_small || t.cover;
  }
}

// Procura no catálogo público a mesma música, em etapas cada vez mais frouxas:
//  1) artist:"X" track:"Y"   2) busca livre "X Y"   3) só o título
// Compara título (sem parênteses/acentos) e artista (um contém o outro).
// Duração: prefere ±5s, mas aceita outra duração na última tentativa.
// Deixa em t.motivo o que aconteceu (aparece no tooltip de "Indisponível").
async function buscarEquivalente(t) {
  const titulo = String(t.title || '');
  const artista = typeof t.artist === 'string' ? t.artist : (t.artist && t.artist.name) || '';
  if (!titulo) return null;

  const limpa = (x) => x.replace(/"/g, '');
  const alvo = normTxt(titulo);
  const art = normTxt(artista);
  const dur = Number(t.duration) || 0;
  const tentativas = [];
  if (artista) tentativas.push(`artist:"${limpa(artista)}" track:"${limpa(titulo)}"`);
  if (artista) tentativas.push(`${limpa(artista)} ${limpa(titulo)}`);
  tentativas.push(`track:"${limpa(titulo)}"`);

  let vistos = 0;
  let semPreview = 0;
  for (const q of tentativas) {
    const r = await deezerPublic(`/search/track?q=${encodeURIComponent(q)}&limit=25`);
    const lista = (r.ok && r.data && r.data.data) || [];
    vistos += lista.length;

    const bons = lista.filter((c) => {
      if (!c || !c.id) return false;
      const ct = normTxt(c.title);
      if (!ct || !(ct === alvo || ct.includes(alvo) || alvo.includes(ct))) return false;
      const ca = normTxt(c.artist && c.artist.name);
      if (art && ca && !(ca.includes(art) || art.includes(ca))) return false;
      return true;
    });
    const tocaveis = bons.filter((c) => c.readable !== false && c.preview);
    semPreview += bons.length - tocaveis.length;

    const exata = tocaveis.find((c) => !dur || !c.duration || Math.abs(c.duration - dur) <= 5);
    if (exata) return exata;
    if (tocaveis.length && q === tentativas[tentativas.length - 1]) return tocaveis[0];
  }

  t.motivo = vistos
    ? `Nenhuma versão tocável encontrada (${vistos} resultado(s) na busca${semPreview ? `, ${semPreview} parecido(s) sem preview` : ''})`
    : 'Não existe no catálogo público (busca sem resultados)';
  return null;
}

async function completarFaixas(tracks, concorrencia = 10) {
  const pendentes = tracks.filter((t) => !t.preview);
  let i = 0;
  const worker = async () => {
    while (i < pendentes.length) {
      const t = pendentes[i++];
      try {
        const r = await deezerPublic(`/track/${t.id}`);
        if (!r.ok || !r.data) continue;                       // não deu para saber: deixa como está
        if (r.data.preview) { t.preview = r.data.preview; continue; }

        let alt = null;
        if (r.data.isrc) {
          const a = await deezerPublic(`/track/isrc:${r.data.isrc}`);
          if (a.ok && a.data && a.data.id && a.data.readable && a.data.preview) alt = a.data;
        }
        if (alt) aplicarAlt(t, alt);
        else t.indisponivel = true;
      } catch (e) {
        /* fica como está */
      }

      // Sem preview: usa a versão que o próprio Deezer toca (FALLBACK do gw) ou o
      // mesmo ISRC. É o caso de faixa "removida" que continua tocando na conta.
      let idsTestados = 0;
      if (!t.preview) {
        try {
          const alts = await idsAlternativos(String(t.id));
          idsTestados = alts.length;
          for (const alt of alts) {
            const r = await deezerPublic(`/track/${alt}`);
            if (r.ok && r.data && r.data.preview) {
              aplicarAlt(t, r.data);
              break;
            }
          }
        } catch (e) {
          /* segue para a busca por nome */
        }
      }

      // Ainda sem preview: procura a mesma música em outro lançamento pelo
      // artista + título + duração.
      if (!t.preview) {
        try {
          const alt = await buscarEquivalente(t);
          if (alt) aplicarAlt(t, alt);
        } catch (e) {
          /* fica como está */
        }
        if (!t.preview) {
          t.motivo = (t.motivo || '') + ` · IDs alternativos (gw/ISRC) testados: ${idsTestados}`;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concorrencia, pendentes.length) }, worker));
}

let loginWin = null; // popup atual (para focar numa 2ª tentativa em vez de só errar)
let deezerUaOk = false; // client hints registrados uma vez (a partição vive até o app fechar)

function captureDeezerArl() {
  return new Promise((resolve) => {
    let done = false;
    let erroLoad = null;
    const win = new BrowserWindow({
      width: 480,
      height: 720,
      parent: BrowserWindow.getFocusedWindow() || undefined,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      icon: path.join(__dirname, 'renderer', 'favicon.png'),
      webPreferences: {
        partition: 'deezer-login',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    loginWin = win;

    const ses = win.webContents.session;

    // Identidade de Chrome comum: o login via Google/Apple barra o UA do
    // Electron ("navegador inseguro"). Mesma técnica do youtube-login.js.
    try {
      const id = identidadeChrome(process, app);
      ses.setUserAgent(id.userAgent, id.acceptLanguage);
      if (!deezerUaOk) {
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
          { urls: ['*://*.deezer.com/*', '*://*.google.com/*', '*://*.gstatic.com/*', '*://*.googleapis.com/*', '*://*.apple.com/*', '*://*.facebook.com/*'] },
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
        deezerUaOk = true;
      }
    } catch (e) { /* segue com o UA padrão */ }

    const finish = (arl) => {
      if (done) return;
      done = true;
      ses.cookies.removeListener('changed', onChanged);
      if (loginWin === win) loginWin = null;
      if (!win.isDestroyed()) win.close();
      resolve(arl ? { arl } : { arl: null, error: erroLoad });
    };

    const onChanged = (event, cookie, cause, removed) => {
      if (removed || cookie.name !== 'arl') return;
      if (!cookie.domain.includes('deezer.com')) return;
      if (cookie.value.length < 100) return;
      if (cookie.path && cookie.path !== '/') return;
      finish(cookie.value);
    };

    ses.cookies.on('changed', onChanged);
    win.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3 = navegação cancelada (normal)
      erroLoad = 'não abriu o Deezer (' + desc + '). Verifique a internet e tente de novo';
      lg.warn('deezer-login: ' + erroLoad);
      finish(null);
    });
    win.on('closed', () => finish(null));
    win.loadURL('https://www.deezer.com/login').catch(() => { /* tratado em did-fail-load */ });
  });
}

let loginBusy = false;

ipcMain.handle('deezer:login', async (event) => {
  if (loginBusy) {
    try { if (loginWin && !loginWin.isDestroyed()) loginWin.focus(); } catch (e) { /* ok */ }
    return { ok: false, error: 'login já em andamento' };
  }
  loginBusy = true;
  try {
    // usuário novo: sem pasta base o servidor não sobe, então pede antes do login
    if (!getBasePath()) {
      const sel = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        title: 'Escolha onde salvar suas músicas',
        properties: ['openDirectory', 'createDirectory']
      });
      if (sel.canceled || !sel.filePaths.length) {
        return { ok: false, error: 'escolha a pasta da biblioteca para continuar' };
      }
      writeConfig({ basePath: sel.filePaths[0] });
    }
    const { arl, error } = await captureDeezerArl();
    if (!arl) return { ok: false, error: error || 'login cancelado' };
    const r = await servidor.restart(arl);
    if (!r.ok) return { ok: false, error: r.error };
    sessaoCache = { at: 0, status: 'unknown' }; // o ARL é novo: descarta o veredito antigo
    return { ok: true, port: r.port };
  } finally {
    loginBusy = false;
  }
});

function configFile() {
  return path.join(app.getPath('userData'), 'config.json');
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8')) || {};
  } catch (e) {
    return {};
  }
}

function writeConfig(patch) {
  const cfg = { ...readConfig(), ...patch };
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

ipcMain.handle('config:get', () => {
  const cfg = readConfig();
  const ok = cfg.basePath && fs.existsSync(cfg.basePath);
  const arl = servidor && servidor.getArl();
  return { basePath: ok ? cfg.basePath : null, arl: arl ? 'saved' : 'none', wizardVisto: !!cfg.wizardVisto };
});

ipcMain.handle('config:wizardVisto', () => {
  writeConfig({ wizardVisto: true });
  return { ok: true };
});

ipcMain.handle('config:pickBase', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolha onde salvar suas músicas',
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, error: 'cancelado' };

  const nova = r.filePaths[0];
  const anterior = readConfig().basePath;
  writeConfig({ basePath: nova });

  if (anterior !== nova && servidor && (await servidor.status()).running) {
    const rs = await servidor.restart();
    if (!rs.ok) return { ok: true, basePath: nova, aviso: rs.error };
  }
  return { ok: true, basePath: nova };
});

function getBasePath() {
  const cfg = readConfig();
  return cfg.basePath && fs.existsSync(cfg.basePath) ? cfg.basePath : null;
}

let runtimeRetryAt = 0;
const RUNTIME_RETRY_COOLDOWN = 10 * 60 * 1000; // baixa de novo, no máximo, a cada 10 min

ipcMain.handle('server:status', async () => {
  let st = await servidor.status();
  // Engine ausente (ex.: o download falhou no boot): tenta baixar de novo aqui,
  // então o "Verificar de novo" do modal de pré-requisitos funciona como retry.
  // O boot não marca o cooldown, então a 1ª verificação após a falha tenta na hora.
  if (st.engine === 'missing') {
    const agora = Date.now();
    if (agora - runtimeRetryAt > RUNTIME_RETRY_COOLDOWN) {
      runtimeRetryAt = agora;
      lg.info('runtime ausente: tentando baixar de novo…');
      const rt = await ensureRuntime({
        userDataDir: app.getPath('userData'),
        resourcesPath: app.isPackaged ? process.resourcesPath : path.join(__dirname, 'resources'),
        log: LOG.child('runtime')
      });
      if (rt.ok) {
        if (servidor.recarregarRuntime) servidor.recarregarRuntime();
        st = await servidor.status();
      } else {
        lg.warn('runtime retry: ' + String(rt.error || '').split('\n')[0]);
      }
    }
  }
  if (st.ready || st.running || st.engine === 'missing' || st.arl !== 'saved') return st;
  await servidor.start();
  return servidor.status();
});

ipcMain.handle('server:start', async () => {
  const r = await servidor.start();
  return r.ok ? { ready: true, port: r.port } : { ready: false, error: r.error };
});

let sessaoCache = { at: 0, status: 'unknown' };
const SESSAO_TTL = 60000; // 1 min

async function checarSessao({ forcar = false } = {}) {
  const arl = servidor && servidor.getArl();
  if (!arl) return 'expired';   // sem ARL = não logado, ponto

  const agora = Date.now();
  if (!forcar && agora - sessaoCache.at < SESSAO_TTL) return sessaoCache.status;

  try {
    const res = await fetch(
      'https://www.deezer.com/ajax/gw-light.php?method=deezer.getUserData&input=3&api_version=1.0&api_token=',
      {
        headers: { Cookie: 'arl=' + arl, 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10000)
      }
    );
    if (!res.ok) {
      sessaoCache = { at: agora, status: 'unknown' };
      return 'unknown';
    }
    const json = await res.json();
    const id = Number(json && json.results && json.results.USER && json.results.USER.USER_ID);
    let status = 'unknown';
    if (Number.isFinite(id)) status = id > 0 ? 'ok' : 'expired';
    sessaoCache = { at: agora, status };
    return status;
  } catch (e) {
    sessaoCache = { at: agora, status: 'unknown' };
    return 'unknown';
  }
}

ipcMain.handle('deezer:sessao', (event, opts) => checarSessao({ forcar: !!(opts && opts.forcar) }));

ipcMain.handle('deezer:requireSession', async (event, opts) => {
  const status = await checarSessao({ forcar: !!(opts && opts.forcar) });
  return { ok: status === 'ok', status };
});

ipcMain.handle('deezer:logout', async () => {
  try {
    if (servidor) {
      await servidor.stop();
      servidor.clearArl();
    }
    // Apaga os cookies da janela de login: sem isso o próximo login
    // reaproveitaria a sessão antiga (ou travava sem disparar o cookie).
    try { await session.fromPartition('deezer-login').clearStorageData(); } catch (e) { /* ok */ }
    sessaoCache = { at: 0, status: 'unknown' };
    gwSessao = null;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ============================================================================
// ===== Contas: Spotify (PKCE) e YouTube (cookies.txt) =======================
// ============================================================================
let contas = null; // criado no app.whenReady (antes do servidor)

const semConta = { ok: false, error: 'contas indisponíveis' };

ipcMain.handle('spotify:state', () => (contas ? { ok: true, ...contas.spotify.getState() } : semConta));
ipcMain.handle('spotify:saveConfig', (event, o) => (contas ? contas.spotify.saveCredentials(o || {}) : semConta));
ipcMain.handle('spotify:login', async () => (contas ? contas.spotify.login() : semConta));
ipcMain.handle('spotify:sessao', async (event, opts) =>
  contas ? contas.spotify.sessao({ forcar: !!(opts && opts.forcar) }) : 'unknown');
ipcMain.handle('spotify:logout', () => (contas ? contas.spotify.logout() : semConta));
ipcMain.handle('spotify:fontes', async () => (contas ? contas.spotify.listarFontes() : semConta));
ipcMain.handle('spotify:faixas', async (event, o) => (contas ? contas.spotify.listarFaixas(o || {}) : semConta));
ipcMain.handle('spotify:casar', async (event, o) =>
  (contas ? contas.spotify.casarLote((o && o.faixas) || []) : semConta));

ipcMain.handle('youtube:state', () => (contas ? { ok: true, ...contas.youtube.getState() } : semConta));
// Login numa janela do app (cookies exportados sozinhos)
let youtubeLoginFn = null;
ipcMain.handle('youtube:login', async (event) => {
  if (!contas) return semConta;
  if (!youtubeLoginFn) {
    youtubeLoginFn = createYoutubeLogin({
      electron: { BrowserWindow, app, shell },
      importar: (texto) => contas.youtube.importar(texto),
      log: LOG.child('youtube-login')
    });
  }
  return youtubeLoginFn(BrowserWindow.fromWebContents(event.sender));
});

// Plano B: importar um cookies.txt exportado do navegador
ipcMain.handle('youtube:importar', async (event) => {
  if (!contas) return semConta;
  const win = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolha o cookies.txt do YouTube',
    properties: ['openFile'],
    filters: [{ name: 'cookies.txt', extensions: ['txt'] }, { name: 'Todos', extensions: ['*'] }]
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, error: 'cancelado' };
  try {
    const st = fs.statSync(r.filePaths[0]);
    if (st.size > 5 * 1024 * 1024) return { ok: false, error: 'arquivo grande demais para ser um cookies.txt' };
    return contas.youtube.importar(fs.readFileSync(r.filePaths[0], 'utf8'));
  } catch (e) {
    return { ok: false, error: 'não consegui ler o arquivo' };
  }
});
ipcMain.handle('youtube:sessao', async (event, opts) =>
  contas ? contas.youtube.sessao({ forcar: !!(opts && opts.forcar) }) : 'unknown');
ipcMain.handle('youtube:logout', () => (contas ? contas.youtube.logout() : semConta));

// ============================================================================
// ===== Perfil online (API privada gw-light, autenticada pelo ARL) ===========
// ============================================================================
// A API pública responde "profile is private" para esta conta, então playlists
// e favoritas vêm do gw-light (o mesmo endpoint que o site usa).
// Rotas CONFIRMADAS pelo debug:gw: deezer.getUserData, deezer.pageProfile
// (tab playlists) e song.getFavoriteIds.
// Rota ainda NÃO sondada (por isso tem fallback): song.getListData (detalhes
// das favoritas; se falhar, cai na API pública /track/{id}).
const GW_URL = 'https://www.deezer.com/ajax/gw-light.php';
const GW_TTL = 10 * 60 * 1000;      // vida da sessão (token + cookies)
const PERFIL_TTL = 5 * 60 * 1000;   // cache de playlists / ids de favoritas

let gwSessao = null;      // { arl, cookies, token, userId, at }
let gwSessaoVoo = null;   // promise em andamento (evita 2 getUserData em paralelo)
const perfilCache = { arl: '', playlists: null, playlistsAt: 0, favs: null, favsAt: 0, albums: null, albumsAt: 0 };

const gwTemErro = (j) => {
  const e = j && j.error;
  return Array.isArray(e) ? e.length > 0 : !!(e && Object.keys(e).length);
};

function gwMascarar(msg) {
  const arl = servidor && servidor.getArl();
  const t = String(msg || '');
  return arl ? t.split(arl).join('***') : t;
}

function perfilErro(e) {
  const m = gwMascarar(e && e.message ? e.message : e);
  if (m === 'sem-arl' || m === 'sessao-expirada') return { ok: false, error: 'sessao-expirada' };
  return { ok: false, error: m };
}

// URL de imagem do CDN do Deezer: tipo = cover | playlist | user | artist
const dzImg = (tipo, hash, tam = 250) =>
  hash ? `https://cdn-images.dzcdn.net/images/${tipo}/${hash}/${tam}x${tam}-000000-80-0-0.jpg` : '';

async function gwFetch(method, body, token, cookies) {
  const url = `${GW_URL}?method=${method}&input=3&api_version=1.0&api_token=${encodeURIComponent(token || '')}`;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      Cookie: Object.entries(cookies).map(([k, v]) => k + '=' + v).join('; '),
      'User-Agent': 'Mozilla/5.0',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const lista = (res.headers.getSetCookie && res.headers.getSetCookie()) || [];
  for (const c of lista) {
    const kv = c.split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) cookies[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function gwSessaoGarantir(forcar = false) {
  const arl = servidor && servidor.getArl();
  if (!arl) return Promise.reject(new Error('sem-arl'));
  if (!forcar && gwSessao && gwSessao.arl === arl && Date.now() - gwSessao.at < GW_TTL) {
    return Promise.resolve(gwSessao);
  }
  if (!forcar && gwSessaoVoo) return gwSessaoVoo;

  const p = (async () => {
    const cookies = { arl };
    const json = await gwFetch('deezer.getUserData', null, '', cookies);
    const res = json && json.results;
    const uid = Number(res && res.USER && res.USER.USER_ID);
    if (!Number.isFinite(uid) || uid <= 0 || !res.checkForm) throw new Error('sessao-expirada');
    gwSessao = { arl, cookies, token: res.checkForm, userId: String(uid), at: Date.now() };
    return gwSessao;
  })();
  const limpar = () => { gwSessaoVoo = null; };
  gwSessaoVoo = p;
  p.then(limpar, limpar);
  return p;
}

// Chama um método do gw. Se vier erro, renova a sessão e tenta mais uma vez.
async function gwCall(method, body) {
  for (let tentativa = 0; ; tentativa++) {
    const s = await gwSessaoGarantir(tentativa > 0);
    const json = await gwFetch(method, body, s.token, s.cookies);
    if (!gwTemErro(json)) return json.results;
    if (tentativa >= 1) {
      throw new Error(`gw ${method}: ` + gwMascarar(JSON.stringify(json.error)).slice(0, 200));
    }
  }
}

function perfilCacheOk(chave) {
  const arl = (servidor && servidor.getArl()) || '';
  if (perfilCache.arl !== arl) {            // trocou de conta/ARL: descarta tudo
    perfilCache.arl = arl;
    perfilCache.playlists = perfilCache.favs = perfilCache.albums = null;
    perfilCache.playlistsAt = perfilCache.favsAt = perfilCache.albumsAt = 0;
  }
  return !!perfilCache[chave] && Date.now() - perfilCache[chave + 'At'] < PERFIL_TTL;
}

const normBusca = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// ---- Playlists do perfil (criadas por mim + que sigo) -----------------------
async function perfilPlaylistsCarregar(forcar) {
  if (!forcar && perfilCacheOk('playlists')) return perfilCache.playlists;
  const s = await gwSessaoGarantir();
  const r = await gwCall('deezer.pageProfile', { user_id: s.userId, tab: 'playlists', nb: 500 });
  const tab = r && r.TAB && r.TAB.playlists;
  const dados = (r && r.DATA) || {};
  const u = dados.USER || {};

  const itens = ((tab && tab.data) || []).map((p) => ({
    id: String(p.PLAYLIST_ID),
    title: p.TITLE || '',
    nbTracks: Number(p.NB_SONG) || 0,
    cover: dzImg(p.PICTURE_TYPE || 'playlist', p.PLAYLIST_PICTURE),
    owner: p.PARENT_USERNAME || '',
    minha: String(p.PARENT_USER_ID) === s.userId
  }));

  const resultado = {
    user: {
      id: s.userId,
      nome: u.DISPLAY_NAME || u.BLOG_NAME || '',
      foto: dzImg('user', u.USER_PICTURE, 120),
      seguidores: Number(dados.NB_FOLLOWER) || 0,
      seguindo: Number(dados.NB_FOLLOWING) || 0
    },
    itens
  };
  perfilCache.playlists = resultado;
  perfilCache.playlistsAt = Date.now();
  return resultado;
}

ipcMain.handle('profile:playlists', async (event, { index = 0, limit = 20, filtro = 'todas', busca = '', forcar = false } = {}) => {
  try {
    const d = await perfilPlaylistsCarregar(!!forcar);
    let lista = d.itens;
    if (filtro === 'minhas') lista = lista.filter((p) => p.minha);
    else if (filtro === 'seguindo') lista = lista.filter((p) => !p.minha);
    const b = normBusca(busca);
    if (b) lista = lista.filter((p) => normBusca(p.title + ' ' + p.owner).includes(b));

    const i = Math.max(0, Number(index) || 0);
    const l = Math.min(100, Math.max(1, Number(limit) || 20));
    return {
      ok: true,
      data: {
        user: d.user,
        total: lista.length,
        totalGeral: d.itens.length,
        items: lista.slice(i, i + l),
        hasMore: i + l < lista.length
      }
    };
  } catch (e) {
    return perfilErro(e);
  }
});

// ---- Álbuns favoritados do perfil --------------------------------------------
async function perfilAlbunsCarregar(forcar) {
  if (!forcar && perfilCacheOk('albums')) return perfilCache.albums;
  const s = await gwSessaoGarantir();
  const r = await gwCall('deezer.pageProfile', { user_id: s.userId, tab: 'albums', nb: 500 });
  const tab = r && r.TAB && r.TAB.albums;

  const itens = ((tab && tab.data) || [])
    .map((a) => ({
      id: String(a.ALB_ID || ''),
      title: a.ALB_TITLE || '',
      artist: a.ART_NAME || '',
      cover: dzImg('cover', a.ALB_PICTURE),
      nbTracks: Number(a.NUMBER_TRACK ?? a.NB_SONG ?? a.NB_TRACK) || 0
    }))
    .filter((a) => /^\d+$/.test(a.id));

  perfilCache.albums = { itens };
  perfilCache.albumsAt = Date.now();
  return perfilCache.albums;
}

ipcMain.handle('profile:albums', async (event, { index = 0, limit = 20, busca = '', forcar = false } = {}) => {
  try {
    const d = await perfilAlbunsCarregar(!!forcar);
    const b = normBusca(busca);
    const lista = b ? d.itens.filter((a) => normBusca(a.title + ' ' + a.artist).includes(b)) : d.itens;
    const i = Math.max(0, Number(index) || 0);
    const l = Math.min(100, Math.max(1, Number(limit) || 20));
    return {
      ok: true,
      data: {
        total: lista.length,
        totalGeral: d.itens.length,
        items: lista.slice(i, i + l),
        hasMore: i + l < lista.length
      }
    };
  } catch (e) {
    return perfilErro(e);
  }
});

// Ids dos álbuns "de interesse": baixados como álbum e favoritados no Deezer
ipcMain.handle('albums:interesse', async () => {
  let favoritos = [];
  try {
    const d = await perfilAlbunsCarregar(false);
    favoritos = d.itens.map((a) => a.id);
  } catch (e) { /* sem sessão: só os baixados */ }
  return { baixados: albumsBaixadosLer(), favoritos };
});

// ---- Favoritas do perfil -----------------------------------------------------
const mapTrackGw = (t) => ({
  id: String(t.SNG_ID),
  title: (t.SNG_TITLE || '') + (t.VERSION ? ' ' + t.VERSION : ''),
  artist: t.ART_NAME || '',
  artistId: String(t.ART_ID || ''),
  album: t.ALB_TITLE || '',
  albumId: String(t.ALB_ID || ''),
  cover: dzImg('cover', t.ALB_PICTURE),
  duration: Number(t.DURATION) || 0
});

const mapTrackPublica = (t) => ({
  id: String(t.id),
  title: t.title || '',
  artist: (t.artist && t.artist.name) || '',
  artistId: String((t.artist && t.artist.id) || ''),
  album: (t.album && t.album.title) || '',
  albumId: String((t.album && t.album.id) || ''),
  cover: (t.album && (t.album.cover_medium || t.album.cover)) || '',
  duration: Number(t.duration) || 0,
  preview: t.preview || ''
});

// Todos os ids favoritos, do mais recente para o mais antigo.
// (paginamos até juntar tudo; se o gw ignorar `start`, paramos sem loop infinito)
async function perfilFavIds(forcar) {
  if (!forcar && perfilCacheOk('favs')) return perfilCache.favs;
  const NB = 500;
  const vistos = new Map();
  let start = 0;
  let total = Infinity;
  while (vistos.size < total && start < 20000) {
    const r = await gwCall('song.getFavoriteIds', { nb: NB, start });
    const data = Array.isArray(r && r.data) ? r.data : [];
    total = Number(r && r.total) || start + data.length;
    const antes = vistos.size;
    for (const f of data) vistos.set(String(f.SNG_ID), Number(f.DATE_FAVORITE) || 0);
    if (data.length < NB || vistos.size === antes) break;
    start += data.length;
  }
  const ids = [...vistos.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const datas = {};
  vistos.forEach((ts, id) => { if (ts) datas[id] = ts; });
  const resultado = { ids, datas, total: Math.max(ids.length, Number.isFinite(total) ? total : 0) };
  perfilCache.favs = resultado;
  perfilCache.favsAt = Date.now();
  return resultado;
}

// Datas em que cada faixa foi favoritada (id -> unix seg), guardadas em disco p/ a aba Local funcionar offline
const datasArquivo = () => path.join(app.getPath('userData'), 'favoritos-datas.json');
// ===== Histórico de reprodução (aba Início) =====
// historico.json = { tracks: { id: { t, a, c, d } }, plays: [ { id, ts, s, o } ] }
// ts = ms da escuta | s = segundos realmente ouvidos | o = 1 se tocou do disco (offline)
const HIST_MAX = 50000;
const histArquivo = () => path.join(app.getPath('userData'), 'historico.json');
let histCache = null;
let histTimer = null;
function histCarregar() {
  if (histCache) return histCache;
  try {
    const j = JSON.parse(fs.readFileSync(histArquivo(), 'utf8')) || {};
    histCache = {
      tracks: j.tracks && typeof j.tracks === 'object' ? j.tracks : {},
      plays: Array.isArray(j.plays) ? j.plays : []
    };
  } catch (e) {
    histCache = { tracks: {}, plays: [] };
  }
  return histCache;
}
function histSalvar(agora) {
  if (!histCache) return;
  clearTimeout(histTimer);
  const gravar = () => {
    histTimer = null;
    try {
      const tmp = histArquivo() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(histCache));
      fs.renameSync(tmp, histArquivo());
    } catch (e) {
      try { LOG.child('historico').error('falha ao salvar historico.json: ' + e.message); } catch (x) { }
    }
  };
  if (agora) gravar();
  else histTimer = setTimeout(gravar, 1500);
}
function histAdd(e) {
  const id = String((e && e.id) || '').trim();
  if (!id) return { ok: false };
  const h = histCarregar();
  let ts = Number(e.ts) || Date.now();
  const ultimo = h.plays.length ? h.plays[h.plays.length - 1].ts : 0;
  if (ts <= ultimo) ts = ultimo + 1;
  h.plays.push({ id, ts, s: Math.max(0, Math.round(Number(e.s) || 0)), o: e.o ? 1 : 0 });
  const antigo = h.tracks[id] || {};
  h.tracks[id] = {
    t: String(e.title || antigo.t || '').slice(0, 200),
    a: String(e.artist || antigo.a || '').slice(0, 200),
    c: String(e.cover || antigo.c || ''),
    d: Math.round(Number(e.dur) || antigo.d || 0)
  };
  if (h.plays.length > HIST_MAX) h.plays.splice(0, h.plays.length - HIST_MAX);
  histSalvar(false);
  return { ok: true, ts };
}
function histSegs(ts, s) {
  const h = histCarregar();
  for (let i = h.plays.length - 1; i >= 0 && i >= h.plays.length - 50; i--) {
    if (h.plays[i].ts === ts) {
      h.plays[i].s = Math.max(h.plays[i].s, Math.round(Number(s) || 0));
      histSalvar(false);
      return { ok: true };
    }
  }
  return { ok: false };
}

function datasLer() {
  try { return JSON.parse(fs.readFileSync(datasArquivo(), 'utf8')) || {}; } catch (e) { return {}; }
}
function datasSalvar(datas, locais) {
  const m = datasLer();
  for (const [id, ts] of Object.entries(datas || {})) {
    m[id] = ts;
    if (locais && locais[id]) m[locais[id]] = ts;
  }
  try { fs.writeFileSync(datasArquivo(), JSON.stringify(m)); } catch (e) { dlg.warn('não salvou favoritos-datas.json', e); }
}

// ID favoritado -> ID que está no disco (o próprio ou o FALLBACK do gw). Só devolve os que existem no disco.
const fallbackCache = new Map();
const statusCache = new Map();
let indispMap = null;
const indispArquivo = () => path.join(app.getPath('userData'), 'favoritos-indisp.json');
function indispLer() {
  if (indispMap) return indispMap;
  try { indispMap = JSON.parse(fs.readFileSync(indispArquivo(), 'utf8')) || {}; } catch (e) { indispMap = {}; }
  return indispMap;
}
function indispSalvarArquivo() {
  try { fs.writeFileSync(indispArquivo(), JSON.stringify(indispMap || {})); } catch (e) { /* silencioso */ }
}
function indispMarcar(id) {
  const m = indispLer();
  if (m[id]) return;
  m[id] = Date.now();
  indispSalvarArquivo();
  dlg.warn(`${id} marcada como INDISPONÍVEL`);
}
function indispLimpar(id) {
  const m = indispLer();
  if (!m[id]) return;
  delete m[id];
  indispSalvarArquivo();
  dlg.info(`${id} saiu da lista de indisponíveis`);
}
let altMap = null;
const altArquivo = () => path.join(app.getPath('userData'), 'favoritos-alt.json');
function altLer() {
  if (altMap) return altMap;
  try { altMap = JSON.parse(fs.readFileSync(altArquivo(), 'utf8')) || {}; } catch (e) { altMap = {}; }
  return altMap;
}
function altSalvar(orig, alt) {
  const m = altLer();
  if (m[orig] === alt) return;
  m[orig] = alt;
  try { fs.writeFileSync(altArquivo(), JSON.stringify(m)); } catch (e) { /* silencioso */ }
}
async function resolverLocais(ids) {
  const offSet = new Set(organizerRef ? organizerRef.idsOffline().map(String) : []);
  const out = {};
  const faltam = [];
  for (const raw of ids) {
    const id = String(raw);
    if (offSet.has(id)) { out[id] = id; continue; }
    const salvo = altLer()[id];
    if (salvo && offSet.has(salvo)) { out[id] = salvo; continue; }
    if (fallbackCache.has(id)) {
      const fb = fallbackCache.get(id);
      if (fb && offSet.has(fb)) out[id] = fb;
      continue;
    }
    faltam.push(id);
  }
  for (let i = 0; i < faltam.length; i += 100) {
    try {
      const r = await gwCall('song.getListData', { sng_ids: faltam.slice(i, i + 100) });
      for (const t of (r && r.data) || []) {
        const id = String(t.SNG_ID);
        const fb = t.FALLBACK && t.FALLBACK.SNG_ID ? String(t.FALLBACK.SNG_ID) : '';
        fallbackCache.set(id, fb);
        statusCache.set(id, Number(t.STATUS));
        if (fb && offSet.has(fb)) out[id] = fb;
      }
    } catch (e) { dlg.warn('resolverLocais: gw falhou', e); }
  }
  if (faltam.length) dlg.debug(`resolverLocais: ${ids.length} ids, ${Object.keys(out).length} no disco, ${faltam.length} consultados no gw`);
  return out;
}


// Comparação de faixas para achar "a mesma música" em outro ID.
const MARCADORES_VERSAO = ['ao vivo', 'live', 'acustico', 'acoustic', 'instrumental', 'playback', 'remix'];
function ajudantesBusca(titulo, versao, artista, dur) {
  const norm = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const base = (x) => norm(String(x || '').replace(/[(\[][^)\]]*[)\]]/g, ' ').replace(/\s-\s.*$/, ' '));
  const marcas = (x) => {
    const n = ` ${norm(x)} `;
    const set = new Set();
    for (const m of MARCADORES_VERSAO) if (n.includes(` ${m} `)) set.add(m === 'live' ? 'ao vivo' : m === 'acoustic' ? 'acustico' : m);
    return set;
  };
  const igual = (a, b) => a.size === b.size && [...a].every((m) => b.has(m));
  const completo = `${titulo} ${versao || ''}`;
  const alvoBase = base(titulo);
  const alvoMarcas = marcas(completo);
  const alvoNorm = norm(completo);
  const alvoArt = norm(artista);
  return {
    baseTitulo: alvoBase || titulo,
    ranquear(lista, fidExcluir) {
      return (lista || [])
        .filter((c) => c && /^\d+$/.test(String(c.id)) && String(c.id) !== String(fidExcluir) && c.ok !== false)
        .filter((c) => {
          const cb = base(c.titulo) || base(c.tituloAlt);
          if (!cb || cb !== alvoBase) return false;
          const ca = norm(c.artista);
          if (alvoArt && ca && !(ca === alvoArt || ca.includes(alvoArt) || alvoArt.includes(ca))) return false;
          return igual(marcas(`${c.titulo} ${c.tituloAlt}`), alvoMarcas);
        })
        .map((c) => ({
          c,
          exato: norm(c.titulo) === alvoNorm || norm(c.tituloAlt) === alvoNorm ? 0 : 1,
          d: dur && c.dur ? Math.abs(c.dur - dur) : 0
        }))
        .sort((a, b) => a.exato - b.exato || a.d - b.d)
        .map((x) => x.c.id);
    }
  };
}

// Faixa indisponível no ID salvo (404): procura outra versão tocável da mesma música
// 1) FALLBACK do gw (o ID que o próprio Deezer usa para tocar)  2) mesmo ISRC na API pública
async function idsAlternativos(fid, hint = null) {
  const alts = [];
  const add = (x) => {
    const v = String((x && x.id) || x || '');
    if (/^\d+$/.test(v) && v !== fid && !alts.includes(v)) alts.push(v);
  };
  let isrc = '';
  let titulo = '', artista = '', versao = '', dur = 0;
  try {
    const r = await gwCall('song.getListData', { sng_ids: [fid] });
    const t = r && r.data && r.data[0];
    if (t) {
      if (t.FALLBACK && t.FALLBACK.SNG_ID) add(t.FALLBACK.SNG_ID);
      isrc = t.ISRC || '';
      titulo = t.SNG_TITLE || '';
      artista = t.ART_NAME || '';
      versao = t.VERSION || '';
      dur = Number(t.DURATION) || 0;
    }
  } catch (e) { /* segue */ }
  try {
    if (!isrc) {
      const r = await deezerPublic(`/track/${fid}`);
      if (r.ok && r.data && r.data.isrc) isrc = r.data.isrc;
    }
    if (isrc) {
      const a = await deezerPublic(`/track/isrc:${isrc}`);
      if (a.ok && a.data && a.data.id) add(a.data.id);
    }
  } catch (e) { /* segue */ }
  // sem dados do gw (faixa removida): usa o que a fila/meta souber (título/artista)
  if ((!titulo || !artista) && hint) {
    titulo = titulo || String(hint.title || '');
    artista = artista || String(hint.artist || '');
  }
  // 3) mesma música em outro ID: busca pública + busca do servidor (a que a tela de pesquisa usa).
  //    Compara título COMPLETO (com "(Ao Vivo)" etc.), tolerando o gw e a API pública
  //    separarem título/versão de jeitos diferentes. Testa várias consultas, da exata à frouxa.
  if (!alts.length && titulo && artista) {
    const aj = ajudantesBusca(titulo, versao, artista, dur);
    const acrescentar = (lista) => aj.ranquear(lista, fid).slice(0, 4).forEach(add);
    const consultas = [
      `artist:"${artista.replace(/"/g, '')}" track:"${titulo.replace(/"/g, '')}"`,
      `${artista} ${titulo}`,
      `${aj.baseTitulo} ${artista}`
    ];
    for (const q of consultas) {
      if (alts.length) break;
      try {
        const s = await deezerPublic(`/search/track?q=${encodeURIComponent(q)}&limit=50`);
        acrescentar(((s.ok && s.data && s.data.data) || []).map((x) => ({
          id: x.id,
          titulo: `${x.title_short || x.title || ''} ${x.title_version || ''}`,
          tituloAlt: x.title || '',
          artista: (x.artist && x.artist.name) || '',
          dur: x.duration,
          ok: x.readable !== false
        })));
      } catch (e) { dlg.warn(`${fid} busca pública falhou`, e); }
    }
    for (const q of [`${artista} ${titulo}`, titulo]) {
      if (alts.length) break;
      try {
        const s = await apiCall('/search', { type: 'track', query: q });
        acrescentar(((s.ok && Array.isArray(s.data) && s.data) || []).map((x) => ({
          id: x.id,
          titulo: String(x.title || ''),
          tituloAlt: String(x.title || ''),
          artista: typeof x.artist === 'string' ? x.artist : (x.artist && x.artist.name) || '',
          dur: Number(x.duration) || 0,
          ok: true
        })));
      } catch (e) { dlg.warn(`${fid} busca do servidor falhou`, e); }
    }
  }
  dlg.info(`${fid} alternativas p/ "${artista} - ${titulo}" (isrc ${isrc || '-'}): ${alts.length ? alts.join(', ') : 'nenhuma'}`);
  return alts;
}

// Detalhes (título, artista, capa...) de uma página de ids.
async function perfilFavDetalhes(ids) {
  const porId = new Map();
  try {
    const r = await gwCall('song.getListData', { sng_ids: ids });
    for (const t of (r && r.data) || []) porId.set(String(t.SNG_ID), mapTrackGw(t));
  } catch (e) {
    /* cai no fallback da API pública abaixo */
  }
  const faltam = ids.filter((id) => !porId.has(id));
  if (faltam.length) {
    const rs = await Promise.allSettled(faltam.map((id) => deezerPublic(`/track/${id}`)));
    rs.forEach((x, k) => {
      if (x.status === 'fulfilled' && x.value.ok) porId.set(faltam[k], mapTrackPublica(x.value.data));
    });
  }
  // DEMO (preview de 30s): o gw não traz, busca na API pública
  const semPreview = [...porId.values()].filter((t) => !t.preview);
  await Promise.allSettled(
    semPreview.map(async (t) => {
      const r = await deezerPublic(`/track/${t.id}`);
      if (r.ok && r.data && r.data.preview) t.preview = r.data.preview;
    })
  );
  // Sem DEMO = ID antigo/indisponível (a capa do gw também costuma estar quebrada):
  // pega DEMO e capa da versão alternativa. O id original é mantido. Poucas por vez (limite da API).
  const semDemo = [...porId.values()].filter((t) => !t.preview);
  let k = 0;
  const worker = async () => {
    while (k < semDemo.length) {
      const t = semDemo[k++];
      try {
        const alts = await idsAlternativos(t.id);
        if (organizerRef) {
          const offSet = new Set(organizerRef.idsOffline().map(String));
          const hit = alts.find((a) => offSet.has(String(a)));
          if (hit) t.idLocal = hit; // já baixada por uma versão alternativa
        }
        for (const alt of alts) {
          const r = await deezerPublic(`/track/${alt}`);
          if (!r.ok || !r.data || !r.data.preview) continue;
          t.preview = r.data.preview;
          if (r.data.album) t.cover = r.data.album.cover_medium || r.data.album.cover || t.cover;
          break;
        }
      } catch (e) { /* fica como está */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, semDemo.length) }, worker));
  return ids.map((id) => porId.get(id)).filter(Boolean);
}

ipcMain.handle('profile:favorites', async (event, { index = 0, limit = 20, forcar = false, ids = null } = {}) => {
  try {
    const f = await perfilFavIds(!!forcar);
    const i = Math.max(0, Number(index) || 0);
    const l = Math.min(100, Math.max(1, Number(limit) || 20));
    const pagina = Array.isArray(ids) ? ids.map(String).slice(0, 100) : f.ids.slice(i, i + l);
    const tracks = pagina.length ? await perfilFavDetalhes(pagina) : [];
    const offSet = new Set(organizerRef ? organizerRef.idsOffline().map(String) : []);
    tracks.forEach((t) => { if (!t.idLocal && offSet.has(String(t.id))) t.idLocal = String(t.id); });
    return { ok: true, data: { total: f.total, tracks, hasMore: Array.isArray(ids) ? false : i + l < f.ids.length } };
  } catch (e) {
    return perfilErro(e);
  }
});

// Busca por texto nas favoritas online: devolve os ids que casam (título/artista/álbum).
// Metadados leves em cache (sem resolver preview/alternativas).
const favBuscaCache = new Map(); // id -> texto normalizado
ipcMain.handle('profile:favoriteBusca', async (event, { termo = '' } = {}) => {
  try {
    const b = normBusca(termo);
    const f = await perfilFavIds(false);
    if (!b) return { ok: true, data: { ids: f.ids } };
    const faltam = f.ids.filter((id) => !favBuscaCache.has(id));
    const txt = (t) => normBusca(`${t.title} ${t.artist} ${t.album}`);
    for (let k = 0; k < faltam.length; k += 100) {
      const lote = faltam.slice(k, k + 100);
      try {
        const r = await gwCall('song.getListData', { sng_ids: lote });
        for (const t of (r && r.data) || []) favBuscaCache.set(String(t.SNG_ID), txt(mapTrackGw(t)));
      } catch (e) { dlg.warn('favoriteBusca: lote falhou', e); }
      const sem = lote.filter((id) => !favBuscaCache.has(id));
      for (let q = 0; q < sem.length; q += 10) {
        const rs = await Promise.allSettled(sem.slice(q, q + 10).map((id) => deezerPublic(`/track/${id}`)));
        rs.forEach((x, n) => {
          const id = sem[q + n];
          favBuscaCache.set(id, x.status === 'fulfilled' && x.value.ok && x.value.data ? txt(mapTrackPublica(x.value.data)) : '');
        });
      }
    }
    return { ok: true, data: { ids: f.ids.filter((id) => (favBuscaCache.get(id) || '').includes(b)) } };
  } catch (e) {
    return perfilErro(e);
  }
});

// Ids favoritos + mapa id favoritado -> id que já está no disco (inclui versão alternativa)
ipcMain.handle('profile:favoritePendentes', async (event, { forcar = false } = {}) => {
  try {
    const f = await perfilFavIds(!!forcar);
    const locais = await resolverLocais(f.ids);
    const indisp = Object.keys(indispLer()).filter((id) => !locais[id]);
    dlg.info(`favoritos: ${f.ids.length} ids · ${Object.keys(locais).length} resolvidos no disco · ${indisp.length} indisponíveis`);
    datasSalvar(f.datas, locais);
    return { ok: true, data: { ids: f.ids, total: f.total, locais, indisp, datas: f.datas || {} } };
  } catch (e) {
    return perfilErro(e);
  }
});

// Só os ids (para "Baixar todas": não precisa buscar título de 700 faixas)
ipcMain.handle('profile:favoriteIds', async (event, { forcar = false } = {}) => {
  try {
    const f = await perfilFavIds(!!forcar);
    return { ok: true, data: { ids: f.ids, total: f.total } };
  } catch (e) {
    return perfilErro(e);
  }
});

// ============================================================================
// ===== Explorar (API pública do Deezer) =====================================
// ============================================================================
// Cada canal é registrado UMA única vez. Todos os endpoints paginados aceitam
// { index, limit } e repassam ?limit=&index= para a API.
// `next` (URL da próxima página) vem na resposta quando há mais itens.

async function deezerPublic(path) {
  try {
    const res = await fetch(DEEZER_API + path, {
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { ok: false, error: json.error.message || 'erro do Deezer' };
    return { ok: true, data: json };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Chart global completo (tracks, albums, artists, playlists) — sem paginação
ipcMain.handle('explore:chart', () => deezerPublic('/chart'));

// Faixas do chart (global ou por gênero) — paginado
ipcMain.handle('explore:chartTracks', (event, { genreId = 0, index = 0, limit = 20 } = {}) =>
  deezerPublic(`/chart/${genreId}/tracks?limit=${limit}&index=${index}`)
);

// Álbuns do chart (para "Destaques") — paginado
ipcMain.handle('explore:chartAlbums', (event, { index = 0, limit = 20 } = {}) =>
  deezerPublic(`/chart/0/albums?limit=${limit}&index=${index}`)
);

// Álbuns por gênero (compat: mantém o nome antigo, mas agora paginado)
ipcMain.handle('explore:chartGenre', (event, { genreId, index = 0, limit = 20 } = {}) => {
  if (!/^\d+$/.test(String(genreId))) return { ok: false, error: 'gênero inválido' };
  return deezerPublic(`/chart/${genreId}/albums?limit=${limit}&index=${index}`);
});

// Editoriais: seções gerais
ipcMain.handle('explore:editorial', () => deezerPublic('/editorial'));
ipcMain.handle('explore:editorialSections', () => deezerPublic('/editorial'));

// Seleção editorial (Álbuns da semana) — paginado
ipcMain.handle('explore:selection', (event, { id = 0, index = 0, limit = 20 } = {}) =>
  deezerPublic(`/editorial/${id}/selection?limit=${limit}&index=${index}`)
);

// Lançamentos editoriais — paginado
ipcMain.handle('explore:releases', (event, { id = 0, index = 0, limit = 20 } = {}) =>
  deezerPublic(`/editorial/${id}/releases?limit=${limit}&index=${index}`)
);

// Lista de gêneros (fixa, sem paginação)
ipcMain.handle('explore:genres', () => deezerPublic('/genre'));

function createWindow() {
  const win = new BrowserWindow({
    width: NORMAL_W,
    height: NORMAL_H,
    minWidth: NORMAL_MIN_W,
    minHeight: NORMAL_MIN_H,
    frame: false,
    show: false,
    backgroundColor: '#0b0b0d',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'renderer', 'favicon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // DEBUG (só fora do app empacotado): F12 ou Ctrl+Shift+I abre o DevTools
  if (!app.isPackaged) {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
        win.webContents.toggleDevTools();
        event.preventDefault();
      }
    });
  }

  // rede de segurança: se o splash não fechar, mostra a principal
  win.once('ready-to-show', () => {
    if (!splashWin) win.show();
  });

  const wl = LOG.child('janela');
  ['show', 'hide', 'minimize', 'restore', 'maximize', 'unmaximize', 'closed', 'unresponsive', 'responsive'].forEach((ev) => {
    win.on(ev, () => wl[ev === 'unresponsive' ? 'error' : 'info'](`${ev}${modoMini ? ' (modo mini)' : ''}`));
  });
  ['focus', 'blur'].forEach((ev) => win.on(ev, () => wl.debug(ev)));
  win.webContents.on('render-process-gone', (e, d) => wl.error('render-process-gone', d));
  // Fechar a janela só esconde (vai para a bandeja); sair de verdade é pelo menu da bandeja
  win.on('close', (e) => {
    if (encerrando) return;
    e.preventDefault();
    win.hide();
  });
  win.on('moved', () => {
    if (!modoMini) return;
    clearTimeout(miniSaveTimer);
    miniSaveTimer = setTimeout(() => {
      if (!modoMini || !janelaPrincipal) return;
      const [x, y] = janelaPrincipal.getPosition();
      const yBase = miniListaAberta ? y + janelaPrincipal.getSize()[1] - MINI_H : y;
      writeConfig({ miniX: x, miniY: yBase });
    }, 500);
  });

  return win;
}


app.whenReady().then(async () => {
  protocol.handle('dtmedia', tratarDtmedia);
  if (process.platform === 'win32') app.setAppUserModelId('com.israelnogueira.opensound');
  createSplash();
  splashSet(5, "Iniciando…");

  contas = createAccounts({
    userDataDir: app.getPath('userData'),
    keychain: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (texto) => safeStorage.encryptString(texto),
      decrypt: (buffer) => safeStorage.decryptString(buffer)
    },
    openExternal: (url) => shell.openExternal(url).then(() => ({ ok: true }), (e) => ({ ok: false, error: e.message })),
    log: LOG.child('contas')
  });

  // runtime (Python + deezer-downloader): no instalador já vem embutido; via npm baixa no 1º uso
  {
    const rt = await ensureRuntime({
      userDataDir: app.getPath('userData'),
      resourcesPath: app.isPackaged ? process.resourcesPath : path.join(__dirname, 'resources'),
      log: LOG.child('runtime'),
      onProgress: (pct, msg) => splashSet(5 + Math.round(pct * 0.14), msg)
    });
    if (!rt.ok) {
      lg.warn('runtime indisponível: ' + String(rt.error || '').split('\n')[0]);
      splashSet(19, 'Componentes de download indisponíveis (modo offline)');
      await new Promise((r) => setTimeout(r, 2500));
    }
  }

  servidor = createServer({
    getBasePath,
    youtubeCookiesFile: contas.youtubeCookiesFile,
    onStart: filaAoSubirServidor,
    userDataDir: app.getPath('userData'),
    resourcesPath: app.isPackaged ? process.resourcesPath : path.join(__dirname, 'resources'),
    keychain: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (texto) => safeStorage.encryptString(texto),
      decrypt: (buffer) => safeStorage.decryptString(buffer)
    }
  });

  splashSet(20, "Abrindo a janela…");

  janelaPrincipal = createWindow();
  ligarThumbar(janelaPrincipal);
  criarTray();

  const organizer = createOrganizer({
    apiCall,
    getBasePath,
    restartServer: () => servidor.restart(),
    // playlist privada: a API pública exige login; aqui usa a sessão logada (gw)
    playlistTracksFallback: async (id) => {
      const d = await gwPlaylistTracks(id);
      return (d.tracks || []).map((t) => ({
        id: String(t.id),
        title: t.title,
        artist: { id: t.artistId, name: t.artist },
        album: { id: t.albumId, title: t.album }
      }));
    },
    log: LOG.child('organizer'),
    perf: LOG.child('perf')
  });
  organizerRef = organizer;

  splashSet(45, "Organizando a biblioteca…");

  const cfg = readConfig();
  if (cfg.modoMini) {
    janelaPrincipal.webContents.once('did-finish-load', () => {
      compactarJanela(janelaPrincipal);
    });
  }

  // Trava simples: executa uma função por vez (escritas em arquivo não podem correr em paralelo)
  const criarLock = () => {
    let p = Promise.resolve();
    return (fn) => {
      const r = p.then(fn, fn);
      p = r.catch(() => { });
      return r;
    };
  };
  const lockAlbum = criarLock();
  const lockFavs = criarLock();

  async function waitTaskDone(taskId, timeoutMs = 5 * 60 * 1000) {
    const fim = Date.now() + timeoutMs;
    while (Date.now() < fim) {
      await new Promise((r) => setTimeout(r, 400));
      const q = await apiCall('/queue');
      if (!q.ok) continue;
      const t = (q.data || []).find((x) => String(x.id) === String(taskId));
      if (!t) return { ok: true, sumiu: true };
      const st = t.state === 'mission accomplished' ? 'done' : t.state === 'failed' ? 'err' : 'run';
      if (st === 'done') return { ok: true };
      if (st === 'err') return { ok: false, error: (t.exception || 'falha no download').replace(/^ERROR:\s*/, '') };
    }
    dlg.error(`tarefa ${taskId}: tempo esgotado esperando o download`);
    return { ok: false, error: 'tempo esgotado esperando o download' };
  }

  ipcMain.on('log:renderer', (event, nivel, msg, dado) => {
    const l = LOG.child('renderer');
    (l[nivel] || l.info)(String(msg), dado);
  });
  ipcMain.handle('favorites:datas', () => datasLer());
  ipcMain.handle('hist:add', (event, e) => histAdd(e || {}));
  ipcMain.handle('hist:segs', (event, o) => histSegs(Number(o && o.ts), o && o.s));
  ipcMain.handle('hist:get', () => { const h = histCarregar(); return { tracks: h.tracks, plays: h.plays }; });
  ipcMain.handle('hist:limpar', () => { histCache = { tracks: {}, plays: [] }; histSalvar(true); return { ok: true }; });
  ipcMain.handle('log:abrir', () => shell.openPath(LOG.dir));
  ipcMain.handle('logs:carregar', () => ({ entries: LOG.lerDia(1500), seq: LOG.seq() }));
  ipcMain.handle('logs:limpar', () => ({ ok: LOG.limpar() }));

  ipcMain.handle('album:registrar', (event, album) => organizer.registrarAlbum(album || {}));
  ipcMain.handle('playlist:registrar', (event, pl) => organizer.registrarPlaylist(pl || {}));

  ipcMain.handle('library:get', () => organizer.biblioteca());
  ipcMain.handle('library:tracks', (event, rel) => organizer.faixas(rel));
  ipcMain.handle('library:tracksBatch', (event, rels) => organizer.faixasLote(rels));
  ipcMain.handle('system:resumo', async () => {
    const r = await organizer.resumo();
    let srv = null;
    try { srv = await servidor.status(); } catch (e) { }
    let pend = 0;
    try { pend = filaPendentes(); } catch (e) { }
    const mem = process.memoryUsage();
    return {
      ...r,
      fila: { pendentes: pend },
      servidor: srv ? { rodando: !!(srv.ready || srv.running), engine: srv.engine || '', porta: srv.port || null } : null,
      app: {
        versao: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        plataforma: `${process.platform} ${process.arch}`,
        dados: app.getPath('userData'),
        log: LOG.arquivo(),
        memoriaMB: Math.round(mem.rss / 1048576),
        ativoSeg: Math.round(process.uptime()),
      },
    };
  });
  ipcMain.handle('system:corrigir', (event, tipo) => organizer.corrigir(String(tipo || '')));
  ipcMain.handle('library:ids', () => organizer.idsOffline());
  ipcMain.handle('library:tasks', () => organizer.tasksProcessadas());
  ipcMain.handle('library:path', (event, id) => organizer.caminhoDe(id));
  ipcMain.handle('library:fsPath', (event, { id = '', url = '' } = {}) => {
    try {
      let u = id ? organizer.caminhoDe(id) : '';
      if (!u && url && /^file:/i.test(url)) u = url;
      return u ? require('url').fileURLToPath(u) : '';
    } catch (e) {
      return '';
    }
  });
  ipcMain.handle('library:artist', (event, nome) => organizer.faixasArtista(nome));
  ipcMain.handle('library:cover', (event, { tipo, id }) => organizer.libraryCover(tipo, id));

  ipcMain.handle('library:artistAlbums', (event, nome) => organizer.albunsDoArtista(nome));
  ipcMain.handle('library:artistPlaylists', (event, nome) => organizer.playlistsDoArtista(nome));

  organizer.start();

  async function ensureOffline(id) {
    const fid = String(id || '');
    try {
      const loc = (await resolverLocais([fid]))[fid];
      if (loc) {
        dlg.debug(`${fid} já está no disco${loc !== fid ? ' como ' + loc : ''}`);
        return { ok: true, id: loc };
      }
    } catch (e) { dlg.warn(`${fid} resolverLocais falhou`, e); }

    // Retirada do catálogo (STATUS 3, sem FALLBACK): nem tenta o ID original (evita o 404 na fila)
    if (statusCache.get(fid) === 3 && !fallbackCache.get(fid)) {
      dlg.info(`${fid} retirada do catálogo (STATUS 3, sem FALLBACK): pulando o ID original`);
      const sess = await checarSessao();
      if (sess === 'expired') return { ok: false, error: 'sessao-expirada' };
      const alts0 = await idsAlternativos(fid);
      for (const alt of alts0) {
        const ra = await ensureOfflineId(alt);
        if (ra.ok) { altSalvar(fid, alt); indispLimpar(fid); dlg.info(`${fid} OK via alternativa ${alt}`); return { ok: true, id: alt, substituida: true }; }
        dlg.warn(`${fid} alternativa ${alt} falhou: ${ra.error}`);
      }
      indispMarcar(fid);
      return { ok: false, error: 'faixa indisponível no Deezer (retirada ou bloqueada no seu país)', indisponivel: true };
    }

    const r = await ensureOfflineId(fid);
    if (r.ok) indispLimpar(fid);
    if (r.ok || r.error === 'sessao-expirada' || r.error === 'id inválido') return r;
    dlg.warn(`${fid} falhou no ID original: ${r.error}`);
    const alts = await idsAlternativos(fid);
    for (const alt of alts) {
      const ra = await ensureOfflineId(alt);
      if (ra.ok) { altSalvar(fid, alt); indispLimpar(fid); dlg.info(`${fid} OK via alternativa ${alt}`); return { ok: true, id: alt, substituida: true }; }
      dlg.warn(`${fid} alternativa ${alt} falhou: ${ra.error}`);
    }
    if (!alts.length && /404/.test(String(r.error))) {
      indispMarcar(fid);
      return { ok: false, error: 'faixa indisponível no Deezer (retirada ou bloqueada no seu país)', indisponivel: true };
    }
    return alts.length
      ? { ok: false, error: `${r.error} (versões alternativas tentadas: ${alts.join(', ')})` }
      : r;
  }

  async function ensureOfflineId(id) {
    const fid = String(id || '');
    if (!/^\d+$/.test(fid)) return { ok: false, error: 'id inválido' };

    const sess = await checarSessao();
    if (sess === 'expired') return { ok: false, error: 'sessao-expirada' };

    if (organizer.idsOffline().includes(fid)) return { ok: true, id: fid };

    const r = await apiCall('/download', {
      type: 'track',
      music_id: Number(fid),
      add_to_playlist: false,
      create_zip: false
    });
    if (!r.ok) { dlg.error(`${fid} /download recusado: ${r.error}`); return { ok: false, error: r.error }; }
    if (recuperacao404) recuperacao404.marcarInterna(r.data.task_id);

    const meta = await registrarTaskMeta(r.data.task_id, fid);
    const t0 = Date.now();
    dlg.info(`${fid} download iniciado (tarefa ${r.data.task_id})${meta ? ` "${meta.artist} - ${meta.title}"` : ''}`);
    const done = await waitTaskDone(r.data.task_id);
    if (!done.ok) { dlg.error(`${fid} tarefa ${r.data.task_id} falhou: ${done.error}`); return { ok: false, error: done.error }; }

    for (let i = 0; i < 30; i++) {
      if (organizer.idsOffline().includes(fid)) break;
      await new Promise((rr) => setTimeout(rr, 500));
    }
    if (!organizer.idsOffline().includes(fid)) {
      dlg.error(`${fid} tarefa concluiu mas o organizer não moveu o arquivo para a biblioteca`);
      return { ok: false, error: 'download concluiu mas o organizer não moveu o arquivo' };
    }
    dlg.info(`${fid} concluído em ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    try {
      const info = await fetch(`https://api.deezer.com/track/${fid}`).then((r) => r.json());
      if (info && !info.error && info.album && info.album.id) {
        const albumId = String(info.album.id);
        const albumTitle = info.album.title || '';
        const albumArtist = (info.artist && info.artist.name) || '';
        const albumTracks = await fetch(
          `https://api.deezer.com/album/${albumId}/tracks?limit=100`
        ).then((r) => r.json());
        if (albumTracks && albumTracks.data && albumTracks.data.length) {
          await lockAlbum(() => organizer.registrarAlbum({
            id: albumId,
            title: albumTitle,
            artist: albumArtist,
            trackIds: albumTracks.data.map((t) => t.id)
          }));
        }
      }
    } catch (e) {
      /* silencioso */
    }

    return { ok: true, id: fid };
  }

  // ===== Blindagem contra 404 (faixa retirada / ID morto) =====
  // Olha a fila (a UI consulta a cada 1-4s). Tarefa que falhou com "404 ... /track/ID":
  //   1) já está no disco por outro ID?  2) procura versão alternativa (gw FALLBACK, ISRC, busca)
  //   3) baixa a alternativa  4) se nada existir, marca "Indisponível" com mensagem clara.
  // Segurança: fila serial, limite de tempo por faixa, tarefas internas ignoradas (sem loop),
  // resultado guardado em disco e try/catch em todas as etapas.
  const REC_ARQ = path.join(app.getPath('userData'), 'dl-recuperadas.json');
  const REC_TIMEOUT = 10 * 60 * 1000;      // teto por faixa
  const REC_TTL_INDISP = 6 * 3600 * 1000;  // não reprocessa indisponível por 6h
  const REC_TTL_FALHA = 5 * 60 * 1000;     // erro transitório: tenta de novo após 5 min
  const REC_MAX_FILA = 300;
  const recPorFaixa = (() => { try { return JSON.parse(fs.readFileSync(REC_ARQ, 'utf8')) || {}; } catch (e) { return {}; } })();
  const recPorTarefa = new Map(); // taskId -> { fid, estado, alt?, erro? }
  const recFila = [];
  const recNaFila = new Set();
  const recInternas = new Set();
  let recRodando = false;

  const recSalvar = () => {
    try {
      const chaves = Object.keys(recPorFaixa);
      if (chaves.length > 2000) chaves.slice(0, chaves.length - 2000).forEach((k) => delete recPorFaixa[k]);
      fs.writeFileSync(REC_ARQ, JSON.stringify(recPorFaixa));
    } catch (e) { dlg.warn('recuperação 404: não consegui salvar o estado', e); }
  };

  const recFaixaDaTarefa = (t) => {
    const exc = String(t.exception || '');
    if (!/404|not\s*found/i.test(exc)) return '';
    let m = /\/track\/(\d+)/.exec(exc);
    if (!m) m = /track_id['"]?\s*:\s*(\d+)/.exec(String(t.args || ''));
    return m ? m[1] : '';
  };

  async function recProcessarFaixa(fid, taskId) {
    const sess = await checarSessao();
    if (sess === 'expired') return { estado: 'falhou', erro: 'sessão do Deezer expirada' };

    const loc = (await resolverLocais([fid]))[fid];
    if (loc) return { estado: 'ok', alt: loc };

    const meta = taskMetaLer()[String(taskId)];
    const alts = await idsAlternativos(fid, meta ? { title: meta.title, artist: meta.artist } : null);
    for (const alt of alts.slice(0, 5)) {
      const ra = await ensureOfflineId(alt);
      if (ra.ok) { altSalvar(fid, alt); indispLimpar(fid); return { estado: 'ok', alt }; }
      if (ra.error === 'sessao-expirada') return { estado: 'falhou', erro: 'sessão do Deezer expirada' };
      dlg.warn(`${fid} alternativa ${alt} falhou: ${ra.error}`);
    }
    indispMarcar(fid);
    return { estado: 'indisp' };
  }

  async function recRodar() {
    if (recRodando) return;
    recRodando = true;
    try {
      while (recFila.length) {
        const { fid, taskId } = recFila.shift();
        let res;
        try {
          res = await Promise.race([
            recProcessarFaixa(fid, taskId),
            new Promise((r) => setTimeout(() => r({ estado: 'falhou', erro: 'tempo esgotado procurando alternativa' }), REC_TIMEOUT))
          ]);
        } catch (e) {
          dlg.error(`${fid} recuperação 404 lançou erro`, e);
          res = { estado: 'falhou', erro: String((e && e.message) || e) };
        }
        recNaFila.delete(fid);
        recPorFaixa[fid] = { ...res, em: Date.now() };
        for (const [tid, st] of recPorTarefa) if (st.fid === fid) recPorTarefa.set(tid, { fid, ...res });
        recSalvar();
        dlg.info(`${fid} recuperação 404: ${res.estado}${res.alt ? ' via ' + res.alt : ''}${res.erro ? ' (' + res.erro + ')' : ''}`);
      }
    } finally {
      recRodando = false;
      if (recFila.length) setTimeout(() => recRodar().catch(() => { }), 500);
    }
  }

  recuperacao404 = {
    marcarInterna: (taskId) => { recInternas.add(String(taskId)); },
    // Recebe a fila do servidor, agenda o que falhou com 404 e devolve a fila com o estado ajustado
    processar(tarefas) {
      const agora = Date.now();
      return tarefas.map((t) => {
        const tid = String(t.id);
        if (t.state !== 'failed' || recInternas.has(tid)) return t;
        const fid = recFaixaDaTarefa(t);
        if (!fid) return t;

        let st = recPorTarefa.get(tid);
        if (!st) {
          const antes = recPorFaixa[fid];
          const valido = antes && ((antes.estado === 'ok' && organizerRef && organizerRef.idsOffline().map(String).includes(String(antes.alt)))
            || (antes.estado === 'indisp' && agora - antes.em < REC_TTL_INDISP)
            || (antes.estado === 'falhou' && agora - antes.em < REC_TTL_FALHA));
          if (valido) {
            st = { fid, estado: antes.estado, alt: antes.alt, erro: antes.erro };
          } else {
            st = { fid, estado: 'buscando' };
            if (!recNaFila.has(fid) && recFila.length < REC_MAX_FILA) {
              recNaFila.add(fid);
              recFila.push({ fid, taskId: tid });
              recRodar().catch((e) => dlg.error('recuperação 404: loop falhou', e));
            }
          }
          recPorTarefa.set(tid, st);
        }

        if (st.estado === 'buscando') {
          return { ...t, state: 'active', exception: '', progress: [0, 0], result: 'None' };
        }
        if (st.estado === 'ok') {
          return { ...t, state: 'mission accomplished', exception: '', result: `'Recuperada por outra versão (ID ${st.alt})'` };
        }
        if (st.estado === 'indisp') {
          return { ...t, exception: 'Faixa indisponível no Deezer (retirada ou bloqueada no seu país). Nenhuma versão alternativa encontrada.' };
        }
        return { ...t, exception: `${t.exception} · recuperação automática falhou: ${st.erro || 'erro desconhecido'}` };
      });
    }
  };

  // ===== Favoritos =====
  ipcMain.handle('favorites:list', () => organizer.favsList());
  ipcMain.handle('favorites:add', async (event, id) => {
    const fid = String(id || '');
    if (!/^\d+$/.test(fid)) return { ok: false, error: 'id inválido' };
    dlg.info(`favoritos: adicionar ${fid}`);
    const eo = await ensureOffline(fid);
    if (!eo.ok) { dlg.warn(`favoritos: ${fid} NÃO adicionada: ${eo.error}`); return eo; }
    const realId = eo.id || fid;
    const rf = await lockFavs(() => organizer.favsAdd(realId));
    dlg.info(`favoritos: ${fid} -> ${realId} ${rf && rf.ok ? (rf.jaExistia ? '(já estava em Mais queridas)' : 'adicionada em Mais queridas') : 'FALHOU: ' + (rf && rf.error)}`);
    return { ...rf, id: realId };
  });
  ipcMain.handle('favorites:remove', (event, id) => {
    const fid = String(id || '');
    if (!/^\d+$/.test(fid)) return { ok: false, error: 'id inválido' };
    return organizer.favsRemove(fid);
  });

  ipcMain.handle('favorites:reorder', (event, ids) => {
    if (!Array.isArray(ids)) return { ok: false, error: 'lista inválida' };
    return lockFavs(() => organizer.favsReordenar(ids.map(String)));
  });

  // ===== Playlists do usuário =====
  ipcMain.handle('playlists:list', () => organizer.playlistsList());
  ipcMain.handle('playlists:meta', () => organizer.playlistsComMeta());
  ipcMain.handle('playlists:create', (event, title) => organizer.criarPlaylistVazia(title));
  ipcMain.handle('playlists:addFaixa', async (event, { title, id }) => {
    const fid = String(id || '');
    if (!/^\d+$/.test(fid)) return { ok: false, error: 'id inválido' };
    if (!title) return { ok: false, error: 'playlist vazia' };
    const eo = await ensureOffline(fid);
    if (!eo.ok) return eo;
    return organizer.playlistAddFaixa(title, eo.id || fid);
  });
  ipcMain.handle('playlists:removeFaixa', (event, { title, id }) => {
    const fid = String(id || '');
    if (!/^\d+$/.test(fid)) return { ok: false, error: 'id inválido' };
    if (!title) return { ok: false, error: 'playlist vazia' };
    return organizer.playlistRemoveFaixa(title, fid);
  });
  ipcMain.handle('playlists:delete', (event, title) => organizer.playlistDelete(title));
  ipcMain.handle('playlists:tocar', (event, title) => organizer.playlistTocar(title));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      janelaPrincipal = createWindow();
      ligarThumbar(janelaPrincipal);
    }
  });

  splashSet(80, "Quase lá…");
  fecharSplash();
});

let saindo = false;
app.on('before-quit', async (event) => {
  if (saindo) return;
  if (!servidor && !organizerRef) return;
  saindo = true;
  event.preventDefault();
  try {
    if (miniTopmostTimer) {
      clearInterval(miniTopmostTimer);
      miniTopmostTimer = null;
    }
    if (organizerRef && typeof organizerRef.flush === 'function') {
      try {
        organizerRef.flush();
      } catch (e) {
        /* segue o jogo */
      }
    }
    if (servidor) {
      // última sincronização da fila local: tira do arquivo o que acabou de concluir (evita rebaixar no próximo início)
      try { await Promise.race([filaTick(false), new Promise((r) => setTimeout(r, 1500))]); } catch (e) { /* segue */ }
      await Promise.race([servidor.stop(), new Promise((r) => setTimeout(r, 3000))]);
    }
  } catch (e) {
    /* segue o jogo */
  }
  app.exit(0);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});