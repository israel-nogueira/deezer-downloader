'use strict';
// =====================================================================
// runtime.js — Python + deezer-downloader + yt-dlp, instalados no 1º uso
//
// Windows : baixa o bundle .tar.gz do GitHub Releases do open-sound
// Linux   : baixa o Python (python-build-standalone) e roda pip install
// macOS   : ainda não suportado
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
        return reject(new Error('HTTP ' + code + ' em ' + url));
      }
      resolve(res);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout de conexão')));
  });

const getJson = async (url) => {
  const res = await abrir(url, { Accept: 'application/vnd.github+json' });
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

// baixa para `dest` e devolve o sha256 (hex) calculado durante o download
const baixar = async (url, dest, onFrac) => {
  const res = await abrir(url, {});
  const total = Number(res.headers['content-length']) || 0;
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest);
  let got = 0;
  await new Promise((resolve, reject) => {
    res.on('data', (c) => {
      got += c.length;
      hash.update(c);
      if (total) onFrac(got / total);
    });
    res.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    res.pipe(out);
  });
  return hash.digest('hex');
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
const extrair = (arquivo) =>
  rodar(tarExe, ['-xzf', path.basename(arquivo)], { cwd: path.dirname(arquivo) });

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

  if (process.platform === 'darwin') return { ok: false, error: 'macOS ainda não é suportado' };
  if (!ehWin && process.platform !== 'linux') {
    return { ok: false, error: 'sistema não suportado: ' + process.platform };
  }
  if (ehWin && process.arch !== 'x64') {
    return { ok: false, error: 'Windows ' + process.arch + ' ainda não é suportado' };
  }
  const triple = ehWin ? null : alvoLinux();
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
    const hash = await baixar(url, arquivo, (f) => prog(f * fimDownload, 'Baixando componentes…'));
    if (sha && hash !== sha) throw new Error('checksum inválido no download');
    if (!sha) info('sem checksum para verificar');

    prog(fimDownload, 'Extraindo…');
    await extrair(arquivo);
    fs.rmSync(arquivo, { force: true });
    if (!fs.existsSync(pythonPath(tmp))) throw new Error('Python não encontrado após extrair');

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
    await rodar(pythonPath(base), ['-c', 'import deezer_downloader'], { timeout: 60000 });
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
