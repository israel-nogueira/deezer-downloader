<p align="center">
  <img src="renderer/logo-horizontal.png" alt="OpenSound" width="420">
</p>

**Player de música gratuito, independente e Open Source. Sua música. Suas regras. Sua liberdade.**

Para Windows (x64), Linux (x64 pelo instalador; x64 e arm64 pelo npm) e macOS (experimental, via npm).

## Instalação pelo npm (recomendado no Windows)

É o jeito que não sofre bloqueio do SmartScreen: nada é baixado pelo navegador, então o Windows não marca os arquivos como vindos da internet.

1. Instale o Node.js LTS (22.12 ou superior): [nodejs.org](https://nodejs.org/) ou `winget install OpenJS.NodeJS.LTS`.
2. Num terminal, rode:

```bash
npm install -g opensound
```

Se der erro de permissão (EACCES/EPERM), abra o terminal como administrador e repita.

3. Abra o app com:

```bash
opensound
```

Na instalação ele baixa o Electron (~100 MB) e no primeiro uso baixa os componentes de download (~25 MB), então é preciso ter internet.

### Linux

- Instale sem `sudo` (por exemplo, com Node via [nvm](https://github.com/nvm-sh/nvm)).
- Dependências de sistema (Debian/Ubuntu) — sem elas o Electron nem abre:
  ```bash
  sudo apt install libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xdg-utils libatspi2.0-0 libuuid1 libsecret-1-0
  ```
- O login do Deezer guarda a sessão no chaveiro do sistema (Secret Service, ex.: `gnome-keyring`). No GNOME/KDE padrão já vem ativo; em ambientes mínimos, instale e ative o `gnome-keyring`, ou o app vai pedir login toda vez e pode recusar downloads.
- A bandeja do sistema aparece onde o desktop suporta; no GNOME puro sem extensão de AppIndicator o app funciona normal, só sem o ícone da bandeja.
- No Ubuntu 23.10 ou superior, o comando `opensound` pode pedir para liberar o sandbox do Electron. Rode o comando que ele mostrar (repita após atualizar o app).

### macOS (experimental)

- Instale sem `sudo` (Node via [nvm](https://github.com/nvm-sh/nvm) ou [nodejs.org](https://nodejs.org/)).
- No primeiro uso o app baixa o Python e roda `pip install` (download maior que no Windows) — precisa de internet.
- O login do Deezer guarda a sessão no Keychain; o macOS pede autorização uma vez.
- Intel e Apple Silicon (M1+) suportados. Sem instalador `.dmg` por enquanto (só npm).
- Achou algo quebrado? Abra um [issue](https://github.com/israel-nogueira/open-sound/issues).

## Instaladores

Windows (`.exe`), Linux (`.AppImage` e `.deb`): [Releases](https://github.com/israel-nogueira/open-sound/releases).

O `.exe` não é assinado, então o Windows pode mostrar o aviso do SmartScreen ("o Windows protegeu o PC"). É só clicar em "Mais informações" → "Executar mesmo assim". Para não ver esse aviso, prefira a instalação pelo npm acima.

## Rodando pelo código

```bash
git clone https://github.com/israel-nogueira/open-sound.git
cd open-sound
npm install
npm start
```

Gerar instaladores: `npm run dist:win` (no Windows) ou `npm run dist:linux` (no Linux).

## Créditos e licença

Usa o [deezer-downloader](https://github.com/kmille2/deezer-downloader). Precisa de uma conta Deezer para os recursos do Deezer.

Licença [GPL-3.0-only](LICENSE).
