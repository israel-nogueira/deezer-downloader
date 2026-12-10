#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');
const path = require('path');

let electronExe;
try {
  electronExe = require('electron'); // em Node, retorna o caminho do executável do electron
} catch (e) {
  console.error('opensound: electron não encontrado. Reinstale: npm i -g opensound');
  process.exit(1);
}

const appDir = path.join(__dirname, '..');
const child = spawn(electronExe, [appDir], {
  detached: true,
  stdio: 'ignore',
  windowsHide: false
});
child.unref(); // libera o terminal
