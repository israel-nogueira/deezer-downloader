#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

let electronExe;
try {
  electronExe = require('electron'); // em Node, retorna o caminho do executável (baixa no 1º uso)
} catch (e) {
  console.error('opensound: não foi possível preparar o Electron: ' + e.message);
  console.error('Verifique a internet e se a instalação foi feita sem sudo (use nvm, por exemplo).');
  process.exit(1);
}

// Ubuntu 23.10+ restringe o sandbox: sem o helper com SUID o app não abre
const sandboxBloqueado = () => {
  if (process.platform !== 'linux') return null;
  const ler = (f) => {
    try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return ''; }
  };
  const restrito =
    ler('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' ||
    ler('/proc/sys/kernel/unprivileged_userns_clone') === '0';
  if (!restrito) return null;
  const helper = path.join(path.dirname(electronExe), 'chrome-sandbox');
  try {
    const s = fs.statSync(helper);
    if (s.uid === 0 && (s.mode & 0o4000)) return null;
  } catch (e) { /* sem helper: mostra a instrução */ }
  return helper;
};

const helper = sandboxBloqueado();
if (helper) {
  console.error('opensound: o sistema bloqueia o sandbox do Electron. Rode uma vez:\n');
  console.error(`  sudo chown root:root "${helper}" && sudo chmod 4755 "${helper}"\n`);
  process.exit(1);
}

const appDir = path.join(__dirname, '..');
const child = spawn(electronExe, [appDir], {
  detached: true,
  stdio: 'ignore',
  windowsHide: false
});
child.unref(); // libera o terminal
