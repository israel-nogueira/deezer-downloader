#!/usr/bin/env node
'use strict';
// O electron fica em "dependencies" (necessário para o npm i -g), mas o electron-builder
// exige em "devDependencies". Move só durante o build e restaura o package.json no fim.
// Uso: node scripts/build.js [argumentos do electron-builder]

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const raiz = path.join(__dirname, '..');
const arquivo = path.join(raiz, 'package.json');
const original = fs.readFileSync(arquivo, 'utf8');
const pkg = JSON.parse(original);

pkg.devDependencies = { ...pkg.devDependencies, electron: pkg.dependencies.electron };
delete pkg.dependencies.electron;

let status = 1;
try {
  fs.writeFileSync(arquivo, JSON.stringify(pkg, null, 2) + '\n');
  const cli = require.resolve('electron-builder/cli.js', { paths: [raiz] });
  const r = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { cwd: raiz, stdio: 'inherit' });
  status = r.status === null ? 1 : r.status;
} finally {
  fs.writeFileSync(arquivo, original);
}
process.exit(status);
