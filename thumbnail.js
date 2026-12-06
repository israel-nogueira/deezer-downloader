// ===== Miniatura da barra de tarefas com a capa da música (Windows) =====
// O Electron não deixa trocar o "print" da janela por uma imagem. Aqui usamos o
// DWM direto (DwmSetIconicThumbnail) via koffi, sem compilar nada.
//
// Blindagem: se não for Windows, se o koffi não estiver instalado ou se qualquer
// chamada nativa falhar, o módulo desliga o recurso e o Windows volta a mostrar
// o print normal da janela. Nada aqui pode derrubar o app.

const fs = require('fs');

const WM_DWMSENDICONICTHUMBNAIL = 0x0323;
const WM_DWMSENDICONICLIVEPREVIEWBITMAP = 0x0326;
const DWMWA_FORCE_ICONIC_REPRESENTATION = 7;
const DWMWA_HAS_ICONIC_BITMAP = 10;
const FUNDO = { b: 0x0d, g: 0x0b, r: 0x0b }; // mesmo tom escuro do app (#0b0b0d)
const FETCH_TIMEOUT = 8000;
const MAX_FALHAS = 3;

module.exports = ({ nativeImage, log = console, iconepadrao = '', flagPath = '', aoMudar = null }) => {
  const nativo = { ok: false };
  let falhas = 0;
  let win = null;
  let hwnd = 0n;
  let imagem = null; // nativeImage da capa atual
  let urlAtual = '';
  let ativo = false;
  let versao = 0; // descarta respostas de capas antigas

  // ---- carrega koffi + funções do Windows (uma vez) -------------------------
  function carregarNativo() {
    if (nativo.ok || nativo.erro) return nativo.ok;
    if (process.platform !== 'win32') { nativo.erro = 'não é Windows'; return false; }
    // Se a última execução morreu dentro de uma chamada nativa, o recurso fica desligado.
    try {
      if (flagPath && fs.existsSync(flagPath)) {
        nativo.erro = 'desligado: a execução anterior caiu numa chamada nativa';
        log.warn('thumb: ' + nativo.erro + ` (apague ${flagPath} para tentar de novo)`);
        return false;
      }
    } catch (e) { /* segue */ }
    try {
      const koffi = require('koffi');
      const dwm = koffi.load('dwmapi.dll');
      const gdi = koffi.load('gdi32.dll');
      const BIH = koffi.struct('BITMAPINFOHEADER_T', {
        biSize: 'uint32',
        biWidth: 'int32',
        biHeight: 'int32',
        biPlanes: 'uint16',
        biBitCount: 'uint16',
        biCompression: 'uint32',
        biSizeImage: 'uint32',
        biXPelsPerMeter: 'int32',
        biYPelsPerMeter: 'int32',
        biClrUsed: 'uint32',
        biClrImportant: 'uint32'
      });
      nativo.koffi = koffi;
      nativo.DwmSetWindowAttribute = dwm.func('int32 __stdcall DwmSetWindowAttribute(uintptr_t hwnd, uint32 attr, _In_ int32 *val, uint32 cb)');
      nativo.DwmSetIconicThumbnail = dwm.func('int32 __stdcall DwmSetIconicThumbnail(uintptr_t hwnd, uintptr_t hbmp, uint32 flags)');
      nativo.DwmSetIconicLivePreviewBitmap = dwm.func('int32 __stdcall DwmSetIconicLivePreviewBitmap(uintptr_t hwnd, uintptr_t hbmp, void *ptClient, uint32 flags)');
      nativo.DwmInvalidateIconicBitmaps = dwm.func('int32 __stdcall DwmInvalidateIconicBitmaps(uintptr_t hwnd)');
      nativo.CreateDIBSection = gdi.func('uintptr_t __stdcall CreateDIBSection(uintptr_t hdc, _In_ BITMAPINFOHEADER_T *pbmi, uint32 usage, _Out_ uintptr_t *ppvBits, uintptr_t section, uint32 offset)');
      const user = koffi.load('user32.dll');
      nativo.GetDC = user.func('uintptr_t __stdcall GetDC(uintptr_t hwnd)');
      nativo.ReleaseDC = user.func('int32 __stdcall ReleaseDC(uintptr_t hwnd, uintptr_t hdc)');
      nativo.SetDIBits = gdi.func('int32 __stdcall SetDIBits(uintptr_t hdc, uintptr_t hbm, uint32 start, uint32 lines, const void *bits, _In_ BITMAPINFOHEADER_T *pbmi, uint32 usage)');
      nativo.DeleteObject = gdi.func('int32 __stdcall DeleteObject(uintptr_t obj)');
      nativo.ok = true;
    } catch (e) {
      nativo.erro = e.message;
      log.warn('thumb: koffi/DWM indisponível — fica o print padrão da janela', e);
    }
    return nativo.ok;
  }

  const desligarPorFalha = (onde, e) => {
    falhas++;
    log.warn(`thumb: falhou em ${onde} (${falhas}/${MAX_FALHAS})`, e);
    if (falhas >= MAX_FALHAS) {
      log.warn('thumb: falhas demais, voltando ao print padrão da janela');
      definirModoIconico(false);
      nativo.erro = 'desligado após falhas';
      nativo.ok = false;
    }
  };

  function definirModoIconico(ligar) {
    if (!nativo.ok || !hwnd) { ativo = false; return; }
    try {
      const v = [ligar ? 1 : 0];
      // Só HAS_ICONIC_BITMAP (sem FORCE): a capa aparece com o app minimizado e os
      // botões de mídia da miniatura continuam funcionando.
      nativo.DwmSetWindowAttribute(hwnd, DWMWA_HAS_ICONIC_BITMAP, v, 4);
      nativo.DwmSetWindowAttribute(hwnd, DWMWA_FORCE_ICONIC_REPRESENTATION, [0], 4);
      ativo = ligar;
    } catch (e) {
      ativo = false;
      log.warn('thumb: não consegui mudar o modo iconic', e);
    }
  }

  // ---- monta um quadro BGRA w×h com a capa centralizada ---------------------
  function montarQuadro(img, w, h) {
    w = Math.max(1, Math.floor(w));
    h = Math.max(1, Math.floor(h));
    const quadro = Buffer.alloc(w * h * 4);
    for (let i = 0; i < quadro.length; i += 4) {
      quadro[i] = FUNDO.b; quadro[i + 1] = FUNDO.g; quadro[i + 2] = FUNDO.r; quadro[i + 3] = 255;
    }
    const { width: sw, height: sh } = img.getSize();
    if (!sw || !sh) return quadro;
    const esc = Math.min(w / sw, h / sh);
    const tw = Math.max(1, Math.round(sw * esc));
    const th = Math.max(1, Math.round(sh * esc));
    const bmp = img.resize({ width: tw, height: th, quality: 'good' }).toBitmap(); // BGRA
    const ox = Math.floor((w - tw) / 2);
    const oy = Math.floor((h - th) / 2);
    for (let y = 0; y < th; y++) {
      const origem = y * tw * 4;
      const destino = ((y + oy) * w + ox) * 4;
      bmp.copy(quadro, destino, origem, origem + tw * 4);
      for (let x = 0; x < tw; x++) quadro[destino + x * 4 + 3] = 255; // sem transparência
    }
    return quadro;
  }

  // ---- BGRA -> HBITMAP (DIB 32 bits, de cima para baixo) --------------------
  function criarHBitmap(quadro, w, h) {
    const cab = {
      biSize: 40, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: 0,
      biSizeImage: w * h * 4, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrImportant: 0, biClrUsed: 0
    };
    const ponteiro = [0n]; // endereço dos bits (não usado: copiamos com SetDIBits)
    const hbm = nativo.CreateDIBSection(0, cab, 0, ponteiro, 0, 0);
    if (!hbm) throw new Error('CreateDIBSection devolveu 0');
    const hdc = nativo.GetDC(0);
    try {
      if (!nativo.SetDIBits(hdc, hbm, 0, h, quadro, cab, 0)) throw new Error('SetDIBits falhou');
    } catch (e) {
      nativo.DeleteObject(hbm);
      throw e;
    } finally {
      if (hdc) nativo.ReleaseDC(0, hdc);
    }
    return hbm;
  }

  function enviarQuadro(img, w, h, tipo) {
    let hbm = 0;
    try {
      if (flagPath) { try { fs.writeFileSync(flagPath, String(Date.now())); } catch (e) { /* ok */ } }
      hbm = criarHBitmap(montarQuadro(img, w, h), w, h);
      const r = tipo === 'thumb'
        ? nativo.DwmSetIconicThumbnail(hwnd, hbm, 0)
        : nativo.DwmSetIconicLivePreviewBitmap(hwnd, hbm, null, 0);
      if (r !== 0) throw new Error(`DWM devolveu 0x${(r >>> 0).toString(16)}`);
      falhas = 0;
      if (flagPath) { try { fs.unlinkSync(flagPath); } catch (e) { /* ok */ } }
    } catch (e) {
      if (flagPath) { try { fs.unlinkSync(flagPath); } catch (e2) { /* ok */ } } // erro normal (não foi crash)
      desligarPorFalha(tipo, e);
    } finally {
      if (hbm) { try { nativo.DeleteObject(hbm); } catch (e) { /* ok */ } }
    }
  }

  // ---- mensagens do Windows --------------------------------------------------
  function aoPedirThumb(wParam, lParam) {
    try {
      if (!ativo || !imagem || !nativo.ok) return;
      const lp = lParam.readUInt32LE(0);
      const maxW = (lp >>> 16) & 0xffff;
      const maxH = lp & 0xffff;
      const lado = Math.max(1, Math.min(maxW || 200, maxH || 200));
      enviarQuadro(imagem, lado, lado, 'thumb');
    } catch (e) { desligarPorFalha('mensagem thumb', e); }
  }

  function aoPedirPreview() {
    try {
      if (!ativo || !imagem || !nativo.ok || !win || win.isDestroyed()) return;
      const b = win.getContentBounds();
      enviarQuadro(imagem, b.width || 640, b.height || 360, 'preview');
    } catch (e) { desligarPorFalha('mensagem preview', e); }
  }

  // ---- carregar a imagem (https, file:// ou data:) ---------------------------
  async function carregarImagem(url) {
    if (!url) return null;
    try {
      let img = null;
      if (/^file:/i.test(url)) {
        img = nativeImage.createFromPath(require('url').fileURLToPath(url));
      } else if (/^data:/i.test(url)) {
        img = nativeImage.createFromDataURL(url);
      } else if (/^https?:/i.test(url)) {
        const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
      }
      return img && !img.isEmpty() ? img : null;
    } catch (e) {
      log.warn('thumb: não consegui carregar a capa', e);
      return null;
    }
  }

  function imagemPadrao() {
    try {
      if (iconepadrao && fs.existsSync(iconepadrao)) {
        const i = nativeImage.createFromPath(iconepadrao);
        return i.isEmpty() ? null : i;
      }
    } catch (e) { /* sem padrão */ }
    return null;
  }

  // ---- API ---------------------------------------------------------------------
  // Liga na janela (chamar sempre que uma janela principal for criada).
  function attach(janela) {
    try {
      if (!janela || janela.isDestroyed() || !carregarNativo()) return;
      win = janela;
      const buf = janela.getNativeWindowHandle();
      hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
      janela.hookWindowMessage(WM_DWMSENDICONICTHUMBNAIL, aoPedirThumb);
      janela.hookWindowMessage(WM_DWMSENDICONICLIVEPREVIEWBITMAP, aoPedirPreview);
      janela.once('closed', () => { if (win === janela) { win = null; hwnd = 0n; ativo = false; } });
      if (imagem) definirModoIconico(true);
    } catch (e) {
      log.warn('thumb: attach falhou', e);
    }
  }

  // Chamar quando a música muda. url vazia = volta ao print normal da janela.
  async function setCover(url) {
    try {
      url = String(url || '');
      if (url === urlAtual && (imagem || !url)) return;
      urlAtual = url;
      const minha = ++versao;
      const img = url ? ((await carregarImagem(url)) || imagemPadrao()) : null;
      if (minha !== versao) return; // chegou outra música enquanto baixava
      imagem = img;
      if (!nativo.ok || !hwnd) return;
      if (!imagem) { definirModoIconico(false); return; }
      if (!ativo) definirModoIconico(true);
      nativo.DwmInvalidateIconicBitmaps(hwnd);
      // o Windows recria a miniatura e descarta os botões de mídia: pede para reaplicar
      if (typeof aoMudar === 'function') {
        for (const ms of [150, 700, 2000]) setTimeout(() => { try { aoMudar(); } catch (e) { /* ok */ } }, ms);
      }
    } catch (e) {
      desligarPorFalha('setCover', e);
    }
  }

  return { attach, setCover };
};
