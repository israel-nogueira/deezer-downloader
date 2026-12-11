// Resolve o diretório de dados do app: --user-data-dir=<caminho> na linha de
// comando vence o padrão. Útil para testar primeira execução sem tocar no
// perfil real: npx electron . --user-data-dir="C:\Temp\opensound-fresh"
const path = require('path');

// argv no formato do Node ([bin, script, ...args]). Devolve o caminho absoluto
// pedido, ou `padrao` quando a flag não aparece (ou vem vazia).
function resolverUserDataDir(argv, padrao) {
  const args = (argv || []).slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--user-data-dir' && args[i + 1]) return path.resolve(args[i + 1]);
    if (a.startsWith('--user-data-dir=')) {
      const v = a.slice('--user-data-dir='.length).trim();
      if (v) return path.resolve(v);
    }
  }
  return padrao || null;
}

module.exports = { resolverUserDataDir };
