// ===== Logger: console enxuto + arquivo diário completo =====
// Arquivo: <userData>/logs/app-AAAA-MM-DD.log (guarda 7 dias).
// Console mostra só info/warn/error; o arquivo guarda também debug.
// Linhas idênticas e consecutivas viram "(repetido Nx)".

const fs = require('fs');
const path = require('path');

const NIVEIS = { debug: 10, info: 20, warn: 30, error: 40 };

function createLogger(dir, { keepDays = 7 } = {}) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* segue só no console */ }

  const pad = (n, l = 2) => String(n).padStart(l, '0');
  const agora = () => {
    const d = new Date();
    return {
      dia: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      hora: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    };
  };
  const arquivoDoDia = (dia) => path.join(dir, `app-${dia}.log`);

  try {
    const limite = Date.now() - keepDays * 86400000;
    for (const f of fs.readdirSync(dir)) {
      if (!/^app-\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
      const p = path.join(dir, f);
      if (fs.statSync(p).mtimeMs < limite) fs.unlinkSync(p);
    }
  } catch (e) { /* ignora */ }

  const dado = (d) => {
    if (d === undefined) return '';
    if (d instanceof Error) return ' ' + JSON.stringify({ erro: d.message, stack: d.stack });
    try { return ' ' + (typeof d === 'string' ? d : JSON.stringify(d)); } catch (e) { return ' [não serializável]'; }
  };

  let ultimaChave = '';
  let ultimaLinha = '';
  let repetidas = 0;

  const gravar = (linha) => {
    try { fs.appendFileSync(arquivoDoDia(agora().dia), linha + '\n'); } catch (e) { /* ignora */ }
  };
  const fecharRepeticao = () => {
    if (repetidas > 0) {
      const { hora } = agora();
      const l = `${hora} ---   ... repetido ${repetidas}x: ${ultimaLinha}`;
      gravar(l);
      console.log(l);
    }
    repetidas = 0;
  };

  function escrever(nivel, tag, msg, d) {
    const prefixo = `${tag}: `;
    let texto = String(msg);
    if (texto.startsWith(prefixo)) texto = texto.slice(prefixo.length);

    const chave = `${nivel}|${tag}|${texto}`;
    if (chave === ultimaChave) { repetidas++; return; }
    fecharRepeticao();
    ultimaChave = chave;
    ultimaLinha = `[${tag}] ${texto}`;

    const { hora } = agora();
    const linha = `${hora} ${nivel.toUpperCase().padEnd(5)} [${tag}] ${texto}${dado(d)}`;
    gravar(linha);
    if (NIVEIS[nivel] >= NIVEIS.info) {
      (nivel === 'error' ? console.error : nivel === 'warn' ? console.warn : console.log)(linha);
    }
  }

  const child = (tag) => ({
    debug: (m, d) => escrever('debug', tag, m, d),
    info: (m, d) => escrever('info', tag, m, d),
    log: (m, d) => escrever('info', tag, m, d),
    warn: (m, d) => escrever('warn', tag, m, d),
    error: (m, d) => escrever('error', tag, m, d)
  });

  return { child, dir, arquivo: () => arquivoDoDia(agora().dia), fechar: fecharRepeticao };
}

module.exports = createLogger;
