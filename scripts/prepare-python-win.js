#!/usr/bin/env node
'use strict';
// Monta o Python embutido do Windows em resources/server/python
// (python-build-standalone + deezer-downloader, waitress e yt-dlp).
// Espelho do prepare-python-linux.js (mesmo fluxo, triple de Windows).
// Uso: node scripts/prepare-python-win.js [--force]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

if (process.platform !== 'win32') {
  console.error('prepare-python-win: rode no Windows.');
  process.exit(1);
}

const PY_SERIES = process.env.OPENSOUND_PY_SERIES || '3.13';
const TRIPLE = 'x86_64-pc-windows-msvc';
const PACOTES = (process.env.OPENSOUND_PY_PACKAGES || 'deezer-downloader==2.15.0 waitress yt-dlp').split(/\s+/).filter(Boolean);
const DEST = path.join(__dirname, '..', 'resources', 'server');
const PY_DIR = path.join(DEST, 'python');
const PY_BIN = path.join(PY_DIR, 'python.exe');
const FORCE = process.argv.includes('--force');

const UA = { 'User-Agent': 'opensound-build' };
const headers = process.env.GITHUB_TOKEN ? { ...UA, Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : UA;

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });

const limparPycache = (dir) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__pycache__') fs.rmSync(p, { recursive: true, force: true });
      else limparPycache(p);
    }
  }
};

(async () => {
  if (fs.existsSync(PY_BIN) && !FORCE) {
    console.log('Python do Windows já existe. Use --force para refazer.');
    return;
  }

  console.log('Buscando python-build-standalone…');
  const rel = await (await fetch('https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest', { headers })).json();
  const re = new RegExp(`^cpython-${PY_SERIES.replace('.', '\\.')}\\.\\d+\\+\\d+-${TRIPLE}-install_only\\.tar\\.gz$`);
  const asset = (rel.assets || []).find((a) => re.test(a.name));
  if (!asset) throw new Error(`asset do Python ${PY_SERIES} (windows x86_64) não encontrado no release ${rel.tag_name}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opensound-py-'));
  const tgz = path.join(tmp, asset.name);
  console.log('Baixando', asset.name);
  const res = await fetch(asset.browser_download_url, { headers: UA });
  if (!res.ok) throw new Error('download falhou: HTTP ' + res.status);
  fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));

  // extrai numa pasta temporária e move só o python/ (o DEST pode ter outros arquivos)
  const ext = path.join(tmp, 'ext');
  fs.mkdirSync(ext, { recursive: true });
  run('tar', ['-xzf', tgz, '-C', ext]); // o tar já traz a pasta "python/"
  fs.rmSync(tgz, { force: true });
  fs.rmSync(PY_DIR, { recursive: true, force: true });
  fs.mkdirSync(DEST, { recursive: true });
  fs.renameSync(path.join(ext, 'python'), PY_DIR);
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('Instalando pacotes:', PACOTES.join(' '));
  run(PY_BIN, ['-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', ...PACOTES], {
    env: { ...process.env, PYTHONUTF8: '1', PIP_NO_INPUT: '1' }
  });
  run(PY_BIN, ['-c', 'import deezer_downloader, yt_dlp, waitress; print("ok: deezer_downloader + yt_dlp + waitress")']);

  // limpeza: cache de bytecode (reduz o tamanho do pacote)
  limparPycache(PY_DIR);
  console.log('Pronto:', PY_BIN);
})().catch((e) => { console.error('prepare-python-win:', e.message); process.exit(1); });
