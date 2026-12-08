// ===== Logger: console enxuto + arquivo diário completo =====
// Arquivo: <userData>/logs/app-AAAA-MM-DD.log (guarda 7 dias).
// Console mostra só info/warn/error; o arquivo guarda também debug.
// Linhas idênticas e consecutivas viram "(repetido Nx)".

const fs = require('fs');
const path = require('path');

const NIVEIS = { debug: 10, info: 20, warn: 30, error: 40 };

// Linhas "de sucesso" (para o filtro Sucesso da aba Processos): info que indica algo concluído
const RE_OK = /(conclu[ií]d|organizada|criado|\bOK\b|registrada|removid|apagad|fechado|reconstru[ií]d|movida|atualizado)/i;
const ehSucesso = (nivel, msg) => nivel === 'info' && RE_OK.test(msg) && !/PARCIAL/.test(msg);
const RE_LINHA = /^(\d{2}:\d{2}:\d{2}\.\d{3}) (DEBUG|INFO|WARN|ERROR) +\[([^\]]+)\] (.*)$/;
const RE_REPETIDO = /^(\d{2}:\d{2}:\d{2}\.\d{3}) --- +(.*)$/;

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

  // Ouvintes ao vivo (aba Processos): recebem cada linha info/warn/error gravada
  let seq = 0;
  const ouvintes = new Set();
  const ouvir = (fn) => { ouvintes.add(fn); return () => ouvintes.delete(fn); };
  const emitir = (nivel, tag, msg, hora) => {
    if (NIVEIS[nivel] < NIVEIS.info || !ouvintes.size) { seq++; return; }
    const e = { n: ++seq, t: Date.now(), hora, nivel, tag, msg, ok: ehSucesso(nivel, msg) };
    ouvintes.forEach((fn) => { try { fn(e); } catch (err) { /* ignora */ } });
  };

  const gravar = (linha) => {
    try { fs.appendFileSync(arquivoDoDia(agora().dia), linha + '\n'); } catch (e) { /* ignora */ }
  };
  const fecharRepeticao = () => {
    if (repetidas > 0) {
      const { hora } = agora();
      const l = `${hora} ---   ... repetido ${repetidas}x: ${ultimaLinha}`;
      gravar(l);
      console.log(l);
      emitir('info', 'log', `... repetido ${repetidas}x: ${ultimaLinha}`, hora);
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
    emitir(nivel, tag, texto + dado(d), hora);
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

  // Últimas linhas (info/warn/error) do arquivo de hoje, já parseadas
  const lerDia = (max = 1500) => {
    const arq = arquivoDoDia(agora().dia);
    let txt = '';
    try {
      const st = fs.statSync(arq);
      const TAM = 2 * 1024 * 1024; // só o final do arquivo (evita ler logs enormes)
      const ini = Math.max(0, st.size - TAM);
      const fd = fs.openSync(arq, 'r');
      try {
        const buf = Buffer.alloc(st.size - ini);
        fs.readSync(fd, buf, 0, buf.length, ini);
        txt = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch (e) { return []; }

    const [Y, M, D] = agora().dia.split('-').map(Number);
    const out = [];
    for (const l of txt.split(/\r?\n/)) {
      let m = RE_LINHA.exec(l);
      let nivel, tag, msg, hora;
      if (m) { hora = m[1]; nivel = m[2].toLowerCase(); tag = m[3]; msg = m[4]; }
      else if ((m = RE_REPETIDO.exec(l))) { hora = m[1]; nivel = 'info'; tag = 'log'; msg = m[2]; }
      else continue;
      if (nivel === 'debug') continue;
      const [h, mi, sAndMs] = hora.split(':');
      const t = new Date(Y, M - 1, D, Number(h), Number(mi), Math.floor(Number(sAndMs))).getTime();
      out.push({ n: 0, t, hora, nivel, tag, msg, ok: ehSucesso(nivel, msg) });
    }
    return out.slice(-max);
  };

  // Esvazia o arquivo de hoje (os dias anteriores seguem a retenção normal)
  const limpar = () => {
    try {
      fecharRepeticao();
      fs.writeFileSync(arquivoDoDia(agora().dia), '');
      ultimaChave = '';
      return true;
    } catch (e) { return false; }
  };

  return { child, dir, arquivo: () => arquivoDoDia(agora().dia), fechar: fecharRepeticao, ouvir, lerDia, limpar, seq: () => seq };
}

module.exports = createLogger;
