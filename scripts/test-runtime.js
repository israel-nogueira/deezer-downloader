#!/usr/bin/env node
'use strict';
// Testa o download do runtime (fluxo do npm no 1º uso) sem tocar na instalação real.
// Usa pastas temporárias e um resourcesPath vazio (simula o pacote npm, sem embedded).
// Uso: node scripts/test-runtime.js
// (baixa ~25 MB no Windows; no Linux baixa o Python e roda pip install)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureRuntime, pythonPath, runtimeDir } = require('../runtime');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opensound-rt-'));
const userDataDir = path.join(tmp, 'userData');
const resourcesPath = path.join(tmp, 'resources'); // vazio de propósito
fs.mkdirSync(userDataDir, { recursive: true });
fs.mkdirSync(resourcesPath, { recursive: true });

console.log('userData: ' + userDataDir);
ensureRuntime({
  userDataDir,
  resourcesPath,
  log: console,
  onProgress: (pct, msg) => process.stdout.write(`\r${String(pct).padStart(3)}% ${msg || ''}   `)
}).then((r) => {
  console.log('');
  if (r.ok) {
    console.log('OK (' + r.kind + '): ' + pythonPath(runtimeDir(userDataDir)));
  } else {
    console.log('FALHOU: ' + r.error);
  }
  console.log('Temp em ' + tmp + ' (apague quando quiser)');
  process.exit(r.ok ? 0 : 1);
});
