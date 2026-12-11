// ===== Organizer: gestão dos arquivos baixados pelo kmille2 =====
// A cada ORG_INTERVAL ms lê a fila do servidor. Para cada tarefa em
// "mission accomplished" que ainda não está no índice, MOVE os arquivos da
// área de trabalho do kmille2 (songs\, albums\, playlists\...) para a biblioteca:
//
//   <basePath>\Artistas\<artista>\<nome original do kmille2>__<id>.mp3
//
// e grava em <basePath>\.deezer\indice.json o mapa id -> { rel, albumId, artistId }
// e a lista de tarefas já tratadas (nada é processado duas vezes).
//
// O albumId/artistId no índice permitem que as faixas offline mostrem a capa
// e o link do artista SEM chamar a API (offline-first). O readIndex aceita
// formato antigo (string) e novo (objeto).
//
// Concorrência: índice, albuns.json e playlists.json são protegidos por um
// mutex simples (fila de Promise) para evitar read-modify-write perdido
// entre organizeOnce, fecharAlbuns, fecharPlaylists e backfill*.
//
// Persistência: writeIndex/writeAlbuns/writePlaylists/writeCovers/writeFalhas/
// writeMeta gravam em .tmp e renomeiam (atômico no NTFS) — ver writeJSON.
// Um dirty flag por arquivo permite que flush() no before-quit só escreva
// o que está sujo.
//
// Metadados de playlist: .deezer/playlists-meta.json guarda { criada, ultima }
// por nome de playlist (ISO). "ultima" é atualizada quando uma faixa da
// playlist toca (playlistTocar). O TTL é decidido no renderer.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ORG_INTERVAL = 5000;
const AUDIO = /\.(mp3|flac|m4a|ogg|opus|webm)$/i;

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const FAVS_FILE = 'mais-queridas.m3u8';
const FAVS_REL = path.join('Playlists', FAVS_FILE);
const FAVS_TITLE = 'mais-queridas';

module.exports = ({ apiCall, getBasePath, restartServer, playlistTracksFallback, log = console, perf = log }) => {
  // Medição de desempenho: registra (tag perf) tarefas periódicas que passam de 300 ms (tempo total, inclui esperas de rede)
  const medir = (nome, fn) => async () => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      const ms = Date.now() - t0;
      if (ms > 300) perf.warn(`${nome} levou ${ms}ms`);
    }
  };

  // [DIAG] registra no log operações SÍNCRONAS lentas (bloqueiam o app inteiro). Remover depois de achar o gargalo.
  const DIAG_MS = 150;
  const diag = (nome, t0, extra) => {
    const ms = Date.now() - t0;
    if (ms >= DIAG_MS) log.warn(`[diag] ${nome} levou ${ms}ms${extra ? ' · ' + extra : ''}`);
  };

  // ==========================================================================
  // MUTEX
  // ==========================================================================

  const filas = new Map();

  const comFila = (nome, fn) => {
    const anterior = filas.get(nome) || Promise.resolve();
    const proxima = anterior.then(fn, fn);
    filas.set(nome, proxima.catch(() => { }));
    return proxima;
  };

  const withIndex = (fn) => comFila('index', fn);
  const withAlbuns = (fn) => comFila('albuns', fn);
  const withPlaylists = (fn) => comFila('playlists', fn);

  // ==========================================================================
  // PERSISTÊNCIA ATÔMICA + DIRTY FLAG
  // ==========================================================================

  const dirty = new Map();

  const marcarSujo = (file, data) => {
    if (!file) return;
    dirty.set(file, { data });
  };

  const limparSujo = (file) => {
    if (file) dirty.delete(file);
  };

  const writeJSON = (file, data) => {
    if (!file) return;
    const tmp = file + '.tmp';
    const d0 = Date.now();
    let dS = 0;
    let dW = 0;
    let kb = 0;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const json = JSON.stringify(data, null, 2);
      dS = Date.now() - d0;
      kb = Math.round(json.length / 1024);
      fs.writeFileSync(tmp, json, 'utf8');
      dW = Date.now() - d0 - dS;
      fs.renameSync(tmp, file);
      limparSujo(file);
      diag(`writeJSON ${path.basename(file)}`, d0, `${kb} KB (stringify ${dS}ms, escrita ${dW}ms, rename ${Date.now() - d0 - dS - dW}ms)`);
    } catch (e) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (_) { }
      throw e;
    }
  };

  const flush = () => {
    let escritos = 0;
    for (const [file, { data }] of dirty) {
      try {
        writeJSON(file, data);
        escritos++;
      } catch (e) {
        log.warn(`organizer: flush falhou em ${path.basename(file)}: ${e.message}`);
      }
    }
    return escritos;
  };

  // ==========================================================================
  // ÍNDICE
  // ==========================================================================

  const indexPath = () => {
    const base = getBasePath();
    return base ? path.join(base, '.deezer', 'indice.json') : null;
  };

  const readIndex = () => {
    const d0 = Date.now();
    let info = '';
    try {
      const txt = fs.readFileSync(indexPath(), 'utf8');
      const raw = JSON.parse(txt);
      const tracks = {};
      let n = 0;
      for (const [id, v] of Object.entries(raw.tracks || {})) {
        tracks[id] = typeof v === 'string' ? { rel: v } : v;
        n++;
      }
      info = `${Math.round(txt.length / 1024)} KB, ${n} faixas, ${(raw.tasks || []).length} tarefas`;
      return { tracks, tasks: raw.tasks || [] };
    } catch (e) {
      return { tracks: {}, tasks: [] };
    } finally {
      diag('readIndex', d0, info);
    }
  };

  const writeIndex = (idx) => {
    const file = indexPath();
    if (!file) return;
    marcarSujo(file, idx);
    writeJSON(file, idx);
  };

  const relDe = (v) => (v && typeof v === 'object' ? v.rel : v) || '';

  // ==========================================================================
  // CAPAS
  // ==========================================================================

  const coversPath = () => {
    const base = getBasePath();
    return base ? path.join(base, '.deezer', 'covers.json') : null;
  };

  const readCovers = () => {
    try {
      const c = JSON.parse(fs.readFileSync(coversPath(), 'utf8'));
      return c && typeof c === 'object' ? c : {};
    } catch (e) {
      return {};
    }
  };

  const writeCovers = (c) => {
    const file = coversPath();
    if (!file) return;
    marcarSujo(file, c);
    writeJSON(file, c);
  };

  const registrarCapa = (chave, rel) => {
    const c = readCovers();
    if (c[chave] === rel) return;
    c[chave] = rel;
    writeCovers(c);
  };

  const baixarImagem = async (url, destinoAbs) => {
    if (!url) return false;
    if (fs.existsSync(destinoAbs)) return true;
    try {
      const res = await fetch(url);
      if (!res.ok) return false;
      const buf = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(path.dirname(destinoAbs), { recursive: true });
      fs.writeFileSync(destinoAbs, buf);
      return true;
    } catch (e) {
      return false;
    }
  };

  const garantirCapaAlbum = async (albumId) => {
    if (!albumId) return;
    const base = getBasePath();
    if (!base) return;
    const chave = `album:${albumId}`;
    const covers = readCovers();
    if (covers[chave] && fs.existsSync(path.join(base, covers[chave]))) return;

    const info = await deezerGet(`https://api.deezer.com/album/${albumId}`);
    if (!info || !info.cover_big) return;

    const artista = safeName((info.artist && info.artist.name) || 'Desconhecido');
    const art = path.join('Artistas', artista, '.covers', `${albumId}.jpg`);
    const alb = path.join('Albuns', artista, '.covers', `${albumId}.jpg`);

    const okA = await baixarImagem(info.cover_big, path.join(base, art));
    const okB = okA ? await baixarImagem(info.cover_big, path.join(base, alb)) : false;

    if (okA && okB) {
      registrarCapa(chave, alb);
      registrarCapa(`album@art:${albumId}`, art);
    }
  };

  const garantirCapaArtista = async (artistId, artistaNome) => {
    if (!artistId || !artistaNome) return false;
    const base = getBasePath();
    if (!base) return false;
    const chave = `artist:${artistId}`;
    const covers = readCovers();
    if (covers[chave] && fs.existsSync(path.join(base, covers[chave]))) return true;

    const info = await deezerGet(`https://api.deezer.com/artist/${artistId}`);
    if (!info) { log.warn(`organizer: avatar de "${artistaNome}" (${artistId}): API do Deezer não respondeu`); return false; }
    // Sem foto, o Deezer devolve uma URL com o hash vazio (".../images/artist//...")
    const url = info.picture_xl || info.picture_big || info.picture_medium || '';
    if (!url || /\/images\/artist\/\//.test(url)) {
      log.warn(`organizer: avatar de "${artistaNome}" (${artistId}): artista sem foto no Deezer`);
      return false;
    }

    const artista = safeName(artistaNome);
    const rel = path.join('Artistas', artista, '.artist.jpg');
    const ok = await baixarImagem(url, path.join(base, rel));
    if (!ok) { log.warn(`organizer: avatar de "${artistaNome}" (${artistId}): falha ao baixar ${url}`); return false; }
    registrarCapa(chave, rel);
    return true;
  };

  const garantirCapaPlaylist = async (playlistId, titulo) => {
    if (!playlistId) return;
    const base = getBasePath();
    if (!base) return;
    const chave = `playlist:${playlistId}`;
    const covers = readCovers();
    if (covers[chave] && fs.existsSync(path.join(base, covers[chave]))) return;

    const info = await deezerGet(`https://api.deezer.com/playlist/${playlistId}`);
    if (!info || !info.picture_big) return;

    const rel = path.join('Playlists', '.covers', `${playlistId}.jpg`);
    const ok = await baixarImagem(info.picture_big, path.join(base, rel));
    if (ok) registrarCapa(chave, rel);
  };

  // ==========================================================================
  // LEITURA DO ARGS/RESULT
  // ==========================================================================

  const decodeHtml = (s) =>
    String(s)
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');

  const pyStrings = (src) => {
    const out = [];
    const re = /(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g;
    let m;
    while ((m = re.exec(src))) {
      const raw = m[1] === undefined ? m[2] : m[1];
      out.push(
        String(raw).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, ch) => {
          if (ch.length > 1) return String.fromCodePoint(parseInt(ch.slice(1), 16));
          if (ch === 'n') return '\n';
          if (ch === 'r') return '\r';
          if (ch === 't') return '\t';
          return ch;
        })
      );
    }
    return out;
  };

  const parseArgs = (src) => {
    const s = decodeHtml(src);
    const track = /track_id['"]?\s*:\s*(\d+)/.exec(s);
    if (track) return { kind: 'track', id: Number(track[1]) };
    const album = /album_id['"]?\s*:\s*(\d+)/.exec(s);
    if (album) return { kind: 'album', id: Number(album[1]) };
    // o servidor manda a URL em `playlist_id` (ou `playlist_url`, em versões antigas)
    const pl = /playlist_(?:url|id)['"]?\s*:\s*['"]?([^'",}]+)['"]?/.exec(s);
    if (pl) {
      const m = /playlist\/(\d+)/.exec(pl[1]) || /^\s*(\d+)\s*$/.exec(pl[1]);
      if (m) return { kind: 'playlist', id: Number(m[1]) };
    }
    return null;
  };

  // ==========================================================================
  // NOMES / NORMALIZAÇÃO
  // ==========================================================================

  const safeName = (s) => {
    let n = String(s)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '')
      .slice(0, 120);
    if (!n) return n;
    if (RESERVED.test(n)) n = '_' + n;
    return n;
  };

  const norm = (s) =>
    String(s ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

  // Tira sufixos finais entre ( ) ou [ ] do título: "Let It Go (Live)" -> "Let It Go".
  // O arquivo do Deemix vem sem a versão, mas o título da API do Deezer vem com ela.
  const tituloSemVersao = (t) => {
    let atual = String(t ?? '').trim();
    for (; ;) {
      const sem = atual.replace(/\s*[([][^()[\]]*[)\]]\s*$/, '').trim();
      if (!sem || sem === atual) return atual;
      atual = sem;
    }
  };

  const chaveNome = (nome) => {
    const sep = nome.indexOf(' - ');
    if (sep < 0) return norm(tituloSemVersao(nome)) + '|';
    return norm(nome.slice(0, sep)) + '|' + norm(tituloSemVersao(nome.slice(sep + 3)));
  };

  // ==========================================================================
  // API PÚBLICA DO DEEZER
  // ==========================================================================

  const deezerGet = async (url) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const json = await res.json();
      return json && json.error ? null : json;
    } catch (e) {
      return null;
    }
  };

  const albumTracks = (id) =>
    deezerGet(`https://api.deezer.com/album/${id}/tracks?limit=100`).then((json) => (json && json.data) || []);

  const playlistTracksPublica = async (id) => {
    const out = [];
    for (let index = 0; index < 5000; index += 100) {
      const json = await deezerGet(`https://api.deezer.com/playlist/${id}/tracks?limit=100&index=${index}`);
      if (!json || !json.data) return null;
      out.push(...json.data);
      if (!json.next || !json.data.length) break;
    }
    return out;
  };

  // API pública primeiro; se falhar (ex.: playlist privada), usa a sessão logada
  const playlistTracks = async (id) => {
    const publica = await playlistTracksPublica(id);
    if (publica) return publica;
    if (typeof playlistTracksFallback !== 'function') return null;
    try {
      const lista = await playlistTracksFallback(id);
      if (lista && lista.length) {
        log.log(`organizer: playlist ${id} lida pela sessão logada (${lista.length} faixas)`);
        return lista;
      }
    } catch (e) {
      log.warn(`organizer: playlist ${id}: fallback falhou: ${e.message}`);
    }
    return null;
  };

  // ==========================================================================
  // PASTAS DE TRABALHO
  // ==========================================================================

  // cache curto para não repetir chamadas de API a cada ciclo de 5s
  const cacheApi = new Map();
  const comCache = async (chave, ttl, fn) => {
    const c = cacheApi.get(chave);
    if (c && Date.now() - c.t < ttl) return c.v;
    const v = await fn();
    if (v && (!Array.isArray(v) || v.length)) cacheApi.set(chave, { t: Date.now(), v });
    return v;
  };
  const playlistTracksCache = (id) => comCache('pl:' + id, 90000, () => playlistTracks(id));

  const WORKSPACE_DIRS = ['songs', 'albums', 'playlists', 'youtube-dl', 'zips'];

  const ensureWorkspace = (rootDir) => {
    WORKSPACE_DIRS.forEach((d) => fs.mkdirSync(path.join(rootDir, d), { recursive: true }));
  };

  // ==========================================================================
  // METADADOS DE PLAYLIST (.deezer/playlists-meta.json)
  // ==========================================================================

  const metaPath = () => {
    const base = getBasePath();
    return base ? path.join(base, '.deezer', 'playlists-meta.json') : null;
  };

  const readMeta = () => {
    try {
      const m = JSON.parse(fs.readFileSync(metaPath(), 'utf8'));
      return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
    } catch (e) {
      return {};
    }
  };

  const writeMeta = (m) => {
    const file = metaPath();
    if (!file) return;
    marcarSujo(file, m);
    writeJSON(file, m);
  };

  const tocarMeta = (nome) => {
    const m = readMeta();
    const key = String(nome || '').trim();
    if (!key) return;
    if (!m[key]) m[key] = { criada: new Date().toISOString(), ultima: null };
    m[key].ultima = new Date().toISOString();
    writeMeta(m);
  };

  const criarMetaSeFaltar = (nome) => {
    const m = readMeta();
    const key = String(nome || '').trim();
    if (!key) return;
    if (!m[key]) {
      m[key] = { criada: new Date().toISOString(), ultima: null };
      writeMeta(m);
    }
  };

  const apagarMeta = (nome) => {
    const m = readMeta();
    const key = String(nome || '').trim();
    if (!key) return;
    if (m[key]) {
      delete m[key];
      writeMeta(m);
    }
  };

  // ==========================================================================
  // MOVER PARA Artistas\<artista>
  // ==========================================================================

  const moveToArtist = (src, artistName, id) => {
    const name = safeName(artistName);
    if (!name) return null;

    const base = getBasePath();
    if (!base) return null;
    ['Playlists', 'Albuns'].forEach((d) => fs.mkdirSync(path.join(base, d), { recursive: true }));

    const folder = path.join(base, 'Artistas', name);
    fs.mkdirSync(folder, { recursive: true });

    const dest = path.join(
      folder,
      `${safeName(path.parse(src).name)}${id ? '__' + id : ''}${path.extname(src)}`
    );

    try {
      const srcStat = fs.statSync(src);
      const destStat = fs.existsSync(dest) ? fs.statSync(dest) : null;
      if (destStat && destStat.size === srcStat.size) {
        try {
          fs.unlinkSync(src);
        } catch (e) {
          /* src em uso: o próximo ciclo tenta de novo */
        }
        return path.relative(base, dest);
      }
    } catch (e) {
      /* stat falhou: cai no renameSync */
    }

    try {
      fs.renameSync(src, dest);
      return path.relative(base, dest);
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') {
        log.warn(`organizer: moveToArtist falhou em "${path.basename(src)}": ${e.message}`);
        return null;
      }
    }

    try {
      log.warn(`[diag] moveToArtist: arquivo travado (EPERM/EBUSY), busy-wait de 300ms em "${path.basename(src)}"`);
      const t = Date.now() + 300;
      while (Date.now() < t) {
        /* busy-wait 300ms */
      }
      fs.renameSync(src, dest);
      return path.relative(base, dest);
    } catch (e) {
      /* cai no fallback */
    }

    try {
      const tmp = dest + '.tmp';
      const c0 = Date.now();
      fs.copyFileSync(src, tmp);
      diag('moveToArtist copyFileSync (fallback)', c0, path.basename(src));
      let renomeou = false;
      try {
        fs.renameSync(tmp, dest);
        renomeou = true;
      } catch (e3) {
        try {
          fs.unlinkSync(tmp);
        } catch (_) { }
      }
      try {
        fs.unlinkSync(src);
      } catch (_) { }
      if (renomeou || fs.existsSync(dest)) {
        return path.relative(base, dest);
      }
    } catch (e) {
      /* copy falhou: desiste */
    }

    log.warn(`organizer: moveToArtist falhou em "${path.basename(src)}" (EPERM/EBUSY)`);
    return null;
  };

  const cleanDirs = (dirs, rootDir) => {
    const root = path.resolve(rootDir);
    [...new Set(dirs)]
      .filter((dir) => path.resolve(path.dirname(path.resolve(dir))) !== root)
      .sort((a, b) => b.length - a.length)
      .forEach((dir) => {
        try {
          fs.rmdirSync(dir);
        } catch (e) {
          /* não está vazia: deixa quieto */
        }
      });
  };

  // ==========================================================================
  // UMA FAIXA AVULSA
  // ==========================================================================

  const organizeTrack = async (src, id) => {
    let artist = artistaDoAlbum(id);
    let info = null;

    if (id) {
      info = await deezerGet(`https://api.deezer.com/track/${id}`);
      if (info && info.artist && !artist) artist = info.artist.name;
    }

    if (!artist) {
      artist = path.parse(src).name.split(' - ')[0].trim();
    }

    if (!artist) return null;
    if (!id) log.warn(`organizer: faixa sem id em "${path.basename(src)}"`);

    const rel = moveToArtist(src, artist, id);
    if (!rel) return null;

    if (info && info.album) garantirCapaAlbum(info.album.id).catch(() => { });
    if (info && info.artist) garantirCapaArtista(info.artist.id, artist).catch(() => { });

    return {
      rel,
      albumId: info && info.album ? String(info.album.id) : '',
      artistId: info && info.artist ? String(info.artist.id) : ''
    };
  };

  // ==========================================================================
  // UMA FAIXA DE ÁLBUM
  // ==========================================================================

  const organizeAlbumFile = (src, albumId, tracks, albumArtist) => {
    const nn = /^(\d+)\s*-/.exec(path.parse(src).name);
    const t = nn && tracks.find((x) => x.track_position === Number(nn[1]));
    const artist = (t && t.artist && t.artist.name) || albumArtist;

    if (t && artist) {
      const rel = moveToArtist(src, artist, t.id);
      if (!rel) return null;
      garantirCapaAlbum(albumId).catch(() => { });
      if (t.artist && t.artist.id) garantirCapaArtista(t.artist.id, artist).catch(() => { });
      return {
        rel,
        albumId: String(albumId),
        artistId: t.artist && t.artist.id ? String(t.artist.id) : ''
      };
    }

    if (!artist) return null;
    log.warn(`organizer: álbum ${albumId}: "${path.basename(src)}" não casou com nenhuma faixa`);
    const rel = moveToArtist(src, artist, null);
    return rel ? { rel, albumId: String(albumId), artistId: '' } : null;
  };

  // ==========================================================================
  // UMA PLAYLIST
  // ==========================================================================

  // arquivos já movidos faixa a faixa (durante o download), à espera do fim da tarefa
  const jaMovidos = new Map();
  const semMatch = new Set();
  const chaveSrc = (p) => path.normalize(p).toLowerCase();

  const albumRegistrado = new Set();

  // registra o álbum da faixa (lista completa do álbum, como faz o app) p/ gerar o m3u8 do álbum
  const registrarAlbumDaFaixa = async (t) => {
    try {
      if (!t || !t.album || !t.album.id) return;
      const id = String(t.album.id);
      if (albumRegistrado.has(id)) return;
      const tracks = await comCache('al:' + id, 300000, () => albumTracks(id));
      if (!tracks || !tracks.length) return;
      const info = await comCache('alinfo:' + id, 300000, () => deezerGet(`https://api.deezer.com/album/${id}`));
      const title = (info && info.title) || t.album.title || '';
      const artist = (info && info.artist && info.artist.name) || (t.artist && t.artist.name) || '';
      if (!title || !artist) return;
      albumRegistrado.add(id);
      await registrarAlbum({ id, title, artist, trackIds: tracks.map((x) => x.id) });
    } catch (e) {
      /* silencioso: o backfill do início cobre */
    }
  };

  const moverFaixaPlaylist = (src, playlistId, t) => {
    const artist = (t.artist && t.artist.name) || 'Desconhecido';
    const rel = moveToArtist(src, artist, t.id);
    if (!rel) return null;

    if (t.album && t.album.id) garantirCapaAlbum(t.album.id).catch(() => { });
    garantirCapaPlaylist(playlistId).catch(() => { });
    if (t.artist && t.artist.id) garantirCapaArtista(t.artist.id, artist).catch(() => { });
    registrarAlbumDaFaixa(t).catch(() => { });

    return {
      pending: false,
      trackId: t.id,
      entry: {
        rel,
        albumId: t.album && t.album.id ? String(t.album.id) : '',
        artistId: t.artist && t.artist.id ? String(t.artist.id) : ''
      }
    };
  };

  const organizePlaylist = async (src, playlistId) => {
    const tracks = await playlistTracksCache(playlistId);
    if (!tracks) return { pending: true };

    const nomeArq = path.parse(src).name;
    if (semMatch.has(chaveSrc(src))) return { pending: true };

    const chaveArq = chaveNome(nomeArq);
    let t = tracks.find((x) => chaveNome(`${x.artist && x.artist.name ? x.artist.name : ''} - ${x.title || ''}`) === chaveArq);

    // fallback: busca por nome na API
    if (!t) t = await buscarFaixaPorNome(nomeArq);

    if (!t || !t.id) {
      semMatch.add(chaveSrc(src));
      log.warn(`organizer: playlist ${playlistId}: "${nomeArq}" não casou com nenhuma faixa (fica na pasta)`);
      log.warn(
        `organizer: DIAG chave arquivo=${chaveArq} | faixas=${tracks
          .map((x) => `[${x.id}] ${(x.artist && x.artist.name) || ''} - ${x.title || ''}`)
          .join(' ;; ')}`
      );
      return { pending: true };
    }

    const r = moverFaixaPlaylist(src, playlistId, t);
    return r || { pending: true };
  };

  // ==========================================================================
  // VARREDURA DA FILA
  // ==========================================================================

  let busy = false;

  const organizeOnce = async () => {
    const base = getBasePath();
    if (!base || busy || recuperando) return;
    busy = true;

    try {
      const rootDir = base;
      if (!fs.existsSync(rootDir)) return;

      ensureWorkspace(rootDir);

      const queue = await apiCall('/queue');
      if (!queue.ok) return;

      const idx = readIndex();
      const done = new Set(idx.tasks);
      const todo = (queue.data || []).filter(
        (t) => t.state === 'mission accomplished' && !done.has(String(t.id))
      );
      if (!todo.length) return;

      for (const task of todo) {
        const args = parseArgs(task.args);
        if (!args) continue;

        const files = pyStrings(decodeHtml(task.result)).filter((p) => AUDIO.test(p));
        if (!files.length) continue;

        let albumTracksCache = [];
        let albumArtist = null;
        if (args.kind === 'album') {
          albumTracksCache = await albumTracks(args.id);
          const album = await deezerGet(`https://api.deezer.com/album/${args.id}`);
          albumArtist = album && album.artist && album.artist.name;
        }

        let playlistOrdem = null;
        if (args.kind === 'playlist') playlistOrdem = await playlistTracksCache(args.id);
        if (args.kind === 'playlist' && !playlistOrdem) {
          log.log(`organizer: playlist ${args.id} aguardando a API voltar`);
          continue;
        }

        const touched = [];
        let pending = false;
        const idsPlaylist = [];
        const entriesNovas = [];
        const usados = [];

        for (const rel of files) {
          const src = path.join(rootDir, rel);
          try {
            if (!fs.existsSync(src)) {
              const mv = jaMovidos.get(chaveSrc(src));
              if (mv && args.kind !== 'track') {
                entriesNovas.push({ id: mv.id, entry: mv.entry });
                touched.push(path.dirname(src));
                if (args.kind === 'playlist') idsPlaylist.push(mv.trackId);
                usados.push(chaveSrc(src));
              }
              continue;
            }

            let entry = null;
            let entryId = null;
            let rawId = null;

            if (args.kind === 'track') {
              entry = await organizeTrack(src, args.id);
              if (entry && entry.rel) entryId = String(args.id);
            } else if (args.kind === 'album') {
              entry = organizeAlbumFile(src, args.id, albumTracksCache, albumArtist);
              if (entry && entry.rel) {
                const fm = /__(\d+)\.\w+$/.exec(entry.rel);
                if (fm) entryId = fm[1];
              }
            } else if (args.kind === 'playlist') {
              const r = await organizePlaylist(src, args.id);
              if (r.pending) {
                pending = true;
                continue;
              }
              entry = r.entry;
              entryId = String(r.trackId);
              rawId = r.trackId;
              idsPlaylist.push(r.trackId);
            }

            if (!entry || !entry.rel) {
              if (!fs.existsSync(src)) continue;
              pending = true;
              continue;
            }

            entriesNovas.push({ id: entryId, entry });
            touched.push(path.dirname(src));
            if (args.kind !== 'track') {
              jaMovidos.set(chaveSrc(src), { id: entryId, entry, trackId: rawId });
              usados.push(chaveSrc(src));
            }
          } catch (e) {
            log.warn(`organizer: ${e.message}`);
            pending = true;
          }
        }

        if (!pending) {
          for (const { id, entry } of entriesNovas) {
            if (id) idx.tracks[String(id)] = entry;
          }

          idx.tasks.push(String(task.id));
          cleanDirs(touched, rootDir);
          await withIndex(() => writeIndex(idx));

          if (args.kind === 'playlist' && idsPlaylist.length) {
            const ordenados = [...new Set(idsPlaylist)].sort(
              (a, b) =>
                playlistOrdem.findIndex((t) => t.id === a) - playlistOrdem.findIndex((t) => t.id === b)
            );
            const primeiraRel = files[0].replace(/\\/g, '/');
            const partes = primeiraRel.split('/');
            const nomePlaylist = partes.length > 1 ? partes[1] : `Playlist ${args.id}`;
            await registrarPlaylist({
              id: args.id,
              title: nomePlaylist,
              trackIds: ordenados
            });
            log.log(`organizer: playlist "${nomePlaylist}" registrada (${ordenados.length} faixas)`);
          }

          usados.forEach((k) => jaMovidos.delete(k));
          log.log(`organizer: tarefa ${task.id} organizada (${files.length} arquivos)`);
        }
      }
    } finally {
      busy = false;
    }
  };

  // ==========================================================================
  // VIGIA DE DOWNLOADS: move cada faixa assim que ela termina de baixar
  // ==========================================================================

  const estavel = new Map();

  const listarAudios = (dir, prof = 0) => {
    const out = [];
    let itens = [];
    try {
      itens = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return out;
    }
    for (const it of itens) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) {
        if (prof < 3) out.push(...listarAudios(p, prof + 1));
      } else if (AUDIO.test(it.name)) {
        out.push(p);
      }
    }
    return out;
  };

  const listarAudiosD = (dir) => {
    const d0 = Date.now();
    const r = listarAudios(dir);
    diag('listarAudios', d0, `${path.basename(dir)}: ${r.length} arquivos`);
    return r;
  };

  // pronto = mesmo tamanho/mtime em dois ciclos seguidos e sem mexer há 8s
  const arquivoEstavel = (p) => {
    try {
      const st = fs.statSync(p);
      const sig = `${st.size}:${st.mtimeMs}`;
      const k = chaveSrc(p);
      const ant = estavel.get(k);
      estavel.set(k, sig);
      return ant === sig && Date.now() - st.mtimeMs > 8000;
    } catch (e) {
      return false;
    }
  };

  const registrarMovida = async (src, id, entry, trackId) => {
    jaMovidos.set(chaveSrc(src), { id: String(id), entry, trackId });
    estavel.delete(chaveSrc(src));
    await withIndex(() => {
      const idx = readIndex();
      idx.tracks[String(id)] = entry;
      writeIndex(idx);
    });
  };

  const vigiarDownloads = async () => {
    const base = getBasePath();
    if (!base || busy || recuperando) return;
    busy = true;

    try {
      if (!fs.existsSync(base)) return;
      const queue = await apiCall('/queue');
      if (!queue.ok) return;

      const ativas = (queue.data || [])
        .filter((t) => t.state !== 'mission accomplished' && t.state !== 'failed')
        .map((t) => parseArgs(t.args))
        .filter((a) => a && (a.kind === 'playlist' || a.kind === 'album'));

      if (!ativas.length) {
        estavel.clear();
        return;
      }

      const playlists = [];
      const albuns = [];
      for (const args of ativas) {
        if (args.kind === 'playlist') {
          const tracks = await playlistTracksCache(args.id);
          if (!tracks) continue;
          const porNome = new Map();
          for (const t of tracks) {
            const k = chaveNome(`${t.artist && t.artist.name ? t.artist.name : ''} - ${t.title || ''}`);
            if (!porNome.has(k)) porNome.set(k, []);
            porNome.get(k).push(t);
          }
          playlists.push({ id: args.id, porNome });
        } else {
          const tracks = await comCache('al:' + args.id, 300000, () => albumTracks(args.id));
          const album = await comCache('alinfo:' + args.id, 300000, () => deezerGet(`https://api.deezer.com/album/${args.id}`));
          if (!tracks || !tracks.length) continue;
          albuns.push({ id: args.id, tracks, artist: album && album.artist && album.artist.name });
        }
      }

      let movidas = 0;

      if (playlists.length) {
        for (const src of listarAudiosD(path.join(base, 'playlists'))) {
          if (!arquivoEstavel(src)) continue;
          const chave = chaveNome(path.parse(src).name);
          let achada = null;
          for (const p of playlists) {
            const l = p.porNome.get(chave);
            if (l && l.length) {
              achada = { p, t: l[0] };
              break;
            }
          }
          if (!achada) continue; // sem casamento: o fim da tarefa tenta a busca por nome
          const r = moverFaixaPlaylist(src, achada.p.id, achada.t);
          if (!r) continue;
          await registrarMovida(src, r.trackId, r.entry, r.trackId);
          movidas++;
        }
      }

      if (albuns.length) {
        for (const src of listarAudiosD(path.join(base, 'albums'))) {
          if (!arquivoEstavel(src)) continue;
          const m = /^(\d+)\s*-\s*(.*)$/.exec(path.parse(src).name);
          if (!m) continue;
          let achado = null;
          for (const a of albuns) {
            const t = a.tracks.find((x) => x.track_position === Number(m[1]));
            if (t && norm(tituloSemVersao(t.title)) === norm(tituloSemVersao(m[2]))) {
              achado = { a, t };
              break;
            }
          }
          if (!achado) continue;
          const entry = organizeAlbumFile(src, achado.a.id, achado.a.tracks, achado.a.artist);
          if (!entry || !entry.rel) continue;
          const fm = /__(\d+)\.\w+$/.exec(entry.rel);
          await registrarMovida(src, fm ? fm[1] : achado.t.id, entry, achado.t.id);
          movidas++;
        }
      }

      if (movidas) log.log(`organizer/vigia: ${movidas} faixa(s) movida(s) durante o download`);
    } finally {
      busy = false;
    }
  };

  // ==========================================================================
  // RECONSTRUÇÃO A PARTIR DO DISCO
  // ==========================================================================

  const reconstruirIndice = () =>
    withIndex(() => {
      const base = getBasePath();
      if (!base) return 0;
      const artistsDir = path.join(base, 'Artistas');
      if (!fs.existsSync(artistsDir)) return 0;

      const idx = readIndex();
      let added = 0;

      const walk = (dir) => {
        let itens = [];
        try {
          itens = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
          return;
        }
        for (const it of itens) {
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            walk(full);
            continue;
          }
          if (!AUDIO.test(it.name)) continue;
          const m = /__(\d+)\.[^.]+$/.exec(it.name);
          if (!m) continue;
          const id = m[1];
          if (idx.tracks[id] && relDe(idx.tracks[id])) continue;
          idx.tracks[id] = { rel: path.relative(base, full) };
          added++;
        }
      };

      walk(artistsDir);
      if (added) {
        writeIndex(idx);
        log.log(`organizer: índice reconstruído (+${added} faixas)`);
      }
      return added;
    });

  const reconstruirAlbuns = () =>
    withAlbuns(() => {
      const base = getBasePath();
      if (!base) return 0;
      const albunsDir = path.join(base, 'Albuns');
      if (!fs.existsSync(albunsDir)) return 0;

      const list = readAlbuns();
      const chave = (artist, title) => safeName(artist) + '|' + safeName(title);
      const existentes = new Set(list.map((a) => chave(a.artist, a.title)));
      let added = 0;

      const walk = (dir, artistaPai) => {
        let itens = [];
        try {
          itens = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
          return;
        }
        for (const it of itens) {
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            walk(full, it.name);
            continue;
          }
          if (!/\.m3u8$/i.test(it.name)) continue;

          const title = it.name.replace(/\.m3u8$/i, '');
          const artist = artistaPai || '';
          if (!title || !artist) continue;
          if (existentes.has(chave(artist, title))) continue;

          let albumId = '';
          const trackIds = [];
          try {
            const linhas = fs.readFileSync(full, 'utf8').split(/\r?\n/);
            for (const l of linhas) {
              const mAlbum = /^#ALBUM:(\d+)\s*$/.exec(l.trim());
              if (mAlbum) {
                albumId = mAlbum[1];
                continue;
              }
              if (l.startsWith('#') || !l.trim()) continue;
              const m = /__(\d+)\.[^.]+$/.exec(l);
              if (m) trackIds.push(m[1]);
            }
          } catch (e) {
            continue;
          }
          if (!trackIds.length) continue;

          list.push({ id: albumId, title, artist, trackIds });
          existentes.add(chave(artist, title));
          added++;
        }
      };

      walk(albunsDir, '');
      if (added) {
        writeAlbuns(list);
        log.log(`organizer: albuns.json reconstruído (+${added} álbuns)`);
      }
      return added;
    });

  const backfillAlbumIds = () =>
    withIndex(async () => {
      const base = getBasePath();
      if (!base) return 0;
      const idx = readIndex();
      const covers = readCovers();

      const porArtista = new Map();
      const artistaDeCover = new Map();
      for (const [k, rel] of Object.entries(covers)) {
        const partes = String(rel).replace(/\\/g, '/').split('/');
        if (partes.length < 3) continue;
        if (partes[0] === 'Albuns' && partes[2] === '.covers') {
          const artista = partes[1].toLowerCase();
          const m = /^album:(\d+)$/.exec(k);
          if (m && !porArtista.has(artista)) porArtista.set(artista, m[1]);
        }
        if (partes[0] === 'Artistas' && partes[2] === '.artist.jpg') {
          const artista = partes[1].toLowerCase();
          const m = /^artist:(\d+)$/.exec(k);
          if (m && !artistaDeCover.has(artista)) artistaDeCover.set(artista, m[1]);
        }
      }

      let mudou = 0;
      const semApi = [];
      for (const [id, entry] of Object.entries(idx.tracks)) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.albumId) continue;

        const rel = relDe(entry);
        if (!rel) continue;
        const partes = rel.replace(/\\/g, '/').split('/');
        if (partes.length < 3 || partes[0] !== 'Artistas') continue;
        const artista = partes[1].toLowerCase();
        const albumId = porArtista.get(artista) || '';
        const artistId = artistaDeCover.get(artista) || '';
        if (!albumId && !artistId) {
          semApi.push(id);
          continue;
        }
        idx.tracks[id] = {
          rel,
          albumId: entry.albumId || albumId,
          artistId: entry.artistId || artistId
        };
        mudou++;
      }

      if (mudou) writeIndex(idx);

      if (semApi.length) {
        let viaApi = 0;
        for (const id of semApi) {
          if (!idx.tracks[id] || idx.tracks[id].albumId) continue;
          const info = await deezerGet(`https://api.deezer.com/track/${id}`);
          if (!info || !info.album || !info.album.id) continue;
          idx.tracks[id] = {
            ...idx.tracks[id],
            albumId: String(info.album.id),
            artistId:
              info.artist && info.artist.id
                ? String(info.artist.id)
                : idx.tracks[id].artistId || ''
          };
          viaApi++;
          await new Promise((r) => setTimeout(r, 50));
        }
        if (viaApi) {
          writeIndex(idx);
          log.log(`organizer: backfill de albumId via API (+${viaApi} faixas)`);
        }
        mudou += viaApi;
      }

      if (mudou) log.log(`organizer: backfill de albumId/artistId (+${mudou} faixas)`);
      return mudou;
    });

  // ==========================================================================
  // BACKFILL DE ÁLBUNS A PARTIR DO ÍNDICE
  // ==========================================================================

  const backfillAlbunsDoIndice = () =>
    withAlbuns(async () => {
      const base = getBasePath();
      if (!base) return 0;
      const idx = readIndex();
      const list = readAlbuns();
      const jaTem = new Set(list.map((a) => String(a.id)));

      const porAlbum = new Map();
      for (const [id, entry] of Object.entries(idx.tracks)) {
        if (!entry || !entry.albumId) continue;
        if (!porAlbum.has(entry.albumId)) porAlbum.set(entry.albumId, []);
        porAlbum.get(entry.albumId).push(String(id));
      }

      let added = 0;
      for (const [albumId, trackIds] of porAlbum) {
        if (jaTem.has(String(albumId))) continue;

        let title = '';
        let artist = '';
        const info = await deezerGet(`https://api.deezer.com/album/${albumId}`);
        if (info && info.title) {
          title = info.title;
          artist = (info.artist && info.artist.name) || '';
        }

        if (!artist) {
          for (const tid of trackIds) {
            const rel = relDe(idx.tracks[tid]);
            if (!rel) continue;
            const partes = rel.replace(/\\/g, '/').split('/');
            if (partes.length >= 3 && partes[0] === 'Artistas') {
              artist = partes[1];
              break;
            }
          }
        }
        if (!title) title = `Álbum ${albumId}`;
        if (!artist) artist = 'Desconhecido';

        list.push({ id: String(albumId), title, artist, trackIds });
        jaTem.add(String(albumId));
        added++;
        await new Promise((r) => setTimeout(r, 80));
      }

      if (added) {
        writeAlbuns(list);
        log.log(`organizer: backfill de álbuns do índice (+${added} álbuns)`);
      }
      return added;
    });

  // ==========================================================================
  // BACKFILL VIA API (.m3u8 sem #ALBUM:<id>)
  // ==========================================================================

  const backfillAlbunsViaAPI = () =>
    withAlbuns(async () => {
      const base = getBasePath();
      if (!base) return 0;
      const albunsDir = path.join(base, 'Albuns');
      if (!fs.existsSync(albunsDir)) return 0;

      const list = readAlbuns();
      const chave = (artist, title) => safeName(artist) + '|' + safeName(title);
      const existentes = new Set(list.map((a) => chave(a.artist, a.title)));
      let mudou = 0;

      const walk = async (dir, artistaPai) => {
        let itens = [];
        try {
          itens = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
          return;
        }
        for (const it of itens) {
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            await walk(full, it.name);
            continue;
          }
          if (!/\.m3u8$/i.test(it.name)) continue;

          const title = it.name.replace(/\.m3u8$/i, '');
          const artist = artistaPai || '';
          if (!title || !artist) continue;

          let linhas = [];
          try {
            linhas = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          } catch (e) {
            continue;
          }

          if (linhas.some((l) => /^#ALBUM:\d+\s*$/.test(l.trim()))) continue;

          const trackIds = [];
          for (const l of linhas) {
            if (l.startsWith('#') || !l.trim()) continue;
            const m = /__(\d+)\.[^.]+$/.exec(l);
            if (m) trackIds.push(m[1]);
            if (trackIds.length >= 3) break;
          }
          if (!trackIds.length) continue;

          let albumId = null;
          let albumTitle = title;
          let albumArtist = artist;
          for (const tid of trackIds) {
            const info = await deezerGet(`https://api.deezer.com/track/${tid}`);
            if (!info || !info.album || !info.album.id) continue;
            const t = norm(info.album.title || '');
            const alvo = norm(title);
            if (t && alvo && (t === alvo || t.includes(alvo) || alvo.includes(t))) {
              albumId = String(info.album.id);
              albumTitle = info.album.title || title;
              albumArtist = (info.artist && info.artist.name) || artist;
              break;
            }
          }

          if (!albumId) {
            log.warn(
              `organizer: álbum "${artist} - ${title}": nenhuma faixa casou com o título; deixando sem #ALBUM`
            );
            continue;
          }

          const out = [];
          let inseriu = false;
          for (const l of linhas) {
            if (!inseriu && l.trim() === '#EXTM3U') {
              out.push(l);
              out.push(`#ALBUM:${albumId}`);
              inseriu = true;
            } else {
              out.push(l);
            }
          }
          if (!inseriu) out.unshift('#EXTM3U', `#ALBUM:${albumId}`);

          try {
            fs.writeFileSync(full, out.join('\r\n') + '\r\n', 'utf8');
          } catch (e) {
            continue;
          }

          const chaveAlvo = chave(albumArtist, albumTitle);
          if (!existentes.has(chaveAlvo)) {
            list.push({ id: albumId, title: albumTitle, artist: albumArtist, trackIds });
            existentes.add(chaveAlvo);
          } else {
            const i = list.findIndex((a) => chave(a.artist, a.title) === chaveAlvo);
            if (i >= 0) {
              if (!list[i].id) list[i].id = albumId;
              if (!list[i].trackIds || !list[i].trackIds.length) list[i].trackIds = trackIds;
            }
          }

          mudou++;
          log.log(`organizer: backfill álbum "${albumTitle}" -> id ${albumId}`);
        }
      };

      await walk(albunsDir, '');
      if (mudou) writeAlbuns(list);
      return mudou;
    });

  // ==========================================================================
  // ÁLBUNS E PLAYLISTS DE UM ARTISTA
  // ==========================================================================

  const albunsDoArtista = async (nome) => {
    const base = getBasePath();
    if (!base || !nome) return [];
    const artista = safeName(nome);
    const pasta = path.join(base, 'Artistas', artista);
    if (!fs.existsSync(pasta)) return [];

    const idx = readIndex();
    const porAlbum = new Map();
    for (const [id, entry] of Object.entries(idx.tracks)) {
      const rel = relDe(entry);
      if (!rel) continue;
      const partes = rel.replace(/\\/g, '/').split('/');
      if (partes.length < 3 || partes[0] !== 'Artistas') continue;
      if (partes[1] !== artista) continue;
      const aid = (entry && entry.albumId) || '';
      if (!aid) continue;
      if (!porAlbum.has(aid)) porAlbum.set(aid, { albumId: aid, faixasNoDisco: 0 });
      porAlbum.get(aid).faixasNoDisco++;
    }

    const list = readAlbuns();
    const covers = readCovers();
    const out = [];

    for (const [albumId, info] of porAlbum) {
      let title = '';
      const reg = list.find((a) => String(a.id) === String(albumId));
      if (reg) title = reg.title;
      if (!title) {
        const api = await deezerGet(`https://api.deezer.com/album/${albumId}`);
        if (api && api.title) title = api.title;
      }
      if (!title) title = `Álbum ${albumId}`;
      let cover = '';
      const chave = `album:${albumId}`;
      if (covers[chave]) {
        const abs = path.join(base, covers[chave]);
        if (fs.existsSync(abs)) cover = pathToFileURL(abs).href;
      }
      out.push({ albumId, title, cover, faixasNoDisco: info.faixasNoDisco });
    }

    out.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
    return out;
  };

  const playlistsDoArtista = async (nome) => {
    const base = getBasePath();
    if (!base || !nome) return [];
    const artista = safeName(nome);
    const idx = readIndex();

    const idsDoArtista = new Set();
    for (const [id, entry] of Object.entries(idx.tracks)) {
      const rel = relDe(entry);
      if (!rel) continue;
      const partes = rel.replace(/\\/g, '/').split('/');
      if (partes.length < 3 || partes[0] !== 'Artistas') continue;
      if (partes[1] !== artista) continue;
      idsDoArtista.add(String(id));
    }

    const dir = path.join(base, 'Playlists');
    let itens = [];
    try {
      itens = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return [];
    }

    const covers = readCovers();
    const out = [];
    for (const it of itens) {
      if (!it.isFile() || !/\.m3u8$/i.test(it.name)) continue;
      const full = path.join(dir, it.name);
      let linhas = [];
      try {
        linhas = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      } catch (e) {
        continue;
      }
      const ids = [];
      for (const l of linhas) {
        if (l.startsWith('#') || !l.trim()) continue;
        const m = /__(\d+)\.[^.]+$/.exec(l);
        if (m) ids.push(m[1]);
      }
      if (!ids.length) continue;
      const doArtista = ids.filter((id) => idsDoArtista.has(id));
      if (!doArtista.length) continue;

      const title = it.name.replace(/\.m3u8$/i, '');
      const plId = idDaPlaylist(title);
      let cover = '';
      if (plId && covers[`playlist:${plId}`]) {
        const abs = path.join(base, covers[`playlist:${plId}`]);
        if (fs.existsSync(abs)) cover = pathToFileURL(abs).href;
      }
      out.push({
        playlistId: plId,
        title,
        faixasDoArtista: doArtista.length,
        faixasNoTotal: ids.length,
        cover
      });
    }

    out.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
    return out;
  };

  // ==========================================================================
  // RECUPERAÇÃO
  // ==========================================================================

  const falhasPath = () => {
    const base = getBasePath();
    return base ? path.join(base, '.deezer', 'falhas.json') : null;
  };

  const readFalhas = () => {
    try {
      const f = JSON.parse(fs.readFileSync(falhasPath(), 'utf8'));
      return { tasks: f.tasks || [], tentativas: f.tentativas || {} };
    } catch (e) {
      return { tasks: [], tentativas: {} };
    }
  };

  const writeFalhas = (f) => {
    const file = falhasPath();
    if (!file) return;
    marcarSujo(file, f);
    writeJSON(file, f);
  };

  const COOLDOWN = 60000;
  let recuperando = false;
  let ultimaRecuperacao = 0;

  const temArquivo = (t) => pyStrings(decodeHtml(t.result)).some((p) => AUDIO.test(p));

  let ultimoMotivo = '';
  const parar = (m) => {
    if (m !== ultimoMotivo) {
      ultimoMotivo = m;
      log.log('organizer/recuperar: ' + m);
    }
  };

  const recuperarFalhas = async () => {
    if (!getBasePath()) return parar('sem basePath (pasta não salva ou não existe)');

    for (let i = 0; i < 20 && busy; i++) await new Promise((r) => setTimeout(r, 100));
    if (busy) return parar('organizador ocupado há 2s (travou?)');

    if (recuperando) return parar('ainda em andamento (travou?)');
    if (corrigindo) return; // correção manual em andamento: o organizer espera
    if (Date.now() - ultimaRecuperacao < COOLDOWN) return;
    recuperando = true;

    try {
      (log.debug || log.log).call(log, 'organizer: pedindo a fila...');
      const queue = await apiCall('/queue');
      (log.debug || log.log).call(log, 'organizer: fila respondeu ok=' + queue.ok);

      if (!queue.ok) return parar('fila indisponível: ' + queue.error);
      const tarefas = queue.data || [];

      const ativas = tarefas.filter((t) => t.state !== 'mission accomplished' && t.state !== 'failed');
      if (ativas.length) return parar(`${ativas.length} tarefa(s) em andamento`);

      const feitas = new Set(readIndex().tasks);
      const pendentes = tarefas.filter(
        (t) => t.state === 'mission accomplished' && parseArgs(t.args) && temArquivo(t) && !feitas.has(String(t.id))
      );
      if (pendentes.length) return parar(`${pendentes.length} arquivo(s) esperando o organizer`);

      const f = readFalhas();
      const vistas = new Set(f.tasks);

      const idxAgora = readIndex();
      const novas = tarefas.filter((t) => {
        if (t.state !== 'mission accomplished' || vistas.has(String(t.id))) return false;
        const a = parseArgs(t.args);
        if (!a || a.kind !== 'track') return false;
        if (temArquivo(t)) return false;
        const key = String(a.id);
        if (relDe(idxAgora.tracks[key])) return false;
        if (acharFaixa(key, { tracks: idxAgora.tracks })) return false;
        return true;
      });
      if (!novas.length) return parar(`sem falhas novas (${tarefas.length} tarefas na fila)`);

      const porId = new Map();
      for (const t of novas) {
        const { id } = parseArgs(t.args);
        if (!porId.has(id)) porId.set(id, []);
        porId.get(id).push(String(t.id));
      }

      const marcar = (taskIds) => taskIds.forEach((taskId) => f.tasks.push(taskId));

      const refazer = [];
      for (const [id, taskIds] of porId) {
        if ((f.tentativas[id] || 0) >= 1) {
          marcar(taskIds);
          log.warn(`organizer: faixa ${id} falhou de novo depois de reiniciar; desistindo`);
          continue;
        }

        const info = await deezerGet(`https://api.deezer.com/track/${id}`);
        if (!info) continue;

        if (info.readable === false) {
          marcar(taskIds);
          log.warn(`organizer: faixa ${id} indisponível no Deezer; não vou tentar de novo`);
          continue;
        }
        refazer.push({ taskIds, id });
      }

      parar(`${novas.length} falha(s) nova(s), ${refazer.length} a refazer`);
      if (!refazer.length) {
        writeFalhas(f);
        return;
      }

      ultimaRecuperacao = Date.now();
      log.warn(`organizer: ${refazer.length} faixa(s) sem arquivo; reiniciando o servidor`);

      try {
        const r = await restartServer();
        if (!r || !r.ok) throw new Error((r && r.error) || 'falha ao reiniciar');
      } catch (e) {
        log.warn(`organizer: não consegui reiniciar o servidor: ${e.message}`);
        return;
      }

      let voltou = false;
      for (let i = 0; i < 30 && !voltou; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        voltou = (await apiCall('/queue')).ok;
      }
      if (!voltou) {
        log.warn('organizer: o servidor não respondeu depois do reinício');
        return;
      }

      refazer.forEach((r) => {
        f.tentativas[r.id] = 1;
        r.taskIds.forEach((taskId) => f.tasks.push(taskId));
      });
      writeFalhas(f);

      for (const r of refazer) {
        await apiCall('/download', {
          type: 'track',
          music_id: r.id,
          add_to_playlist: false,
          create_zip: false
        });
      }
      log.log(`organizer: ${refazer.length} faixa(s) reenviada(s) depois do reinício`);
    } finally {
      recuperando = false;
    }
  };

  // ==========================================================================
  // M3U8 DE ÁLBUM
  // ==========================================================================

  const albunsPath = () => {
    const base = getBasePath();
    return base ? path.join(base, '.deezer', 'albuns.json') : null;
  };

  const readAlbuns = () => {
    const d0 = Date.now();
    let info = '';
    try {
      const txt = fs.readFileSync(albunsPath(), 'utf8');
      const a = JSON.parse(txt);
      info = `${Math.round(txt.length / 1024)} KB`;
      return Array.isArray(a) ? a : [];
    } catch (e) {
      return [];
    } finally {
      diag('readAlbuns', d0, info);
    }
  };

  const writeAlbuns = (list) => {
    const file = albunsPath();
    if (!file) return;
    marcarSujo(file, list);
    writeJSON(file, list);
  };

  const registrarAlbum = async ({ id, title, artist, trackIds }) => {
    if (!getBasePath()) return { ok: false, error: 'sem pasta base' };
    if (!title || !artist || !Array.isArray(trackIds) || !trackIds.length)
      return { ok: false, error: 'álbum incompleto' };
    return withAlbuns(async () => {
      let t = title;
      let a = artist;
      if (id) {
        const info = await deezerGet(`https://api.deezer.com/album/${id}`);
        if (info) {
          if (info.title) t = info.title;
          if (info.artist && info.artist.name) a = info.artist.name;
        }
      }
      const list = readAlbuns().filter((x) => String(x.id) !== String(id));
      list.push({ id: String(id), title: t, artist: a, trackIds: trackIds.map(String), registradoEm: Date.now() });
      writeAlbuns(list);
      return { ok: true };
    });
  };

  const artistaDoAlbum = (id) => {
    const a = readAlbuns().find((x) => x.trackIds.includes(String(id)));
    return a ? a.artist : null;
  };

  const nomeDoArquivo = (rel) => path.basename(rel).replace(/__\d+\.[^.]+$/, '');
  const idDoArquivo = (rel) => {
    const m = /__(\d+)\.[^.]+$/.exec(path.basename(rel));
    return m ? m[1] : null;
  };

  const linhaExtinf = (meta, rel) => {
    const dur = meta && Number(meta.duration) > 0 ? Math.round(Number(meta.duration)) : -1;
    const artista = meta && meta.artist && meta.artist.name ? meta.artist.name : '';
    const nome = meta && meta.title ? (artista ? `${artista} - ${meta.title}` : meta.title) : nomeDoArquivo(rel);
    return `#EXTINF:${dur},${nome}`;
  };

  const acharFaixaCache = new Map();
  let acharFaixaVarridoEm = 0;
  let acharFaixaVarrendo = false;

  // Varredura única e assíncrona: monta o mapa id -> caminho de todas as faixas
  const varrerFaixas = async () => {
    if (acharFaixaVarrendo) return;
    acharFaixaVarrendo = true;
    try {
      const base = getBasePath();
      if (!base) return;
      const novo = new Map();
      const walk = async (dir) => {
        let itens;
        try {
          itens = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (e) {
          return;
        }
        for (const it of itens) {
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            await walk(full);
            continue;
          }
          if (!AUDIO.test(it.name)) continue;
          const m = /__(\d+)\.[^.]+$/.exec(it.name);
          if (m) novo.set(m[1], path.relative(base, full));
        }
      };
      await walk(path.join(base, 'Artistas'));
      acharFaixaCache.clear();
      novo.forEach((v, k) => acharFaixaCache.set(k, v));
    } finally {
      acharFaixaVarridoEm = Date.now();
      acharFaixaVarrendo = false;
    }
  };

  const acharFaixa = (id, idx) => {
    const key = String(id);
    const rel = relDe(idx.tracks[key]);
    if (rel) return rel;

    const base = getBasePath();
    if (!base) return null;

    if (!acharFaixaVarrendo && (acharFaixaCache.size === 0 || Date.now() - acharFaixaVarridoEm > 60000)) {
      varrerFaixas().catch(() => { });
    }

    const cached = acharFaixaCache.get(key);
    return cached && fs.existsSync(path.join(base, cached)) ? cached : null;
  };

  const m3u8DoAlbum = (a) => {
    const base = getBasePath();
    if (!base) return null;
    return path.join('Albuns', safeName(a.artist), `${safeName(a.title)}.m3u8`);
  };

  const capaAlbumTentada = new Set();
  let ultimoLogAlbuns = 0;
  const logAlbuns = (msg) => {
    if (Date.now() - ultimoLogAlbuns < 60000) return;
    ultimoLogAlbuns = Date.now();
    log.log('organizer/m3u8: ' + msg);
  };

  const fecharAlbuns = () =>
    withAlbuns(async () => {
      const base = getBasePath();
      if (!base) return;
      if (recuperando) {
        logAlbuns('adiado (recuperando falhas)');
        return;
      }
      const list = readAlbuns();
      if (!list.length) return;
      logAlbuns(`passada com ${list.length} álbum(ns) pendente(s)`);

      const { tracks } = readIndex();
      const restantes = [];

      const estadoM3u8 = (abs) => {
        const ids = new Set();
        let total = 0;
        let comDur = 0;
        try {
          for (const l of fs.readFileSync(abs, 'utf8').split(/\r?\n/)) {
            const m = /__(\d+)\.[^.]+$/.exec(l);
            if (m) ids.add(m[1]);
            if (l.startsWith('#EXTINF:')) {
              total++;
              if (!/^#EXTINF:-1\b/.test(l)) comDur++;
            }
          }
        } catch (e) {
          return { ids: new Set(), degradado: true };
        }
        return { ids, degradado: total > 0 && comDur === 0 };
      };

      // Agrupa álbuns que caem no mesmo arquivo (1 passada, em vez de comparar todos com todos)
      const grupos = new Map();
      for (const x of list) {
        const k = String(m3u8DoAlbum(x) || '').toLowerCase();
        if (!grupos.has(k)) grupos.set(k, []);
        grupos.get(k).push(x);
      }

      let iAlb = 0;
      for (const a of list) {
        // cede o loop de eventos a cada 20 álbuns (a lista pode ter milhares)
        if (++iAlb % 20 === 0) await new Promise((r) => setImmediate(r));

        const relM3u8 = m3u8DoAlbum(a);
        const absM3u8 = relM3u8 ? path.join(base, relM3u8) : null;
        const existente = absM3u8 && fs.existsSync(absM3u8) ? absM3u8 : null;

        // Álbuns que caem no MESMO arquivo (nomes que só diferem por maiúscula/minúscula,
        // ex.: "Na Sala do Pai" x "Na Sala Do Pai"): une as faixas, senão um sobrescreve o outro em loop
        const chaveArq = String(relM3u8 || '').toLowerCase();
        const irmaos = (grupos.get(chaveArq) || []).filter((x) => x !== a);
        const trackIds = [...new Set([a, ...irmaos].flatMap((x) => (Array.isArray(x.trackIds) ? x.trackIds : [])))];
        if (!trackIds.length && existente) {
          continue;
        }

        const presentes = [];
        for (const id of trackIds) {
          const rel = relDe(tracks[id]) || acharFaixa(id, { tracks });
          if (rel) presentes.push({ id, rel });
        }

        if (presentes.length && a.id && !capaAlbumTentada.has(String(a.id))) {
          capaAlbumTentada.add(String(a.id));
          garantirCapaAlbum(a.id).catch(() => { });
        }

        if (!presentes.length) {
          if (existente) {
            try {
              fs.unlinkSync(existente);
              log.log(`organizer: .m3u8 órfão removido ("${a.title}")`);
            } catch (e) {
              restantes.push(a);
            }
          } else if (a.registradoEm && Date.now() - a.registradoEm < 24 * 3600 * 1000) {
            // registrado antes do download: espera as faixas chegarem
            restantes.push(a);
          }
          continue;
        }

        if (existente) {
          const { ids, degradado } = estadoM3u8(existente);
          if (!degradado && presentes.every(({ id }) => ids.has(id))) {
            if (presentes.length < trackIds.length) restantes.push(a);
            continue;
          }
        }

        let meta = new Map();
        for (const alb of [a, ...irmaos]) {
          if (!alb.id) continue;
          const infos = await albumTracks(alb.id);
          (infos || []).forEach((t) => meta.set(String(t.id), t));
        }

        if (!meta.size && existente) {
          restantes.push(a);
          continue;
        }

        const folder = path.join(base, 'Albuns', safeName(a.artist));
        fs.mkdirSync(folder, { recursive: true });
        const lines = ['#EXTM3U'];
        if (a.id) lines.push(`#ALBUM:${a.id}`);
        presentes.forEach(({ id, rel }) => {
          const caminho = path.relative(folder, path.join(base, rel)).replace(/\\/g, '/');
          lines.push(linhaExtinf(meta.get(id), caminho), caminho);
        });
        fs.writeFileSync(path.join(folder, `${safeName(a.title)}.m3u8`), lines.join('\r\n') + '\r\n', 'utf8');

        if (presentes.length === trackIds.length) {
          log.log(`organizer: m3u8 do álbum "${a.title}" criado (${presentes.length}/${trackIds.length})`);
        } else {
          log.log(`organizer: m3u8 do álbum "${a.title}" criado PARCIAL (${presentes.length}/${trackIds.length})`);
          restantes.push(a);
        }
      }

      if (restantes.length !== list.length) writeAlbuns(restantes);
    });

  // ==========================================================================
  // REPARO DE M3U8 ANTIGOS
  // ==========================================================================

  const m3u8SemExtinf = () => {
    const base = getBasePath();
    if (!base) return [];
    const alvos = [];
    const varrer = (dir) => {
      let itens = [];
      try {
        itens = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        return;
      }
      for (const it of itens) {
        const full = path.join(dir, it.name);
        if (it.isDirectory()) varrer(full);
        else if (/\.m3u8$/i.test(it.name)) {
          try {
            const linhas = fs.readFileSync(full, 'utf8').split(/\r?\n/);
            if (!linhas.some((l) => l.startsWith('#EXTINF'))) alvos.push(full);
          } catch (e) {
            /* ignora */
          }
        }
      }
    };
    varrer(path.join(base, 'Albuns'));
    varrer(path.join(base, 'Playlists'));
    return alvos;
  };

  const repararM3u8 = async () => {
    const arquivos = m3u8SemExtinf();
    if (!arquivos.length) return 0;

    const cache = new Map();
    let mudou = 0;

    for (const file of arquivos) {
      let linhas = [];
      try {
        linhas = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
      } catch (e) {
        continue;
      }
      const rels = linhas.filter((l) => !l.startsWith('#'));
      if (!rels.length) continue;

      for (const id of new Set(rels.map(idDoArquivo).filter(Boolean))) {
        if (cache.has(id)) continue;
        const info = await deezerGet(`https://api.deezer.com/track/${id}`);
        if (info && info.id) cache.set(id, info);
        await new Promise((r) => setTimeout(r, 120));
      }

      const out = ['#EXTM3U'];
      rels.forEach((rel) => out.push(linhaExtinf(cache.get(idDoArquivo(rel)), rel), rel));
      try {
        fs.writeFileSync(file, out.join('\r\n') + '\r\n', 'utf8');
        mudou++;
      } catch (e) {
        /* sem permissão? */
      }
    }

    if (mudou) log.log(`organizer: ${mudou} m3u8 antigo(s) atualizado(s) com #EXTINF`);
    return mudou;
  };

  // ==========================================================================
  // LEITURA DA BIBLIOTECA
  // ==========================================================================

  // Cache de .m3u8 validado por mtime+size (auto-invalida quando o arquivo muda)
  const m3u8Cache = new Map();
  const ceder = () => new Promise((r) => setImmediate(r));

  const parseM3u8Texto = (txt) => {
    const brutas = txt.split(/\r?\n/);

    // albumId: #ALBUM:<id> antes da primeira linha de faixa
    let albumId = '';
    for (const l of brutas) {
      const m = /^#ALBUM:(\d+)\s*$/.exec(l.trim());
      if (m) { albumId = m[1]; break; }
      if (l.trim() !== '' && !l.startsWith('#')) break;
    }

    const linhas = brutas.filter((l) => l.trim() !== '');
    const faixas = [];
    let meta = null;
    for (const l of linhas) {
      if (l.startsWith('#EXTINF:')) {
        const s = l.slice('#EXTINF:'.length);
        const virgula = s.indexOf(',');
        const dur = virgula >= 0 ? Number(s.slice(0, virgula)) : -1;
        meta = { dur: Number.isFinite(dur) ? dur : -1, nome: virgula >= 0 ? s.slice(virgula + 1).trim() : '' };
        continue;
      }
      if (l.startsWith('#')) continue;
      faixas.push({
        n: faixas.length + 1,
        nome: meta && meta.nome ? meta.nome : nomeDoArquivo(l),
        dur: meta ? meta.dur : -1,
        rel: l
      });
      meta = null;
    }
    return { faixas, albumId };
  };

  const M3U8_VAZIO = { faixas: [], albumId: '' };

  const infoM3u8 = (file) => {
    let st;
    try {
      st = fs.statSync(file);
    } catch (e) {
      m3u8Cache.delete(file);
      return M3U8_VAZIO;
    }
    const c = m3u8Cache.get(file);
    if (c && c.mt === st.mtimeMs && c.sz === st.size) return c;
    try {
      const info = { mt: st.mtimeMs, sz: st.size, ...parseM3u8Texto(fs.readFileSync(file, 'utf8')) };
      m3u8Cache.set(file, info);
      return info;
    } catch (e) {
      return M3U8_VAZIO;
    }
  };

  const infoM3u8Async = async (file) => {
    let st;
    try {
      st = await fs.promises.stat(file);
    } catch (e) {
      m3u8Cache.delete(file);
      return M3U8_VAZIO;
    }
    const c = m3u8Cache.get(file);
    if (c && c.mt === st.mtimeMs && c.sz === st.size) return c;
    try {
      const info = { mt: st.mtimeMs, sz: st.size, ...parseM3u8Texto(await fs.promises.readFile(file, 'utf8')) };
      m3u8Cache.set(file, info);
      return info;
    } catch (e) {
      return M3U8_VAZIO;
    }
  };

  const lerM3u8 = (file) => infoM3u8(file).faixas.map((f) => ({ ...f }));

  const albumIdDoM3u8 = (file) => infoM3u8(file).albumId;

  const listarM3u8 = (dir, artista) => {
    const out = [];
    let itens = [];
    try {
      itens = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return out;
    }
    for (const it of itens) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        out.push(...listarM3u8(full, it.name || artista));
        continue;
      }
      if (!/\.m3u8$/i.test(it.name)) continue;
      out.push({
        title: it.name.replace(/\.m3u8$/i, ''),
        artist: artista || '',
        faixas: lerM3u8(full).length,
        rel: path.relative(getBasePath(), full),
        albumId: albumIdDoM3u8(full)
      });
    }
    return out;
  };

  const listarM3u8Async = async (dir, artista) => {
    const out = [];
    let itens = [];
    try {
      itens = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      return out;
    }
    const arquivos = [];
    for (const it of itens) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        out.push(...(await listarM3u8Async(full, it.name || artista)));
        continue;
      }
      if (!/\.m3u8$/i.test(it.name)) continue;
      arquivos.push({ it, full });
    }
    for (let i = 0; i < arquivos.length; i += 16) {
      const res = await Promise.all(
        arquivos.slice(i, i + 16).map(async ({ it, full }) => {
          const info = await infoM3u8Async(full);
          return {
            title: it.name.replace(/\.m3u8$/i, ''),
            artist: artista || '',
            faixas: info.faixas.length,
            rel: path.relative(getBasePath(), full),
            albumId: info.albumId
          };
        })
      );
      out.push(...res);
      await ceder();
    }
    return out;
  };

  // ==========================================================================
  // IDS DE ÁLBUM / PLAYLIST / ARTISTA
  // ==========================================================================

  const idDoAlbum = (title, artist) => {
    const a = readAlbuns().find(
      (x) =>
        String(x.title || '').trim().toLowerCase() === String(title || '').trim().toLowerCase() &&
        String(x.artist || '').trim().toLowerCase() === String(artist || '').trim().toLowerCase()
    );
    return a && a.id ? String(a.id) : '';
  };

  const idDaPlaylist = (title, lista) => {
    const p = (lista || readPlaylists()).find(
      (x) => String(x.title || '').trim().toLowerCase() === String(title || '').trim().toLowerCase()
    );
    return p ? String(p.id) : '';
  };

  // Contexto reutilizável: evita reler covers.json / indice.json a cada artista
  const ctxArtistas = () => ({ covers: readCovers(), mapaCovers: null, mapaIndice: null });

  const idDoArtista = (nome, ctx) => {
    const c = ctx || ctxArtistas();
    const nomeNorm = safeName(nome).toLowerCase();

    if (!c.mapaCovers) {
      c.mapaCovers = new Map();
      for (const [k, rel] of Object.entries(c.covers)) {
        const m = /^artist:(\d+)$/.exec(k);
        if (!m) continue;
        const partes = String(rel).replace(/\\/g, '/').split('/');
        if (partes.length < 2 || partes[0] !== 'Artistas') continue;
        const chave = partes[1].toLowerCase();
        if (!c.mapaCovers.has(chave)) c.mapaCovers.set(chave, m[1]);
      }
    }
    if (c.mapaCovers.has(nomeNorm)) return c.mapaCovers.get(nomeNorm);

    // sem avatar registrado: tenta o artistId guardado no índice das faixas
    if (!c.mapaIndice) {
      c.mapaIndice = new Map();
      try {
        const { tracks } = readIndex();
        for (const v of Object.values(tracks)) {
          if (!v || typeof v !== 'object' || !v.artistId) continue;
          const partes = String(v.rel || '').replace(/\\/g, '/').split('/');
          if (partes[0] !== 'Artistas') continue;
          const chave = (partes[1] || '').toLowerCase();
          if (!c.mapaIndice.has(chave)) c.mapaIndice.set(chave, String(v.artistId));
        }
      } catch (e) { /* segue */ }
    }
    return c.mapaIndice.get(nomeNorm) || '';
  };

  // Capa de álbum da pasta do artista, usada só para exibir enquanto não há avatar
  const capaFallbackArtista = (nome) => {
    const base = getBasePath();
    if (!base) return '';
    try {
      const dir = path.join(base, 'Artistas', safeName(nome), '.covers');
      const img = fs.readdirSync(dir).find((f) => /\.(jpe?g|png|webp)$/i.test(f));
      return img ? pathToFileURL(path.join(dir, img)).href : '';
    } catch (e) {
      return '';
    }
  };

  const temAvatar = (nome) => {
    const base = getBasePath();
    return !!base && fs.existsSync(path.join(base, 'Artistas', safeName(nome), '.artist.jpg'));
  };

  // Procura o artista pelo nome quando não se sabe o id
  const buscarIdArtista = async (nome) => {
    const json = await deezerGet(`https://api.deezer.com/search/artist?q=${encodeURIComponent(nome)}&limit=10`);
    const alvo = norm(nome);
    const achado = json && json.data && json.data.find((a) => norm(a.name) === alvo);
    return achado ? String(achado.id) : '';
  };

  // Tenta baixar o avatar dos artistas que ainda não têm (1 passada por sessão, em segundo plano)
  const avatarTentados = new Set();
  let reparandoAvatares = false;
  const repararAvatares = async () => {
    if (reparandoAvatares) return;
    reparandoAvatares = true;
    try {
      const base = getBasePath();
      if (!base || !fs.existsSync(path.join(base, 'Artistas'))) return;
      const pastas = fs.readdirSync(path.join(base, 'Artistas'), { withFileTypes: true })
        .filter((d) => d.isDirectory()).map((d) => d.name);
      const ctxAv = ctxArtistas();
      for (const nome of pastas) {
        if (avatarTentados.has(nome) || temAvatar(nome)) continue;
        avatarTentados.add(nome);
        let id = idDoArtista(nome, ctxAv);
        if (!id) id = await buscarIdArtista(nome);
        if (!id) { log.warn(`organizer: avatar de "${nome}": artista não encontrado no Deezer`); continue; }
        await garantirCapaArtista(id, nome);
        await new Promise((r) => setTimeout(r, 150));
      }
    } catch (e) {
      log.warn('organizer: repararAvatares falhou', e);
    } finally {
      reparandoAvatares = false;
    }
  };

  // ==========================================================================
  // BIBLIOTECA
  // ==========================================================================

  const m3u8TemFaixaNoDisco = (abs) => {
    try {
      const linhas = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
      for (const l of linhas) {
        if (l.startsWith('#') || !l.trim()) continue;
        const absFaixa = path.resolve(path.dirname(abs), l);
        if (fs.existsSync(absFaixa)) return true;
      }
    } catch (e) {
      /* ignora */
    }
    return false;
  };

  const m3u8TemFaixaNoDiscoAsync = async (abs) => {
    const { faixas } = await infoM3u8Async(abs);
    for (const f of faixas) {
      try {
        await fs.promises.access(path.resolve(path.dirname(abs), f.rel));
        return true;
      } catch (e) { /* próxima */ }
    }
    return false;
  };

  // Contagem de faixas por pasta de artista, validada pelo mtime da pasta
  const artistaCache = new Map();
  const contarFaixasArtista = async (dir) => {
    try {
      const st = await fs.promises.stat(dir);
      const c = artistaCache.get(dir);
      if (c && c.mt === st.mtimeMs) return c.faixas;
      const faixas = (await fs.promises.readdir(dir)).filter((f) => AUDIO.test(f)).length;
      artistaCache.set(dir, { mt: st.mtimeMs, faixas });
      return faixas;
    } catch (e) {
      artistaCache.delete(dir);
      return 0;
    }
  };

  const capaFallbackArtistaAsync = async (nome) => {
    const base = getBasePath();
    if (!base) return '';
    try {
      const dir = path.join(base, 'Artistas', safeName(nome), '.covers');
      const img = (await fs.promises.readdir(dir)).find((f) => /\.(jpe?g|png|webp)$/i.test(f));
      return img ? pathToFileURL(path.join(dir, img)).href : '';
    } catch (e) {
      return '';
    }
  };

  let bibliotecaVoo = null;

  const bibliotecaImpl = async () => {
    const base = getBasePath();
    if (!base) return { artists: [], albums: [], playlists: [] };
    const d0 = Date.now();
    const ctx = ctxArtistas();

    const artists = [];
    try {
      const dirs = (await fs.promises.readdir(path.join(base, 'Artistas'), { withFileTypes: true }))
        .filter((d) => d.isDirectory());
      for (let i = 0; i < dirs.length; i += 16) {
        const res = await Promise.all(
          dirs.slice(i, i + 16).map(async (it) => {
            const faixas = await contarFaixasArtista(path.join(base, 'Artistas', it.name));
            if (!faixas) return null;
            return {
              name: it.name,
              faixas,
              artistId: idDoArtista(it.name, ctx),
              capa: await capaFallbackArtistaAsync(it.name)
            };
          })
        );
        for (const r of res) if (r) artists.push(r);
        await ceder();
      }
    } catch (e) { }
    artists.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));

    const todosAlbuns = await listarM3u8Async(path.join(base, 'Albuns'), '');
    const albums = [];
    for (let i = 0; i < todosAlbuns.length; i += 16) {
      const lote = todosAlbuns.slice(i, i + 16);
      const ok = await Promise.all(lote.map((a) => m3u8TemFaixaNoDiscoAsync(path.join(base, a.rel))));
      lote.forEach((a, k) => { if (ok[k]) albums.push(a); });
    }
    albums.sort((a, b) => a.title.localeCompare(b.title, "pt-BR"));
    // completo = o m3u8 já tem todas as faixas do álbum (álbum de verdade, não só faixas soltas)
    const totais = new Map(readAlbuns().map((x) => [String(x.id), (x.trackIds || []).length]));
    albums.forEach((a) => {
      const tot = totais.get(String(a.albumId)) || 0;
      a.completo = tot >= 2 && a.faixas >= tot;
    });

    const listaPl = readPlaylists();
    const playlists = (await listarM3u8Async(path.join(base, 'Playlists'), ''))
      .filter((p) => String(p.title).toLowerCase() !== FAVS_TITLE.toLowerCase())
      .map((p) => ({
        title: p.title,
        faixas: p.faixas,
        rel: p.rel,
        playlistId: idDaPlaylist(p.title, listaPl)
      }))
      .sort((a, b) => a.title.localeCompare(b.title, "pt-BR"));

    repararAvatares().catch(() => { });
    diag('biblioteca', d0, `${artists.length} artistas, ${albums.length} álbuns, ${playlists.length} playlists`);
    return { artists, albums, playlists };
  };

  // Chamadas simultâneas (renderer chama em vários pontos) compartilham a mesma execução
  const biblioteca = () => {
    if (!bibliotecaVoo) bibliotecaVoo = bibliotecaImpl().finally(() => { bibliotecaVoo = null; });
    return bibliotecaVoo;
  };

  // ==========================================================================
  // LEITURA POR FAIXA / ARTISTA / CAPA
  // ==========================================================================

  // Registra no índice uma faixa que não veio do kmille2 (ex.: salva do YouTube já casada com o id da Deezer)
  const registrarFaixaExterna = ({ id, rel, albumId, artistId, yt }) =>
    withIndex(() => {
      if (!id || !rel) return false;
      const idx = readIndex();
      idx.tracks[String(id)] = {
        rel,
        albumId: albumId ? String(albumId) : '',
        artistId: artistId ? String(artistId) : '',
        ...(yt ? { yt: String(yt) } : {})
      };
      writeIndex(idx);
      return true;
    });

  // Faixa salva do YouTube: registra no índice (id da Deezer ou id próprio >= 1e15), cria o artista
  // (id próprio se não existir) e garante o avatar. obterAvatar() só é chamada se a pasta ainda não tem avatar.
  const ID_PROPRIO = 1e15;
  const ehIdProprio = (id) => Number(id) >= ID_PROPRIO;

  const registrarFaixaYoutube = async ({ id, rel, albumId, artistId, artistNome, obterAvatar, thumbUrls, yt }) => {
    if (!id || !rel || !artistNome) return { ok: false };
    let aid = artistId ? String(artistId) : idDoArtista(artistNome) || '';
    if (!aid) {
      const h = require('crypto').createHash('sha1').update('artista:' + safeName(artistNome).toLowerCase()).digest('hex');
      aid = String(2e15 + parseInt(h.slice(0, 11), 16));
    }
    await registrarFaixaExterna({ id, rel, albumId, artistId: aid, yt });

    const base = getBasePath();
    // capa da música = thumb do vídeo (chave track:<id>)
    if (base && Array.isArray(thumbUrls) && thumbUrls.length) {
      try {
        const relT = path.join('Artistas', safeName(artistNome), '.thumbs', `${id}.jpg`);
        fs.mkdirSync(path.join(base, 'Artistas', safeName(artistNome), '.thumbs'), { recursive: true });
        for (const u of thumbUrls) {
          if (await baixarImagem(u, path.join(base, relT))) { registrarCapa(`track:${id}`, relT); break; }
        }
      } catch (e) {
        log.warn(`organizer: thumb da faixa ${id} (youtube): ${e.message}`);
      }
    }
    if (base && !temAvatar(artistNome)) {
      try {
        if (!ehIdProprio(aid)) await garantirCapaArtista(aid, artistNome);
        if (!temAvatar(artistNome) && typeof obterAvatar === 'function') {
          const url = await obterAvatar();
          const relAv = path.join('Artistas', safeName(artistNome), '.artist.jpg');
          if (url && (await baixarImagem(url, path.join(base, relAv)))) registrarCapa(`artist:${aid}`, relAv);
        }
      } catch (e) {
        log.warn(`organizer: avatar de "${artistNome}" (youtube): ${e.message}`);
      }
    }
    return { ok: true, artistId: aid };
  };

  // ==========================================================================
  // FAIXAS DEFEITUOSAS: referência existe, mas o arquivo está ausente ou minúsculo/corrompido
  // ==========================================================================

  const TAM_MIN_AUDIO = 8192;
  const idDeLinha = (l) => {
    const m = /__(\d+)\.[^.\\/]+$/.exec(String(l).trim());
    return m ? m[1] : null;
  };
  const estadoArquivo = (abs) => {
    try {
      return fs.statSync(abs).size < TAM_MIN_AUDIO ? 'zerado' : null;
    } catch (e) {
      return 'ausente';
    }
  };

  const faixasDefeituosas = async ({ histOffline = [], histInfo = {} } = {}) => {
    const base = getBasePath();
    if (!base) return { semBase: true, itens: [] };
    try {
      await varrerFaixas();
    } catch (e) { /* segue sem o mapa */ }
    const noDisco = (id) => {
      const r = acharFaixaCache.get(String(id));
      return !!r && estadoArquivo(path.join(base, r)) === null;
    };

    const idx = readIndex();
    const mapa = new Map();
    const marcar = (id, rel, motivo, fonte, yt) => {
      const k = String(id);
      const it = mapa.get(k) || { id: k, rel: '', motivo, yt: '', fontes: [] };
      if (rel && !it.rel) it.rel = rel;
      if (yt && !it.yt) it.yt = yt;
      if (!it.fontes.includes(fonte)) it.fontes.push(fonte);
      mapa.set(k, it);
    };

    let n = 0;
    for (const [id, v] of Object.entries(idx.tracks)) {
      const rel = relDe(v);
      if (rel) {
        const st = estadoArquivo(path.join(base, rel));
        if (st && !noDisco(id)) marcar(id, rel, st, 'índice', v && v.yt);
      }
      if (++n % 300 === 0) await ceder();
    }

    const alvos = [...listarM3u8(path.join(base, 'Albuns'), ''), ...listarM3u8(path.join(base, 'Playlists'), '')];
    const vistos = new Set();
    for (const m of alvos) {
      const full = path.join(base, m.rel);
      for (const f of lerM3u8(full)) {
        const id = idDeLinha(f.rel);
        if (!id) continue;
        const abs = path.resolve(path.dirname(full), f.rel);
        if (vistos.has(abs.toLowerCase())) continue;
        vistos.add(abs.toLowerCase());
        const st = estadoArquivo(abs);
        if (st && !noDisco(id)) marcar(id, path.relative(base, abs), st, '.m3u8', idx.tracks[id] && idx.tracks[id].yt);
      }
      await ceder();
    }

    for (const id of histOffline.map(String)) {
      if (mapa.has(id) || noDisco(id)) continue;
      const v = idx.tracks[id];
      const rel = relDe(v);
      if (rel && estadoArquivo(path.join(base, rel)) === null) continue;
      marcar(id, rel, 'ausente', 'histórico', v && v.yt);
    }

    const itens = [...mapa.values()].map((it) => {
      const partes = (it.rel || '').split(/[\\/]/);
      const h = histInfo[it.id] || {};
      const artista = partes[0] && partes[0].toLowerCase() === 'artistas' && partes.length >= 3 ? partes[1] : h.a || '';
      const nome = it.rel ? nomeDoArquivo(it.rel) : h.t || it.id;
      const origem = it.yt ? 'youtube' : ehIdProprio(it.id) ? 'nenhuma' : 'deezer';
      return { ...it, artista, nome, origem };
    });
    itens.sort((a, b) => (a.artista + a.nome).localeCompare(b.artista + b.nome, 'pt-BR'));
    return { itens };
  };

  // Remove do .m3u8 as linhas dessas faixas, só se o arquivo continuar ausente/minúsculo
  const tirarFaixasPorId = (abs, ids) => {
    let txt = '';
    try {
      txt = fs.readFileSync(abs, 'utf8');
    } catch (e) {
      return 0;
    }
    const out = [];
    let bloco = [];
    let removidas = 0;
    for (const l of txt.split(/\r?\n/)) {
      if (!l.trim()) continue;
      if (l.startsWith('#')) {
        if (l.startsWith('#EXTINF') || bloco.length) bloco.push(l);
        else out.push(l);
        continue;
      }
      const id = idDeLinha(l);
      if (id && ids.has(id) && estadoArquivo(path.resolve(path.dirname(abs), l)) !== null) {
        out.push(...bloco.filter((x) => !x.startsWith('#EXTINF')));
        removidas++;
      } else {
        out.push(...bloco, l);
      }
      bloco = [];
    }
    out.push(...bloco);
    if (removidas) fs.writeFileSync(abs, out.join('\r\n') + '\r\n', 'utf8');
    return removidas;
  };

  // Tira o índice e as linhas dos .m3u8 (álbuns, playlists e favoritas) das faixas que continuam defeituosas
  const removerReferenciasFaixas = async (ids) => {
    const base = getBasePath();
    const set = new Set((ids || []).map(String));
    if (!base || !set.size) return { indice: 0, linhas: 0, arquivos: 0 };
    let indice = 0;
    await withIndex(() => {
      const idx = readIndex();
      for (const id of set) {
        const v = idx.tracks[id];
        if (!v) continue;
        if (estadoArquivo(path.join(base, relDe(v))) === null) continue;
        const achada = acharFaixaCache.get(id);
        if (achada && estadoArquivo(path.join(base, achada)) === null) continue; // existe em outro lugar: não é defeito
        delete idx.tracks[id];
        indice++;
      }
      if (indice) writeIndex(idx);
    });
    let linhas = 0;
    let arquivos = 0;
    const alvos = [...listarM3u8(path.join(base, 'Albuns'), ''), ...listarM3u8(path.join(base, 'Playlists'), '')];
    for (const m of alvos) {
      const r = tirarFaixasPorId(path.join(base, m.rel), set);
      if (r) {
        linhas += r;
        arquivos++;
      }
    }
    log.log(`organizer/faixas: referências removidas: ${indice} do índice, ${linhas} linha(s) em ${arquivos} .m3u8`);
    return { indice, linhas, arquivos };
  };

  // Faixa rebaixada com outra extensão: atualiza o índice e as linhas dos .m3u8
  const religarFaixa = async (id, relNovo, relAntigo) => {
    const base = getBasePath();
    if (!base || !id || !relNovo) return false;
    await withIndex(() => {
      const idx = readIndex();
      const v = idx.tracks[String(id)];
      idx.tracks[String(id)] = { ...(v && typeof v === 'object' ? v : {}), rel: relNovo };
      writeIndex(idx);
    });
    const velho = path.basename(relAntigo || '');
    const novo = path.basename(relNovo);
    if (!velho || velho === novo) return true;
    const alvos = [...listarM3u8(path.join(base, 'Albuns'), ''), ...listarM3u8(path.join(base, 'Playlists'), '')];
    for (const m of alvos) {
      const abs = path.join(base, m.rel);
      let txt = '';
      try {
        txt = fs.readFileSync(abs, 'utf8');
      } catch (e) {
        continue;
      }
      let mudou = false;
      const linhas = txt.split(/\r?\n/).map((l) => {
        if (l.startsWith('#') || !l.trim() || idDeLinha(l) !== String(id) || !l.endsWith(velho)) return l;
        mudou = true;
        return l.slice(0, l.length - velho.length) + novo;
      });
      if (mudou) fs.writeFileSync(abs, linhas.join('\r\n'), 'utf8');
    }
    return true;
  };

  const idsOffline = () => {
    const base = getBasePath();
    if (!base) return [];
    const { tracks } = readIndex();
    return Object.keys(tracks).filter((id) => fs.existsSync(path.join(base, relDe(tracks[id]))));
  };

  const caminhoDe = (id) => {
    const base = getBasePath();
    if (!base || !id) return '';
    const { tracks } = readIndex();
    const rel = relDe(tracks[String(id)]);
    if (!rel) return '';
    const abs = path.join(base, rel);
    return fs.existsSync(abs) ? pathToFileURL(abs).href : '';
  };

  const faixasArtista = (nome) => {
    const base = getBasePath();
    if (!base || !nome) return [];
    const folder = path.join(base, 'Artistas', safeName(nome));
    let itens = [];
    try {
      itens = fs.readdirSync(folder, { withFileTypes: true });
    } catch (e) {
      return [];
    }

    const idx = readIndex();

    const meta = new Map();
    const lerM3u8s = (dir, pasta) => {
      let lista = [];
      try {
        lista = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        return;
      }
      for (const it of lista) {
        const full = path.join(dir, it.name);
        if (it.isDirectory()) {
          lerM3u8s(full, it.name);
          continue;
        }
        if (!/\.m3u8$/i.test(it.name)) continue;
        const albumTitle = it.name.replace(/\.m3u8$/i, '');
        let linhas = [];
        try {
          linhas = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        } catch (e) {
          continue;
        }
        for (let i = 0; i < linhas.length; i++) {
          const l = linhas[i];
          if (l.startsWith('#')) continue;
          const m = /__(\d+)\.[^.]+$/.exec(l);
          if (!m) continue;
          const id = m[1];
          if (meta.has(id)) continue;
          let dur = -1;
          for (let j = i - 1; j >= 0; j--) {
            const mExt = /^#EXTINF:(-?\d+)/.exec(linhas[j]);
            if (mExt) {
              dur = Number(mExt[1]);
              break;
            }
            if (!linhas[j].startsWith('#')) break;
          }
          meta.set(id, { dur, albumTitle, pasta });
        }
      }
    };
    lerM3u8s(path.join(base, 'Albuns'), 'Albuns');
    lerM3u8s(path.join(base, 'Playlists'), 'Playlists');

    let coversFx = {};
    try { coversFx = readCovers(); } catch (e) { coversFx = {}; }
    const out = [];
    for (const it of itens) {
      if (!it.isFile() || !AUDIO.test(it.name)) continue;
      const full = path.join(folder, it.name);
      const m = /__(\d+)\.[^.]+$/.exec(it.name);
      const id = m ? m[1] : '';
      const nomeBase = it.name.replace(/__\d+\.[^.]+$/, '');
      const entry = id ? idx.tracks[id] : null;
      const info = id ? meta.get(id) : null;
      out.push({
        n: out.length + 1,
        nome: nomeBase,
        dur: info && info.dur > 0 ? info.dur : -1,
        rel: path.relative(base, full),
        url: pathToFileURL(full).href,
        id,
        albumId: entry && entry.albumId ? entry.albumId : '',
        artistId: entry && entry.artistId ? entry.artistId : '',
        albumTitle: info && info.albumTitle ? info.albumTitle : '',
        capa: (() => {
          const rc = id ? coversFx[`track:${id}`] : '';
          const abs = rc ? path.join(base, rc) : '';
          return abs && fs.existsSync(abs) ? pathToFileURL(abs).href : '';
        })()
      });
    }
    out.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    out.forEach((f, i) => (f.n = i + 1));
    return out;
  };

  const faixas = (rel, tracksPronto) => {
    const base = getBasePath();
    if (!base || !rel) return [];
    const raiz = path.resolve(base).toLowerCase() + path.sep;
    const full = path.resolve(base, rel);
    if (!full.toLowerCase().startsWith(raiz)) return [];
    if (!/\.m3u8$/i.test(full)) return [];

    let tracks = {};
    if (tracksPronto) {
      tracks = tracksPronto;
    } else {
      try {
        tracks = readIndex().tracks || {};
      } catch (e) {
        tracks = {};
      }
    }

    const albumIdDoArquivo = albumIdDoM3u8(full);

    // índice nome-da-faixa -> id, para linhas do .m3u8 sem __id (lista original do downloader)
    let porNome = null;
    const acharPorNome = (nomeArq) => {
      if (!porNome) {
        porNome = new Map();
        for (const tid of Object.keys(tracks)) {
          const r = relDe(tracks[tid]);
          if (!r) continue;
          const b = path.basename(r).replace(/__\d+\.[^.]+$/, '');
          const k = chaveNome(b);
          if (!porNome.has(k)) porNome.set(k, tid);
        }
      }
      const b = path.basename(String(nomeArq).replace(/\\/g, '/')).replace(/\.[^.]+$/, '');
      return porNome.get(chaveNome(b)) || '';
    };

    return lerM3u8(full).map((f) => {
      let abs = path.resolve(path.dirname(full), f.rel);
      let dentro = abs.toLowerCase().startsWith(raiz) && fs.existsSync(abs);
      const m = path.basename(f.rel).match(/__(\d+)\.[^.]+$/);
      let id = m ? m[1] : '';
      if (!id && !dentro) id = acharPorNome(f.rel);
      const entry = id ? tracks[id] : null;
      // caminho do .m3u8 desatualizado (arquivo foi movido): usa o caminho do índice
      if (!dentro && entry) {
        const relIdx = relDe(entry);
        const alt = relIdx ? path.join(base, relIdx) : '';
        if (alt && fs.existsSync(alt)) {
          abs = alt;
          dentro = true;
        }
      }
      return {
        ...f,
        url: dentro ? pathToFileURL(abs).href : '',
        id,
        albumId:
          (entry && entry.albumId) ||
          (albumIdDoArquivo && id ? albumIdDoArquivo : '') ||
          '',
        artistId: entry && entry.artistId ? entry.artistId : ''
      };
    });
  };

  // Várias listas de uma vez: lê o índice 1x e cede o loop de eventos entre arquivos
  const faixasLote = async (rels) => {
    let tracks = {};
    try {
      tracks = readIndex().tracks || {};
    } catch (e) { }
    const out = {};
    for (const rel of rels || []) {
      try {
        out[rel] = faixas(rel, tracks);
      } catch (e) {
        out[rel] = [];
      }
      await new Promise((r) => setImmediate(r));
    }
    return out;
  };

  // Resumo da biblioteca para a tela "Sistema" (async: cede o loop de eventos a cada lote)
  const resumo = async () => {
    const base = getBasePath();
    if (!base) return { semBase: true };
    const t0 = Date.now();
    const ceder = () => new Promise((r) => setImmediate(r));

    // ---- Disco: arquivos de áudio, tamanho, extensões, artistas ----
    let nAudio = 0;
    let bytes = 0;
    const porExt = {};
    const porArtista = new Map();
    const pilha = [base];
    let lote = 0;
    while (pilha.length) {
      const dir = pilha.pop();
      let itens = [];
      try {
        itens = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        continue;
      }
      for (const it of itens) {
        const full = path.join(dir, it.name);
        if (it.isDirectory()) {
          if (!it.name.startsWith('.')) pilha.push(full);
          continue;
        }
        if (!AUDIO.test(it.name)) continue;
        let tam = 0;
        try { tam = fs.statSync(full).size; } catch (e) { }
        nAudio++;
        bytes += tam;
        const ext = path.extname(it.name).slice(1).toLowerCase();
        porExt[ext] = (porExt[ext] || 0) + 1;
        const partes = path.relative(base, full).split(path.sep);
        if (partes[0].toLowerCase() === 'artistas' && partes.length >= 3) {
          const a = porArtista.get(partes[1]) || { nome: partes[1], faixas: 0, bytes: 0 };
          a.faixas++;
          a.bytes += tam;
          porArtista.set(partes[1], a);
        }
        if (++lote % 150 === 0) await ceder();
      }
    }
    const topArtistas = [...porArtista.values()].sort((a, b) => b.faixas - a.faixas).slice(0, 5);

    // ---- Álbuns e playlists (.m3u8) ----
    const albuns = listarM3u8(path.join(base, 'Albuns'), '');
    const playlists = listarM3u8(path.join(base, 'Playlists'), '').filter(
      (p) => String(p.title).toLowerCase() !== FAVS_TITLE.toLowerCase() && String(p.title).toLowerCase() !== 'mais queridas'
    );
    await ceder();

    let durTotal = 0;
    let comDur = 0;
    let semDur = 0;
    let faltando = 0;
    const vistos = new Set();
    const todosM3u8 = [...albuns, ...playlists];
    for (const m of todosM3u8) {
      const full = path.join(base, m.rel);
      for (const f of lerM3u8(full)) {
        const abs = path.resolve(path.dirname(full), f.rel);
        const k = abs.toLowerCase();
        if (vistos.has(k)) continue;
        vistos.add(k);
        if (f.dur > 0) { durTotal += f.dur; comDur++; } else semDur++;
        if (!fs.existsSync(abs)) faltando++;
      }
      await ceder();
    }

    const albunsComDisco = albuns.filter((a) => m3u8TemFaixaNoDisco(path.join(base, a.rel))).length;
    const albunsOrfaos = albuns.length - albunsComDisco;
    const playlistsVazias = playlists.filter((p) => !p.faixas).length;
    const topPlaylists = [...playlists].sort((a, b) => b.faixas - a.faixas).slice(0, 5).map((p) => ({ nome: p.title, faixas: p.faixas }));
    const faixasEmPlaylists = playlists.reduce((n, p) => n + (p.faixas || 0), 0);

    // ---- Álbuns registrados/pendentes e duplicados por maiúscula ----
    const pend = readAlbuns();
    const grupos = new Map();
    for (const a of pend) {
      const k = String(m3u8DoAlbum(a) || '').toLowerCase();
      grupos.set(k, (grupos.get(k) || 0) + 1);
    }
    const duplicados = [...grupos.values()].filter((n) => n > 1).length;

    // ---- Índice de faixas ----
    const idx = readIndex();
    const detPend = classificarPendentes(pend, idx.tracks);
    const ids = Object.keys(idx.tracks);
    let offline = 0;
    let semAlbumId = 0;
    let semArtistId = 0;
    let n = 0;
    for (const id of ids) {
      const v = idx.tracks[id];
      if (fs.existsSync(path.join(base, relDe(v)))) offline++;
      if (!v || !v.albumId) semAlbumId++;
      if (!v || !v.artistId) semArtistId++;
      if (++n % 300 === 0) await ceder();
    }

    // ---- Capas ----
    const covers = readCovers();
    const chavesCapa = Object.keys(covers);
    let capasFaltando = 0;
    for (const k of chavesCapa) {
      if (!fs.existsSync(path.join(base, covers[k]))) capasFaltando++;
    }
    await ceder();

    let semExtinf = 0;
    try { semExtinf = m3u8SemExtinf().length; } catch (e) { }

    let favoritas = 0;
    try { favoritas = favsList().length; } catch (e) { }

    return {
      base,
      ms: Date.now() - t0,
      disco: { faixas: nAudio, bytes, porExt, mediaBytes: nAudio ? Math.round(bytes / nAudio) : 0 },
      duracao: { segundos: durTotal, faixasComDuracao: comDur, faixasSemDuracao: semDur },
      artistas: { total: porArtista.size, top: topArtistas },
      albuns: { total: albuns.length, comDisco: albunsComDisco, orfaos: albunsOrfaos, pendentes: pend.length, pendentesDet: detPend, duplicados },
      playlists: { total: playlists.length, vazias: playlistsVazias, faixas: faixasEmPlaylists, top: topPlaylists },
      favoritas,
      indice: { total: ids.length, offline, semAlbumId, semArtistId, processadas: (idx.tasks || []).length },
      capas: { total: chavesCapa.length, faltando: capasFaltando },
      saude: { m3u8SemExtinf: semExtinf, faixasFaltandoNosM3u8: faltando },
    };
  };

  // ==========================================================================
  // PLAYLISTS DO USUÁRIO
  // ==========================================================================

  const playlistsPath = () => {
    const base = getBasePath();
    return base ? path.join(base, '.deezer', 'playlists.json') : null;
  };

  const readPlaylists = () => {
    try {
      const a = JSON.parse(fs.readFileSync(playlistsPath(), 'utf8'));
      return Array.isArray(a) ? a : [];
    } catch (e) {
      return [];
    }
  };

  const writePlaylists = (list) => {
    const file = playlistsPath();
    if (!file) return;
    marcarSujo(file, list);
    writeJSON(file, list);
  };

  const registrarPlaylist = ({ id, title, trackIds }) => {
    if (!getBasePath()) return { ok: false, error: 'sem pasta base' };
    if (!id || !title || !Array.isArray(trackIds) || !trackIds.length)
      return { ok: false, error: 'playlist incompleta' };
    return withPlaylists(() => {
      const list = readPlaylists().filter((p) => String(p.id) !== String(id));
      list.push({ id: String(id), title, trackIds: trackIds.map(String), desde: Date.now() });
      writePlaylists(list);
      return { ok: true };
    });
  };

  const playlistMeta = async (id) => {
    const meta = new Map();
    const tracks = await playlistTracks(id);
    if (!tracks) return meta;
    tracks.forEach((t) => meta.set(String(t.id), t));
    return meta;
  };

  const fecharPlaylists = () =>
    withPlaylists(async () => {
      const base = getBasePath();
      if (!base || recuperando || busy) return;
      const list = readPlaylists();
      if (!list.length) return;

      const queue = await apiCall('/queue');
      if (!queue.ok) return;
      const tarefas = queue.data || [];

      if (tarefas.some((t) => t.state !== 'mission accomplished' && t.state !== 'failed')) return;

      const idx = readIndex();
      const feitas = new Set(idx.tasks);

      if (
        tarefas.some(
          (t) => t.state === 'mission accomplished' && parseArgs(t.args) && temArquivo(t) && !feitas.has(String(t.id))
        )
      )
        return;

      const vistas = new Set(readFalhas().tasks);
      if (
        tarefas.some((t) => {
          const a = parseArgs(t.args);
          return t.state === 'mission accomplished' && a && a.kind === 'track' && !temArquivo(t) && !vistas.has(String(t.id));
        })
      )
        return;

      const restantes = [];
      for (const p of list) {
        garantirCapaPlaylist(p.id).catch(() => { });

        const ids = new Set(p.trackIds);
        const enviada = tarefas.some((t) => {
          const a = parseArgs(t.args);
          return a && a.kind === 'track' && ids.has(String(a.id));
        });
        const todasNoIndice = p.trackIds.length > 0 && p.trackIds.every((id) => relDe(idx.tracks[String(id)]));
        if (!enviada && !todasNoIndice) {
          restantes.push(p);
          continue;
        }

        const ok = [];
        for (const id of p.trackIds) {
          const rel = acharFaixa(id, idx);
          if (rel) ok.push({ id, rel });
        }
        if (!ok.length) {
          log.warn(`organizer: playlist "${p.title}": nenhuma faixa baixou; m3u8 não criado`);
          continue;
        }

        const meta = await playlistMeta(p.id);
        const folder = path.join(base, 'Playlists');
        fs.mkdirSync(folder, { recursive: true });
        const lines = ['#EXTM3U'];
        ok.forEach(({ id, rel }) => {
          const caminho = path.relative(folder, path.join(base, rel)).replace(/\\/g, '/');
          lines.push(linhaExtinf(meta.get(id), caminho), caminho);
        });
        fs.writeFileSync(path.join(folder, `${safeName(p.title)}.m3u8`), lines.join('\r\n') + '\r\n', 'utf8');
        log.log(`organizer: m3u8 da playlist "${p.title}" criado (${ok.length}/${p.trackIds.length} faixas)`);

        // Fila ociosa entre uma faixa e outra não significa playlist pronta: mantém registrada
        // (e reescreve o m3u8 nos próximos ciclos) até todas as faixas chegarem ou estourar o prazo
        if (ok.length < p.trackIds.length && Date.now() - (p.desde || 0) < 30 * 60 * 1000) {
          restantes.push(p);
          continue;
        }

        // pasta original do downloader sem áudio: remove o "00 *.m3u8" (aponta p/ arquivos que já foram movidos)
        try {
          const sub = path.join(folder, p.title);
          if (fs.existsSync(sub) && !fs.readdirSync(sub).some((n) => AUDIO.test(n))) {
            for (const n of fs.readdirSync(sub)) {
              if (/^00 .*\.m3u8$/i.test(n)) {
                try {
                  fs.unlinkSync(path.join(sub, n));
                } catch (e) {
                  /* em uso: deixa */
                }
              }
            }
            cleanDirs([sub], base);
          }
        } catch (e) {
          /* ignora */
        }
      }

      if (restantes.length !== list.length) writePlaylists(restantes);
    });

  const libraryCover = (tipo, id) => {
    if (!tipo || !id) return '';
    const base = getBasePath();
    if (!base) return '';
    try {
      const c = readCovers();
      const rel = c[`${tipo}:${id}`];
      if (!rel) return '';
      const abs = path.join(base, rel);
      return fs.existsSync(abs) ? pathToFileURL(abs).href : '';
    } catch (e) {
      return '';
    }
  };

  // ==========================================================================
  // PLAYLISTS DO USUÁRIO (CRUD)
  // ==========================================================================

  const playlistsList = () => {
    const base = getBasePath();
    if (!base) return [];
    const dir = path.join(base, 'Playlists');
    let itens = [];
    try {
      itens = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return [];
    }
    const out = [];
    for (const it of itens) {
      if (!it.isFile() || !/\.m3u8$/i.test(it.name)) continue;
      const title = it.name.replace(/\.m3u8$/i, '');
      if (title.toLowerCase() === FAVS_TITLE.toLowerCase()) continue;
      const full = path.join(dir, it.name);
      let faixas = 0;
      try {
        faixas = lerM3u8(full).length;
      } catch (e) {
        faixas = 0;
      }
      out.push({ title, faixas, rel: path.relative(base, full) });
    }
    out.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
    return out;
  };

  const playlistsComMeta = () => {
    const list = playlistsList();
    const meta = readMeta();
    return list.map((p) => {
      const m = meta[p.title] || {};
      return {
        title: p.title,
        faixas: p.faixas,
        rel: p.rel,
        playlistId: idDaPlaylist(p.title),
        criada: m.criada || null,
        ultima: m.ultima || null
      };
    });
  };

  const criarPlaylistVazia = (nome) => {
    const base = getBasePath();
    if (!base) return { ok: false, error: 'sem pasta base' };
    const title = safeName(String(nome || '').trim());
    if (!title) return { ok: false, error: 'nome vazio' };
    const folder = path.join(base, 'Playlists');
    fs.mkdirSync(folder, { recursive: true });
    const abs = path.join(folder, `${title}.m3u8`);
    if (fs.existsSync(abs)) return { ok: true, title, jaExistia: true };
    try {
      fs.writeFileSync(abs, '#EXTM3U\r\n', 'utf8');
      criarMetaSeFaltar(title);
      return { ok: true, title, criada: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  const playlistAddFaixa = async (title, id) => {
    const base = getBasePath();
    if (!base || !title || !id) return { ok: false, error: 'parâmetros inválidos' };

    const folder = path.join(base, 'Playlists');
    const t = safeName(String(title).trim());
    const abs = path.join(folder, `${t}.m3u8`);
    if (!fs.existsSync(abs)) return { ok: false, error: 'playlist não existe' };

    let rel = '';
    try {
      const { tracks } = readIndex();
      rel = relDe(tracks[String(id)]);
    } catch (e) {
      rel = '';
    }
    if (!rel) rel = acharFaixa(String(id), { tracks: readIndex().tracks }) || '';
    if (!rel) return { ok: false, error: 'faixa ainda não está no disco' };

    const absFaixa = path.join(base, rel);
    if (!fs.existsSync(absFaixa)) return { ok: false, error: 'arquivo da faixa não existe' };

    const linhas = [];
    try {
      linhas.push(...fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== ''));
    } catch (e) {
      linhas.push('#EXTM3U');
    }
    if (!linhas.length || linhas[0] !== '#EXTM3U') linhas.unshift('#EXTM3U');

    const jaTem = linhas.some((l) => {
      if (l.startsWith('#') || !l.trim()) return false;
      const m = /__(\d+)\.[^.]+$/.exec(l);
      return m && m[1] === String(id);
    });
    if (jaTem) return { ok: true, jaExistia: true };

    let nome = nomeDoArquivo(rel);
    let dur = -1;
    const info = await deezerGet(`https://api.deezer.com/track/${id}`).catch(() => null);
    if (info && info.title) {
      const artista = (info.artist && info.artist.name) || '';
      nome = artista ? `${artista} - ${info.title}` : info.title;
      if (info.duration) dur = Math.round(info.duration);
    }

    const caminho = path.relative(folder, absFaixa).replace(/\\/g, '/');
    linhas.push(`#EXTINF:${dur},${nome}`, caminho);

    try {
      fs.writeFileSync(abs, linhas.join('\r\n') + '\r\n', 'utf8');
      criarMetaSeFaltar(t);
      return { ok: true, adicionado: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  const playlistRemoveFaixa = (title, id) => {
    const base = getBasePath();
    if (!base || !title || !id) return { ok: false, error: 'parâmetros inválidos' };

    const folder = path.join(base, 'Playlists');
    const t = safeName(String(title).trim());
    const abs = path.join(folder, `${t}.m3u8`);
    if (!fs.existsSync(abs)) return { ok: true, jaRemovido: true };

    let linhas = [];
    try {
      linhas = fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
    } catch (e) {
      return { ok: false, error: e.message };
    }

    const out = [];
    let meta = null;
    let removeu = false;
    for (const l of linhas) {
      if (l.startsWith('#EXTINF')) {
        meta = l;
        continue;
      }
      if (l.startsWith('#EXTM3U')) {
        out.push(l);
        continue;
      }
      if (l.startsWith('#')) {
        out.push(l);
        continue;
      }
      const m = /__(\d+)\.[^.]+$/.exec(l);
      const lid = m ? m[1] : '';
      if (lid === String(id)) {
        removeu = true;
        meta = null;
        continue;
      }
      if (meta) {
        out.push(meta);
        meta = null;
      }
      out.push(l);
    }

    if (!removeu) return { ok: true, jaRemovido: true };

    const temFaixa = out.some((l) => !l.startsWith('#') && l.trim());
    try {
      if (!temFaixa) {
        fs.unlinkSync(abs);
        apagarMeta(t);
      } else {
        fs.writeFileSync(abs, out.join('\r\n') + '\r\n', 'utf8');
      }
      return { ok: true, removido: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  const playlistDelete = (nome) => {
    const base = getBasePath();
    if (!base || !nome) return { ok: false, error: 'parâmetros inválidos' };
    const folder = path.join(base, 'Playlists');
    const t = safeName(String(nome).trim());
    const abs = path.join(folder, `${t}.m3u8`);
    if (!fs.existsSync(abs)) return { ok: true, jaRemovida: true };
    try {
      fs.unlinkSync(abs);
      apagarMeta(t);
      return { ok: true, apagada: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  const playlistTocar = (nome) => {
    if (!getBasePath()) return { ok: false, error: 'sem pasta base' };
    tocarMeta(nome);
    return { ok: true };
  };

  // ==========================================================================
  // FAVORITOS ("Mais queridas")
  // ==========================================================================

  const favsPath = () => {
    const base = getBasePath();
    return base ? path.join(base, FAVS_REL) : null;
  };

  const favsList = () => {
    const abs = favsPath();
    if (!abs || !fs.existsSync(abs)) return [];
    const ids = [];
    let linhas = [];
    try {
      linhas = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    } catch (e) {
      return [];
    }
    for (const l of linhas) {
      if (l.startsWith('#') || !l.trim()) continue;
      const m = /__(\d+)\.[^.]+$/.exec(l);
      if (m) ids.push(m[1]);
    }
    return ids;
  };

  const favsAdd = async (id) => {
    const base = getBasePath();
    if (!base || !id) return { ok: false, error: 'sem basePath ou id' };
    const abs = favsPath();
    if (!abs) return { ok: false, error: 'sem caminho de favoritos' };

    let rel = '';
    try {
      const { tracks } = readIndex();
      rel = relDe(tracks[String(id)]);
    } catch (e) {
      rel = '';
    }
    if (!rel) rel = acharFaixa(String(id), { tracks: readIndex().tracks }) || '';
    if (!rel) return { ok: false, error: 'faixa ainda não está no disco' };

    const absFaixa = path.join(base, rel);
    if (!fs.existsSync(absFaixa)) return { ok: false, error: 'arquivo da faixa não existe' };

    const ids = favsList();
    if (ids.includes(String(id))) return { ok: true, jaExistia: true };

    let nome = nomeDoArquivo(rel);
    let dur = -1;
    const info = await deezerGet(`https://api.deezer.com/track/${id}`).catch(() => null);
    if (info && info.title) {
      const artista = (info.artist && info.artist.name) || '';
      nome = artista ? `${artista} - ${info.title}` : info.title;
      if (info.duration) dur = Math.round(info.duration);
    }

    const folder = path.join(base, 'Playlists');
    fs.mkdirSync(folder, { recursive: true });

    const linhas = [];
    if (fs.existsSync(abs)) {
      try {
        linhas.push(...fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== ''));
      } catch (e) {
        /* reescreve do zero */
      }
    }
    if (!linhas.length || linhas[0] !== '#EXTM3U') linhas.unshift('#EXTM3U');

    const caminho = path.relative(folder, absFaixa).replace(/\\/g, '/');
    linhas.push(`#EXTINF:${dur},${nome}`, caminho);

    try {
      fs.writeFileSync(abs, linhas.join('\r\n') + '\r\n', 'utf8');
      return { ok: true, adicionado: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  // Grava a nova ordem de "Mais queridas" (a ordem das linhas do .m3u8 é a posição)
  const favsReordenar = (ids) => {
    const abs = favsPath();
    if (!abs || !fs.existsSync(abs)) return { ok: false, error: 'arquivo de favoritos não existe' };
    let linhas = [];
    try {
      linhas = fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
    } catch (e) {
      return { ok: false, error: e.message };
    }
    const cab = [];
    const blocos = [];
    let meta = null;
    for (const l of linhas) {
      if (l.startsWith('#EXTINF')) {
        meta = l;
        continue;
      }
      if (l.startsWith('#')) {
        cab.push(l);
        continue;
      }
      const m = /__(\d+)\.[^.]+$/.exec(l);
      blocos.push({ id: m ? m[1] : '', linhas: meta ? [meta, l] : [l] });
      meta = null;
    }
    const porId = new Map();
    for (const b of blocos) if (b.id && !porId.has(b.id)) porId.set(b.id, b);
    const usados = new Set();
    const out = [];
    for (const id of (ids || []).map(String)) {
      const b = porId.get(id);
      if (b && !usados.has(b)) {
        usados.add(b);
        out.push(b);
      }
    }
    for (const b of blocos) if (!usados.has(b)) out.push(b);
    const topo = cab.filter((l) => l.startsWith('#EXTM3U'));
    if (!topo.length) topo.push('#EXTM3U');
    const resto = cab.filter((l) => !l.startsWith('#EXTM3U'));
    try {
      fs.writeFileSync(abs, [...topo, ...resto, ...out.flatMap((b) => b.linhas)].join('\r\n') + '\r\n', 'utf8');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  const favsRemove = (id) => {
    const base = getBasePath();
    if (!base || !id) return { ok: false, error: 'sem basePath ou id' };
    const abs = favsPath();
    if (!abs || !fs.existsSync(abs)) return { ok: true, jaRemovido: true };

    let linhas = [];
    try {
      linhas = fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
    } catch (e) {
      return { ok: false, error: e.message };
    }

    const out = [];
    let meta = null;
    let removeu = false;
    for (const l of linhas) {
      if (l.startsWith('#EXTINF')) {
        meta = l;
        continue;
      }
      if (l.startsWith('#EXTM3U')) {
        out.push(l);
        continue;
      }
      if (l.startsWith('#')) {
        out.push(l);
        continue;
      }
      const m = /__(\d+)\.[^.]+$/.exec(l);
      const lid = m ? m[1] : '';
      if (lid === String(id)) {
        removeu = true;
        meta = null;
        continue;
      }
      if (meta) {
        out.push(meta);
        meta = null;
      }
      out.push(l);
    }

    if (!removeu) return { ok: true, jaRemovido: true };

    const temFaixa = out.some((l) => !l.startsWith('#') && l.trim());
    try {
      if (!temFaixa) {
        fs.unlinkSync(abs);
      } else {
        fs.writeFileSync(abs, out.join('\r\n') + '\r\n', 'utf8');
      }
      return { ok: true, removido: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  // ==========================================================================
  // ÓRFÃOS: faixas que ficaram em Playlists\<pasta>\ sem tarefa na fila
  // ==========================================================================

  const buscarPlaylistPorNome = async (titulo, chaves) => {
    const json = await deezerGet(`https://api.deezer.com/search/playlist?q=${encodeURIComponent(titulo)}&limit=10`);
    const candidatas = ((json && json.data) || []).filter((p) => norm(p.title) === norm(titulo)).slice(0, 5);

    let melhor = null;
    for (const p of candidatas) {
      const tracks = await playlistTracks(p.id);
      if (!tracks) continue;
      const set = new Set(
        tracks.map((t) => chaveNome(`${t.artist && t.artist.name ? t.artist.name : ''} - ${t.title || ''}`))
      );
      const acertos = chaves.filter((c) => set.has(c)).length;
      if (!melhor || acertos > melhor.acertos) melhor = { id: p.id, tracks, acertos };
    }

    if (!melhor || melhor.acertos < Math.max(1, Math.ceil(chaves.length * 0.5))) return null;
    return melhor;
  };

  const buscarFaixaPorNome = async (nomeArq) => {
    const sep = nomeArq.indexOf(' - ');
    if (sep < 0) return null;
    const artista = nomeArq.slice(0, sep).trim();
    const titulo = nomeArq.slice(sep + 3).trim();
    const chave = chaveNome(nomeArq);
    const acha = (json) =>
      ((json && json.data) || []).find(
        (t) => chaveNome(`${t.artist && t.artist.name ? t.artist.name : ''} - ${t.title || ''}`) === chave
      ) || null;

    // 1) busca exata por campos
    const q = encodeURIComponent(`artist:"${artista}" track:"${titulo}"`);
    const exata = acha(await deezerGet(`https://api.deezer.com/search?q=${q}&limit=10`));
    if (exata) return exata;

    // 2) busca solta (o título no Deezer pode ter sufixo, ex.: "(Ao Vivo)")
    const solta = encodeURIComponent(`${artista} ${titulo}`);
    return acha(await deezerGet(`https://api.deezer.com/search?q=${solta}&limit=25`));
  };

  let orfaosRodando = false;

  // retorna -1 quando adiou (fila ocupada/indisponível), ou o nº de faixas movidas
  const organizarOrfaos = async () => {
    const base = getBasePath();
    if (!base || busy || recuperando || orfaosRodando) return -1;
    orfaosRodando = true;
    busy = true;

    const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
    let movidas = 0;

    try {
      const queue = await apiCall('/queue');
      if (!queue.ok) return -1;
      const tarefas = queue.data || [];

      // download em andamento ou arquivo esperando o organizeOnce: não mexe
      if (tarefas.some((t) => t.state !== 'mission accomplished' && t.state !== 'failed')) return -1;
      const feitas = new Set(readIndex().tasks);
      if (
        tarefas.some(
          (t) => t.state === 'mission accomplished' && parseArgs(t.args) && temArquivo(t) && !feitas.has(String(t.id))
        )
      )
        return -1;

      const raiz = path.join(base, 'Playlists');
      let pastas = [];
      try {
        pastas = fs.readdirSync(raiz, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
      } catch (e) {
        return 0;
      }

      for (const pasta of pastas) {
        try {
          const dir = path.join(raiz, pasta.name);
          const titulo = pasta.name;

          const audios = fs.readdirSync(dir).filter((n) => AUDIO.test(n));
          if (!audios.length) continue;

          // arquivo mexido há menos de 2 min pode estar sendo baixado
          const agora = Date.now();
          const recente = audios.some((n) => {
            try {
              return agora - fs.statSync(path.join(dir, n)).mtimeMs < 120000;
            } catch (e) {
              return true;
            }
          });
          if (recente) continue;

          const chaves = audios.map((n) => chaveNome(path.parse(n).name));

          let pl = null;
          if (norm(titulo)) {
            pl = await buscarPlaylistPorNome(titulo, chaves);
            await pausa(120);
          }

          const porChave = new Map();
          if (pl) {
            for (const t of pl.tracks) {
              const k = chaveNome(`${t.artist && t.artist.name ? t.artist.name : ''} - ${t.title || ''}`);
              if (!porChave.has(k)) porChave.set(k, []);
              porChave.get(k).push(t);
            }
          }

          const resolvidas = [];
          for (const nome of audios) {
            const nomeSemExt = path.parse(nome).name;
            const src = path.join(dir, nome);

            let t = null;
            const lista = porChave.get(chaveNome(nomeSemExt));
            if (lista && lista.length) t = lista.shift();
            if (!t) {
              t = await buscarFaixaPorNome(nomeSemExt);
              await pausa(120);
            }
            if (!t || !t.id) {
              log.warn(`organizer/órfãos: "${nome}" sem id; fica em "${titulo}"`);
              continue;
            }

            const artista = (t.artist && t.artist.name) || 'Desconhecido';
            const rel = moveToArtist(src, artista, t.id);
            if (!rel) continue;

            resolvidas.push({ t, rel });
            movidas++;

            if (t.album && t.album.id) garantirCapaAlbum(t.album.id).catch(() => { });
            if (t.artist && t.artist.id) garantirCapaArtista(t.artist.id, artista).catch(() => { });
            registrarAlbumDaFaixa(t).catch(() => { });
          }

          if (!resolvidas.length) continue;

          await withIndex(() => {
            const idx = readIndex();
            for (const { t, rel } of resolvidas) {
              idx.tracks[String(t.id)] = {
                rel,
                albumId: t.album && t.album.id ? String(t.album.id) : '',
                artistId: t.artist && t.artist.id ? String(t.artist.id) : ''
              };
            }
            writeIndex(idx);
          });

          const m3u8 = path.join(raiz, `${safeName(titulo)}.m3u8`);
          if (!fs.existsSync(m3u8)) {
            const pos = new Map(pl ? pl.tracks.map((t, i) => [String(t.id), i]) : []);
            const vistos = new Set();
            const ordenadas = [...resolvidas]
              .sort((a, b) => (pos.get(String(a.t.id)) ?? 1e9) - (pos.get(String(b.t.id)) ?? 1e9))
              .filter(({ t }) => (vistos.has(String(t.id)) ? false : vistos.add(String(t.id))));

            const linhas = ['#EXTM3U'];
            ordenadas.forEach(({ t, rel }) => {
              const caminho = path.relative(raiz, path.join(base, rel)).replace(/\\/g, '/');
              linhas.push(linhaExtinf(t, caminho), caminho);
            });
            fs.writeFileSync(m3u8, linhas.join('\r\n') + '\r\n', 'utf8');
          }

          if (pl) garantirCapaPlaylist(pl.id, titulo).catch(() => { });

          // pasta sem áudio sobrando: remove o 00 *.m3u8 do kmille2 e a pasta
          const sobrou = fs.readdirSync(dir).some((n) => AUDIO.test(n));
          if (!sobrou && fs.existsSync(m3u8)) {
            for (const n of fs.readdirSync(dir)) {
              if (/^00 .*\.m3u8$/i.test(n)) {
                try {
                  fs.unlinkSync(path.join(dir, n));
                } catch (e) {
                  /* em uso: deixa */
                }
              }
            }
            cleanDirs([dir], base);
          }

          log.log(
            `organizer/órfãos: "${titulo}" ${resolvidas.length}/${audios.length} faixas${pl ? ' (playlist ' + pl.id + ')' : ' (busca por faixa)'}`
          );
        } catch (e) {
          log.warn(`organizer/órfãos: erro em "${pasta.name}": ${e.message}`);
        }
      }

      if (movidas) log.log(`organizer/órfãos: ${movidas} faixa(s) movida(s) para Artistas`);
      return movidas;
    } finally {
      busy = false;
      orfaosRodando = false;
    }
  };

  // ==========================================================================
  // INICIALIZAÇÃO
  // ==========================================================================

  let iniciado = false;

  const start = () => {
    if (iniciado) return;
    iniciado = true;

    acharFaixaCache.clear();

    (async () => {
      try {
        await reconstruirIndice();
        await reconstruirAlbuns();
      } catch (e) {
        log.warn('organizer: erro na reconstrução: ' + e.message);
      }

      try {
        await backfillAlbumIds();
      } catch (e) {
        log.warn('organizer: erro no backfill de ids: ' + e.message);
      }
      try {
        await backfillAlbunsDoIndice();
      } catch (e) {
        log.warn('organizer: erro no backfill de álbuns do índice: ' + e.message);
      }
      try {
        await backfillAlbunsViaAPI();
      } catch (e) {
        log.warn('organizer: erro no backfill de álbuns: ' + e.message);
      }

      const tentarOrfaos = async (n) => {
        const r = await organizarOrfaos();
        if (r === -1 && n < 5) setTimeout(() => tentarOrfaos(n + 1).catch(() => { }), 30000).unref();
      };

      organizeOnce()
        .catch((e) => log.warn('organizer: erro no organizeOnce inicial: ' + e.message))
        .then(() => tentarOrfaos(1))
        .catch((e) => log.warn('organizer/órfãos: erro: ' + e.message));
      repararM3u8().catch((e) => log.warn('organizer/m3u8: erro no reparo: ' + e.message));

      setInterval(
        () => medir('organizeOnce', organizeOnce)().catch((e) => log.warn('organizer: erro: ' + (e && e.stack ? e.stack : e))),
        ORG_INTERVAL
      ).unref();

      setInterval(
        () => medir('vigiarDownloads', vigiarDownloads)().catch((e) => log.warn('organizer/vigia: erro: ' + (e && e.stack ? e.stack : e))),
        ORG_INTERVAL
      ).unref();

      setInterval(
        () => medir('recuperarFalhas', recuperarFalhas)().catch((e) => log.warn('organizer/recuperar: erro: ' + (e && e.stack ? e.stack : e))),
        ORG_INTERVAL
      ).unref();

      setInterval(
        () => medir('fecharAlbuns', fecharAlbuns)().catch((e) => log.warn('organizer/m3u8: erro: ' + e.message)),
        ORG_INTERVAL
      ).unref();

      setInterval(
        () => medir('fecharPlaylists', fecharPlaylists)().catch((e) => log.warn('organizer/playlist: erro: ' + e.message)),
        ORG_INTERVAL
      ).unref();
    })();
  };

  // ==========================================================================
  // CORREÇÕES DA TELA SISTEMA ("Pendências e saúde" → botão Corrigir)
  // ==========================================================================

  let corrigindo = false;

  const contarRegistroAlbuns = () => {
    const pend = readAlbuns();
    const grupos = new Map();
    for (const a of pend) {
      const k = String(m3u8DoAlbum(a) || '').toLowerCase();
      grupos.set(k, (grupos.get(k) || 0) + 1);
    }
    return { pendentes: pend.length, duplicados: [...grupos.values()].filter((n) => n > 1).length };
  };

  // Detalha os álbuns pendentes (só índice/cache em memória, sem tocar no disco):
  //  parciais = têm só parte das faixas; aguardando = nenhuma faixa ainda; completos = todas as faixas, mas não fechou (API/m3u8)
  const classificarPendentes = (lista, tracks) => {
    const r = { parciais: 0, aguardando: 0, completos: 0 };
    for (const a of lista || readAlbuns()) {
      const ids = Array.isArray(a.trackIds) ? a.trackIds : [];
      let pres = 0;
      for (const id of ids) if (relDe((tracks || readIndex().tracks)[id]) || acharFaixaCache.get(String(id))) pres++;
      if (!pres) r.aguardando++;
      else if (pres < ids.length) r.parciais++;
      else r.completos++;
    }
    return r;
  };

  // Espera o organizer terminar a recuperação de falhas (em vez de dar erro ao usuário)
  const aguardarRecuperacao = async (limiteMs = 120000) => {
    if (!recuperando) return true;
    log.log('organizer/corrigir: aguardando o organizer terminar a recuperação de falhas...');
    const ini = Date.now();
    while (recuperando && Date.now() - ini < limiteMs) await new Promise((r) => setTimeout(r, 500));
    return !recuperando;
  };

  // "Fechar como parcial": álbuns incompletos que já têm .m3u8 saem da lista de pendentes
  const fecharComoParcial = () =>
    withAlbuns(async () => {
      const base = getBasePath();
      if (!base) return { fechados: 0, semM3u8: 0 };
      const list = readAlbuns();
      const { tracks } = readIndex();
      const restantes = [];
      let fechados = 0;
      let semM3u8 = 0;
      for (const a of list) {
        const ids = Array.isArray(a.trackIds) ? a.trackIds : [];
        let pres = 0;
        for (const id of ids) if (relDe(tracks[id]) || acharFaixaCache.get(String(id))) pres++;
        if (pres > 0 && pres < ids.length) {
          const rel = m3u8DoAlbum(a);
          if (rel && fs.existsSync(path.join(base, rel))) {
            fechados++;
            log.log(`organizer/corrigir: álbum "${a.title}" fechado como parcial (${pres}/${ids.length})`);
            continue;
          }
          semM3u8++;
        }
        restantes.push(a);
      }
      if (fechados) writeAlbuns(restantes);
      return { fechados, semM3u8 };
    });

  const contarSemIds = () => {
    let semAlbum = 0;
    let semArtista = 0;
    for (const v of Object.values(readIndex().tracks || {})) {
      if (!v || !v.albumId) semAlbum++;
      if (!v || !v.artistId) semArtista++;
    }
    return { semAlbum, semArtista };
  };

  const capasQueFaltam = () => {
    const base = getBasePath();
    const covers = readCovers();
    return Object.keys(covers).filter((k) => !fs.existsSync(path.join(base, covers[k])));
  };

  const ehFavoritas = (titulo) => {
    const t = String(titulo).toLowerCase();
    return t === FAVS_TITLE.toLowerCase() || t === 'mais queridas';
  };

  // Remove do .m3u8 as faixas que não existem mais no disco (e o #EXTINF delas)
  const tirarFaixasFaltando = (abs) => {
    let txt = '';
    try {
      txt = fs.readFileSync(abs, 'utf8');
    } catch (e) {
      return { removidas: 0, restantes: 0 };
    }
    const out = [];
    let bloco = [];
    let removidas = 0;
    let restantes = 0;
    for (const l of txt.split(/\r?\n/)) {
      if (!l.trim()) continue;
      if (l.startsWith('#')) {
        if (l.startsWith('#EXTINF') || bloco.length) bloco.push(l);
        else out.push(l);
        continue;
      }
      if (fs.existsSync(path.resolve(path.dirname(abs), l))) {
        out.push(...bloco, l);
        restantes++;
      } else {
        out.push(...bloco.filter((x) => !x.startsWith('#EXTINF')));
        removidas++;
      }
      bloco = [];
    }
    out.push(...bloco);
    if (removidas) fs.writeFileSync(abs, out.join('\r\n') + '\r\n', 'utf8');
    return { removidas, restantes };
  };

  const corrigir = async (tipo) => {
    const base = getBasePath();
    if (!base) return { ok: false, error: 'Escolha a pasta base primeiro.' };
    if (corrigindo) return { ok: false, error: 'Já existe uma correção em andamento.' };
    corrigindo = true;
    const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      switch (tipo) {
        case 'albuns-pendentes':
        case 'albuns-duplicados': {
          if (!(await aguardarRecuperacao())) return { ok: false, error: 'O organizer ainda está processando downloads. Tente de novo em instantes.' };
          const antes = contarRegistroAlbuns();
          await fecharAlbuns();
          const depois = contarRegistroAlbuns();
          log.log(`organizer/corrigir: álbuns pendentes ${antes.pendentes}→${depois.pendentes}, duplicados ${antes.duplicados}→${depois.duplicados}`);
          if (tipo === 'albuns-duplicados') {
            return {
              ok: true,
              msg: depois.duplicados
                ? `${antes.duplicados - depois.duplicados} grupo(s) unificado(s); ${depois.duplicados} ainda duplicado(s).`
                : 'Álbuns duplicados unificados.',
            };
          }
          const det = classificarPendentes();
          return {
            ok: true,
            msg: depois.pendentes
              ? `${antes.pendentes - depois.pendentes} álbum(ns) fechado(s); ${depois.pendentes} ainda pendente(s): ${det.parciais} incompleto(s) (faltam faixas no disco), ${det.aguardando} aguardando faixas (registrados há menos de 24 h) e ${det.completos} com todas as faixas, mas sem resposta da API do Deezer.`
              : 'Todos os álbuns pendentes foram fechados.',
          };
        }

        case 'albuns-parcial': {
          if (!(await aguardarRecuperacao())) return { ok: false, error: 'O organizer ainda está processando downloads. Tente de novo em instantes.' };
          await fecharAlbuns();
          const { fechados, semM3u8 } = await fecharComoParcial();
          log.log(`organizer/corrigir: ${fechados} álbum(ns) fechado(s) como parcial, ${semM3u8} sem .m3u8`);
          return {
            ok: true,
            msg: fechados
              ? `${fechados} álbum(ns) incompleto(s) fechado(s) como parcial.${semM3u8 ? ` ${semM3u8} continuam pendentes (sem .m3u8 gerado).` : ''}`
              : 'Nenhum álbum incompleto com .m3u8 para fechar.',
          };
        }

        case 'albuns-orfaos': {
          // 1º tenta refazer os .m3u8 que têm faixa no disco; o que sobrar sem faixa é apagado
          if (!(await aguardarRecuperacao())) return { ok: false, error: 'O organizer ainda está processando downloads. Tente de novo em instantes.' };
          await fecharAlbuns();
          let apagados = 0;
          for (const a of listarM3u8(path.join(base, 'Albuns'), '')) {
            const abs = path.join(base, a.rel);
            if (m3u8TemFaixaNoDisco(abs)) continue;
            try {
              fs.unlinkSync(abs);
              apagados++;
            } catch (e) {
              log.warn(`organizer/corrigir: não consegui apagar ${a.rel}: ${e.message}`);
            }
          }
          log.log(`organizer/corrigir: ${apagados} álbum(ns) sem faixa no disco apagado(s)`);
          return { ok: true, msg: apagados ? `${apagados} álbum(ns) sem faixa no disco removido(s).` : 'Nenhum álbum sem faixa no disco.' };
        }

        case 'playlists-vazias': {
          let apagadas = 0;
          for (const p of listarM3u8(path.join(base, 'Playlists'), '')) {
            if (ehFavoritas(p.title) || p.faixas) continue;
            try {
              fs.unlinkSync(path.join(base, p.rel));
              apagarMeta(p.title);
              apagadas++;
            } catch (e) {
              log.warn(`organizer/corrigir: não consegui apagar ${p.rel}: ${e.message}`);
            }
          }
          log.log(`organizer/corrigir: ${apagadas} playlist(s) vazia(s) apagada(s)`);
          return { ok: true, msg: apagadas ? `${apagadas} playlist(s) vazia(s) removida(s).` : 'Nenhuma playlist vazia.' };
        }

        case 'faixas-faltando': {
          const alvos = [
            ...listarM3u8(path.join(base, 'Albuns'), ''),
            ...listarM3u8(path.join(base, 'Playlists'), '').filter((p) => !ehFavoritas(p.title)),
          ];
          let removidas = 0;
          let arquivos = 0;
          let ficouVazio = 0;
          for (const m of alvos) {
            const r = tirarFaixasFaltando(path.join(base, m.rel));
            if (!r.removidas) continue;
            removidas += r.removidas;
            arquivos++;
            if (!r.restantes) ficouVazio++;
          }
          log.log(`organizer/corrigir: ${removidas} linha(s) removida(s) de ${arquivos} .m3u8`);
          if (!removidas) return { ok: true, msg: 'Nenhuma faixa faltando nos .m3u8.' };
          return {
            ok: true,
            msg: `${removidas} faixa(s) removida(s) de ${arquivos} .m3u8.` + (ficouVazio ? ` ${ficouVazio} ficou(aram) sem nenhuma faixa (use Corrigir nos álbuns sem faixa / playlists vazias).` : ''),
          };
        }

        case 'm3u8-sem-extinf': {
          const antes = m3u8SemExtinf().length;
          await repararM3u8();
          const depois = m3u8SemExtinf().length;
          return {
            ok: true,
            msg: depois
              ? `${antes - depois} .m3u8 reparado(s); ${depois} não deu (sem conexão com o Deezer ou faixa sem ID no nome).`
              : `${antes} .m3u8 reparado(s).`,
          };
        }

        case 'capas': {
          const faltam = capasQueFaltam();
          const tratados = new Set();
          for (const k of faltam) {
            let m;
            if ((m = /^(?:album|album@art):(\d+)$/.exec(k))) {
              const id = m[1];
              if (tratados.has('al' + id)) continue;
              tratados.add('al' + id);
              const c = readCovers();
              const alb = c[`album:${id}`];
              const art = c[`album@art:${id}`];
              const okAlb = !!alb && fs.existsSync(path.join(base, alb));
              const okArt = !!art && fs.existsSync(path.join(base, art));
              if (okAlb && art && !okArt) {
                fs.mkdirSync(path.dirname(path.join(base, art)), { recursive: true });
                fs.copyFileSync(path.join(base, alb), path.join(base, art));
              } else if (okArt && alb && !okAlb) {
                fs.mkdirSync(path.dirname(path.join(base, alb)), { recursive: true });
                fs.copyFileSync(path.join(base, art), path.join(base, alb));
              } else if (!okAlb) {
                await garantirCapaAlbum(id);
                await pausa(120);
              }
            } else if ((m = /^artist:(\d+)$/.exec(k))) {
              const partes = String(readCovers()[k] || '').replace(/\\/g, '/').split('/');
              if (partes[0] === 'Artistas' && partes[1]) {
                await garantirCapaArtista(m[1], partes[1]);
                await pausa(120);
              }
            } else if ((m = /^playlist:(\d+)$/.exec(k))) {
              await garantirCapaPlaylist(m[1], '');
              await pausa(120);
            }
          }
          const depois = capasQueFaltam().length;
          log.log(`organizer/corrigir: capas faltando ${faltam.length}→${depois}`);
          return {
            ok: true,
            msg: depois
              ? `${faltam.length - depois} capa(s) recuperada(s); ${depois} ainda faltando (sem capa no Deezer ou sem conexão).`
              : `${faltam.length} capa(s) recuperada(s).`,
          };
        }

        case 'ids': {
          const antes = contarSemIds();
          await backfillAlbumIds();

          // Consulta o Deezer fora da fila do índice (não trava os downloads) e grava num instante só
          const snap = readIndex().tracks || {};
          const achados = new Map();
          for (const [id, v] of Object.entries(snap)) {
            if (!v || (v.albumId && v.artistId)) continue;
            const info = await deezerGet(`https://api.deezer.com/track/${id}`);
            if (info && info.id) {
              achados.set(id, {
                albumId: info.album && info.album.id ? String(info.album.id) : '',
                artistId: info.artist && info.artist.id ? String(info.artist.id) : '',
              });
            }
            await pausa(60);
          }
          if (achados.size) {
            await withIndex(() => {
              const idx = readIndex();
              let mudou = 0;
              for (const [id, f] of achados) {
                const v = idx.tracks[id];
                if (!v) continue;
                const o = typeof v === 'object' ? v : { rel: v };
                const albumId = o.albumId || f.albumId;
                const artistId = o.artistId || f.artistId;
                if (albumId === (o.albumId || '') && artistId === (o.artistId || '')) continue;
                idx.tracks[id] = { ...o, albumId, artistId };
                mudou++;
              }
              if (mudou) writeIndex(idx);
            });
          }
          const depois = contarSemIds();
          log.log(`organizer/corrigir: sem albumId ${antes.semAlbum}→${depois.semAlbum}, sem artistId ${antes.semArtista}→${depois.semArtista}`);
          return {
            ok: true,
            msg: `Sem ID de álbum: ${antes.semAlbum} → ${depois.semAlbum}. Sem ID de artista: ${antes.semArtista} → ${depois.semArtista}.`,
          };
        }

        default:
          return { ok: false, error: 'Correção desconhecida: ' + tipo };
      }
    } catch (e) {
      log.warn(`organizer/corrigir (${tipo}): ${e && e.stack ? e.stack : e}`);
      return { ok: false, error: e && e.message ? e.message : String(e) };
    } finally {
      corrigindo = false;
    }
  };

  return {
    start,
    corrigir,
    runOnce: organizeOnce,
    organizarOrfaos,
    flush,
    registrarAlbum,
    fecharAlbuns,
    faixasLote,
    resumo,
    registrarPlaylist,
    fecharPlaylists,
    repararM3u8,
    reconstruirIndice,
    reconstruirAlbuns,
    backfillAlbumIds,
    backfillAlbunsDoIndice,
    backfillAlbunsViaAPI,
    biblioteca,
    albunsDoArtista,
    playlistsDoArtista,
    faixas,
    faixasArtista,
    idsOffline,
    registrarFaixaExterna,
    registrarFaixaYoutube,
    faixasDefeituosas,
    removerReferenciasFaixas,
    religarFaixa,
    tasksProcessadas: () => readIndex().tasks.map(String),
    caminhoDe,
    playlistsList,
    playlistsComMeta,
    criarPlaylistVazia,
    playlistAddFaixa,
    playlistRemoveFaixa,
    playlistDelete,
    playlistTocar,
    favsList,
    favsAdd,
    favsRemove,
    favsReordenar,
    libraryCover
  };
};