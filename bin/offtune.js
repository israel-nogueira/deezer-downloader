#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');
const path = require('path');

if (process.platform !== 'win32') {
  console.error('offtune: por enquanto só funciona no Windows.');
  process.exit(1);
}

let electronExe;
try {
  electronExe = require('electron'); // em Node, retorna o caminho do electron.exe
} catch (e) {
  console.error('offtune: electron não encontrado. Reinstale: npm i -g offtune');
  process.exit(1);
}

const appDir = path.join(__dirname, '..');
const child = spawn(electronExe, [appDir], {
  detached: true,
  stdio: 'ignore',
  windowsHide: false
});
child.unref(); // libera o terminal
