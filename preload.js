// ===== Ponte segura entre o renderer (index.js) e o main process =====
// contextIsolation: true + nodeIntegration: false (ver main.js).
// Cada função aqui vira `window.api.<nome>` no renderer.
// Nada de lógica aqui: só repassa o IPC e devolve a Promise do handler.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // ===== Log =====
  log: (nivel, msg, dado) => ipcRenderer.send('log:renderer', nivel, msg, dado),
  logAbrir: () => ipcRenderer.invoke('log:abrir'),
  logsCarregar: () => ipcRenderer.invoke('logs:carregar'),
  logsLimpar: () => ipcRenderer.invoke('logs:limpar'),
  onLog: (cb) => ipcRenderer.on('log:linha', (e, l) => cb(l)),
  favoritesDatas: () => ipcRenderer.invoke('favorites:datas'),
  // ===== Histórico de reprodução (aba Início) =====
  histAdd: (e) => ipcRenderer.invoke('hist:add', e),
  histSegs: (o) => ipcRenderer.invoke('hist:segs', o),
  histGet: () => ipcRenderer.invoke('hist:get'),
  histLimpar: () => ipcRenderer.invoke('hist:limpar'),

  // ===== Janela (titlebar customizada) =====
  win: (action) => ipcRenderer.send('win:control', action),

  debugPaths: () => ipcRenderer.invoke('debug:paths'),
  debugGwTrack: (id) => ipcRenderer.invoke('debug:gwTrack', { id }),
  coverValida: (url) => ipcRenderer.invoke('cover:valida', { url }),
  profilePlaylists: (opts) => ipcRenderer.invoke('profile:playlists', opts),
  profileFavorites: (opts) => ipcRenderer.invoke('profile:favorites', opts),
  profileFavoriteIds: (opts) => ipcRenderer.invoke('profile:favoriteIds', opts),
  profileFavoriteBusca: (opts) => ipcRenderer.invoke('profile:favoriteBusca', opts),
  profileFavoritePendentes: (opts) => ipcRenderer.invoke('profile:favoritePendentes', opts),
  profileAlbums: (opts) => ipcRenderer.invoke('profile:albums', opts),
	// ===== Explorar =====
	exploreChart: () => ipcRenderer.invoke('explore:chart'),
	exploreChartGenre: (opts) => ipcRenderer.invoke('explore:chartGenre', opts || {}),
	exploreGenres: () => ipcRenderer.invoke('explore:genres'),
	exploreEditorial: () => ipcRenderer.invoke('explore:editorial'),
	exploreEditorialSections: () => ipcRenderer.invoke('explore:editorialSections'),
	exploreSelection: (opts) => ipcRenderer.invoke('explore:selection', opts || {}),
	exploreReleases: (opts) => ipcRenderer.invoke('explore:releases', opts || {}),
	exploreChartTracks: (opts) => ipcRenderer.invoke('explore:chartTracks', opts || {}),
	exploreChartAlbums: (opts) => ipcRenderer.invoke('explore:chartAlbums', opts || {}),
  // ===== Janela: modo mini =====
  winCompactar: () => ipcRenderer.invoke('win:compactar'),
  winDescompactar: () => ipcRenderer.invoke('win:descompactar'),
  winEstadoMini: () => ipcRenderer.invoke('win:estadoMini'),
  winMiniLista: (aberto) => ipcRenderer.invoke('win:miniLista', !!aberto),
  onModoMini: (cb) => ipcRenderer.on('win:modoMini', (e, v) => cb(v)),
  // ===== Miniatura da barra de tarefas (botões de mídia) =====
  onPlayerCmd: (cb) => ipcRenderer.on('player:cmd', (e, c) => cb(c)),
  playerEstado: (tocando) => ipcRenderer.send('player:estado', !!tocando),
  playerCapa: (url) => ipcRenderer.send('player:capa', String(url || '')),

  // ===== Servidor local (deezer-downloader) =====
  search: (type, query) => ipcRenderer.invoke('api:search', { type, query }),
  searchYoutube: (query) => ipcRenderer.invoke('api:searchYoutube', { query }),
  youtubeStream: (id) => ipcRenderer.invoke('api:youtubeStream', { id }),
  youtubeSalvar: (id, artist, title, artistId, canalId) => ipcRenderer.invoke('api:youtubeSalvar', { id, artist, title, artistId, canalId }),
  searchArtists: (query) => ipcRenderer.invoke('api:searchArtists', { query }),
  download: (type, musicId, createZip = false) =>
    ipcRenderer.invoke('api:download', { type, musicId, createZip }),
  playlist: (url, createZip = false) =>
    ipcRenderer.invoke('api:playlist', { url, createZip }),
  queue: () => ipcRenderer.invoke('api:queue'),
  filaEstado: () => ipcRenderer.invoke('fila:estado'),
  filaRetomar: () => ipcRenderer.invoke('fila:retomar'),
  filaCancelar: () => ipcRenderer.invoke('fila:cancelar'),

  // ===== API pública do Deezer =====
  searchPlaylists: (query) => ipcRenderer.invoke('api:searchPlaylists', { query }),
  searchAlbums: (query) => ipcRenderer.invoke('api:searchAlbums', { query }),
  albumTracks: (id) => ipcRenderer.invoke('api:albumTracks', { id }),
  albumInfo: (id) => ipcRenderer.invoke('api:albumInfo', { id }),
  playlistTracks: (id) => ipcRenderer.invoke('api:playlistTracks', { id }),
  artistPage: (id) => ipcRenderer.invoke('api:artistPage', { id }),
  artistByName: (name) => ipcRenderer.invoke('api:artistByName', { name }),
  trackInfo: (id) => ipcRenderer.invoke('api:trackInfo', { id }),

  // ===== Biblioteca =====
  biblioteca: () => ipcRenderer.invoke('library:get'),
  albumsInteresse: () => ipcRenderer.invoke('albums:interesse'),
  faixas: (rel) => ipcRenderer.invoke('library:tracks', rel),
  faixasLote: (rels) => ipcRenderer.invoke('library:tracksBatch', rels),
  systemResumo: () => ipcRenderer.invoke('system:resumo'),
  systemCorrigir: (tipo) => ipcRenderer.invoke('system:corrigir', tipo),
  faixasDiagnostico: () => ipcRenderer.invoke('faixas:diagnostico'),
  faixasReparar: (remover) => ipcRenderer.invoke('faixas:reparar', { remover }),
  libraryIds: () => ipcRenderer.invoke('library:ids'),
  libraryTasks: () => ipcRenderer.invoke('library:tasks'),
  libraryPath: (id) => ipcRenderer.invoke('library:path', id),
  libraryFsPath: (opts) => ipcRenderer.invoke('library:fsPath', opts),
  libraryArtist: (nome) => ipcRenderer.invoke('library:artist', nome),
  libraryCover: (tipo, id) => ipcRenderer.invoke('library:cover', { tipo, id }),

  libraryArtistAlbums: (nome) => ipcRenderer.invoke('library:artistAlbums', nome),
  libraryArtistPlaylists: (nome) => ipcRenderer.invoke('library:artistPlaylists', nome),

  // ===== Favoritos =====
  favoritesList: () => ipcRenderer.invoke('favorites:list'),
  favoritesAdd: (id) => ipcRenderer.invoke('favorites:add', id),
  favoritesRemove: (id) => ipcRenderer.invoke('favorites:remove', id),
  favoritesReorder: (ids) => ipcRenderer.invoke('favorites:reorder', ids),

  // ===== Playlists do usuário =====
  playlistsList: () => ipcRenderer.invoke('playlists:list'),
  playlistsMeta: () => ipcRenderer.invoke('playlists:meta'),
  playlistsCreate: (title) => ipcRenderer.invoke('playlists:create', title),
  playlistsAddFaixa: (title, id) => ipcRenderer.invoke('playlists:addFaixa', { title, id }),
  playlistsRemoveFaixa: (title, id) => ipcRenderer.invoke('playlists:removeFaixa', { title, id }),
  playlistsDelete: (title) => ipcRenderer.invoke('playlists:delete', title),
  playlistsTocar: (title) => ipcRenderer.invoke('playlists:tocar', title),

  // ===== Registro de álbum/playlist =====
  registrarAlbum: (album) => ipcRenderer.invoke('album:registrar', album),
  registrarPlaylist: (pl) => ipcRenderer.invoke('playlist:registrar', pl),

  // ===== Configuração e servidor =====
  configGet: () => ipcRenderer.invoke('config:get'),
  pickBase: () => ipcRenderer.invoke('config:pickBase'),
  configWizardVisto: () => ipcRenderer.invoke('config:wizardVisto'),
  serverStatus: () => ipcRenderer.invoke('server:status'),
  serverStart: () => ipcRenderer.invoke('server:start'),
  deezerLogin: () => ipcRenderer.invoke('deezer:login'),
  deezerSessao: (opts) => ipcRenderer.invoke('deezer:sessao', opts || {}),
  deezerRequireSession: (opts) => ipcRenderer.invoke('deezer:requireSession', opts || {}),
  deezerLogout: () => ipcRenderer.invoke('deezer:logout'),

  // ===== Contas: Spotify / YouTube =====
  spotifyState: () => ipcRenderer.invoke('spotify:state'),
  spotifySaveConfig: (o) => ipcRenderer.invoke('spotify:saveConfig', o),
  spotifyLogin: () => ipcRenderer.invoke('spotify:login'),
  spotifySessao: (opts) => ipcRenderer.invoke('spotify:sessao', opts || {}),
  spotifyLogout: () => ipcRenderer.invoke('spotify:logout'),
  spotifyFontes: () => ipcRenderer.invoke('spotify:fontes'),
  spotifyFaixas: (o) => ipcRenderer.invoke('spotify:faixas', o || {}),
  spotifyCasar: (faixas) => ipcRenderer.invoke('spotify:casar', { faixas: faixas || [] }),
  youtubeState: () => ipcRenderer.invoke('youtube:state'),
  youtubeLogin: () => ipcRenderer.invoke('youtube:login'),
  youtubeImportar: () => ipcRenderer.invoke('youtube:importar'),
  youtubeSessao: (opts) => ipcRenderer.invoke('youtube:sessao', opts || {}),
  youtubeLogout: () => ipcRenderer.invoke('youtube:logout'),

  // ===== Sistema =====
  openExternal: (url) => ipcRenderer.invoke('shell:open', url),
});