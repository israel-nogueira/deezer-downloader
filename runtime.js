'use strict';
// =====================================================================
// runtime.js — Python + deezer-downloader + yt-dlp, instalados no 1º uso
//
// Windows : baixa o bundle .tar.gz do GitHub Releases do open-sound
// Linux   : baixa o Python (python-build-standalone) e roda pip install
// macOS   : igual ao Linux (builds x86_64/aarch64-apple-darwin do python-build-standalone)
//
// Destino : <userData>/runtime/python/...
// Pula tudo se já existir o runtime embutido (instalador .exe / AppImage / deb)
// =====================================================================

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');

// ---- AJUSTE AQUI ----------------------------------------------------
const RUNTIME_VERSION = 1;                 // suba para forçar reinstalação
const GH_OWNER = 'israel-nogueira';
const GH_REPO = 'open-sound';
const WIN_TAG = 'runtime-v1';              // tag do release com o bundle do Windows
const WIN_ASSET = 'opensound-runtime-win32-x64.tar.gz';
const WIN_SHA256 = 'f40f0754a64c5461e2841ab92c94beb44fdb42255f7a6000551779c1d313f278';                    // sha256 do WIN_ASSET (vazio = não verifica)
const PY_MINOR = '3.13';
const PBS_API = 'https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest';
const PIP_PACKAGES = ['deezer-downloader==2.15.0', 'yt-dlp'];
// ---------------------------------------------------------------------

const MARKER = '.ready.json';
const EXEC_TIMEOUT = 10 * 60 * 1000;
const ehWin = process.platform === 'win32';

const pythonPath = (baseDir) =>
  ehWin
    ? path.join(baseDir, 'python', 'python.exe')
    : path.join(baseDir, 'python', 'bin', 'python3');

const runtimeDir = (userDataDir) => path.join(userDataDir, 'runtime');

const jaPronto = (base) => {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(base, MARKER), 'utf8'));
    return m.v === RUNTIME_VERSION && fs.existsSync(pythonPath(base));
  } catch (e) {
    return false;
  }
};

// ---- rede -----------------------------------------------------------
const abrir = (url, headers, redirs = 5) =>
  new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'opensound', ...headers } }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (redirs <= 0) return reject(new Error('redirecionamentos demais'));
        return resolve(abrir(new URL(res.headers.location, url).toString(), headers, redirs - 1));
      }
      if (code !== 200) {
        res.resume();
        const extra = code === 403 ? ' (limite de requisições do GitHub? aguarde alguns minutos e tente de novo)' : '';
        return reject(new Error('HTTP ' + code + ' em ' + url + extra));
      }
      resolve({ res, req });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout de conexão')));
  });

const getJson = async (url) => {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
  const { res } = await abrir(url, headers);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const STALL_MS = 60000; // sem dados por tanto tempo = travou, aborta (o loop tenta de novo)
const DOWNLOAD_TENTATIVAS = 3;

// Uma tentativa de download para `dest`; devolve o sha256 (hex) calculado.
// Aborta se ficar STALL_MS sem receber dados (antes travava para sempre no splash).
const baixarUmaVez = (url, dest, onFrac) =>
  new Promise(async (resolve, reject) => {
    let res;
    let req;
    try {
      ({ res, req } = await abrir(url, {}));
    } catch (e) {
      return reject(e);
    }
    const total = Number(res.headers['content-length']) || 0;
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(dest);
    let got = 0;
    let settled = false;
    let parado = null;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(parado);
      fn(v);
    };
    const armar = () => {
      clearTimeout(parado);
      parado = setTimeout(() => {
        const e = new Error(`download travou (sem dados por ${Math.round(STALL_MS / 1000)}s)`);
        try { req.destroy(e); } catch (x) { /* ok */ }
        try { res.destroy(e); } catch (x) { /* ok */ }
        try { out.destroy(e); } catch (x) { /* ok */ }
        done(reject, e);
      }, STALL_MS);
    };
    armar();
    res.on('data', (c) => {
      got += c.length;
      hash.update(c);
      if (total) onFrac(got / total);
      armar();
    });
    res.on('error', (e) => done(reject, e));
    out.on('error', (e) => done(reject, e));
    out.on('finish', () => done(resolve, hash.digest('hex')));
    res.pipe(out);
  });

// baixa para `dest` com retry (limpa o parcial antes de cada tentativa)
const baixar = async (url, dest, onFrac, info) => {
  let err = null;
  for (let t = 1; t <= DOWNLOAD_TENTATIVAS; t++) {
    try {
      try { fs.rmSync(dest, { force: true }); } catch (e) { /* ok */ }
      return await baixarUmaVez(url, dest, onFrac);
    } catch (e) {
      err = e;
      info(`download falhou (${e.message}). ` + (t < DOWNLOAD_TENTATIVAS ? 'Tentando de novo…' : 'Sem mais tentativas.'));
      if (t < DOWNLOAD_TENTATIVAS) await new Promise((r) => setTimeout(r, t * 2000));
    }
  }
  throw err;
};

// ---- processos ------------------------------------------------------
const rodar = (exe, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      { windowsHide: true, timeout: EXEC_TIMEOUT, maxBuffer: 20 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        if (err) {
          err.message += '\n' + String(stderr || stdout || '').slice(-1500);
          return reject(err);
        }
        resolve(stdout);
      }
    );
  });

// tar do Windows 10+ (bsdtar). cwd = pasta do arquivo, para nunca passar "C:\..." ao tar
// (o GNU tar interpretaria "C:" como host remoto).
const tarExe = ehWin ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const extrair = async (arquivo) => {
  try {
    await rodar(tarExe, ['-xzf', path.basename(arquivo)], { cwd: path.dirname(arquivo) });
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      throw new Error('ferramenta tar não encontrada' + (ehWin ? ' (precisa do Windows 10 1803 ou superior)' : ' (instale o tar)'));
    }
    throw e;
  }
};

// ---- troca de pasta -------------------------------------------------
// No Windows o antivírus costuma segurar os arquivos recém-extraídos (EPERM no rename):
// tenta algumas vezes e, se continuar bloqueado, copia.
const mover = async (de, para, info) => {
  const bloqueio = ['EPERM', 'EACCES', 'EBUSY'];
  for (let tentativa = 1; tentativa <= 8; tentativa++) {
    try {
      fs.renameSync(de, para);
      return;
    } catch (e) {
      if (!bloqueio.includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, tentativa * 500));
    }
  }
  info('rename bloqueado, copiando a pasta');
  await fs.promises.cp(de, para, { recursive: true });
  try { fs.rmSync(de, { recursive: true, force: true }); } catch (e) { /* sai na próxima instalação */ }
};

// ---- Linux: Python standalone --------------------------------------
const alvoLinux = () => {
  if (process.arch === 'x64') return 'x86_64-unknown-linux-gnu';
  if (process.arch === 'arm64') return 'aarch64-unknown-linux-gnu';
  return null;
};

const alvoMac = () => {
  if (process.arch === 'x64') return 'x86_64-apple-darwin';
  if (process.arch === 'arm64') return 'aarch64-apple-darwin';
  return null;
};

const acharPython = async (triple) => {
  const rel = await getJson(PBS_API);
  const re = new RegExp(
    '^cpython-' + PY_MINOR.replace('.', '\\.') + '\\.\\d+\\+\\d{8}-' + triple + '-install_only\\.tar\\.gz$'
  );
  const a = (rel.assets || []).find((x) => re.test(x.name));
  if (!a) throw new Error('build do Python ' + PY_MINOR + ' não encontrada para ' + triple);
  const m = /^sha256:([0-9a-f]{64})$/i.exec(a.digest || '');
  return { url: a.browser_download_url, sha256: m ? m[1].toLowerCase() : '' };
};

// ---- instalação -----------------------------------------------------
const executar = async ({ userDataDir, resourcesPath, onProgress, log }) => {
  const info = (m) => {
    try { (log.info || log.log).call(log, '[runtime] ' + m); } catch (e) { /* ok */ }
  };
  let ultimo = -1;
  const prog = (pct, texto) => {
    const p = Math.max(0, Math.min(100, Math.round(pct)));
    if (p === ultimo) return;
    ultimo = p;
    try { if (onProgress) onProgress(p, texto); } catch (e) { /* ok */ }
  };

  // runtime embutido (instalador): nada a fazer
  if (resourcesPath && fs.existsSync(pythonPath(path.join(resourcesPath, 'server')))) {
    return { ok: true, kind: 'embedded' };
  }

  const base = runtimeDir(userDataDir);
  if (jaPronto(base)) return { ok: true, kind: 'downloaded' };

  if (!ehWin && process.platform !== 'linux' && process.platform !== 'darwin') {
    return { ok: false, error: 'sistema não suportado: ' + process.platform };
  }
  if (ehWin && process.arch !== 'x64') {
    return { ok: false, error: 'Windows ' + process.arch + ' ainda não é suportado' };
  }
  const triple = ehWin ? null : process.platform === 'darwin' ? alvoMac() : alvoLinux();
  if (!ehWin && !triple) return { ok: false, error: 'arquitetura não suportada: ' + process.arch };

  const tmp = base + '.tmp';
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });

    prog(0, 'Preparando componentes…');
    let url;
    let sha;
    if (ehWin) {
      url = 'https://github.com/' + GH_OWNER + '/' + GH_REPO + '/releases/download/' + WIN_TAG + '/' + WIN_ASSET;
      sha = WIN_SHA256.toLowerCase();
    } else {
      const py = await acharPython(triple);
      url = py.url;
      sha = py.sha256;
    }

    const arquivo = path.join(tmp, 'runtime.tar.gz');
    const fimDownload = ehWin ? 85 : 55;
    info('baixando ' + url);
    const hash = await baixar(url, arquivo, (f) => prog(f * fimDownload, 'Baixando componentes…'), info);
    if (sha && hash !== sha) throw new Error('checksum inválido no download');
    if (!sha) info('sem checksum para verificar');

    prog(fimDownload, 'Extraindo…');
    await extrair(arquivo);
    fs.rmSync(arquivo, { force: true });
    if (!fs.existsSync(pythonPath(tmp))) {
      throw new Error('Python não encontrado após extrair — o antivírus pode ter removido arquivos. Verifique a quarentena do antivírus e tente de novo');
    }

    // troca tmp -> base
    fs.rmSync(base, { recursive: true, force: true });
    await mover(tmp, base, info);

    if (!ehWin) {
      prog(65, 'Instalando dependências…');
      await rodar(
        pythonPath(base),
        ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-warn-script-location', ...PIP_PACKAGES],
        { env: { ...process.env, PYTHONUTF8: '1', PIP_NO_INPUT: '1' } }
      );
    }

    prog(96, 'Verificando…');
    // A 1ª execução pode ser lenta (antivírus escaneando): tenta 3x antes de desistir
    let verErr = null;
    for (let t = 1; t <= 3; t++) {
      try {
        await rodar(pythonPath(base), ['-c', 'import deezer_downloader'], { timeout: 60000 });
        verErr = null;
        break;
      } catch (e) {
        verErr = e;
        if (t < 3) {
          info(`verificação ${t}/3 falhou, tentando de novo…`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
    if (verErr) throw verErr;
    fs.writeFileSync(
      path.join(base, MARKER),
      JSON.stringify({ v: RUNTIME_VERSION, at: new Date().toISOString() })
    );
    prog(100, 'Pronto');
    return { ok: true, kind: 'downloaded' };
  } catch (e) {
    info('falhou: ' + e.message);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (x) { /* ok */ }
    try { fs.rmSync(base, { recursive: true, force: true }); } catch (x) { /* ok */ }
    return { ok: false, error: e.message };
  }
};

let instalando = null;

// Garante o runtime. Chamadas simultâneas compartilham a mesma instalação.
// onProgress(percentual 0-100, texto)
const ensureRuntime = (opts) => {
  if (instalando) return instalando;
  instalando = executar({ log: console, ...opts }).finally(() => {
    instalando = null;
  });
  return instalando;
};

module.exports = { ensureRuntime, runtimeDir, pythonPath };
