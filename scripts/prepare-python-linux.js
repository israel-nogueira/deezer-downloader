#!/usr/bin/env node
'use strict';
// Monta o Python embutido do Linux em resources/server-linux/python
// (python-build-standalone + deezer-downloader, waitress e yt-dlp).
// O Windows usa resources/server/python (gerado por scripts/prepare-python-win.js).
// Uso: node scripts/prepare-python-linux.js [--force]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

if (process.platform !== 'linux') {
  console.error('prepare-python-linux: rode no Linux (CI ubuntu ou WSL2).');
  process.exit(1);
}

const PY_SERIES = process.env.OPENSOUND_PY_SERIES || '3.13';
const PACOTES = (process.env.OPENSOUND_PY_PACKAGES || 'deezer-downloader==2.15.0 waitress yt-dlp').split(/\s+/).filter(Boolean);
const DEST = path.join(__dirname, '..', 'resources', 'server-linux');
const PY_DIR = path.join(DEST, 'python');
const PY_BIN = path.join(PY_DIR, 'bin', 'python3');
const FORCE = process.argv.includes('--force');

const UA = { 'User-Agent': 'opensound-build' };
const headers = process.env.GITHUB_TOKEN ? { ...UA, Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : UA;

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });

(async () => {
  if (fs.existsSync(PY_BIN) && !FORCE) {
    console.log('Python do Linux já existe. Use --force para refazer.');
    return;
  }

  console.log('Buscando python-build-standalone…');
  const rel = await (await fetch('https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest', { headers })).json();
  const re = new RegExp(`^cpython-${PY_SERIES.replace('.', '\\.')}\\.\\d+\\+\\d+-x86_64-unknown-linux-gnu-install_only\\.tar\\.gz$`);
  const asset = (rel.assets || []).find((a) => re.test(a.name));
  if (!asset) throw new Error(`asset do Python ${PY_SERIES} (linux x86_64) não encontrado no release ${rel.tag_name}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opensound-py-'));
  const tgz = path.join(tmp, asset.name);
  console.log('Baixando', asset.name);
  const res = await fetch(asset.browser_download_url, { headers: UA });
  if (!res.ok) throw new Error('download falhou: HTTP ' + res.status);
  fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));

  fs.rmSync(DEST, { recursive: true, force: true });
  fs.mkdirSync(DEST, { recursive: true });
  run('tar', ['-xzf', tgz, '-C', DEST]); // o tar já traz a pasta "python/"
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('Instalando pacotes:', PACOTES.join(' '));
  run(PY_BIN, ['-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', ...PACOTES]);
  run(PY_BIN, ['-c', 'import deezer_downloader, yt_dlp, waitress; print("ok: deezer_downloader + yt_dlp + waitress")']);

  // limpeza: cache de bytecode e testes (reduz o tamanho do pacote)
  try { run('find', [PY_DIR, '-name', '__pycache__', '-type', 'd', '-prune', '-exec', 'rm', '-rf', '{}', '+']); } catch (e) { /* ok */ }
  console.log('Pronto:', PY_BIN);
})().catch((e) => { console.error('prepare-python-linux:', e.message); process.exit(1); });
