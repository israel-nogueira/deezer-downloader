/* ==========================================================================
	ÍNDICE
	01. Ponte com o Electron (backend)
	02. Helpers (texto, offline, capas, favoritos)
	03. Layout: Split.js (sidebar redimensionável)
	04. Navegação entre views
	05. Templates HTML (tag, card, linha de faixa)
	06. Biblioteca (menu lateral: artistas, álbuns, playlists)
	06b. Tabela de playlists (nome, músicas, criada, última)
	06c. Faixas locais (view #v-local)
	07. Player (fila de execução)
	08. Busca (com AbortController)
	09. Ordenação das tabelas
	10. Downloads (fila do servidor)
	11. Página do álbum
	12. Página do artista (abas: Músicas | Álbuns | Playlists)
	13. Favoritos ("Mais queridas" = .m3u8)
	14. Adicionar à playlist (modal unificado)
	14b. Nova playlist (botão + modal)
	15. Configurações
	16. Banner de "sem conexão" (NÃO-BLOQUEANTE)
	17. Janela (titlebar)
	18. Mini player (modo compactado)
	19. Inicialização
	========================================================================== */

(() => {
	/* ==========================================================================
		01. PONTE COM O ELECTRON
		========================================================================== */
	const offline = async () => ({ ok: false, error: "fora do Electron" });
	const backend = window.api || {
		win() { },
		search: offline,
		download: offline,
		playlist: offline,
		queue: offline,
	};

	// Erros não tratados do renderer vão para o arquivo de log
	window.addEventListener("error", (e) => {
		try { backend.log && backend.log("error", `${e.message} @ ${(e.filename || "").split("/").pop()}:${e.lineno}`, e.error && e.error.stack); } catch (x) { }
	});
	window.addEventListener("unhandledrejection", (e) => {
		try { backend.log && backend.log("error", "promessa rejeitada: " + ((e.reason && e.reason.message) || e.reason), e.reason && e.reason.stack); } catch (x) { }
	});

	/* ==========================================================================
		02. HELPERS
		========================================================================== */

	const esc = (s) =>
		String(s ?? "").replace(
			/[&<>"']/g,
			(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
		);

	const dec = (s) =>
		String(s ?? "")
			.replace(/&#39;/g, "'")
			.replace(/&#34;/g, '"')
			.replace(/&quot;/g, '"')
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&");

	// Traduz erros crípticos do servidor Python para algo que o usuário entenda
	const erroAmigavel = (exc, desc) => {
		const e = dec(exc).replace(/^ERROR:\s*/, "");
		if (/list index out of range/i.test(e) && /playlist|album/i.test(dec(desc)))
			return "Nenhuma faixa disponível para baixar (indisponíveis no seu país ou lista vazia)";
		if (/Read timed out|ConnectTimeout|Max retries exceeded/i.test(e))
			return "Sem resposta do Deezer (timeout). Tente de novo.";
		return e;
	};

	const grad = (n) =>
		`linear-gradient(135deg,hsl(${(n * 47) % 360} 60% 45%),hsl(${(n * 47 + 50) % 360} 60% 18%))`;

	const fill = (r) => r.style.setProperty("--v", (r.value / r.max) * 100 + "%");

	const fmtT = (s) =>
		isFinite(s)
			? String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(Math.floor(s % 60)).padStart(2, "0")
			: "00:00";

	const put = (id, html) => {
		const el = document.getElementById(id);
		if (el) el.innerHTML = html;
	};

	const norm = (s) =>
		String(s ?? "")
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.toLowerCase()
			.replace(/[^a-z0-9]/g, "");

	const albumKey = (artista, titulo) => norm(artista) + "|" + norm(titulo);

	// Botão "copiar caminho do arquivo"
	const cpBtn = '<button class="ibtn cp-path" data-tip="Copiar caminho do arquivo"><svg class="i sm"><use href="#i-copy"/></svg></button>';

	// Filtro de linhas (tabelas de faixas) por texto
	const filtrarLinhas = (inputId, tbodyId, contagemId) => {
		const inp = document.getElementById(inputId);
		const tb = document.getElementById(tbodyId);
		if (!inp || !tb) return;
		const f = norm(inp.value);
		const rows = [...tb.querySelectorAll("tr.row")];
		let vis = 0;
		rows.forEach((r) => {
			const alvo = r.querySelector(".t-cv") || r;
			const ok = !f || norm(alvo.textContent).includes(f);
			r.classList.toggle("filtrado-fora", !ok);
			if (ok) vis++;
		});
		const ct = document.getElementById(contagemId);
		if (ct) ct.textContent = rows.length ? (f ? `${vis} de ${rows.length}` : `${rows.length}`) : "";
	};

	// Filtro de cards (grids) por texto
	const filtrarCards = (inputId, gridId, contagemId) => {
		const inp = document.getElementById(inputId);
		const grid = document.getElementById(gridId);
		if (!inp || !grid) return;
		const f = norm(inp.value);
		const cards = [...grid.querySelectorAll(".card")];
		let vis = 0;
		cards.forEach((c) => {
			const ok = !f || norm(c.textContent).includes(f);
			c.classList.toggle("filtrado-fora", !ok);
			if (ok) vis++;
		});
		const ct = document.getElementById(contagemId);
		if (ct) ct.textContent = cards.length ? (f ? `${vis} de ${cards.length}` : `${cards.length}`) : "";
	};

	const offIds = new Set();
	const offAlbumsFaixas = new Map();
	const offPlaylistsFaixas = new Map();
	const offPlaylistsIds = new Map(); // nome -> Set<id>
	const offFavs = new Set();

	const FAVS_REL = "Playlists/mais-queridas.m3u8";
	const PG = 50;
	const fmtData = (ts) => (ts ? new Date(Number(ts) * 1000).toLocaleDateString("pt-BR") : "—");

	// Paginação numerada: ‹ 1 2 3 4 5 … N ›
	function pagerRender(el, page, total, onGo) {
		if (!el) return;
		const pages = Math.max(1, Math.ceil(total / PG));
		if (pages <= 1) { el.innerHTML = ""; el.onclick = null; return; }
		const set = new Set([1, pages]);
		for (let p = page - 2; p <= page + 2; p++) if (p >= 1 && p <= pages) set.add(p);
		let out = `<button type="button" class="pg-btn" data-p="${page - 1}" ${page <= 1 ? "disabled" : ""}>‹</button>`;
		let prev = 0;
		[...set].sort((a, b) => a - b).forEach((p) => {
			if (p - prev > 1) out += '<span class="pg-gap">…</span>';
			out += `<button type="button" class="pg-btn${p === page ? " on" : ""}" data-p="${p}">${p}</button>`;
			prev = p;
		});
		out += `<button type="button" class="pg-btn" data-p="${page + 1}" ${page >= pages ? "disabled" : ""}>›</button>`;
		el.innerHTML = out;
		el.onclick = (e) => {
			const b = e.target.closest(".pg-btn");
			if (!b || b.disabled) return;
			const p = Number(b.dataset.p);
			if (p >= 1 && p <= pages && p !== page) onGo(p);
		};
	}

	// Atualização leve: só ids baixados e favoritos (sem reler biblioteca e playlists)
	async function atualizarOfflineLeve() {
		try {
			if (backend.libraryIds) {
				const ids = await backend.libraryIds();
				offIds.clear();
				(ids || []).forEach((id) => offIds.add(String(id)));
			}
		} catch (e) { /* mantém */ }
		try {
			if (backend.favoritesList) {
				const f = await backend.favoritesList();
				offFavs.clear();
				(f || []).forEach((id) => offFavs.add(String(id)));
			}
		} catch (e) { /* mantém */ }
	}
	const FAVS_TITLE = "Mais queridas";

	async function atualizarOffline(lib) {
		try {
			if (backend.libraryIds) {
				const ids = await backend.libraryIds();
				offIds.clear();
				(ids || []).forEach((id) => offIds.add(String(id)));
			}
			if (backend.favoritesList) {
				try {
					const favs = await backend.favoritesList();
					offFavs.clear();
					(favs || []).forEach((id) => offFavs.add(String(id)));
				} catch (e) { /* mantém */ }
			}
			if (!lib && backend.biblioteca) lib = await backend.biblioteca();
			if (lib) {
				offAlbumsFaixas.clear();
				offPlaylistsFaixas.clear();
				offPlaylistsIds.clear();
				(lib.albums || []).forEach((a) => {
					const k = albumKey(a.artist, a.title);
					offAlbumsFaixas.set(k, a.faixas || 0);
				});
				(lib.playlists || []).forEach((p) => {
					offPlaylistsFaixas.set(norm(p.title), p.faixas || 0);
				});
				if (backend.faixas) {
					for (const p of lib.playlists || []) {
						try {
							const fs2 = await backend.faixas(p.rel);
							offPlaylistsIds.set(p.title, new Set((fs2 || []).map((x) => String(x.id)).filter(Boolean)));
						} catch (e) { /* ignora */ }
					}
				}
			}
		} catch (e) { /* ... */ }
	}

	const seloOffline =
		'<span class="tag s-off" data-off-badge="1" role="button" tabindex="0" title="Já está no disco — clique para abrir">' +
		'<svg class="i sm" style="vertical-align:-3px;margin-right:4px"><use href="#i-play"/></svg>' +
		'Disponível</span>';
	const coverCache = new Map();

	const capaRemotaPend = new Map();
	let capaRemotaFila = Promise.resolve();

	// Fallback: capa do álbum via API quando não existe capa local (1 req por álbum, em fila)
	function capaRemota(albumId) {
		if (!albumId || !backend.albumInfo) return Promise.resolve("");
		const chave = String(albumId);
		if (capaRemotaPend.has(chave)) return capaRemotaPend.get(chave);

		const p = capaRemotaFila.then(async () => {
			let url = "";
			try {
				const r = await backend.albumInfo(chave);
				const d = r && r.ok && r.data;
				url = d ? d.cover_medium || d.cover || d.cover_big || "" : "";
				if (url.includes("d41d8cd98f00b204e9800998ecf8427e")) url = "";
			} catch (e) {
				url = "";
			}
			await new Promise((res) => setTimeout(res, 120));
			if (!url) capaRemotaPend.delete(chave);
			return url;
		});
		capaRemotaFila = p;
		capaRemotaPend.set(chave, p);
		return p;
	}

	async function capaLocal(tipo, id) {
		if (!tipo || !id || !backend.libraryCover) return "";
		const chave = `${tipo}:${id}`;
		if (coverCache.has(chave)) return coverCache.get(chave);
		let url = "";
		try {
			url = (await backend.libraryCover(tipo, id)) || "";
		} catch (e) {
			url = "";
		}
		if (!url && tipo === "album") url = await capaRemota(id);
		if (url) coverCache.set(chave, url);
		return url || "";
	}

	async function aplicarCapa(el) {
		if (!el) return;
		const tipo = el.dataset.coverTipo;
		const id = el.dataset.coverId;
		const fallback = el.dataset.coverFallback || "";
		if (!tipo || (!id && !fallback)) return;
		const url = (id ? await capaLocal(tipo, id) : "") || fallback;
		if (!url) return;
		el.style.background = `url("${url}") center/cover`;
	}

	async function prepararLinhaOffline(row, id) {
		if (!row || !id || !backend.libraryPath) return;
		if (!offIds.has(String(id))) return;
		try {
			const url = await backend.libraryPath(id);
			if (url) {
				trocarFonteAtual(row, url);
				row.dataset.preview = url;
				row.dataset.offline = "1";
				[fila, filaFixa].forEach((arr) => arr.forEach((x) => { if (x.rowRef === row) x.preview = url; }));
				marcarTocando();
			}
		} catch (e) { /* mantém */ }
	}

	// Se a faixa já está tocando/pausada na DEMO, troca a fonte pelo arquivo local mantendo a posição
	function trocarFonteAtual(row, url) {
		if (!row || row !== curRow || !curItem || !url) return;
		if (String(curItem.preview || "").startsWith("file:")) return;
		const t = audio.currentTime;
		const pausado = audio.paused;
		curItem.preview = url;
		tocandoAgora.preview = url;
		audio.src = url;
		audio.addEventListener("loadedmetadata", () => {
			try { audio.currentTime = t; } catch (e) { /* ignora */ }
			if (!pausado) audio.play().catch(() => { });
		}, { once: true });
	}

	// Faixa tocando na DEMO e que acabou de ser baixada: passa a tocar o arquivo local (mesma posição)
	async function trocarTocandoPorLocal(id) {
		if (!id || !backend.libraryPath) return;
		try {
			const url = await backend.libraryPath(id);
			if (!url) return;
			const ehLocal = (x) => String((x && x.preview) || "").startsWith("file:");
			const tocandoDemo = curItem && String(curItem.id) === String(id) && !ehLocal(curItem);
			const t = audio.currentTime;
			const pausado = audio.paused;
			[fila, filaFixa].forEach((arr) => arr.forEach((x) => {
				if (String(x.id) === String(id) && !ehLocal(x)) x.preview = url;
			}));
			if (!tocandoDemo) return;
			curItem.preview = url;
			tocandoAgora.preview = url;
			audio.src = url;
			audio.addEventListener("loadedmetadata", () => {
				try { audio.currentTime = t; } catch (e) { /* ignora */ }
				if (!pausado) audio.play().catch(() => { });
			}, { once: true });
		} catch (e) { /* mantém a demo */ }
	}

	// Clique no play da faixa atual enquanto ela ainda toca a DEMO: se já foi baixada, toca o arquivo local
	document.addEventListener("click", (e) => {
		const row = e.target.closest && e.target.closest("tr.row");
		if (!row || !curRow || row !== curRow || !curItem || !row.dataset.id) return;
		if (String(curItem.preview || "").startsWith("file:")) return;
		if (!backend.libraryPath) return;
		if (e.target.closest(".dl, .artist-link, .album-link, .fav-btn, .pl-add, a, input")) return;
		const btn = e.target.closest("button");
		if (btn && !btn.matches('[data-tip="Tocar"]')) return;
		e.stopImmediatePropagation();
		e.preventDefault();
		const alternar = () => { audio.paused ? safePlay() : audio.pause(); };
		backend.libraryPath(row.dataset.localId || row.dataset.id).then((url) => {
			if (!url) { alternar(); return; }
			row.dataset.preview = url;
			row.dataset.offline = "1";
			[fila, filaFixa].forEach((arr) => arr.forEach((x) => { if (x.rowRef === row || String(x.id) === String(row.dataset.id)) x.preview = url; }));
			curItem.preview = url;
			tocandoAgora.preview = url;
			audio.src = url;
			tocarQuandoPronto();
			marcarTocando();
		}).catch(alternar);
	}, true);

	// Faixas que acabaram de baixar: troca a DEMO pelo arquivo local nas linhas já renderizadas
	function trocarDemoPorLocal() {
		if (curItem && curItem.id && offIds.has(String(curItem.id))) trocarTocandoPorLocal(curItem.id);
		document.querySelectorAll("tr.row[data-id]").forEach((row) => {
			if (row.dataset.localId) return;
			if (row.dataset.type && row.dataset.type !== "track") return;
			if ((row.dataset.preview || "").startsWith("file:")) return;
			if (!offIds.has(String(row.dataset.id))) return;
			prepararLinhaOffline(row, row.dataset.id);
		});
	}

	function formatarData(iso) {
		const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
		if (!m) return "";
		return `${m[3]}/${m[2]}/${m[1]}`;
	}

	function fmtDataHora(iso) {
		if (!iso) return "—";
		const d = new Date(iso);
		if (isNaN(d)) return "—";
		const p = (n) => String(n).padStart(2, "0");
		return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
	}

	/* ==========================================================================
		03. LAYOUT: Split.js
		========================================================================== */
	if (typeof Split === "function") {
		let saved = [18, 82];
		try {
			saved = JSON.parse(localStorage.getItem("split-sizes")) || saved;
		} catch (e) { }

		const split = Split(["#side", "#main"], {
			sizes: saved,
			minSize: [200, 520],
			maxSize: [480, Infinity],
			gutterSize: 4,
			snapOffset: 0,
			onDragEnd: (s) => {
				try {
					localStorage.setItem("split-sizes", JSON.stringify(s));
				} catch (e) { }
			},
		});

		const gutter = document.querySelector(".gutter");
		if (gutter) {
			gutter.addEventListener("dblclick", () => {
				split.setSizes([18, 82]);
				try {
					localStorage.removeItem("split-sizes");
				} catch (e) { }
			});
		}
	}

	/* ==========================================================================
		04. NAVEGAÇÃO ENTRE VIEWS
		========================================================================== */
	const views = document.querySelectorAll(".view");
	function showView(name) {
		views.forEach((v) => v.classList.toggle('on', v.id === 'v-' + name));
		document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === name));
		const main = document.getElementById('main');
		if (main) main.scrollTop = 0;
		if (name === 'favs') renderFavs();
		if (name === 'settings') verificarContaNaTela();
		if (name === 'settings') carregarResumoSistema();
		if (name === 'downloads') prAbrir();
		if (name === 'home') carregarInicio();
		if (name === 'explore') carregarExplorar(); // <-- ADICIONE
		if (name === 'favs' || name === 'playlists' || name === 'albums') onAbrirAbas(name);
		marcarTocando();
	}
	document
		.querySelectorAll("[data-view]")
		.forEach((el) => el.addEventListener("click", () => showView(el.dataset.view)));


	/* ===== Filtro global "mostrar apenas offline" ===== */
	let soOffline = false;
	try { soOffline = localStorage.getItem("so-offline") === "1"; } catch (e) { }

	const linhaOffline = (row) =>
		row && (row.dataset.off === "1" || row.dataset.offline === "1");

	function aplicarFiltroOfflineTabela(tbody) {
		if (!tbody) return;
		let n = 0;
		[...tbody.querySelectorAll("tr.row")].forEach((row) => {
			const mostrar = !soOffline || linhaOffline(row);
			row.style.display = mostrar ? "" : "none";
			if (mostrar) {
				const td = row.cells[1];
				if (td) td.textContent = ++n;
			}
		});
	}

	function aplicarFiltroOffline() {
		document.querySelectorAll(".chk-offline").forEach((c) => (c.checked = soOffline));

		// Tabelas sem paginação: esconde linhas online e renumera
		["t-album", "t-favs", "lc-rows"].forEach((id) =>
			aplicarFiltroOfflineTabela(document.getElementById(id))
		);


		// Cards (álbum/artista/playlist local): esconde os que não têm offline
		document.querySelectorAll(".card[data-off]").forEach((card) => {
			const mostrar = !soOffline || card.dataset.off === "1";
			card.style.display = mostrar ? "" : "none";
		});

		// Aviso quando um grid fica vazio por causa do filtro
		document.querySelectorAll(".grid").forEach((grid) => {
			const cards = [...grid.querySelectorAll(":scope > .card")];
			if (!cards.length) return;
			const visiveis = cards.filter((c) => c.style.display !== "none");
			let aviso = grid.querySelector(".filtro-vazio");
			if (!visiveis.length) {
				if (!aviso) {
					aviso = document.createElement("small");
					aviso.className = "filtro-vazio";
					aviso.style.color = "var(--mut)";
					aviso.style.padding = "8px 0";
					aviso.textContent = "Nenhum item offline neste filtro.";
					grid.appendChild(aviso);
				}
			} else if (aviso) {
				aviso.remove();
			}
		});

		// Aba Músicas do artista (paginação própria): re-render
		if (curArtist) renderMusicasOffline();
	}

	// NOVO
	document.addEventListener("change", (e) => {
		if (!e.target.classList.contains("chk-offline")) return;
		soOffline = e.target.checked;
		try { localStorage.setItem("so-offline", soOffline ? "1" : "0"); } catch (e) { }
		arMusicas.pagina = 0;
		arAlbuns.pagina = 0;
		albumPag.pagina = 0;
		aplicarFiltroOffline();
		renderPlaylistsTable();
		renderAlbunsArtista();
		renderAlbumTracks();
		applySearchFilter();
	});


	/* ==========================================================================
		05. TEMPLATES HTML
		========================================================================== */
	const tagHTML = (src) =>
		`<span class="tag ${src === "deezer" ? "d" : "s"}">${src === "deezer" ? "Deezer" : "Spotify"}</span>`;

	const typeTag = (k) =>
		k === "playlist"
			? '<span class="tag t-pl">Playlist</span>'
			: k === "album"
				? '<span class="tag t-alb">Álbum</span>'
				: '<span class="tag t-mp3">MP3</span>';

	// Logo da origem do resultado (Local / Deezer / YouTube)
	const origemHTML = (k) => {
		if (k === "youtube")
			return '<svg viewBox="0 0 24 24"><title>YouTube</title><rect x="1" y="4.5" width="22" height="15" rx="4.5" fill="#ff0000"/><path d="M10 8.7v6.6l5.7-3.3z" fill="#fff"/></svg>';
		if (k === "local")
			return '<svg viewBox="0 0 24 24"><title>Local</title><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z" fill="#facc15"/></svg>';
		return '<svg viewBox="0 0 24 24"><title>Deezer</title><g fill="#a238ff"><rect x="1" y="17" width="4" height="3"/><rect x="6.5" y="17" width="4" height="3"/><rect x="6.5" y="12.5" width="4" height="3"/><rect x="12" y="17" width="4" height="3"/><rect x="12" y="12.5" width="4" height="3"/><rect x="12" y="8" width="4" height="3"/><rect x="17.5" y="17" width="4" height="3"/><rect x="17.5" y="12.5" width="4" height="3"/><rect x="17.5" y="8" width="4" height="3"/><rect x="17.5" y="3.5" width="4" height="3"/></g></svg>';
	};

	const favCellHTML = (id) => {
		const on = id && offFavs.has(String(id));
		return `<td><button class="fav-btn ${on ? "on" : ""}" data-fav-id="${esc(id)}" title="${on ? "Remover das mais queridas" : "Adicionar às mais queridas"}"><svg class="i"><use href="#i-heart"/></svg></button></td>`;
	};

	function cardHTML({ title, sub, cover, type = "album", seed = 0, rel = "", coverTipo = "", coverId = "", coverFallback = "", temOffline = false }) {
		const bg = cover ? "" : `style="background:${grad(seed)}"`;
		const img = cover ? `<img src="${cover}" alt="">` : "";
		const attrs = rel ? ` data-rel="${esc(rel)}"` : "";
		const cAttrs =
			coverTipo && (coverId || coverFallback)
				? ` data-cover-tipo="${esc(coverTipo)}" data-cover-id="${esc(coverId)}"${coverFallback ? ` data-cover-fallback="${esc(coverFallback)}"` : ""}`
				: "";
		const check = temOffline
			? `<svg class="i sm" style="color:#1db954;vertical-align:-3px;margin-right:4px" title="Você tem faixas deste item no disco"><use href="#i-check"/></svg>`
			: "";
		return `<div class="card ${type === "artist" ? "art" : ""}"${attrs} data-off="${temOffline ? "1" : "0"}">
			<div class="cv" ${bg}${cAttrs}>${img}<button class="play"><svg class="i f"><use href="#i-play"/></svg></button></div>
			<b>${check}${title}</b><small>${sub || ""}</small>
			</div>`;
	}

	function rowHTML({
		n,
		title,
		artist,
		album,
		src,
		dur,
		cover,
		seed = 0,
		dl = true,
		badge = null,
		id = "",
		preview = "",
		type = "track",
		showDur = true,
		linkArtist = false,
		artistId = "",
		albumId = "",
		nbTracks = 0,
		origem = "deezer",
	}) {
		const bg = cover ? `style="background:url('${cover}') center/cover"` : `style="background:${grad(seed)}"`;
		const who = linkArtist
			? `<span class="artist-link" data-artist-id="${artistId}">${artist}</span>`
			: artist;
		const alb = albumId ? `<span class="album-link" data-album-id="${albumId}">${album}</span>` : album;

		let off = false;
		if (type === "track" && id) {
			off = offIds.has(String(id));
		} else if (type === "album" && nbTracks > 0) {
			off = (offAlbumsFaixas.get(albumKey(artist, title)) || 0) > 0; // antes: >= nbTracks
		} else if (type === "playlist" && nbTracks > 0) {
			off = (offPlaylistsFaixas.get(norm(title)) || 0) > 0;          // antes: >= nbTracks
		}

		const yt = origem === "youtube"; // YouTube: toca e baixa (modal com artista)
		const acao = yt
			? '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>'
			: off
			? seloOffline
			: dl
				? '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>'
				: "";
		const addPl = !yt && type === "track" && id
			? `<button class="ibtn pl-add" data-tip="Adicionar à playlist"><svg class="i sm"><use href="#i-plus"/></svg></button>`
			: "";
		return `<tr class="row" data-i="${n}" data-id="${id}" data-type="${type}" data-preview="${esc(preview)}" data-off="${off ? "1" : "0"}"${origem === "youtube" ? ' data-yt="1"' : ""}>
			${yt ? "<td></td>" : favCellHTML(id)}
			<td>${n}</td>
			<td><div class="t-cv"><div class="cv" ${bg}></div><div><b>${checkOff(off)}${title}</b><small>${who}</small></div></div></td>
			<td>${alb}</td>
			<td>${badge ?? tagHTML(src)}</td>
			${showDur ? `<td>${dur}</td>` : ""}
			<td class="col-origem">${origemHTML(origem)}</td>
			<td><div class="acts">
				${addPl}
				${off && type === "track" ? cpBtn : ""}
				${off ? "" : '<button class="ibtn" data-tip="Tocar"><svg class="i f"><use href="#i-play"/></svg></button>'}
				${acao}
			</div></td>
			</tr>`;
	}


	// index.js — adicione dentro da IIFE, de preferência perto da seção 04 (Navegação)


	/* ==========================================================================
	EXPLORAR
	========================================================================== */
	const EX_POR_PAGINA = 20;   // itens por página dos grids do Deezer
	const EX_TUDO_POR_PAGINA = 12; // gêneros por página (paginado no cliente)

	const exState = {
		genero: '',
		carregando: false,
		generos: [],          // cache dos gêneros (para paginar "Explorar tudo")
		index: {
			hits: 0,
			albunsSemana: 0,
			lancamentos: 0,
			destaques: 0,
			tudo: 0,
		},
	};

	// Atualiza o estado visual do pager de uma seção.
	function exPagerAtualizar(secao, { pagina, temProxima }) {
		const info = document.getElementById(`ex-pager-${secao}-info`);
		const btns = document.querySelectorAll(`[data-pager="${secao}"]`);
		if (info) info.textContent = `${pagina + 1}`;
		btns.forEach((b) => {
			if (b.dataset.dir === '-1') b.disabled = pagina === 0;
			else b.disabled = !temProxima;
		});
	}

	// Renderiza um grid de cards de álbum a partir de uma lista do Deezer.
	function exRenderCards(gridEl, lista, idPrefix) {
		if (!gridEl) return;
		gridEl.innerHTML = (lista || [])
			.map((a, i) => {
				const albumId = a.id || (a.album && a.album.id) || '';
				const title = a.title || a.name || (a.album && a.album.title) || '';
				const artist = (a.artist && a.artist.name) || (a.user && a.user.name) || '';
				const cover = a.cover_medium || a.cover || a.picture_medium || (a.album && a.album.cover_medium) || '';
				const card = cardHTML({
					title: esc(title),
					sub: esc(artist),
					cover: esc(cover),
					type: 'album',
					seed: exState.index[idPrefix] + i + 1,
				});
				// injeta os atributos que o handler de clique usa
				if (!albumId) return card;
				return card.replace(
					'<div class="card ',
					`<div class="card" data-album-id="${esc(albumId)}" data-title="${esc(title)}" data-cover="${esc(cover)}" data-cover-tipo="album" data-cover-id="${esc(albumId)}" `
				);
			})
			.join('');
	}
	async function carregarExplorar() {
		if (exState.carregando) return;
		exState.carregando = true;

		const selectGenero = document.getElementById('ex-genero');
		const gridHits = document.getElementById('ex-hits');
		const gridAlbunsSemana = document.getElementById('ex-albuns-semana');
		const gridLancamentos = document.getElementById('ex-lancamentos');
		const gridDestaques = document.getElementById('ex-destaques');
		const gridTudo = document.getElementById('ex-tudo');

		// Placeholders de carregamento
		[gridHits, gridAlbunsSemana, gridLancamentos, gridDestaques, gridTudo].forEach((g) => {
			if (g) g.innerHTML = '<small style="color:var(--mut)">Carregando...</small>';
		});

		try {
			// 1) Gêneros (só carrega uma vez; serve para o select e para "Explorar tudo")
			if (!exState.generos.length && backend.exploreGenres) {
				const rg = await backend.exploreGenres();
				if (rg.ok && rg.data && rg.data.data) {
					exState.generos = rg.data.data;
					if (selectGenero && selectGenero.options.length <= 1) {
						exState.generos.forEach((g) => {
							const opt = document.createElement('option');
							opt.value = g.id;
							opt.textContent = g.name;
							selectGenero.appendChild(opt);
						});
					}
				}
			}

			// 2) Hits de hoje (chart global ou por gênero) — paginado
			if (backend.exploreChartTracks) {
				const idx = exState.index.hits;
				const r = await backend.exploreChartTracks({ genreId: exState.genero || 0, index: idx, limit: EX_POR_PAGINA });
				const lista = r.ok && r.data && r.data.data ? r.data.data : [];

				if (gridHits) {
					if (lista.length) {
						gridHits.innerHTML = lista
							.map((t, i) => {
								const albumId = (t.album && t.album.id) || '';
								const title = t.title || '';
								const artist = (t.artist && t.artist.name) || '';
								const cover = (t.album && (t.album.cover_medium || t.album.cover)) || '';
								const card = cardHTML({
									title: esc(title),
									sub: esc(artist),
									cover: esc(cover),
									type: 'album',
									seed: idx + i + 1,
								});
								if (!albumId) return card;
								return card.replace(
									'<div class="card ',
									`<div class="card" data-album-id="${esc(albumId)}" data-title="${esc((t.album && t.album.title) || title)}" data-cover="${esc(cover)}" data-cover-tipo="album" data-cover-id="${esc(albumId)}" `
								);
							})
							.join('');
					} else {
						gridHits.innerHTML = '<small style="color:var(--mut)">Nenhum hit disponível.</small>';
					}
				}

				exPagerAtualizar('hits', {
					pagina: Math.floor(idx / EX_POR_PAGINA),
					temProxima: lista.length >= EX_POR_PAGINA,
				});
			}

			// 3) Álbuns da semana (editorial selection) — paginado
			if (backend.exploreSelection) {
				const idx = exState.index.albunsSemana;
				const r = await backend.exploreSelection({ id: 0, index: idx, limit: EX_POR_PAGINA });
				const lista = r.ok && r.data && r.data.data ? r.data.data : [];
				exRenderCards(gridAlbunsSemana, lista, 'albunsSemana');
				if (!lista.length && gridAlbunsSemana) {
					gridAlbunsSemana.innerHTML = '<small style="color:var(--mut)">Nenhum álbum da semana.</small>';
				}
				exPagerAtualizar('albunsSemana', {
					pagina: Math.floor(idx / EX_POR_PAGINA),
					temProxima: lista.length >= EX_POR_PAGINA,
				});
			}

			// 4) Últimos lançamentos — paginado
			if (backend.exploreReleases) {
				const idx = exState.index.lancamentos;
				const r = await backend.exploreReleases({ id: 0, index: idx, limit: EX_POR_PAGINA });
				const lista = r.ok && r.data && r.data.data ? r.data.data : [];
				exRenderCards(gridLancamentos, lista, 'lancamentos');
				if (!lista.length && gridLancamentos) {
					gridLancamentos.innerHTML = '<small style="color:var(--mut)">Nenhum lançamento disponível.</small>';
				}
				exPagerAtualizar('lancamentos', {
					pagina: Math.floor(idx / EX_POR_PAGINA),
					temProxima: lista.length >= EX_POR_PAGINA,
				});
			}

			// 5) Destaques — paginado (chart global de álbuns)
			if (backend.exploreChartAlbums) {
				const idx = exState.index.destaques;
				const r = await backend.exploreChartAlbums({ index: idx, limit: EX_POR_PAGINA });
				const lista = r.ok && r.data && r.data.data ? r.data.data : [];
				exRenderCards(gridDestaques, lista, 'destaques');
				if (!lista.length && gridDestaques) {
					gridDestaques.innerHTML = '<small style="color:var(--mut)">Nenhum destaque.</small>';
				}
				exPagerAtualizar('destaques', {
					pagina: Math.floor(idx / EX_POR_PAGINA),
					temProxima: lista.length >= EX_POR_PAGINA,
				});
			}

			// 6) Explorar tudo (gêneros) — paginado no cliente
			if (gridTudo) {
				const total = exState.generos.length;
				if (total) {
					const inicio = exState.index.tudo;
					const pagina = exState.generos.slice(inicio, inicio + EX_TUDO_POR_PAGINA);
					gridTudo.innerHTML = pagina
						.map((g, i) =>
							cardHTML({
								title: esc(g.name),
								sub: '',
								cover: '',
								type: 'album',
								seed: inicio + i + 1,
							})
						)
						.join('');

					[...gridTudo.querySelectorAll('.card')].forEach((card, i) => {
						const g = pagina[i];
						if (!g) return;
						card.style.cursor = 'pointer';
						card.addEventListener('click', () => {
							if (selectGenero) selectGenero.value = g.id;
							exState.genero = String(g.id);
							exState.index.hits = 0; // Hits recomeça ao trocar gênero
							carregarExplorar();
						});
					});

					exPagerAtualizar('tudo', {
						pagina: Math.floor(inicio / EX_TUDO_POR_PAGINA),
						temProxima: inicio + EX_TUDO_POR_PAGINA < total,
					});
				} else {
					gridTudo.innerHTML = '<small style="color:var(--mut)">Nenhum gênero disponível.</small>';
					exPagerAtualizar('tudo', { pagina: 0, temProxima: false });
				}
			}

			marcarTocando();
		} finally {
			exState.carregando = false;
		}
	}

	// Listener do seletor de gênero (reseta o índice do Hits)
	document.getElementById('ex-genero')?.addEventListener('change', (e) => {
		exState.genero = e.target.value;
		exState.index.hits = 0;
		carregarExplorar();
	});

	// Listener do botão atualizar (reseta todos os índices)
	document.getElementById('ex-refresh')?.addEventListener('click', () => {
		exState.index = { hits: 0, albunsSemana: 0, lancamentos: 0, destaques: 0, tudo: 0 };
		carregarExplorar();
	});

	// Listeners dos pagers (um único delegate no documento, escopo #v-explore)
	document.addEventListener('click', (e) => {
		const btn = e.target.closest('#v-explore [data-pager]');
		if (!btn) return;
		const secao = btn.dataset.pager;
		const dir = Number(btn.dataset.dir) || 0;
		if (!secao || !dir) return;

		const passo = secao === 'tudo' ? EX_TUDO_POR_PAGINA : EX_POR_PAGINA;
		const atual = exState.index[secao] || 0;
		const proximo = atual + dir * passo;
		if (proximo < 0) return;
		exState.index[secao] = proximo;
		carregarExplorar();
	});

	// Abre o álbum ao clicar num card do Explorar
	document.addEventListener('click', (e) => {
		const card = e.target.closest('#v-explore .card[data-album-id]');
		if (!card) return;
		if (e.target.closest('.play')) return;
		openAlbumData({
			id: card.dataset.albumId,
			title: card.dataset.title || '',
			artist: card.querySelector('small')?.textContent || '',
			cover: card.dataset.cover || '',
			origem: 'explore',
			origemView: 'explore',
		});
	});










	// Dispara ao entrar na view (hook no showView)
	// No seu showView(name), adicione:
	// if (name === 'explore') carregarExplorar();

	/* ==========================================================================
		06. BIBLIOTECA (menu lateral)
		========================================================================== */
	const contar = (n) => `${n} faixa${n === 1 ? "" : "s"}`;

	const linhaVazia = (texto, colunas) =>
		`<tr><td colspan="${colunas}" style="color: var(--mut); padding: 18px 0">${esc(texto)}</td></tr>`;

	// Álbuns locais: por padrão só os baixados como álbum e/ou favoritados; checkbox mostra também os álbuns das faixas soltas
	const libAl = { todos: [], baix: new Set(), fav: new Set(), online: null, erroOnline: "", f: { local: true, online: true, faixas: false } };
	try { Object.assign(libAl.f, JSON.parse(localStorage.getItem("al-filtros") || "{}")); } catch (e) { }

	// Junta álbuns locais e favoritados online numa lista só (sem duplicar o mesmo álbum)
	function albunsMesclados() {
		const porId = new Map(libAl.todos.filter((a) => a.albumId).map((a) => [String(a.albumId), a]));
		const porKey = new Map(libAl.todos.map((a) => [albumKey(a.artist, a.title), a]));
		const baixado = (l) => !!l && (l.completo || libAl.baix.has(String(l.albumId)));
		const usados = new Set();
		const itens = [];
		(libAl.online || []).forEach((o) => {
			const l = porId.get(String(o.id)) || porKey.get(albumKey(o.artist, o.title)) || null;
			if (l) usados.add(l);
			itens.push({ titulo: o.title, online: o, local: l, isLocal: baixado(l), isOnline: true, isFaixas: false });
		});
		libAl.todos.forEach((l) => {
			if (usados.has(l)) return;
			const b = baixado(l);
			const fav = libAl.fav.has(String(l.albumId));
			itens.push({ titulo: l.title, online: null, local: l, isLocal: b, isOnline: fav, isFaixas: !b && !fav });
		});
		return itens.sort((x, y) => String(x.titulo).localeCompare(String(y.titulo), "pt-BR"));
	}

	function renderLibAlbums(aplicarCapas = false) {
		const f = libAl.f;
		const lista = albunsMesclados().filter((x) => (x.isLocal && f.local) || (x.isOnline && f.online) || (x.isFaixas && f.faixas));
		const vazio = libAl.erroOnline && f.online ? `Nenhum álbum neste filtro. (Online: ${esc(libAl.erroOnline)})` : "Nenhum álbum neste filtro.";
		put(
			"g-lib-albums",
			lista.length
				? lista
					.map((x, i) => {
						if (x.online) return onAlCardHTML(x.online, i);
						const a = x.local;
						return cardHTML({
							title: esc(a.title),
							sub: `${esc(a.artist)} • ${contar(a.faixas)}`,
							type: "album",
							seed: i + 1,
							rel: a.rel,
							coverTipo: "album",
							coverId: a.albumId,
							temOffline: (a.faixas || 0) > 0,
						});
					})
					.join("")
				: `<small style="color: var(--mut)">${vazio}</small>`
		);
		// esta grade tem filtros próprios: fora do filtro global "apenas offline"
		document.querySelectorAll("#g-lib-albums .card").forEach((c) => c.removeAttribute("data-off"));
		try { atualizarAbas(); } catch (e) { }
		filtrarCards("al-filtro", "g-lib-albums", "al-contagem");
		if (aplicarCapas) {
			document.querySelectorAll("#g-lib-albums .cv[data-cover-tipo]").forEach((el) => aplicarCapa(el));
			try { aplicarFiltroOffline(); marcarTocando(); } catch (e) { }
		}
	}

	// Favoritos do Deezer vêm da rede (cache no main): não trava a tela, só reaplica o filtro quando chegar
	async function atualizarInteresseAlbuns() {
		if (!backend.albumsInteresse) return;
		try {
			const r = await backend.albumsInteresse();
			if (!r) return;
			const baix = new Set((r.baixados || []).map(String));
			const fav = new Set((r.favoritos || []).map(String));
			const igual = (x, y) => x.size === y.size && [...x].every((v) => y.has(v));
			if (igual(baix, libAl.baix) && igual(fav, libAl.fav)) return;
			libAl.baix = baix;
			libAl.fav = fav;
			renderLibAlbums(true);
		} catch (e) { /* mantém o que tem */ }
	}

	async function carregarBiblioteca() {
		if (!backend.biblioteca) return;

		let lib = null;
		try {
			lib = await backend.biblioteca();
		} catch (e) {
			lib = null;
		}
		if (!lib) return;
		coverCache.clear();
		await atualizarOffline(lib);

		const artistas = lib.artists || [];
		const albuns = lib.albums || [];

		put(
			"g-lib-artists",
			artistas.length
				? artistas
					.map((a, i) =>
						cardHTML({
							title: esc(a.name),
							sub: contar(a.faixas),
							type: "artist",
							seed: i + 1,
							coverTipo: "artist",
							coverId: a.artistId,
							coverFallback: a.capa || "",
							temOffline: (a.faixas || 0) > 0,
						})
					)
					.join("")
				: '<small style="color: var(--mut)">Nenhum artista na pasta ainda</small>'
		);

		libAl.todos = albuns;
		renderLibAlbums();
		atualizarInteresseAlbuns();
		try { atualizarAbas(); } catch (e) { }

		let plsMeta = [];
		try {
			plsMeta = backend.playlistsMeta ? await backend.playlistsMeta() : [];
		} catch (e) {
			plsMeta = [];
		}
		playlistsState.todas = plsMeta.length ? plsMeta : (lib.playlists || []);
		renderPlaylistsTable();
		filtrarCards("al-filtro", "g-lib-albums", "al-contagem");
		filtrarCards("lib-ar-filtro", "g-lib-artists", "lib-ar-contagem");

		[
			...document.querySelectorAll(
				"#g-lib-artists .cv[data-cover-tipo], #g-lib-albums .cv[data-cover-tipo]"
			),
		].forEach((el) => aplicarCapa(el));

		renderFavs();
		aplicarFiltroOffline();
		marcarTocando();
	}

	/* ==========================================================================
		06b. TABELA DE PLAYLISTS
		========================================================================== */
	const playlistsState = {
		todas: [],
		online: null,
		erroOnline: "",
		filtro: "",
		sortCol: -1,
		sortDir: "asc",
	};

	const confirmModal = document.getElementById("m-confirm");
	const confirmTitulo = document.getElementById("m-confirm-titulo");
	const confirmMsg = document.getElementById("m-confirm-msg");
	const confirmOk = document.getElementById("m-confirm-ok");
	const confirmCancel = document.getElementById("m-confirm-cancel");

	function pedirConfirmacao({ titulo = "Confirmar", msg = "", textoOk = "Confirmar" } = {}) {
		return new Promise((resolve) => {
			if (confirmTitulo) confirmTitulo.textContent = titulo;
			if (confirmMsg) confirmMsg.textContent = msg;
			if (confirmOk) confirmOk.textContent = textoOk;
			confirmModal?.classList.add("on");

			const onOk = () => { limpar(); resolve(true); };
			const onCancel = () => { limpar(); resolve(false); };
			const onFora = (e) => { if (e.target === confirmModal) { limpar(); resolve(false); } };
			const onKey = (e) => {
				if (e.key === "Escape") { e.preventDefault(); limpar(); resolve(false); }
				else if (e.key === "Enter") { e.preventDefault(); limpar(); resolve(true); }
			};
			const limpar = () => {
				confirmModal?.classList.remove("on");
				confirmOk?.removeEventListener("click", onOk);
				confirmCancel?.removeEventListener("click", onCancel);
				confirmModal?.removeEventListener("click", onFora);
				document.removeEventListener("keydown", onKey);
			};

			confirmOk?.addEventListener("click", onOk);
			confirmCancel?.addEventListener("click", onCancel);
			confirmModal?.addEventListener("click", onFora);
			document.addEventListener("keydown", onKey);
		});
	}

	// Junta playlists locais e as do perfil Deezer numa lista só (sem duplicar a que já foi baixada)
	function playlistsMescladas() {
		const locais = playlistsState.todas;
		const porId = new Map(locais.filter((p) => p.playlistId).map((p) => [String(p.playlistId), p]));
		const porTitulo = new Map(locais.map((p) => [norm(p.title), p]));
		const usadas = new Set();
		const itens = [];
		(playlistsState.online || []).forEach((o) => {
			let l = porId.get(String(o.id)) || null;
			if (!l) {
				const t = porTitulo.get(norm(o.title));
				if (t && !t.playlistId) l = t; // título só vale para playlist local sem id
			}
			if (l) usadas.add(l);
			itens.push({ title: o.title, online: o, local: l });
		});
		locais.forEach((l) => {
			if (!usadas.has(l)) itens.push({ title: l.title, online: null, local: l });
		});
		return itens.sort((a, b) => String(a.title).toLowerCase().localeCompare(String(b.title).toLowerCase(), "pt-BR"));
	}

	const plQtd = (x) => (x.local ? x.local.faixas || 0 : (x.online && x.online.nbTracks) || 0);

	const plLinhaHTML = (x, i) => {
		const o = x.online;
		const l = x.local;
		const titulo = esc(x.title);
		const bg = o && o.cover ? `url('${esc(o.cover)}') center/cover` : grad(i + 1);
		const cvAttrs = !(o && o.cover) && l && l.playlistId ? ` data-cover-tipo="playlist" data-cover-id="${esc(l.playlistId)}"` : "";
		const origem = o ? (o.minha ? "Criada por mim" : "Seguindo") : "Local";
		const acoes =
			(o && !l ? '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>' : "") +
			(l ? `<button class="ibtn" data-tip="Excluir playlist" data-del-pl="${esc(l.title)}"><svg class="i sm"><use href="#i-x"/></svg></button>` : "");
		return `<tr class="row" data-rel="${esc(l ? l.rel || "" : "")}" data-title="${titulo}"${o ? ` data-id="${esc(o.id)}" data-type="playlist"` : ""} style="cursor:pointer">
			<td><div class="t-cv"><div class="cv" style="background:${bg}"${cvAttrs}></div><div><b>${checkOff(!!l)}${titulo}</b><small>${o ? esc(o.owner) : ""}</small></div></div></td>
			<td><span class="tag d">${origem}</span></td>
			<td class="col-num">${plQtd(x)}</td>
			<td class="col-date">${l ? fmtDataHora(l.criada) : "—"}</td>
			<td class="col-date">${l ? fmtDataHora(l.ultima) : "—"}</td>
			<td><div class="acts">${acoes}</div></td>
		</tr>`;
	};

	const renderPlaylistsTable = () => {
		const body = document.getElementById("t-playlists-body");
		const contagem = document.getElementById("pl-contagem");
		if (!body) return;

		const f = norm(playlistsState.filtro);
		const geral = playlistsMescladas();
		let lista = geral;
		if (f) lista = lista.filter((x) => norm(x.title).includes(f));
		if (soOffline) lista = lista.filter((x) => x.local);

		if (playlistsState.sortCol >= 0) {
			const dir = playlistsState.sortDir === "asc" ? 1 : -1;
			const col = playlistsState.sortCol;
			lista = lista.slice().sort((a, b) => {
				if (col === 0) return a.title.toLowerCase().localeCompare(b.title.toLowerCase(), "pt-BR") * dir;
				if (col === 1) return (plQtd(a) - plQtd(b)) * dir;
				if (col === 2) return String((a.local && a.local.criada) || "").localeCompare(String((b.local && b.local.criada) || "")) * dir;
				if (col === 3) return String((a.local && a.local.ultima) || "").localeCompare(String((b.local && b.local.ultima) || "")) * dir;
				return 0;
			});
		}

		if (contagem) {
			contagem.textContent = `${lista.length} playlist${lista.length === 1 ? "" : "s"}`;
		}

		if (!lista.length) {
			const msg = geral.length
				? soOffline && !f ? "Nenhuma playlist offline." : "Nada casou com o filtro."
				: "Nenhuma playlist ainda. Clique em + Nova playlist.";
			const erro = playlistsState.erroOnline && !soOffline ? ` (Online: ${esc(playlistsState.erroOnline)})` : "";
			body.innerHTML = `<tr><td colspan="6" style="color:var(--mut);padding:18px 0">${msg}${erro}</td></tr>`;
			return;
		}

		body.innerHTML = lista.map((x, i) => plLinhaHTML(x, i)).join("");
		[...body.querySelectorAll(".t-cv .cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));
		try { refreshSlots(); } catch (e) { }
	};

	document.getElementById("pl-filtro")?.addEventListener("input", (e) => {
		playlistsState.filtro = e.target.value;
		renderPlaylistsTable();
	});

	document.querySelectorAll("#t-playlists th[data-sort]").forEach((th, col) => {
		th.addEventListener("click", () => {
			const dir = th.dataset.dir === "asc" ? "desc" : "asc";
			document.querySelectorAll("#t-playlists th").forEach((x) => delete x.dataset.dir);
			th.dataset.dir = dir;
			playlistsState.sortCol = col;
			playlistsState.sortDir = dir;
			renderPlaylistsTable();
		});
	});

	document.getElementById("t-playlists-body")?.addEventListener("click", async (e) => {
		const del = e.target.closest("[data-del-pl]");
		if (del) {
			const titulo = del.dataset.delPl;
			if (!titulo) return;
			const ok = await pedirConfirmacao({
				titulo: "Excluir playlist",
				msg: `Excluir a playlist "${titulo}"?\n\nAs músicas continuam na biblioteca; só a lista é apagada.`,
				textoOk: "Excluir",
			});
			if (!ok) return;
			backend.playlistsDelete?.(titulo)
				.then(async (r) => {
					if (r && r.ok) {
						await carregarBiblioteca();
						mostrarToast(`Playlist "${titulo}" excluída`);
					} else {
						alert((r && r.error) || "falha ao excluir");
					}
				})
				.catch((err) => alert(err.message || "erro ao excluir"));
			return;
		}
		const row = e.target.closest("tr.row");
		if (!row) return;
		const btn = e.target.closest(".dl");
		if (btn) {
			startDownload(row);
			return;
		}
		if (row.dataset.rel) abrirLocal(row.dataset.rel, row.dataset.title, "playlists");
		else if (row.dataset.id) openPlaylist(row, "playlists");
	});

	/* ==========================================================================
		06c. FAIXAS LOCAIS (view #v-local)
		========================================================================== */
	async function enriquecerFaixas(faixas) {
		const comId = faixas.filter((f) => f.id && !f.albumId && !f.artistId);
		if (!comId.length) return faixas;

		let falhas = 0;
		let espera = 0;
		const PARALELO = 6;

		for (let i = 0; i < comId.length; i += PARALELO) {
			if (falhas >= 3) break;

			const lote = comId.slice(i, i + PARALELO);
			const resultados = await Promise.allSettled(
				lote.map((f) =>
					backend.trackInfo(f.id).catch((e) => ({ ok: false, error: e.message }))
				)
			);

			resultados.forEach((r, j) => {
				const f = lote[j];
				if (r.status === "fulfilled" && r.value && r.value.ok && r.value.data) {
					const d = r.value.data;
					f.artistId = (d.artist && d.artist.id) || 0;
					f.artistName = (d.artist && d.artist.name) || "";
					f.albumId = (d.album && d.album.id) || 0;
					f.albumTitle = (d.album && d.album.title) || "";
					falhas = 0;
					espera = 0;
				} else {
					falhas++;
				}
			});

			if (falhas >= 3) {
				espera = Math.min(4000, 1000 * Math.pow(2, falhas - 3));
				await new Promise((r) => setTimeout(r, espera));
			}
		}

		return faixas;
	}

	function linhaLocalHTML(f) {
		const sep = f.nome.indexOf(" - ");
		const artistaNome = f.artistName || (sep > 0 ? f.nome.slice(0, sep) : "");
		const titulo = sep > 0 ? f.nome.slice(sep + 3) : f.nome;
		const who = f.artistId
			? `<span class="artist-link" data-artist-id="${esc(f.artistId)}">${esc(artistaNome)}</span>`
			: esc(artistaNome);
		const cAttrs = f.albumId
			? ` data-cover-tipo="album" data-cover-id="${esc(f.albumId)}"`
			: "";
		const albumTxt = f.albumTitle ? esc(f.albumTitle) : "";
		const addPl = f.id
			? `<button class="ibtn pl-add" data-tip="Adicionar à playlist"><svg class="i sm"><use href="#i-plus"/></svg></button>`
			: "";
		return `<tr class="row" data-i="${f.n}" data-id="${esc(f.id || "")}" data-preview="${esc(f.url)}" data-offline="1">
			${favCellHTML(f.id)}
			<td>${f.n}</td>
			<td><div class="t-cv"><div class="cv" style="background:${grad(f.n + 1)}"${cAttrs}></div><div><b>${esc(titulo)}</b><small>${who}${albumTxt ? " · " + albumTxt : ""}</small></div></div></td>
			<td>${f.dur > 0 ? fmtT(f.dur) : "--:--"}</td>
			<td><div class="acts">${addPl}${f.url ? cpBtn : ""}${f.url ? '<button class="ibtn" data-tip="Tocar"><svg class="i f"><use href="#i-play"/></svg></button>' : ""}</div></td>
			</tr>`;
	}

	// Faixa do álbum que só existe online: apagada, toca só a demo
	function linhaOnlineLocalHTML(t, n, albumId) {
		const artista = (t.artist && t.artist.name) || "";
		const cAttrs = albumId ? ` data-cover-tipo="album" data-cover-id="${esc(albumId)}"` : "";
		const prev = t.preview || "";
		const acao = prev
			? '<button class="ibtn" data-tip="Tocar demo"><svg class="i f"><use href="#i-play"/></svg></button><button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>'
			: '<span class="tag s-err">Indisponível</span>';
		return `<tr class="row so-online" data-i="${n}" data-id="${esc(t.id || "")}" data-preview="${esc(prev)}" data-off="0">
			<td></td>
			<td>${n}</td>
			<td><div class="t-cv"><div class="cv" style="background:${grad(n + 1)}"${cAttrs}></div><div><b>${esc(t.title || "")}</b><small>${esc(artista)}</small></div></div></td>
			<td>${t.duration > 0 ? fmtT(t.duration) : "--:--"}</td>
			<td><div class="acts">${acao}</div></td>
			</tr>`;
	}

	// Lista completa do álbum (ordem do Deezer): usa o arquivo local quando existe; sobras locais vão no fim
	function mesclarAlbumLocal(faixas, online) {
		if (!online.length) return faixas.map((f) => ({ f, n: f.n }));
		const tituloDe = (f) => {
			const sep = f.nome.indexOf(" - ");
			return norm(sep > 0 ? f.nome.slice(sep + 3) : f.nome);
		};
		const porId = new Map(faixas.filter((f) => f.id).map((f) => [String(f.id), f]));
		const porTitulo = new Map();
		faixas.forEach((f) => { const k = tituloDe(f); if (!porTitulo.has(k)) porTitulo.set(k, f); });
		const usados = new Set();
		const itens = [];
		online.forEach((t, i) => {
			const n = i + 1;
			let f = porId.get(String(t.id));
			if (!f || usados.has(f)) {
				const g = porTitulo.get(norm(t.title));
				f = g && !usados.has(g) ? g : null;
			}
			if (f) { usados.add(f); itens.push({ f: { ...f, n }, n }); }
			else itens.push({ t, n });
		});
		faixas.filter((f) => !usados.has(f)).forEach((f) => {
			const n = itens.length + 1;
			itens.push({ f: { ...f, n }, n });
		});
		return itens;
	}

	let localFila = [];
	let capasSemIdToken = 0;
	const capasSemIdCache = new Map();

	// Faixas locais sem ID do Deezer: acha a capa pesquisando "artista título" (aplica aos poucos)
	async function capasFaixasSemId(faixas, tbl) {
		const token = ++capasSemIdToken;
		const fila = faixas.filter((f) => !f.id && !f.albumId && f.nome);
		if (!fila.length || !backend.search) return;

		const aplicar = (f, url) => {
			if (!url || token !== capasSemIdToken) return;
			const cv = tbl.querySelector(`tr[data-i="${f.n}"] .t-cv .cv`);
			if (cv) cv.style.background = `url("${url}") center/cover`;
		};

		let k = 0;
		let falhas = 0;

		const worker = async () => {
			while (k < fila.length && token === capasSemIdToken && falhas < 3) {
				const f = fila[k++];
				const base = String(f.nome).replace(/\.[a-z0-9]{2,4}$/i, "");
				const sep = base.indexOf(" - ");
				const artista = sep > 0 ? base.slice(0, sep).trim() : "";
				const titulo = (sep > 0 ? base.slice(sep + 3) : base).replace(/\s*[\(\[].*?[\)\]]/g, "").trim();
				const termo = `${artista} ${titulo}`.trim();
				if (!termo) continue;

				const chave = norm(termo);
				if (capasSemIdCache.has(chave)) {
					aplicar(f, capasSemIdCache.get(chave));
					continue;
				}

				try {
					const r = await backend.search("track", termo);
					if (!r || !r.ok || !Array.isArray(r.data)) {
						falhas++;
						continue;
					}
					falhas = 0;
					const validos = r.data.filter(
						(t) => t && t.img_url && !String(t.img_url).includes("d41d8cd98f00b204e9800998ecf8427e")
					);
					const nArt = norm(artista);
					const achado =
						(nArt && validos.find((t) => { const na = norm(t.artist || ""); return na && (na.includes(nArt) || nArt.includes(na)); })) ||
						validos[0];
					const url = achado ? achado.img_url : "";
					capasSemIdCache.set(chave, url);
					aplicar(f, url);
				} catch (e) {
					falhas++;
				}
			}
		};

		await Promise.all([worker(), worker(), worker()]);
	}

	// Álbum/playlist aberto na página local (para recarregar quando uma faixa online termina de baixar)
	let localAtual = null;

	// silencioso: recarrega a lista sem piscar nem voltar ao topo (usado após downloads)
	async function abrirLocal(rel, titulo, origem, opts = {}) {
		const silencioso = !!opts.silencioso;
		const tbl = document.getElementById("lc-rows");
		const back = document.getElementById("lc-back");
		localAtual = { rel, titulo, origem, albumId: "", artist: "", trackIds: [] };

		const coverEl = document.getElementById("lc-cover");
		back.dataset.view = origem;
		if (!silencioso) {
			document.getElementById("lc-title").textContent = titulo;
			document.getElementById("lc-artist").textContent = "";
			document.getElementById("lc-info").textContent = "Carregando...";
			coverEl.style.background = "";
			coverEl.style.backgroundImage = "";
			tbl.innerHTML = "";
			const lcf = document.getElementById("lc-filtro");
			if (lcf) lcf.value = "";
			const lcc = document.getElementById("lc-contagem");
			if (lcc) lcc.textContent = "";
			showView("local");
			const nav = document.querySelector(`.nav a[data-view="${origem}"]`);
			if (nav) nav.classList.add("on");
		}

		const btnPlay = document.getElementById("lc-play");
		if (btnPlay) {
			btnPlay.disabled = true;
			btnPlay.onclick = () => {
				if (!localFila.length) return;
				tocarFila(localFila, 0);
			};
		}
		localFila = [];
		capasSemIdToken++;

		let faixas = [];
		try {
			faixas = await backend.faixas(rel);
		} catch (e) {
			faixas = [];
		}

		const normRel = String(rel || "").replace(/\\/g, "/");
		const partes = normRel.split("/");
		const pasta = partes.length >= 2 ? partes[partes.length - 2] : "";
		const ehAlbum = /^Albuns$/i.test(partes[0] || "");
		const ehPlaylist = /^Playlists$/i.test(partes[0] || "");

		if (!faixas.length) {
			document.getElementById("lc-info").textContent = ehPlaylist ? "0 faixas" : "";
			tbl.innerHTML = ehPlaylist
				? linhaVazia("Playlist vazia. Adicione faixas pelo botão [+] no player.", 5)
				: linhaVazia("Não foi possível ler as faixas deste arquivo", 5);
			return;
		}

		const primeiraComAlbum = faixas.find((f) => f.albumId);

		if (primeiraComAlbum) {
			capaLocal("album", primeiraComAlbum.albumId).then((url) => {
				if (url) coverEl.style.background = `url("${url}") center/cover`;
			});
		}

		const artista = ehAlbum ? pasta : "";
		document.getElementById("lc-artist").textContent = artista || "";

		const faixasN = faixas.length;
		const partesInfo = [`${faixasN} faixa${faixasN === 1 ? "" : "s"}`];

		const albumId = primeiraComAlbum ? String(primeiraComAlbum.albumId) : "";
		if (albumId && backend.albumInfo) {
			backend.albumInfo(albumId).then((r) => {
				if (r && r.ok && r.data && r.data.release_date) {
					partesInfo.push(formatarData(r.data.release_date));
					document.getElementById("lc-info").textContent = partesInfo.join("  ·  ");
				}
			}).catch(() => { });
		}
		document.getElementById("lc-info").textContent = partesInfo.join("  ·  ");

		if (!silencioso) tbl.innerHTML = faixas.map((f) => linhaLocalHTML(f)).join("");
		const [, rAlb] = await Promise.all([
			enriquecerFaixas(faixas),
			ehAlbum && albumId && backend.albumTracks ? backend.albumTracks(albumId).catch(() => null) : null,
		]);
		const onlineTracks = rAlb && rAlb.ok && Array.isArray(rAlb.data) ? rAlb.data : [];
		if (localAtual) Object.assign(localAtual, { albumId, artist: artista, trackIds: onlineTracks.map((t) => t.id) });

		// Já baixada, mas o m3u8 do álbum ainda não listou: monta a linha local pelo arquivo da biblioteca
		for (const t of onlineTracks) {
			const tid = String(t.id);
			if (!offIds.has(tid) || faixas.some((f) => String(f.id) === tid) || !backend.libraryPath) continue;
			try {
				const url = await backend.libraryPath(tid);
				if (!url) continue;
				const art = (t.artist && t.artist.name) || "";
				faixas.push({
					id: tid,
					nome: art ? `${art} - ${t.title}` : t.title,
					url,
					dur: t.duration || 0,
					artistName: art,
					artistId: (t.artist && t.artist.id) || "",
					albumId,
					albumTitle: titulo,
					n: faixas.length + 1,
				});
			} catch (e) { /* segue como online */ }
		}
		const itens = mesclarAlbumLocal(faixas, onlineTracks);
		const faixasLocais = itens.filter((it) => it.f).map((it) => it.f);
		tbl.innerHTML = itens.map((it) => (it.f ? linhaLocalHTML(it.f) : linhaOnlineLocalHTML(it.t, it.n, albumId))).join("");
		if (onlineTracks.length && itens.length > faixasLocais.length) {
			partesInfo[0] = `${faixasLocais.length} de ${itens.length} faixas offline`;
			document.getElementById("lc-info").textContent = partesInfo.join("  ·  ");
		}
		[...tbl.querySelectorAll(".t-cv .cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));

		capasFaixasSemId(faixasLocais, tbl).catch(() => { });

		aplicarFiltroOfflineTabela(tbl);
		filtrarLinhas("lc-filtro", "lc-rows", "lc-contagem");

		localFila = faixasLocais
			.filter((f) => f.id && f.url)
			.map((f) => {
				const sep = f.nome.indexOf(" - ");
				const tituloF = sep > 0 ? f.nome.slice(sep + 3) : f.nome;
				const artistaF = f.artistName || (sep > 0 ? f.nome.slice(0, sep) : "");
				return {
					id: String(f.id),
					preview: f.url,
					title: tituloF,
					artist: artistaF,
					cover: "",
				};
			})
			.filter((x) => x.preview);

		if (btnPlay) btnPlay.disabled = !localFila.length;
		refreshSlots();
		marcarTocando();

		if (opts.tocarId || opts.tocarUrl) {
			const idx = localFila.findIndex(
				(x) => (opts.tocarId && x.id === String(opts.tocarId)) || (opts.tocarUrl && x.preview === opts.tocarUrl)
			);
			if (idx >= 0) tocarFila(localFila, idx);
		}
	}

	[
		["g-lib-albums", "albums"],
	].forEach(([id, origem]) => {
		const el = document.getElementById(id);
		if (!el) return;
		el.addEventListener("click", (e) => {
			const card = e.target.closest(".card");
			if (!card || !card.dataset.rel) return;
			abrirLocal(card.dataset.rel, card.querySelector("b").textContent, origem);
		});
	});

	const gArtists = document.getElementById("g-lib-artists");
	if (gArtists) {
		gArtists.addEventListener("click", (e) => {
			const card = e.target.closest(".card");
			if (!card) return;
			const cv = card.querySelector(".cv[data-cover-id]");
			const artistId = cv ? cv.dataset.coverId : "";
			openArtist({
				textContent: card.querySelector("b").textContent,
				dataset: { artistId, origemView: "artists" }, // <-- aqui
				origem: "artists",
				closest: () => null,
			});
		});
	}

	document
		.querySelectorAll('.nav a[data-view="artists"], .nav a[data-view="albums"], .nav a[data-view="playlists"]')
		.forEach((a) => a.addEventListener("click", () => carregarBiblioteca()));

	document.querySelectorAll("[data-refresh]").forEach((b) =>
		b.addEventListener("click", () => carregarBiblioteca())
	);

	[
		["al-filtro", "g-lib-albums", "al-contagem"],
		["lib-ar-filtro", "g-lib-artists", "lib-ar-contagem"],
		["ar-pl-filtro", "ar-pl-conteudo", "ar-pl-contagem"],
	].forEach(([i, g, c]) =>
		document.getElementById(i)?.addEventListener("input", () => filtrarCards(i, g, c))
	);
	["local", "online", "faixas"].forEach((k) => {
		const el = document.getElementById("al-f-" + k);
		if (!el) return;
		el.checked = !!libAl.f[k];
		el.addEventListener("change", () => {
			libAl.f[k] = el.checked;
			try { localStorage.setItem("al-filtros", JSON.stringify(libAl.f)); } catch (e) { }
			renderLibAlbums(true);
		});
	});
	document.getElementById("lc-filtro")?.addEventListener("input", () => filtrarLinhas("lc-filtro", "lc-rows", "lc-contagem"));

	/* ==========================================================================
		07. PLAYER (fila de execução)
		========================================================================== */
	const seek = document.getElementById("seek");
	const vol = document.getElementById("vol");
	const mpVol = document.getElementById("mp-vol");
	const mpSeek = document.getElementById("mp-seek");
	const mpTempo = document.getElementById("mp-tempo");
	const uPlay = document.getElementById("u-play");
	const uVol = document.getElementById("u-vol");
	const mpUVol = document.getElementById("mp-u-vol");
	const tCur = document.getElementById("t-cur");
	const tDur = document.getElementById("t-dur");

	const audio = new Audio();
	if (window.AudioFX) window.AudioFX.init(audio);
	audio.volume = vol.value / 100;
	seek.max = 1000;
	if (mpSeek) mpSeek.max = 1000;
	fill(seek);
	fill(vol);
	if (mpVol) {
		mpVol.value = vol.value;
		fill(mpVol);
	}

	let curRow = null;
	let curItem = null;
	let seeking = false;
	let mpSeeking = false;

	let fila = [];
	let filaFixa = [];
	let filaIdx = -1;

	let tocandoAgora = { id: "", preview: "" };

	const safePlay = () => {
		const p = audio.play();
		if (p) p.catch(() => { });
	};

	// Extrai a URL de um background-image (aguenta ")" e espaços no caminho)
	const urlDeBg = (bg) => {
		const m = String(bg || "").match(/^\s*url\((["']?)(.*)\1\)\s*$/);
		return m ? m[2] : "";
	};
	const bgCapa = (url) => (url ? `url("${String(url).replace(/"/g, "%22")}") center/cover` : "");

	const montarItem = (row) => {
		if (!row) return null;
		const b = row.querySelector(".t-cv b");
		const small = row.querySelector(".t-cv small");
		const cv = row.querySelector(".t-cv .cv");
		let cover = "";
		if (cv && cv.style.backgroundImage) {
			cover = urlDeBg(cv.style.backgroundImage);
		}
		return {
			id: row.dataset.id || "",
			preview: row.dataset.preview || "",
			title: b ? b.textContent : "",
			artist: small ? small.textContent : "",
			cover,
			rowRef: row,
		};
	};

	function marcarTocando() {
		document.querySelectorAll("tr.row").forEach((tr) => {
			const bateId = tocandoAgora.id && tr.dataset.id === tocandoAgora.id;
			const batePrev = !tocandoAgora.id && tocandoAgora.preview && tr.dataset.preview === tocandoAgora.preview;
			const bate = bateId || batePrev;
			tr.classList.toggle("playing", !!bate);
			const b = tr.querySelector(".acts .ibtn");
			if (b) b.classList.toggle("on", !!bate);
		});
	}

	// Se o play() for rejeitado/interrompido durante o carregamento, tenta de novo quando o áudio estiver pronto
	const tocarQuandoPronto = () => {
		const src = audio.src;
		const p = audio.play();
		if (!p) return;
		p.catch(() => {
			const go = () => {
				audio.removeEventListener("canplay", go);
				if (audio.src === src && audio.paused) audio.play().catch(() => { });
			};
			audio.addEventListener("canplay", go);
		});
	};

	// Item que ainda precisa virar arquivo local ou buscar a URL (fora da página visível)
	const precisaResolver = (x) =>
		!!x.id && !/^(file|dtmedia):/i.test(x.preview || "") && !!(x.lazy || x.localId || offIds.has(String(x.id)));

	// Detalhes das favoritas online, em lotes de 100 (limite do IPC)
	async function detalharItens(itens) {
		const faltam = itens.map((x) => String(x.id)).filter((id) => !onFav.det.has(id));
		if (faltam.length) {
			const r = await backend.profileFavorites({ ids: faltam });
			if (!r || !r.ok) throw new Error((r && r.error) || "sem conexão");
			r.data.tracks.forEach((t) => onFav.det.set(String(t.id), t));
		}
		itens.forEach((x) => {
			const t = onFav.det.get(String(x.id));
			if (!t) return;
			x.title = x.title || t.title || "";
			x.artist = x.artist || t.artist || "";
			x.cover = x.cover || t.cover || "";
			x.preview = x.preview || t.preview || "";
			if (t.idLocal) x.localId = String(t.idLocal);
		});
	}

	// Preenche título/artista do restante da fila, enquanto ela for a mesma
	async function completarDetalhes(itens) {
		const pend = itens.filter((x) => x.lazy && !x.title);
		try {
			for (let i = 0; i < pend.length; i += 100) {
				if (!filaFixa.includes(pend[i])) return;
				await detalharItens(pend.slice(i, i + 100));
				filaPanelRender();
			}
			salvarFila();
		} catch (e) { /* resolve na hora de tocar */ }
	}

	async function resolverItem(item) {
		try {
			const url = backend.libraryPath ? await backend.libraryPath(item.localId || item.id) : "";
			if (url) item.preview = url;
		} catch (e) { /* segue online */ }
		if (item.lazy && (!item.preview || !item.title)) await detalharItens([item]);
	}

	const tocarItem = (item, resolvido = false) => {
		if (!item) return;
		if (!resolvido && precisaResolver(item)) {
			resolverItem(item).then(() => {
				if (fila[filaIdx] !== item) return;
				if (item.preview) return tocarItem(item, true);
				// sem fonte tocável: tira da fila e segue
				fila.splice(filaIdx, 1);
				const i = filaFixa.indexOf(item);
				if (i >= 0) filaFixa.splice(i, 1);
				if (!fila.length) return;
				filaIdx %= fila.length;
				tocarItem(fila[filaIdx]);
			}).catch((e) => mostrarErro(`Não foi possível carregar a faixa: ${e.message}`));
			return;
		}
		if (!item.preview) return;
		audio.src = item.preview;
		tocarQuandoPronto();
		document.getElementById("np-title").textContent = item.title || "—";
		document.getElementById("np-artist").textContent = item.artist || "";
		const coverEl = document.getElementById("np-cover");
		coverEl.style.background = bgCapa(item.cover) || grad(1);
		if (backend.playerCapa) backend.playerCapa(item.cover || "");
		const bAdd = document.getElementById("b-add-pl");
		if (bAdd) bAdd.disabled = !item.id;
		curRow = item.rowRef || null;
		curItem = item;
		tocandoAgora = { id: item.id || "", preview: item.preview || "" };
		salvarFila();
		histIniciar(item);
		marcarTocando();
		miniSync();
		filaPanelRender();
		if (item.id) {
			const fid = String(item.id);
			for (const [nome, ids] of offPlaylistsIds) {
				if (ids.has(fid)) backend.playlistsTocar?.(nome).catch(() => { });
			}
		}
	};

	const tocarFila = (itens, idxInicial = 0) => {
		const validos = (itens || []).filter((x) => x && (x.preview || x.lazy));
		if (!validos.length) return;

		fila = validos;
		filaFixa = validos.slice();
		filaIdx = Math.max(0, Math.min(idxInicial, validos.length - 1));
		tocarItem(fila[filaIdx]);
	};

	// ---- Última fila: salva a cada faixa e restaura (pausada) ao abrir o app ----
	function salvarFila() {
		try {
			if (!fila.length) return;
			const janela = fila.filter((x) => !/googlevideo\.com|dtmedia:\/\/ytcache/i.test(String(x.preview || ""))).map((x) => ({
				id: x.id || "",
				preview: x.preview || "",
				title: x.title || "",
				artist: x.artist || "",
				cover: x.cover || "",
				lazy: !!x.lazy,
				localId: x.localId || "",
				albumId: x.albumId || "",
			}));
			localStorage.setItem("fila-ultima", JSON.stringify({ idx: Math.max(0, filaIdx), itens: janela }));
		} catch (e) { }
	}

	const restaurarFila = async () => {
		if (fila.length) return;
		let s = null;
		try { s = JSON.parse(localStorage.getItem("fila-ultima") || "null"); } catch (e) { }
		if (!s || !Array.isArray(s.itens)) return;
		const itens = s.itens
			.filter((x) => x && (x.preview || x.lazy) && !/googlevideo\.com|dtmedia:\/\/ytcache/i.test(String(x.preview)))
			.map((x) => ({
				id: x.id ? String(x.id) : "",
				preview: x.preview || "",
				title: x.title || "",
				artist: x.artist || "",
				cover: x.cover || "",
				lazy: !!x.lazy,
				localId: x.localId || "",
				albumId: x.albumId || "",
			}));
		if (!itens.length) return;
		const idx = Math.max(0, Math.min(Number(s.idx) || 0, itens.length - 1));
		const local = async (it) => {
			if (!it.id || !backend.libraryPath) return;
			try {
				const u = await backend.libraryPath(it.localId || it.id);
				if (u) it.preview = u;
			} catch (e) { }
		};
		const item = itens[idx];
		await local(item);
		if (!item.preview) await resolverItem(item).catch(() => { });
		if (fila.length || audio.src) return; // o usuário já tocou algo
		fila = itens;
		filaFixa = itens.slice();
		filaIdx = idx;
		audio.src = item.preview; // carrega pausado
		document.getElementById("np-title").textContent = item.title || "—";
		document.getElementById("np-artist").textContent = item.artist || "";
		document.getElementById("np-cover").style.background = bgCapa(item.cover) || grad(1);
		if (backend.playerCapa) backend.playerCapa(item.cover || "");
		const bAdd = document.getElementById("b-add-pl");
		if (bAdd) bAdd.disabled = !item.id;
		curItem = item;
		tocandoAgora = { id: item.id || "", preview: item.preview || "" };
		marcarTocando();
		miniSync();
		filaPanelRender();
		// demais faixas baixadas passam a usar o arquivo local
		(async () => { for (const it of itens) if (it !== item) await local(it); })();
	};

	// Lista inteira (todas as páginas) por trás de uma tabela paginada
	function filaCompleta(tbody) {
		const novo = (id, preview, title, artist, cover, extra) =>
			({ id: String(id || ""), preview: preview || "", title: title || "", artist: artist || "", cover: cover || "", lazy: !!id, ...extra });
		const doNome = (f) => {
			const s = f.nome.indexOf(" - ");
			return novo(f.id, f.url, s > 0 ? f.nome.slice(s + 3) : f.nome, s > 0 ? f.nome.slice(0, s) : "", "", { albumId: String(f.albumId || "") });
		};
		let itens;
		let ini;

		if (tbody.id === "t-album" && curAlbum) {
			let lista = (curAlbum.tracks || []).filter((t) => !soOffline || offIds.has(String(t.id)));
			const f = norm(document.getElementById("a-filtro")?.value || "");
			if (f) lista = lista.filter((t) => norm((t.title || "") + " " + ((t.artist && t.artist.name) || "")).includes(f));
			ini = albumPag.pagina * albumPag.porPagina;
			itens = lista.map((t) => novo(t.id, t.preview, t.title, (t.artist && t.artist.name) || curAlbum.artist,
				(t.album && t.album.cover) || curAlbum.cover, { indisp: !!t.indisponivel }));
		} else if (tbody.id === "t-artist-top") {
			ini = arMusicas.pagina * arMusicas.porPagina;
			itens = filaArtistaVisivel().map((x) => novo(x.id, x.url, x.titulo, x.artista, x.coverRemota));
		} else if (tbody.id === "t-favs") {
			const f = norm(favsState.filtro);
			ini = (favsState.page - 1) * PG;
			itens = favsState.faixas.filter((x) => !f || norm(x.nome + " " + (x.albumTitle || "")).includes(f)).map(doNome);
		} else if (tbody.id === "t-online-fav") {
			ini = (onFav.page - 1) * PG;
			itens = onFav.lista.map((id) => {
				const t = onFav.det.get(id) || {};
				return novo(id, t.preview, t.title, t.artist, t.cover, { localId: String(t.idLocal || onFav.locais[id] || "") });
			});
		} else return null;

		// A página visível mantém a ordem da tela e aproveita o que a linha já resolveu
		const rows = [...tbody.querySelectorAll("tr.row")];
		const bloco = itens.slice(ini, ini + rows.length);
		const tam = bloco.length;
		const tela = rows.map((r) => {
			const j = bloco.findIndex((x) => x && x.id === (r.dataset.id || ""));
			if (j < 0) return null;
			const x = bloco[j];
			bloco[j] = null;
			const m = montarItem(r);
			x.rowRef = r;
			x.preview = m.preview || x.preview;
			x.cover = m.cover || x.cover;
			return x;
		}).filter(Boolean);
		itens.splice(ini, tam, ...tela, ...bloco.filter(Boolean));

		itens = itens.filter((x) => !x.indisp && (x.preview || x.lazy));
		return itens.length ? itens : null;
	}

	const remontarFilaDaTabela = (row) => {
		if (!row) return;
		const tbody = row.closest("tbody");
		if (!tbody) return;
		const completa = filaCompleta(tbody);
		const pos = completa ? completa.findIndex((x) => x.rowRef === row) : -1;
		if (pos >= 0) {
			tocarFila(completa, pos);
			completarDetalhes(completa);
			return;
		}
		const soLocais = tbody.id === "lc-rows" && row.dataset.offline === "1";
		const rows = [...tbody.querySelectorAll("tr.row")].filter(
			(r) => r.dataset.preview && r.style.display !== "none" && (!soLocais || r.dataset.offline === "1")
		);
		const idx = rows.indexOf(row);
		tocarFila(rows.map(montarItem), idx);
	};

	let ytTok = 0;
	// YouTube: resolve a URL do áudio (youtubei.js no main) e grava no data-preview da linha
	async function resolverYoutube(row) {
		if (row.dataset.ytBusy === "1") return false;
		row.dataset.ytBusy = "1";
		row.style.opacity = "0.6";
		let r = null;
		try { r = await backend.youtubeStream(row.dataset.id); } catch (e) { r = { ok: false, error: e.message }; }
		row.style.opacity = "";
		delete row.dataset.ytBusy;
		if (!r || !r.ok || !r.data || !r.data.url) {
			mostrarErro(`Não foi possível tocar o vídeo do YouTube: ${(r && r.error) || "erro"}`);
			return false;
		}
		row.dataset.preview = r.data.url;
		return true;
	}

	function playRow(row) {
		if (!row || !row.dataset.preview) return;

		const idNaFila = row.dataset.id
			? fila.findIndex((x) => x.id === String(row.dataset.id) && x.rowRef === row)
			: -1;
		const previewNaFila = fila.findIndex((x) => x.rowRef === row);
		const idx = idNaFila >= 0 ? idNaFila : previewNaFila;

		if (idx >= 0) {
			filaIdx = idx;
			tocarItem(fila[filaIdx]);
			return;
		}

		remontarFilaDaTabela(row);
	}

	const shuffleFila = () => {
		if (!fila.length) return;
		const atual = fila[filaIdx];
		const resto = fila.filter((_, i) => i !== filaIdx);
		for (let i = resto.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[resto[i], resto[j]] = [resto[j], resto[i]];
		}
		fila = [atual, ...resto].filter(Boolean);
		filaIdx = 0;
		salvarFila();
	};

	const desfazerShuffle = () => {
		if (!filaFixa.length) return;
		const atual = fila[filaIdx];
		const idx = filaFixa.findIndex(
			(x) => x.id === atual?.id && x.preview === atual?.preview
		);
		fila = filaFixa.slice();
		filaIdx = idx >= 0 ? idx : 0;
		salvarFila();
	};

	// ---- Capas da fila: busca pelo ID da faixa só quando o item aparece na tela ----
	async function capaDoItem(item) {
		if (item.cover) return item.cover;
		let url = item.albumId ? await capaLocal("album", item.albumId) : "";
		if (!url && item.id && backend.trackInfo) {
			try {
				const r = await backend.trackInfo(item.id);
				const al = r && r.ok && r.data && r.data.album;
				if (al && al.id) {
					item.albumId = String(al.id);
					url = (await backend.libraryCover?.("album", al.id)) || al.cover_medium || al.cover || "";
				}
			} catch (e) { /* sem conexão: tenta de novo na próxima vez que aparecer */ }
		}
		if (url) item.cover = url;
		return url;
	}

	const capasPendentes = new WeakMap();
	const capaObserver = new IntersectionObserver((entradas) => {
		entradas.forEach(({ target, isIntersecting }) => {
			const p = capasPendentes.get(target);
			if (!p) return;
			clearTimeout(p.timer);
			if (!isIntersecting) return;
			// pequena espera: quem só passou voando na rolagem não gera requisição
			p.timer = setTimeout(async () => {
				const url = await capaDoItem(p.item);
				if (!url) return;
				target.style.background = bgCapa(url);
				capaObserver.unobserve(target);
				capasPendentes.delete(target);
				if (curItem === p.item) {
					document.getElementById("np-cover").style.background = bgCapa(url);
					if (backend.playerCapa) backend.playerCapa(url);
				}
			}, 150);
		});
	});

	function observarCapa(el, item) {
		capasPendentes.set(el, { item, timer: 0 });
		capaObserver.observe(el);
	}

	// ---- Fila de reprodução (painel no app grande): faixa atual + as que vêm a seguir ----
	const filaPanel = document.getElementById("fila-panel");
	const filaBtn = document.getElementById("b-fila");

	// ---- Filtro da fila (app grande e mini) ----
	const normFiltro = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
	const itemCasa = (item, q) => normFiltro((item.title || "") + " " + (item.artist || "")).includes(q);

	function ligarFiltroFila(inp, btn, aoMudar) {
		if (!inp) return;
		const sync = () => { if (btn) btn.hidden = !inp.value; };
		inp.addEventListener("input", () => { sync(); aoMudar(); });
		inp.addEventListener("keydown", (e) => {
			if (e.key === "Escape" && inp.value) { e.stopPropagation(); inp.value = ""; sync(); aoMudar(); }
		});
		btn?.addEventListener("click", () => { inp.value = ""; sync(); aoMudar(); inp.focus(); });
	}
	function limparFiltro(inp) {
		if (!inp || !inp.value) return;
		inp.value = "";
		const b = document.getElementById(inp.id + "-x");
		if (b) b.hidden = true;
	}

	function filaPanelItem(item, idx, atual) {
		const el = document.createElement("div");
		el.className = "ml-item" + (atual ? " on" : "");

		const n = document.createElement("span");
		n.className = "ml-n";
		n.textContent = String(idx + 1);

		const cv = document.createElement("div");
		cv.className = "ml-cv";
		const urlLive = item.cover || (item.rowRef && item.rowRef.isConnected ? urlDeBg(item.rowRef.querySelector(".t-cv .cv")?.style.backgroundImage) : "");
		cv.style.background = bgCapa(urlLive) || grad(1);
		if (!urlLive) observarCapa(cv, item);

		const meta = document.createElement("div");
		meta.className = "ml-meta";
		const b = document.createElement("b");
		b.textContent = item.title || "—";
		const sm = document.createElement("small");
		sm.textContent = item.artist || "";
		meta.append(b, sm);

		el.append(n, cv, meta);
		el.addEventListener("click", () => {
			limparFiltro(document.getElementById("fp-q"));
			filaIdx = idx;
			filaPanelRender();
			tocarItem(fila[filaIdx]);
		});
		return el;
	}

	function filaPanelRender() {
		if (!filaPanel || !filaPanel.classList.contains("on")) return;
		const body = document.getElementById("fp-body");
		const cont = document.getElementById("fp-count");
		body.textContent = "";

		if (!fila.length || filaIdx < 0) {
			if (cont) cont.textContent = "";
			const v = document.createElement("div");
			v.className = "ml-vazio";
			v.textContent = "Nada na fila. Dê play em uma faixa.";
			body.appendChild(v);
			return;
		}

		const restantes = fila.length - filaIdx - 1;
		if (cont) cont.textContent = restantes > 0 ? `${restantes} a seguir` : "última da fila";

		const qf = normFiltro(document.getElementById("fp-q")?.value);
		if (qf) {
			let n = 0;
			fila.forEach((item, i) => {
				if (!itemCasa(item, qf)) return;
				n++;
				body.appendChild(filaPanelItem(item, i, i === filaIdx));
			});
			if (cont) cont.textContent = `${n} de ${fila.length}`;
			if (!n) {
				const v = document.createElement("div");
				v.className = "ml-vazio";
				v.textContent = "Nada encontrado";
				body.appendChild(v);
			}
			return;
		}

		const sec1 = document.createElement("div");
		sec1.className = "fp-sec";
		sec1.textContent = "Tocando agora";
		body.append(sec1, filaPanelItem(fila[filaIdx], filaIdx, true));

		const sec2 = document.createElement("div");
		sec2.className = "fp-sec";
		sec2.textContent = "A seguir";
		body.appendChild(sec2);

		if (restantes <= 0) {
			const v = document.createElement("div");
			v.className = "ml-vazio";
			v.textContent = "Nenhuma faixa a seguir";
			body.appendChild(v);
		} else {
			for (let i = filaIdx + 1; i < fila.length; i++) body.appendChild(filaPanelItem(fila[i], i, false));
		}
	}

	function setFilaPanel(ativo) {
		if (!filaPanel) return;
		filaPanel.classList.toggle("on", ativo);
		filaBtn?.classList.toggle("on", ativo);
		if (ativo) filaPanelRender();
	}

	ligarFiltroFila(document.getElementById("fp-q"), document.getElementById("fp-q-x"), () => filaPanelRender());
	filaBtn?.addEventListener("click", () => setFilaPanel(!filaPanel.classList.contains("on")));
	document.getElementById("fp-close")?.addEventListener("click", () => setFilaPanel(false));
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && filaPanel && filaPanel.classList.contains("on")) setFilaPanel(false);
	});

	function step(dir) {
		if (!fila.length) return;
		filaIdx = (filaIdx + dir + fila.length) % fila.length;
		tocarItem(fila[filaIdx]);
	}

	const bShuffle = document.getElementById("b-shuffle");
	const bRepeat = document.getElementById("b-repeat");
	const bPlay = document.getElementById("b-play");

	bShuffle.addEventListener("click", () => {
		const on = bShuffle.classList.toggle("on");
		if (on) shuffleFila();
		else desfazerShuffle();
		filaPanelRender();
	});

	bRepeat.addEventListener("click", () => {
		const on = bRepeat.classList.toggle("on");
		audio.loop = on;
	});

	bPlay.addEventListener("click", () => {
		if (!fila.length) {
			const tbody =
				document.querySelector(".view.on table.tracks tbody") ||
				document.getElementById("t-results");
			if (!tbody) return;
			const completa = filaCompleta(tbody);
			if (completa) {
				tocarFila(completa, 0);
				completarDetalhes(completa);
				return;
			}
			const rows = [...tbody.querySelectorAll("tr.row")].filter((r) => r.dataset.preview);
			if (!rows.length) return;
			tocarFila(rows.map(montarItem), 0);
			return;
		}
		if (!audio.src) {
			tocarItem(fila[Math.max(0, filaIdx)]);
			return;
		}
		audio.paused ? safePlay() : audio.pause();
	});
	document.getElementById("b-prev").addEventListener("click", () => step(-1));
	document.getElementById("b-next").addEventListener("click", () => step(1));

	// botões da miniatura da barra de tarefas (Windows)
	if (backend.onPlayerCmd) {
		backend.onPlayerCmd((cmd) => {
			if (backend.log) backend.log("info", "thumbar: comando recebido no renderer: " + cmd);
			if (cmd === "prev") step(-1);
			else if (cmd === "next") step(1);
			else if (cmd === "toggle") bPlay.click();
		});
	}

	audio.addEventListener("play", () => {
		if (backend.playerEstado) backend.playerEstado(true);
		uPlay.setAttribute("href", "#i-pause");
		const mp = document.getElementById("mp-u-play");
		if (mp) mp.setAttribute("href", "#i-pause");
	});
	audio.addEventListener("pause", () => {
		if (backend.playerEstado) backend.playerEstado(false);
		uPlay.setAttribute("href", "#i-play");
		const mp = document.getElementById("mp-u-play");
		if (mp) mp.setAttribute("href", "#i-play");
	});
	audio.addEventListener("ended", () => step(1));

	/* ===== Histórico de reprodução (alimenta a aba Início) =====
		Conta uma escuta quando o ouvinte passou de min(30s, 50% da faixa) realmente tocando (pular não conta) */
	const hist = { item: null, acc: 0, last: 0, gravado: false, ts: 0, enviado: 0, seq: 0 };

	function histEnviarSegs() {
		if (!hist.gravado || !hist.ts || !backend.histSegs) return;
		const s = Math.round(hist.acc);
		if (s - hist.enviado < 2) return;
		hist.enviado = s;
		backend.histSegs({ ts: hist.ts, s }).catch(() => { });
	}

	function histIniciar(item) {
		histEnviarSegs();
		hist.seq++;
		hist.item = item && item.id ? item : null;
		hist.acc = 0;
		hist.last = 0;
		hist.gravado = false;
		hist.ts = 0;
		hist.enviado = 0;
		hmMarcarTocando();
	}

	function histGravar() {
		const it = hist.item;
		if (!it || hist.gravado || !backend.histAdd) return;
		hist.gravado = true;
		const seq = hist.seq;
		const dur = isFinite(audio.duration) ? audio.duration : 0;
		backend
			.histAdd({
				id: it.id,
				title: it.title,
				artist: it.artist,
				cover: it.cover,
				dur,
				o: /^file:/i.test(it.preview || "") ? 1 : 0,
				ts: Date.now(),
				s: hist.acc,
			})
			.then((r) => {
				if (!r || !r.ok || seq !== hist.seq) return;
				hist.ts = r.ts;
				hist.enviado = Math.round(hist.acc);
				hmAposGravar();
			})
			.catch(() => { });
	}

	audio.addEventListener("timeupdate", () => {
		if (!hist.item) return;
		const t = audio.currentTime;
		const d = t - hist.last;
		if (d > 0 && d < 1.5 && !audio.paused) hist.acc += d;
		hist.last = t;
		if (!hist.gravado) {
			const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 30;
			if (hist.acc >= Math.min(30, dur * 0.5)) histGravar();
		}
	});
	audio.addEventListener("pause", histEnviarSegs);
	audio.addEventListener("ended", histEnviarSegs);
	window.addEventListener("beforeunload", histEnviarSegs);
	audio.addEventListener("loadedmetadata", () => {
		tDur.textContent = fmtT(audio.duration);
		if (mpTempo) mpTempo.textContent = `${fmtT(audio.currentTime)} / ${fmtT(audio.duration)}`;
	});
	audio.addEventListener("timeupdate", () => {
		if (!seeking) {
			tCur.textContent = fmtT(audio.currentTime);
			if (audio.duration) {
				seek.value = (audio.currentTime / audio.duration) * 1000;
				fill(seek);
			}
		}
		if (!mpSeeking && audio.duration) {
			mpSeek.value = (audio.currentTime / audio.duration) * 1000;
			fill(mpSeek);
		}
		if (mpTempo) mpTempo.textContent = `${fmtT(audio.currentTime)} / ${fmtT(audio.duration)}`;
	});
	audio.addEventListener("error", () => {
		const er = audio.error;
		try { backend.log && backend.log("warn", `audio error code=${er && er.code} msg=${er && er.message} src=${String(audio.src).slice(0, 140)}`); } catch (x) { }
		if (/googlevideo\.com|dtmedia:\/\/ytcache/i.test(String(audio.src))) {
			// YouTube: nunca pula para a próxima (evita laço infinito de erros)
			document.getElementById("np-artist").textContent = "YouTube: não foi possível reproduzir esta faixa";
			audio.pause();
			const itErr = fila[filaIdx];
			if (itErr && itErr.rowRef && itErr.rowRef.dataset) itErr.rowRef.dataset.preview = ""; // resolve de novo no próximo clique
			return;
		}
		document.getElementById("np-artist").textContent = "Preview indisponível (buscando…)";
		if (fila.length > 1) step(1);
	});

	seek.addEventListener("input", () => {
		fill(seek);
		seeking = true;
		if (audio.duration) tCur.textContent = fmtT((seek.value / 1000) * audio.duration);
	});
	seek.addEventListener("change", () => {
		if (audio.duration) audio.currentTime = (seek.value / 1000) * audio.duration;
		seeking = false;
	});

	if (mpSeek) {
		mpSeek.addEventListener("input", () => {
			fill(mpSeek);
			mpSeeking = true;
			if (audio.duration && mpTempo) {
				mpTempo.textContent = `${fmtT((mpSeek.value / 1000) * audio.duration)} / ${fmtT(audio.duration)}`;
			}
		});
		mpSeek.addEventListener("change", () => {
			if (audio.duration) audio.currentTime = (mpSeek.value / 1000) * audio.duration;
			mpSeeking = false;
		});
	}

	const syncVolIcon = () => {
		const muted = audio.muted || audio.volume === 0;
		const href = muted ? "#i-mute" : "#i-vol";
		uVol.setAttribute("href", href);
		if (mpUVol) mpUVol.setAttribute("href", href);
	};

	vol.addEventListener("input", () => {
		fill(vol);
		audio.volume = vol.value / 100;
		audio.muted = false;
		if (mpVol) {
			mpVol.value = vol.value;
			fill(mpVol);
		}
		syncVolIcon();
	});

	if (mpVol) {
		mpVol.addEventListener("input", () => {
			fill(mpVol);
			audio.volume = mpVol.value / 100;
			audio.muted = false;
			vol.value = mpVol.value;
			fill(vol);
			syncVolIcon();
		});
	}

	document.getElementById("b-mute").addEventListener("click", () => {
		audio.muted = !audio.muted;
		syncVolIcon();
	});

	document.getElementById("mp-mute")?.addEventListener("click", () => {
		audio.muted = !audio.muted;
		syncVolIcon();
	});

	["t-results", "t-artist-top", "t-album", "lc-rows", "t-favs"].forEach((id) => {
		const el = document.getElementById(id);
		if (!el) return;
		el.addEventListener("click", (e) => {
			if (e.target.closest(".dl") || e.target.closest(".artist-link") || e.target.closest(".album-link") || e.target.closest(".lc-link") || e.target.closest(".lc-mais")) return;
			if (e.target.closest(".fav-btn")) return;
			if (e.target.closest(".pl-add")) return;
			const row = e.target.closest("tr.row");
			const tokYt = ++ytTok; // qualquer clique invalida resoluções de YouTube ainda pendentes
			if (row && row.dataset.yt === "1" && !row.dataset.preview) {
				resolverYoutube(row).then((ok) => { if (ok && tokYt === ytTok) playRow(row); });
				return;
			}
			if (!row || !row.dataset.preview) return;
			if (row === curRow && audio.src) audio.paused ? safePlay() : audio.pause();
			else playRow(row);
		});
	});

	/* ==========================================================================
		SISTEMA: resumo da biblioteca
		========================================================================== */
	let resumoBusy = false;
	let resumoEm = 0;
	async function carregarResumoSistema(forcar = false) {
		const box = document.getElementById("sys-resumo");
		if (!box || !backend.systemResumo || resumoBusy) return;
		if (!forcar && Date.now() - resumoEm < 30000 && box.dataset.ok === "1") return;
		resumoBusy = true;
		box.dataset.ok = "";
		box.innerHTML = '<small style="color:var(--mut)">Calculando resumo...</small>';
		let r = null;
		try { r = await backend.systemResumo(); } catch (e) { r = null; }
		resumoBusy = false;
		if (!r) { box.innerHTML = '<small style="color:var(--mut)">Não foi possível gerar o resumo.</small>'; return; }
		if (r.semBase) { box.innerHTML = '<small style="color:var(--mut)">Escolha a pasta base para ver o resumo.</small>'; return; }
		resumoEm = Date.now();
		box.dataset.ok = "1";

		const nf = (n) => Number(n || 0).toLocaleString("pt-BR");
		const bytesFmt = (b) => {
			const u = ["B", "KB", "MB", "GB", "TB"];
			let i = 0, v = Number(b || 0);
			while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
			return `${v.toLocaleString("pt-BR", { maximumFractionDigits: i > 1 ? 2 : 0 })} ${u[i]}`;
		};
		const horas = (s) => {
			const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
			return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h ${m}min` : `${h}h ${m}min`;
		};
		const card = (v, l, warn, fix, fix2) => `<div class="sys-card${warn ? " warn" : ""}"><b>${esc(String(v))}</b><span>${esc(l)}</span>${warn && fix ? `<button type="button" class="btn-ghost sys-fix" data-fix="${fix}">Corrigir</button>` : ""}${warn && fix2 ? `<button type="button" class="btn-ghost sys-fix" data-fix="${fix2.tipo}">${esc(fix2.rotulo)}</button>` : ""}</div>`;
		const sec = (t, inner) => `<div class="sys-sec"><h3>${esc(t)}</h3>${inner}</div>`;
		const grid = (cards) => `<div class="sys-grid">${cards.join("")}</div>`;
		const lista = (rows) => `<div class="sys-list">${rows.map(([a, b]) => `<div><span>${esc(a)}</span><span>${esc(b)}</span></div>`).join("")}</div>`;

		const d = r.disco || {}, du = r.duracao || {}, ar = r.artistas || {}, al = r.albuns || {}, pl = r.playlists || {};
		const ix = r.indice || {}, cp = r.capas || {}, sa = r.saude || {}, ap = r.app || {};
		const exts = Object.entries(d.porExt || {}).sort((a, b) => b[1] - a[1]).map(([e, n]) => `${e.toUpperCase()}: ${nf(n)}`).join("  ·  ");

		const html = [
			sec("Biblioteca", grid([
				card(nf(d.faixas), "músicas no disco"),
				card(nf(ar.total), "artistas"),
				card(nf(al.total), "álbuns"),
				card(nf(pl.total), "playlists"),
				card(nf(r.favoritas), "favoritas"),
				card(nf(pl.faixas), "faixas em playlists"),
			])),
			sec("Espaço e duração", grid([
				card(bytesFmt(d.bytes), "tamanho da biblioteca"),
				card(bytesFmt(d.mediaBytes), "tamanho médio por faixa"),
				card(horas(du.segundos || 0), "duração total"),
				card(exts || "—", "formatos"),
			])),
			sec("Pendências e saúde", grid([
				card(nf(al.pendentes), "álbuns registrados pendentes" + (al.pendentesDet ? ` (${nf(al.pendentesDet.parciais)} incompletos · ${nf(al.pendentesDet.aguardando)} aguardando faixas · ${nf(al.pendentesDet.completos)} sem resposta da API)` : ""), al.pendentes > 0, "albuns-pendentes", al.pendentesDet && al.pendentesDet.parciais > 0 ? { tipo: "albuns-parcial", rotulo: "Fechar como parcial" } : null),
				card(nf(al.duplicados), "álbuns com nome duplicado", al.duplicados > 0, "albuns-duplicados"),
				card(nf(al.orfaos), "álbuns sem faixa no disco", al.orfaos > 0, "albuns-orfaos"),
				card(nf(pl.vazias), "playlists vazias", pl.vazias > 0, "playlists-vazias"),
				card(nf(sa.faixasFaltandoNosM3u8), "faixas dos .m3u8 faltando no disco", sa.faixasFaltandoNosM3u8 > 0, "faixas-faltando"),
				card(nf(sa.m3u8SemExtinf), ".m3u8 sem duração (#EXTINF)", sa.m3u8SemExtinf > 0, "m3u8-sem-extinf"),
				card(nf(cp.faltando) + " / " + nf(cp.total), "capas faltando / registradas", cp.faltando > 0, "capas"),
				card(nf(r.fila && r.fila.pendentes), "downloads pendentes na fila", r.fila && r.fila.pendentes > 0, "fila"),
			])),
			sec("Faixas defeituosas", '<div id="sys-defeitos"><small style="color:var(--mut)">Verificando...</small></div>'),
			sec("Índice de faixas", grid([
				card(nf(ix.total), "faixas indexadas"),
				card(nf(ix.offline), "disponíveis offline"),
				card(nf(ix.semAlbumId), "sem ID de álbum", ix.semAlbumId > 0, "ids"),
				card(nf(ix.semArtistId), "sem ID de artista", ix.semArtistId > 0, "ids"),
				card(nf(ix.processadas), "downloads processados"),
			])),
			(ar.top && ar.top.length)
				? sec("Top 5 artistas", lista(ar.top.map((a) => [a.nome, `${nf(a.faixas)} faixas · ${bytesFmt(a.bytes)}`])))
				: "",
			(pl.top && pl.top.length)
				? sec("Maiores playlists", lista(pl.top.map((p) => [p.nome, `${nf(p.faixas)} faixas`])))
				: "",
			sec("Aplicativo", lista([
				["Versão", ap.versao || "—"],
				["Servidor", r.servidor ? (r.servidor.rodando ? `rodando${r.servidor.porta ? " (porta " + r.servidor.porta + ")" : ""}` : "parado") : "—"],
				["Pasta base", r.base || "—"],
				["Dados do app", ap.dados || "—"],
				["Arquivo de log", ap.log || "—"],
				["Memória (app)", ap.memoriaMB ? ap.memoriaMB + " MB" : "—"],
				["Aberto há", ap.ativoSeg ? horas(ap.ativoSeg) : "—"],
				["Electron / Chrome / Node", `${ap.electron || "?"} / ${ap.chrome || "?"} / ${ap.node || "?"}`],
				["Sistema", ap.plataforma || "—"],
				["Resumo calculado em", `${nf(r.ms)} ms`],
			])),
		].join("");
		box.innerHTML = html;
		carregarDefeitosSistema();
	}

	// Faixas defeituosas: referência existe, mas o arquivo está ausente ou minúsculo/corrompido
	async function carregarDefeitosSistema() {
		const el = document.getElementById("sys-defeitos");
		if (!el) return;
		if (!backend.faixasDiagnostico) { el.innerHTML = ""; return; }
		let r = null;
		try { r = await backend.faixasDiagnostico(); } catch (e) { r = null; }
		if (!el.isConnected) return;
		if (!r || !r.ok) { el.innerHTML = `<small style="color:var(--mut)">${esc((r && r.error) || "Não foi possível verificar.")}</small>`; return; }
		const nf = (n) => Number(n || 0).toLocaleString("pt-BR");
		const it = r.itens || [];
		const c = (o) => it.filter((i) => i.origem === o).length;
		const card = (v, l, warn) => `<div class="sys-card${warn ? " warn" : ""}"><b>${esc(String(v))}</b><span>${esc(l)}</span></div>`;
		el.innerHTML = `<div class="sys-grid">${[
			card(nf(it.length), "faixas defeituosas", it.length > 0),
			card(nf(c("deezer")), "podem ser baixadas da Deezer"),
			card(nf(c("youtube")), "podem ser baixadas do YouTube"),
			card(nf(c("nenhuma")), "sem como rebaixar (YouTube sem id do vídeo)", c("nenhuma") > 0),
			card(r.rede ? "online" : "offline", r.rede ? "conexão" : "conexão (só diagnóstico, sem rebaixar)", !r.rede),
		].join("")}</div>${it.length ? '<button type="button" class="btn-ghost sys-rep" style="margin-top:10px">Reparar...</button>' : ""}`;
	}

	// Modal com a lista antes de agir; nada é removido sem esta confirmação
	async function abrirReparoFaixas() {
		let r = null;
		try { r = await backend.faixasDiagnostico(); } catch (e) { r = null; }
		if (!r || !r.ok) { mostrarErro((r && r.error) || "Não foi possível diagnosticar."); return; }
		const it = r.itens || [];
		if (!it.length) { mostrarToast("Nenhuma faixa defeituosa."); return; }
		const motivo = { ausente: "arquivo ausente", zerado: "arquivo vazio/corrompido" };
		const nome = (i) => `${i.artista ? i.artista + " — " : ""}${i.nome}`;
		const rebaixar = it.filter((i) => i.origem !== "nenhuma");
		const sem = it.filter((i) => i.origem === "nenhuma");
		const linha = (i, chk) => `<label class="rep-row">${chk ? `<input type="checkbox" data-id="${esc(i.id)}">` : ""}<span>${esc(nome(i))}</span><small>${esc(motivo[i.motivo] || i.motivo)} · ${esc(i.fontes.join(", "))}${i.origem === "youtube" ? " · YouTube" : i.origem === "deezer" ? " · Deezer" : ""}</small></label>`;
		let m = document.getElementById("m-reparo");
		if (m) m.remove();
		m = document.createElement("div");
		m.className = "modal on";
		m.id = "m-reparo";
		m.innerHTML = `<div class="modal-box wide">
			<h2>Reparar faixas defeituosas</h2>
			${r.rede ? "" : '<p style="color:#facc15">Sem conexão: só dá para ver a lista, o reparo fica desabilitado.</p>'}
			<p>Serão baixadas de novo (${rebaixar.length}). Arquivos vazios/corrompidos listados são substituídos. Faixas que a Deezer informar como retiradas têm a referência removida (índice, .m3u8 e Início). Erro de rede nunca remove nada.</p>
			<div class="rep-lista">${rebaixar.map((i) => linha(i, false)).join("") || "<small>Nenhuma.</small>"}</div>
			${sem.length ? `<p style="margin-top:12px">Sem como rebaixar (${sem.length}): marque as que quer remover da biblioteca.</p><div class="rep-lista">${sem.map((i) => linha(i, true)).join("")}</div>` : ""}
			<div class="modal-acts">
				<button type="button" class="btn-ghost" id="m-reparo-cancel">Cancelar</button>
				<button type="button" class="dl" id="m-reparo-ok"${r.rede ? "" : " disabled"}>Reparar</button>
			</div>
		</div>`;
		document.body.appendChild(m);
		const fechar = () => { m.remove(); document.removeEventListener("keydown", onKey); };
		const onKey = (e) => { if (e.key === "Escape") fechar(); };
		document.addEventListener("keydown", onKey);
		m.addEventListener("click", (e) => { if (e.target === m) fechar(); });
		m.querySelector("#m-reparo-cancel").addEventListener("click", fechar);
		const ok = m.querySelector("#m-reparo-ok");
		ok.addEventListener("click", async () => {
			const ids = [...m.querySelectorAll("input[type=checkbox]:checked")].map((x) => x.dataset.id);
			ok.disabled = true;
			ok.textContent = "Reparando...";
			let res;
			try { res = await backend.faixasReparar(ids); } catch (e) { res = { ok: false, error: e && e.message ? e.message : String(e) }; }
			fechar();
			if (res && res.ok) mostrarToast(res.msg || "Reparo iniciado");
			else mostrarErro((res && res.error) || "Não foi possível reparar.");
			carregarResumoSistema(true);
			if (typeof carregarInicio === "function") carregarInicio(true);
		});
	}
	document.getElementById("sys-resumo")?.addEventListener("click", (e) => {
		const bt = e.target.closest(".sys-rep");
		if (bt && !bt.disabled) abrirReparoFaixas();
	});
	{
		const bt = document.getElementById("sys-refresh");
		if (bt) bt.addEventListener("click", () => carregarResumoSistema(true));
	}

	// Botões "Corrigir" dos cards (delegação: o resumo é redesenhado a cada atualização)
	const CORRECOES_COM_CONFIRMACAO = {
		"albuns-parcial": { titulo: "Fechar álbuns como parcial", msg: "Os álbuns incompletos mantêm o .m3u8 com as faixas que existem no disco e saem da lista de pendentes. Se uma faixa faltante for baixada depois, o álbum não será completado sozinho.", textoOk: "Fechar como parcial" },
		"albuns-orfaos": { titulo: "Remover álbuns sem faixa", msg: "Os .m3u8 de álbuns que não têm nenhuma faixa no disco serão apagados. As músicas não são afetadas.", textoOk: "Remover" },
		"playlists-vazias": { titulo: "Remover playlists vazias", msg: "As playlists sem nenhuma faixa serão apagadas.", textoOk: "Remover" },
		"faixas-faltando": { titulo: "Limpar faixas faltando", msg: "As linhas dos .m3u8 (álbuns e playlists) que apontam para arquivos que não existem mais serão removidas. As músicas no disco não são afetadas.", textoOk: "Limpar" },
	};
	document.getElementById("sys-resumo")?.addEventListener("click", async (e) => {
		const bt = e.target.closest(".sys-fix");
		if (!bt || bt.disabled) return;
		const tipo = bt.dataset.fix;
		const conf = CORRECOES_COM_CONFIRMACAO[tipo];
		if (conf && !(await pedirConfirmacao(conf))) return;
		const rotulo = bt.textContent;
		bt.disabled = true;
		bt.textContent = "Processando...";
		try {
			let r;
			if (tipo === "fila") {
				if (!(await garantirSessao())) { bt.disabled = false; bt.textContent = rotulo; return; }
				const x = await backend.filaRetomar();
				clearTimeout(pollTimer);
				pollQueue();
				r = { ok: !x || x.ok !== false, msg: `Fila retomada (${(x && x.n) || 0} pendente(s)).` };
			} else {
				r = await backend.systemCorrigir(tipo);
			}
			if (r && r.ok) mostrarToast(r.msg || "Correção concluída");
			else mostrarErro((r && r.error) || "Não foi possível corrigir.");
		} catch (err) {
			mostrarErro("Falha ao corrigir: " + (err && err.message ? err.message : err));
		}
		bt.disabled = false;
		bt.textContent = rotulo;
		carregarResumoSistema(true);
	});

	/* ==========================================================================
		08. BUSCA
		========================================================================== */
	const q = document.getElementById("q");
	let searchTimer;
	let searchAbort = null;

	// Busca só ao confirmar (Enter / sair do campo), não a cada tecla
	q.addEventListener("change", () => {
		clearTimeout(searchTimer);
		if (searchAbort) searchAbort.abort();
		doSearch();
	});
	// Botão "x" do campo de busca (limpar)
	q.addEventListener("search", () => {
		if (!q.value.trim()) {
			if (searchAbort) searchAbort.abort();
			doSearch();
		}
	});

	// Fonte da busca: Local | Deezer | YouTube (migra o antigo "busca-local")
	let buscaFonte = "deezer";
	try {
		const salvo = localStorage.getItem("busca-fonte");
		if (["local", "deezer", "youtube"].includes(salvo)) buscaFonte = salvo;
		else if (localStorage.getItem("busca-local") === "1") buscaFonte = "local";
	} catch (e) { }
	const radiosFonte = document.querySelectorAll('input[name="q-fonte"]');
	radiosFonte.forEach((r) => {
		r.checked = r.value === buscaFonte;
		r.addEventListener("change", () => {
			if (!r.checked) return;
			buscaFonte = r.value;
			try { localStorage.setItem("busca-fonte", buscaFonte); } catch (e) { }
			clearTimeout(searchTimer);
			if (q.value.trim()) doSearch();
		});
	});

	// Cache das faixas dos .m3u8 (álbuns + playlists)
	let localIdx = { t: 0, itens: [] };
	async function faixasLocais() {
		if (Date.now() - localIdx.t < 15000 && localIdx.itens.length) return localIdx.itens;
		const lib = backend.biblioteca ? await backend.biblioteca() : null;
		const albumPorId = new Map(((lib && lib.albums) || []).map((a) => [String(a.albumId), { title: a.title, rel: a.rel }]));
		const fontes = [
			...((lib && lib.albums) || []).map((a) => ({ rel: a.rel, titulo: a.title, ehPl: false })),
			...((lib && lib.playlists) || []).map((p) => ({ rel: p.rel, titulo: p.title, ehPl: true })),
		];
		const mapa = new Map();
		let lote = {};
		try { lote = backend.faixasLote ? await backend.faixasLote(fontes.map((x) => x.rel)) : {}; } catch (e) { }
		for (const fo of fontes) {
			const fs2 = lote[fo.rel] || [];
			for (const f of fs2) {
				if (!f.url) continue;
				const chave = f.id ? "i" + f.id : "u" + f.url;
				let it = mapa.get(chave);
				if (!it) {
					const sep = f.nome.indexOf(" - ");
					it = {
						id: f.id || "",
						title: f.title || (sep > 0 ? f.nome.slice(sep + 3) : f.nome),
						artist: f.artistName || (sep > 0 ? f.nome.slice(0, sep) : ""),
						album: f.albumTitle || (albumPorId.get(String(f.albumId)) || {}).title || "",
						albumRel: (albumPorId.get(String(f.albumId)) || {}).rel || "",
						albumId: f.albumId || "",
						artistId: f.artistId || "",
						url: f.url,
						playlists: [],
					};
					mapa.set(chave, it);
				}
				if (!fo.ehPl && !it.albumRel) { it.albumRel = fo.rel; if (!it.album) it.album = fo.titulo; }
				if (fo.ehPl && !it.playlists.some((p) => p.rel === fo.rel)) it.playlists.push({ titulo: fo.titulo, rel: fo.rel });
			}
		}
		const itens = [...mapa.values()];
		localIdx = { t: Date.now(), itens };
		return itens;
	}

	document.getElementById("t-results").addEventListener("click", (e) => {
		const mais = e.target.closest(".lc-mais");
		if (mais) {
			const td = mais.closest("td");
			td.innerHTML = (td._pls || [])
				.map((p) => `<span class="lc-link" data-rel="${esc(p.rel)}" data-titulo="${esc(p.titulo)}" style="cursor:pointer;text-decoration:underline dotted">${esc(p.titulo)}</span>`)
				.join(" · ");
			return;
		}
		const link = e.target.closest(".lc-link");
		if (!link) return;
		const row = link.closest("tr.row");
		abrirLocal(link.dataset.rel, link.dataset.titulo, "search", {
			tocarId: row ? row.dataset.id : "",
			tocarUrl: row ? row.dataset.preview : "",
		});
	});

	function colunaPlaylists(on) {
		const th = document.getElementById("th-pl");
		if (th) th.style.display = on ? "" : "none";
	}

	async function doSearchLocal(term, body, signal) {
		let itens = [];
		try { itens = await faixasLocais(); } catch (e) { }
		if (signal.aborted || q.value.trim() !== term) return;
		const chaves = term.split(/\s+/).map((w) => norm(w)).filter(Boolean);
		const achadas = itens
			.filter((it) => {
				const alvo = norm(`${it.title} ${it.artist} ${it.album} ${it.playlists.map((p) => p.titulo).join(" ")}`);
				return chaves.every((c) => alvo.includes(c));
			})
			.slice(0, 200);
		if (!achadas.length) {
			body.innerHTML = `<tr><td colspan="8" style="color:var(--mut);padding:20px">Nenhum resultado local.</td></tr>`;
			return;
		}
		body.innerHTML = achadas
			.map((it, i) =>
				rowHTML({
					n: i + 1,
					id: it.id,
					title: esc(it.title),
					artist: esc(it.artist),
					artistId: it.artistId,
					linkArtist: !!it.artistId,
					album: esc(it.album),
					preview: it.url,
					showDur: false,
					badge: typeTag("mp3"),
					seed: i + 2,
					origem: "local",
				})
			)
			.join("");
		// Álbum e Playlists clicáveis: abrem a lista local e tocam a faixa clicada
		const lk = (tipo, rel, titulo) =>
			`<span class="lc-link" data-rel="${esc(rel)}" data-titulo="${esc(titulo)}" style="cursor:pointer;text-decoration:underline dotted">${esc(titulo)}</span>`;
		body.querySelectorAll("tr.row").forEach((tr, i) => {
			const it = achadas[i];
			if (it.albumRel && it.album) tr.cells[3].innerHTML = lk("album", it.albumRel, it.album);
			const pls = it.playlists;
			let html = '<span style="color:var(--mut)">—</span>';
			if (pls.length) {
				const chip = pls.length > 1
					? ` <span class="tag lc-mais" title="${esc(pls.map((p) => p.titulo).join("\n"))}" style="cursor:pointer">+${pls.length - 1}</span>`
					: "";
				html = lk("pl", pls[0].rel, pls[0].titulo) + chip;
			}
			const td = document.createElement("td");
			td.className = "col-pl";
			td.innerHTML = html;
			td._pls = pls;
			tr.cells[3].after(td);
		});
		colunaPlaylists(true);
		applySearchFilter();
		marcarTocando();

		// Capas locais (sem fallback online)
		if (backend.libraryCover) {
			const rows = [...body.querySelectorAll("tr.row")];
			for (let i = 0; i < rows.length; i++) {
				const aid = achadas[i].albumId;
				if (!aid) continue;
				let url = coverCache.get(`album:${aid}`) || "";
				if (!url) {
					try { url = (await backend.libraryCover("album", aid)) || ""; } catch (e) { url = ""; }
					if (url) coverCache.set(`album:${aid}`, url);
				}
				if (signal.aborted) return;
				const cv = rows[i].querySelector(".t-cv .cv");
				if (url && cv) cv.style.background = `url("${url}") center/cover`;
			}
		}
	}

	async function doSearchYoutube(term, body, signal) {
		const msg = (txt) => {
			body.innerHTML = `<tr><td colspan="8" style="color:var(--mut);padding:20px">${txt}</td></tr>`;
		};
		if (!backend.searchYoutube) return msg("Busca no YouTube indisponível.");
		let r;
		try { r = await backend.searchYoutube(term); } catch (e) { r = { ok: false, error: e.message }; }
		if (signal.aborted || q.value.trim() !== term) return;
		if (!r || !r.ok) return msg(`Não foi possível buscar no YouTube (${esc((r && r.error) || "erro")})`);
		const vids = r.data || [];
		if (!vids.length) return msg("Nenhum resultado no YouTube.");
		vids.forEach((v) => { if (v.channel_id) ytCanais.set(String(v.id), v.channel_id); });
		body.innerHTML = vids
			.map((v, i) =>
				rowHTML({
					n: i + 1,
					id: v.id,
					title: esc(v.title),
					artist: esc(v.artist),
					album: "—",
					cover: esc(v.img_url),
					showDur: false,
					badge: typeTag("mp3"),
					seed: i + 2,
					origem: "youtube",
				})
			)
			.join("");
		applySearchFilter();
	}

	function applySearchFilter() {
		const sel = buscaFonte === "youtube" ? "all" : document.querySelector('input[name="s-type"]:checked').value;
		let n = 0;
		document.querySelectorAll("#t-results tr.row").forEach((r) => {
			const tipoOk = sel === "all" || (r.dataset.type || "track") === sel;
			const offOk = !soOffline || r.dataset.off === "1";
			const show = tipoOk && offOk;
			r.style.display = show ? "" : "none";
			if (show) r.cells[1].textContent = ++n;
		});
	}

	document.getElementById("s-filter").addEventListener("change", applySearchFilter);

	async function doSearch() {
		const term = q.value.trim();
		if (!term) return showView("favs");
		showView("search");
		document.getElementById("s-filter").style.display = buscaFonte === "youtube" ? "none" : "";

		if (searchAbort) searchAbort.abort();
		searchAbort = new AbortController();
		const signal = searchAbort.signal;

		const body = document.getElementById("t-results");
		const msg = (txt, color = "var(--mut)") => {
			body.innerHTML = `<tr><td colspan="8" style="color:${color};padding:20px">${txt}</td></tr>`;
		};

		document.querySelectorAll("#v-search th").forEach((x) => delete x.dataset.dir);
		msg("Buscando...");
		colunaPlaylists(false);

		if (buscaFonte === "local") return doSearchLocal(term, body, signal);
		if (buscaFonte === "youtube") return doSearchYoutube(term, body, signal);

		await atualizarOffline();
		if (signal.aborted) return;

		const offlineRes = { ok: false, error: "offline" };
		const [rt, ra, rp] = await Promise.all([
			backend.search("track", term),
			backend.searchAlbums ? backend.searchAlbums(term) : offlineRes,
			backend.searchPlaylists ? backend.searchPlaylists(term) : offlineRes,
		]);
		if (signal.aborted) return;
		if (q.value.trim() !== term) return;

		if (!rt.ok && !ra.ok && !rp.ok) {
			const semInternet = /fetch|network|timeout|indispon|ECONNREFUSED/i.test(rt.error || "");
			return msg(
				semInternet
					? "Sem conexão com o Deezer. Você pode ouvir o que já baixou pelo menu lateral."
					: `Não foi possível buscar (${esc(rt.error)})`,
				"var(--mut)"
			);
		}
		const tracks = rt.ok ? rt.data : [];
		const albums = ra.ok ? ra.data : [];
		const lists = rp.ok ? rp.data : [];
		if (!tracks.length && !albums.length && !lists.length) return msg("Nenhum resultado.");

		const rowsTracks = tracks.map((t, i) =>
			rowHTML({
				n: i + 1,
				id: t.id,
				title: esc(t.title),
				artist: esc(t.artist),
				linkArtist: true,
				album: esc(t.album),
				albumId: t.album_id,
				cover: esc(t.img_url),
				preview: esc(t.preview_url),
				showDur: false,
				badge: typeTag("mp3"),
				seed: i + 2,
			})
		);

		const rowsAlbums = albums.map((a, i) =>
			rowHTML({
				n: tracks.length + i + 1,
				id: a.id,
				type: "album",
				title: esc(a.title),
				artist: esc((a.artist && a.artist.name) || ""),
				linkArtist: true,
				artistId: (a.artist && a.artist.id) || "",
				album: `${a.nb_tracks} faixas`,
				nbTracks: a.nb_tracks || 0,
				cover: esc(a.cover_small),
				showDur: false,
				badge: typeTag("album"),
				seed: tracks.length + i + 2,
			})
		);

		const rowsLists = lists.map((p, i) =>
			rowHTML({
				n: tracks.length + albums.length + i + 1,
				id: p.id,
				type: "playlist",
				title: esc(p.title),
				artist: esc((p.user && p.user.name) || ""),
				album: `${p.nb_tracks} faixas`,
				nbTracks: p.nb_tracks || 0,
				cover: esc(p.picture_small),
				showDur: false,
				badge: typeTag("playlist"),
				seed: tracks.length + albums.length + i + 2,
			})
		);

		body.innerHTML = rowsTracks.concat(rowsAlbums, rowsLists).join("");
		applySearchFilter();
		marcarTocando();
		aplicarFiltroOffline();
	}

	/* ==========================================================================
		09. ORDENAÇÃO DAS TABELAS
		========================================================================== */
	const parseDur = (t) => {
		const m = /^(\d+):(\d+)$/.exec(t.trim());
		return m ? +m[1] * 60 + +m[2] : null;
	};

	function sortKey(row, col, type) {
		if (type === "idx") return +row.dataset.i;
		const td = row.cells[col];
		if (type === "dur") return parseDur(td.textContent);
		return (td.querySelector("b")?.textContent ?? td.textContent).trim().toLowerCase();
	}

	function sortTable(table, col, type, dir) {
		const body = table.tBodies[0];
		if (body.id === "t-favs") { favsOrdenar(col, dir); return; }
		const k = dir === "asc" ? 1 : -1;
		const rows = [...body.rows].filter((r) => r.cells.length > 1);
		rows.sort((a, b) => {
			const x = sortKey(a, col, type),
				y = sortKey(b, col, type);
			if (x === null && y === null) return 0;
			if (x === null) return 1;
			if (y === null) return -1;
			return (typeof x === "number" ? x - y : x.localeCompare(y, "pt-BR", { numeric: true })) * k;
		});
		rows.forEach((r, i) => {
			r.cells[1].textContent = i + 1;
			body.appendChild(r);
		});
		if (body.id === "t-results") applySearchFilter();
	}

	document.querySelectorAll("table.tracks").forEach((table) => {
		if (table.id === "t-playlists") return; // tem ordenação própria (renderPlaylistsTable)
		const ths = [...table.tHead.rows[0].cells];
		ths.forEach((th, col) => {
			if (!th.dataset.sort) return;
			th.addEventListener("click", () => {
				const dir = th.dataset.dir === "asc" ? "desc" : "asc";
				ths.forEach((x) => delete x.dataset.dir);
				th.dataset.dir = dir;
				// Coluna "Playlists" oculta (modo online): as linhas não têm essa célula
				const plOculta = table.id === "t-results" && document.getElementById("th-pl").style.display === "none";
				sortTable(table, plOculta && col > 4 ? col - 1 : col, th.dataset.sort, dir);
			});
		});
	});

	/* ==========================================================================
		10. DOWNLOADS
		========================================================================== */
	const stateMap = (s) =>
		s === "active" ? "run" : s === "mission accomplished" ? "done" : s === "failed" ? "err" : "queue";

	let dlMeta = {};
	try {
		dlMeta = JSON.parse(localStorage.getItem("dlMeta") || "{}");
	} catch (e) { }
	const saveMeta = () => {
		try {
			localStorage.setItem("dlMeta", JSON.stringify(dlMeta));
		} catch (e) { }
	};

	const dlHidden = new Set();
	let pollTimer = null;
	let lastTasks = [];
	let loopRestantes = 0; // faixas de playlist ainda não enviadas ao servidor (loop com janela)
	let filaGeracao = 0; // sobe ao cancelar: os loops de envio param
	let filaBase = null; // tarefas já encerradas quando o lote atual começou
	let filaPend = 0; // pendentes da sessão anterior, esperando o "Retomar"
	let filaRetomando = false;
	const vistasAtivas = new Set(); // tarefas vistas em andamento (detecta término das que não são desta sessão)

	function dlHTML({ id, title, sub, status, pct, info, cover, seed = 0, metaId = "", metaType = "" }) {
		const bg = cover ? `url('${cover}') center/cover` : grad(seed);
		const podeRefazer = status === "err" && metaId && (metaType === "track" || metaType === "album" || metaType === "playlist");
		const btnRemover =
			status === "done" || status === "err"
				? `<button class="ibtn" data-tip="Remover" data-action="remove"><svg class="i sm"><use href="#i-x"/></svg></button>`
				: "<span></span>";
		const btnRefazer = podeRefazer
			? `<button class="ibtn" data-tip="Tentar novamente" data-action="retry"><svg class="i sm"><use href="#i-repeat"/></svg></button>`
			: "";
		const btnCopiar = status === "err"
			? `<button class="ibtn" data-tip="Copiar erro" data-action="copy"><svg class="i sm"><use href="#i-copy"/></svg></button>`
			: "<span></span>";
		return `<div class="dl-item ${status}" data-id="${esc(id)}" data-meta-id="${esc(metaId)}" data-meta-type="${esc(metaType)}" data-erro="${status === "err" ? esc(info) : ""}">
			<div class="cv" style="background:${bg}"></div>
			<div><b>${esc(title)}</b><small>${esc(sub)}</small></div>
			<div class="dl-prog"><div class="bar"><i style="width:${pct}%"></i></div><small class="dl-info">${esc(info)}</small></div>
			<span class="dl-pct">${pct}%</span>
			${btnCopiar}
			${btnRefazer || btnRemover}
			${btnRefazer ? btnRemover : "<span></span>"}
			</div>`;
	}

	let dlPage = 1;
	function renderQueue(tasks) {
		const list = document.getElementById("dl-list");
		// Tarefas do "Baixar todas" dos favoritos já aparecem na "Fila de favoritos": não repete aqui
		const doLoteFavs = (t) => {
			const m = dlMeta[String(t.id)] || t.meta;
			return !!(m && m.id && favQ.todos.has(String(m.id)));
		};
		const visiveis = tasks.filter((t) => !dlHidden.has(String(t.id)) && !doLoteFavs(t));
		const emAndamento = (t) => aguardaProc(t) || ["run", "queue"].includes(stateMap(t.state));
		const todos = [...visiveis.filter(emAndamento), ...visiveis.filter((t) => !emAndamento(t)).reverse()];
		const pager = document.getElementById("dl-pager");
		if (!todos.length) {
			list.innerHTML = favQ.itens.length ? "" : '<p style="color:var(--mut)">Nenhum download.</p>';
			pagerRender(pager, 1, 0, () => { });
			return;
		}
		const pages = Math.max(1, Math.ceil(todos.length / PG));
		if (dlPage > pages) dlPage = pages;
		const items = todos.slice((dlPage - 1) * PG, dlPage * PG);
		pagerRender(pager, dlPage, todos.length, (p) => {
			dlPage = p;
			renderQueue(lastTasks);
		});

		list.innerHTML = items
			.map((t, i) => {
				let status = stateMap(t.state);
				if (aguardaProc(t)) {
					status = "proc";
					if (!procDesde.has(String(t.id))) procDesde.set(String(t.id), Date.now());
				}
				const meta = dlMeta[String(t.id)] || t.meta;
				const [cur, max] = t.progress || [0, 0];
				const pct = status === "done" ? 100 : max > 0 ? Math.min(100, Math.round((cur / max) * 100)) : 0;
				const files = (dec(t.result).match(/'([^']+)'/g) || []).map((x) =>
					x.slice(1, -1).split("/").pop()
				);

				const info =
					status === "done"
						? files.length > 1
							? `${files.length} arquivos`
							: files[0] || "Concluído"
						: status === "err"
							? erroAmigavel(t.exception, t.description)
							: status === "proc"
								? "Processando..."
								: status === "run"
									? max > 0
										? `${cur}/${max}`
										: "Baixando..."
									: "Na fila";

				return dlHTML({
					id: t.id,
					status,
					pct,
					info,
					seed: i + 5,
					title: meta ? meta.title : dec(t.description),
					sub: meta ? meta.artist : "",
					cover: meta ? meta.cover : "",
					metaId: meta ? meta.id || "" : "",
					metaType: meta ? meta.type || "" : "",
				});
			})
			.join("");
	}

	const ultimoEstado = new Map();
	let offlineDebounceTimer = null;

	function agendarAtualizarOffline(atraso = 1500) {
		if (offlineDebounceTimer) clearTimeout(offlineDebounceTimer);
		offlineDebounceTimer = setTimeout(() => {
			offlineDebounceTimer = null;
			atualizarOffline()
				.then(async () => {
					refreshSlots();
					trocarDemoPorLocal();
					// artista aberto: marca como offline as faixas que acabaram de chegar e usa o arquivo local no lugar da demo
					if (curArtist && arMusicas && arMusicas.todas && arMusicas.todas.length) {
						let mudou = false;
						for (const x of arMusicas.todas) {
							if (!x.id || !offIds.has(String(x.id))) continue;
							if (x.offline && String(x.url || "").startsWith("file:")) continue;
							try {
								const url = backend.libraryPath ? await backend.libraryPath(x.id) : "";
								if (url) x.url = url;
							} catch (e) { /* mantém */ }
							x.offline = true;
							mudou = true;
						}
						if (mudou) renderMusicasOffline();
					}
					// página local aberta: faixas que acabaram de baixar viram linhas offline
					if (localAtual && document.getElementById("v-local")?.classList.contains("on")) {
						const novas = [...document.querySelectorAll("#lc-rows tr.row.so-online")].some((r) => offIds.has(String(r.dataset.id)));
						if (novas) {
							const main = document.getElementById("main");
							const y = main ? main.scrollTop : 0;
							await abrirLocal(localAtual.rel, localAtual.titulo, localAtual.origem, { silencioso: true });
							if (main) main.scrollTop = y;
						}
					}
				})
				.catch(() => { });
		}, atraso);
	}

	// O organizer indexa a faixa alguns segundos depois do download: insiste até ela aparecer na biblioteca
	const aguardandoIndice = new Set();
	let aguardandoTimer = null;
	let aguardandoTentativas = 0;

	function aguardarIndice(id) {
		if (!id || !backend.libraryIds) return;
		aguardandoIndice.add(String(id));
		aguardandoTentativas = 0;
		if (aguardandoTimer) return;
		const tick = async () => {
			aguardandoTimer = null;
			aguardandoTentativas++;
			try {
				const ids = new Set(((await backend.libraryIds()) || []).map(String));
				let achou = false;
				for (const id of [...aguardandoIndice]) {
					if (ids.has(id)) { aguardandoIndice.delete(id); achou = true; }
				}
				if (achou) agendarAtualizarOffline(300);
			} catch (e) { /* tenta de novo */ }
			if (aguardandoIndice.size && aguardandoTentativas < 45) aguardandoTimer = setTimeout(tick, 4000);
			else aguardandoIndice.clear();
		};
		aguardandoTimer = setTimeout(tick, 3000);
	}

	// ===== Barra da fila (topo) =====
	const emAndamento = (t) => stateMap(t.state) === "run" || stateMap(t.state) === "queue";

	async function atualizarBarraFila() {
		const barra = document.getElementById("fila-barra");
		if (!barra) return;
		if (backend.filaEstado) {
			try {
				const e = await backend.filaEstado();
				filaPend = (e && e.pendentes) || 0;
			} catch (x) { /* mantém o último valor */ }
		}

		const ativas = lastTasks.some(emAndamento);
		if (!ativas && !loopRestantes) filaBase = null;
		else if (!filaBase) filaBase = new Set(lastTasks.filter((t) => !emAndamento(t)).map((t) => String(t.id)));

		const lote = filaBase ? lastTasks.filter((t) => !filaBase.has(String(t.id))) : [];
		const feitas = lote.filter((t) => !emAndamento(t)).length;
		const total = lote.length + loopRestantes + filaPend;
		const mostrar = total > 0 && (ativas || loopRestantes > 0 || filaPend > 0 || filaRetomando);
		barra.classList.toggle("on", mostrar);
		if (!mostrar) return;

		const pct = total ? Math.min(100, Math.round((feitas / total) * 100)) : 0;
		const pausada = filaPend > 0 && !ativas && !loopRestantes && !filaRetomando;
		document.getElementById("fila-prog-i").style.width = pct + "%";
		document.getElementById("fila-num").textContent = `${pct}% · ${feitas}/${total}`;
		document.getElementById("fila-tit").textContent = filaRetomando
			? "Retomando fila..."
			: pausada
				? `Fila pausada: ${filaPend} faixa(s) pendente(s) da última vez`
				: filaPend > 0
					? `Baixando fila (+${filaPend} pendente(s) de antes)`
					: "Baixando fila";
		const bRet = document.getElementById("fila-retomar");
		bRet.style.display = filaPend > 0 && !filaRetomando ? "" : "none";
	}

	document.getElementById("fila-retomar")?.addEventListener("click", async () => {
		if (filaRetomando || !backend.filaRetomar) return;
		if (!(await garantirSessao())) return;
		filaRetomando = true;
		atualizarBarraFila();
		try {
			await backend.filaRetomar();
		} catch (e) { /* o servidor pode ter caído: as pendentes continuam salvas */ }
		filaRetomando = false;
		clearTimeout(pollTimer);
		pollQueue();
	});

	document.getElementById("fila-cancelar")?.addEventListener("click", async () => {
		const ok = await pedirConfirmacao({
			titulo: "Cancelar fila",
			msg: "Tem certeza? Os downloads em andamento e pendentes serão cancelados. O que já foi baixado continua na biblioteca.",
			textoOk: "Cancelar fila",
		});
		if (!ok) return;
		filaGeracao++;
		loopRestantes = 0;
		for (const k of Object.keys(jobs)) {
			const s = jobStatus(k);
			if (s === "run" || s === "queue") delete jobs[k];
		}
		try {
			await backend.filaCancelar();
		} catch (e) { /* segue: a lista local é limpa de qualquer jeito */ }
		lastTasks = [];
		filaPend = 0;
		filaBase = null;
		vistasAtivas.clear();
		renderQueue(lastTasks);
		refreshSlots();
		atualizarBarraFila();
		mostrarToast("Fila cancelada");
		clearTimeout(pollTimer);
		pollQueue();
	});

	let procAguardando = false;
	async function pollQueue() {
		const res = await backend.queue();
		const list = document.getElementById("dl-list");

		if (res.ok) {
			res.data = res.data.map((t) =>
				t.state === "mission accomplished" && String(t.result).trim() === "None"
					? { ...t, state: "failed", exception: "Sem arquivo: o servidor não baixou" }
					: t
			);

			lastTasks = res.data;

			// Tarefas concluídas que o organizer ainda não processou → "Processando..."
			if (res.data.some(aguardaProc) && backend.libraryTasks) {
				try {
					tarefasProc = new Set(((await backend.libraryTasks()) || []).map(String));
				} catch (e) { /* tenta no próximo ciclo */ }
			}
			procAguardando = res.data.some(aguardaProc);

			const ativas = res.data.some((t) => ["run", "queue"].includes(stateMap(t.state)) || aguardaProc(t));
			if (!ativas) res.data.forEach((t) => stateMap(t.state) === "done" && dlHidden.add(String(t.id)));
			renderQueue(res.data);

			let algumDone = false;
			let faixaDone = false;
			for (const [key, taskId] of Object.entries(jobs)) {
				const [tipo] = key.split(":");
				if (tipo !== "album" && tipo !== "playlist" && tipo !== "track") continue;
				if (tipo === "playlist" && taskId && typeof taskId === "object") {
					const stp = jobStatus(key);
					if (stp === "proc") recarregarBibliotecaLeve();
					if (stp === "done" && ultimoEstado.get(key) !== "done") algumDone = true;
					ultimoEstado.set(key, stp);
					continue;
				}
				if (typeof taskId !== "string" || taskId === "pending" || taskId === "error") continue;
				const st = jobStatus(key);
				if (tipo === "playlist" && st === "proc") recarregarBibliotecaLeve();
				if (st === "done" && ultimoEstado.get(key) !== "done") {
					if (tipo === "track") { faixaDone = true; aguardarIndice(key.split(":")[1]); }
					else algumDone = true;
				}
				ultimoEstado.set(key, st);
			}
			// faixas reenfileiradas pelo "Retomar" (não estão em jobs): quando terminam, atualiza o offline
			for (const t of res.data) {
				const tid = String(t.id);
				const st = stateMap(t.state);
				if (st === "run" || st === "queue") vistasAtivas.add(tid);
				else if (vistasAtivas.delete(tid) && st === "done" && !meusIds().has(tid)) faixaDone = true;
			}
			if (algumDone) agendarAtualizarOffline();
			if (faixaDone) {
				agendarAtualizarOffline(6000);
				setTimeout(() => agendarAtualizarOffline(1500), 9000);
			}

			refreshSlots();
			marcarTocando();
			atualizarBarraFila();
		} else {
			list.innerHTML = `<p style="color:#ff4d6d">Servidor indisponível (${esc(res.error)})</p>`;
		}

		const busy = res.ok && (res.data.some((t) => ["run", "queue"].includes(stateMap(t.state))) || procAguardando);
		pollTimer = setTimeout(pollQueue, busy ? 1000 : 4000);
	}

	document.getElementById("dl-list").addEventListener("click", async (e) => {
		const btn = e.target.closest(".ibtn");
		if (!btn) return;
		const item = btn.closest(".dl-item");
		if (!item) return;

		const action = btn.dataset.action;

		if (action === "copy") {
			const titulo = item.querySelector("b")?.textContent || "";
			const artista = item.querySelector("small")?.textContent || "";
			const texto = [
				`Faixa: ${titulo}${artista ? " - " + artista : ""}`,
				item.dataset.metaId ? `ID: ${item.dataset.metaId}` : "",
				`Tarefa: ${item.dataset.id}`,
				`Erro: ${item.dataset.erro || ""}`,
			].filter(Boolean).join("\n");
			try {
				await navigator.clipboard.writeText(texto);
				mostrarToast("Erro copiado");
			} catch (err) {
				mostrarErro("Não foi possível copiar: " + (err.message || err));
			}
			return;
		}

		if (action === "retry") {
			const metaId = item.dataset.metaId;
			const metaType = item.dataset.metaType || "track";
			if (!metaId) return;

			if (!(await garantirSessao())) {
				btn.disabled = false;
				btn.classList.add("ibtn");
				btn.innerHTML = '<svg class="i sm"><use href="#i-repeat"/></svg>';
				return;
			}

			btn.disabled = true;
			btn.classList.remove("ibtn");
			btn.innerHTML = STATUS_TAG.queue;

			dlHidden.delete(String(item.dataset.id));

			const fake = document.createElement("tr");
			fake.dataset.id = metaId;
			fake.dataset.type = metaType;
			fake.innerHTML = `<td><div class="t-cv"><div class="cv"></div><div><b>${esc(item.querySelector("b")?.textContent || "")}</b><small>${esc(item.querySelector("small")?.textContent || "")}</small></div></div></td>`;

			let ok = false;
			try {
				if (metaType === "playlist") {
					ok = await startPlaylist(fake);
				} else {
					ok = await startDownload(fake);
				}
			} catch (err) {
				ok = false;
			}

			if (!ok) {
				btn.disabled = false;
				btn.classList.add("ibtn");
				btn.innerHTML = '<svg class="i sm"><use href="#i-repeat"/></svg>';
			}
			return;
		}

		dlHidden.add(item.dataset.id);
		item.remove();
	});

	document.getElementById("dl-favq")?.addEventListener("click", (e) => {
		if (e.target.closest("#dl-favq-parar")) onFav.parar = true;
	});

	document.getElementById("dl-clear").addEventListener("click", () => {
		favQ.itens.filter((x) => x.estado === "err").forEach((x) => favQRemover(x.id));
		lastTasks.forEach((t) => stateMap(t.state) === "err" && dlHidden.add(String(t.id)));
		renderQueue(lastTasks);
	});


	/* ==========================================================================
		PROCESSOS: filtro + feed de logs do sistema
		========================================================================== */
	let prFiltro = "tudo";
	let lgItens = [];
	let lgSeq = 0;
	let lgCarregado = false;
	let lgCarregando = false;
	let lgPend = []; // linhas ao vivo recebidas antes do arquivo do dia terminar de carregar
	let lgTimer = null;
	const LG_MAX = 1500; // linhas mantidas na memória da tela
	const LG_VIS = 500; // linhas desenhadas

	const lgPasse = (e) => {
		switch (prFiltro) {
			case "downloads": return e.tag === "download";
			case "sucesso": return !!e.ok;
			case "erros": return e.nivel === "error";
			case "avisos": return e.nivel === "warn";
			case "sistema": return e.tag !== "download";
			default: return true;
		}
	};

	function lgRender() {
		const box = document.getElementById("lg-list");
		if (!box) return;
		const perto = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
		const lista = lgItens.filter(lgPasse);
		const cnt = document.getElementById("lg-count");
		if (cnt) cnt.textContent = lista.length ? `${lista.length.toLocaleString("pt-BR")} linha(s)` : "";
		if (!lista.length) {
			box.innerHTML = '<div class="pr-log-vazio">Nenhum log para este filtro.</div>';
			return;
		}
		const rot = { info: "INFO", warn: "WARN", error: "ERRO" };
		box.innerHTML = lista.slice(-LG_VIS).map((e) => {
			const cls = e.ok ? "ok" : e.nivel;
			return `<div class="lg ${cls}"><span class="h">${esc(String(e.hora || "").slice(0, 8))}</span><span class="n">${e.ok ? "OK" : rot[e.nivel] || esc(e.nivel)}</span><span class="tg" title="${esc(e.tag)}">${esc(e.tag)}</span><span class="m">${esc(e.msg)}</span></div>`;
		}).join("");
		if (perto) box.scrollTop = box.scrollHeight;
	}

	function lgAgendar() {
		if (lgTimer) return;
		lgTimer = setTimeout(() => {
			lgTimer = null;
			const v = document.getElementById("v-downloads");
			if (v && v.classList.contains("on")) lgRender();
		}, 250);
	}

	function lgAdd(e) {
		if (!lgCarregado) {
			lgPend.push(e);
			if (lgPend.length > LG_MAX) lgPend.shift();
			return;
		}
		if (e.n <= lgSeq) return;
		lgSeq = e.n;
		lgItens.push(e);
		if (lgItens.length > LG_MAX) lgItens.splice(0, lgItens.length - LG_MAX);
		lgAgendar();
	}
	if (backend.onLog) backend.onLog(lgAdd);

	async function prAbrir() {
		if (!lgCarregado && !lgCarregando && backend.logsCarregar) {
			lgCarregando = true;
			let r = null;
			try { r = await backend.logsCarregar(); } catch (e) { r = null; }
			lgCarregando = false;
			lgItens = (r && Array.isArray(r.entries)) ? r.entries : [];
			lgSeq = (r && r.seq) || 0;
			lgCarregado = true;
			const pend = lgPend;
			lgPend = [];
			pend.forEach(lgAdd);
		}
		lgRender();
		const box = document.getElementById("lg-list");
		if (box) box.scrollTop = box.scrollHeight;
	}

	document.getElementById("pr-filtros")?.addEventListener("click", (e) => {
		const bt = e.target.closest(".pr-chip");
		if (!bt) return;
		prFiltro = bt.dataset.f;
		document.querySelectorAll("#pr-filtros .pr-chip").forEach((b) => b.classList.toggle("on", b === bt));
		const dl = document.getElementById("pr-dl");
		if (dl) dl.style.display = prFiltro === "tudo" || prFiltro === "downloads" ? "" : "none";
		lgRender();
		const box = document.getElementById("lg-list");
		if (box) box.scrollTop = box.scrollHeight;
	});

	document.getElementById("lg-clear")?.addEventListener("click", async () => {
		if (!(await pedirConfirmacao({ titulo: "Limpar logs", msg: "O arquivo de log de hoje será esvaziado e a lista zerada. Logs de dias anteriores não são afetados.", textoOk: "Limpar" }))) return;
		let r = null;
		try { r = await backend.logsLimpar(); } catch (e) { r = null; }
		if (r && r.ok) {
			lgItens = [];
			lgRender();
			mostrarToast("Logs limpos");
		} else mostrarErro("Não foi possível limpar o arquivo de log.");
	});

	/* ==========================================================================
		11. PÁGINA DO ÁLBUM
		========================================================================== */
	let curAlbum = null;
	let albumFila = [];

	const STATUS_TAG = {
		queue: '<span class="tag s-wait">Aguardando</span>',
		run: '<span class="tag s-run">Baixando...</span>',
		proc: '<span class="tag s-proc">Processando...</span>',
		done: '<span class="tag s-ok">Completo</span>',
		err: '<span class="tag s-err">Erro</span>',
		indisp: '<span class="tag s-err" title="Retirada ou bloqueada no seu país">Indisponível</span>',
	};

	function renderAlbumTracks() {
		const body = document.getElementById("t-album");
		const info = document.getElementById("album-pag-info");
		const prev = document.getElementById("album-pag-prev");
		const next = document.getElementById("album-pag-next");
		if (!body || !curAlbum) return;

		let lista = curAlbum.tracks || [];
		if (soOffline) lista = lista.filter((t) => t.id && offIds.has(String(t.id)));
		const fq = norm(document.getElementById("a-filtro")?.value || "");
		if (fq) lista = lista.filter((t) => norm((t.title || "") + " " + ((t.artist && t.artist.name) || "")).includes(fq));
		const ctAl = document.getElementById("a-contagem");
		if (ctAl) ctAl.textContent = fq ? `${lista.length} de ${(curAlbum.tracks || []).length}` : `${(curAlbum.tracks || []).length}`;

		const { total, paginas, visiveis } = paginar(lista, albumPag);

		if (info) info.textContent = `${albumPag.pagina + 1} / ${paginas}`;
		if (prev) prev.disabled = albumPag.pagina === 0;
		if (next) next.disabled = albumPag.pagina >= paginas - 1;

		if (!visiveis.length) {
			body.innerHTML = `<tr><td colspan="5" style="color:var(--mut);padding:18px 0">${fq ? "Nada casou com o filtro." : (curAlbum.tracks || []).length ? "Nada offline nesta página." : "Nenhuma faixa."
				}</td></tr>`;
			return;
		}

		body.innerHTML = visiveis.map((t) => albumRowHTML(t, curAlbum)).join("");
		[...body.querySelectorAll(".t-cv .cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));
	}

	document.getElementById("a-filtro")?.addEventListener("input", () => {
		albumPag.pagina = 0;
		renderAlbumTracks();
	});


	function albumRowHTML(t, a) {
		const capaBg = (a.playlist && t.album && t.album.cover) || a.cover;
		const bg = capaBg
			? `background:url('${esc(capaBg)}') center/cover`
			: `background:${grad(t.track_position)}`;
		const artistName = esc((t.artist && t.artist.name) || a.artist);
		const artistId = (t.artist && t.artist.id) || "";
		const who = artistId
			? `<span class="artist-link" data-artist-id="${artistId}">${artistName}</span>`
			: artistName;
		const albTitle = esc((t.album && t.album.title) || a.title || "");
		const albId = (t.album && t.album.id) || "";
		const alb = albId
			? `<span class="album-link" data-album-id="${albId}">${albTitle}</span>`
			: albTitle;
		const off = t.id && offIds.has(String(t.id));
		const indis = !!t.indisponivel;
		const acao = indis
			? `<span class="tag s-err"${t.motivo ? ` title="${esc(t.motivo)}"` : ""}>Indisponível</span>`
			: off
				? seloOffline
				: '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>';
		const coverTipo = "album";
		const coverId = a.playlist ? (t.album && t.album.id) || "" : a.id || "";
		const cAttrs = coverId ? ` data-cover-tipo="${coverTipo}" data-cover-id="${coverId}"` : "";
		const addPl = t.id && !indis
			? `<button class="ibtn pl-add" data-tip="Adicionar à playlist"><svg class="i sm"><use href="#i-plus"/></svg></button>`
			: "";

		const rem = a.playlist
			? `<button class="ibtn" data-tip="Remover da playlist" data-remove-pl="${esc(a.title)}" data-remove-id="${esc(t.id)}"><svg class="i sm"><use href="#i-x"/></svg></button>`
			: "";

		return `<tr class="row" data-id="${t.id}" data-preview="${esc(t.preview)}" data-off="${off ? "1" : "0"}"${indis ? ' style="opacity:.5"' : ""}>
			${favCellHTML(t.id)}
			<td>${t.track_position}</td>
			<td><div class="t-cv"><div class="cv" style="${bg}"${cAttrs}></div><div><b>${checkOff(off)}${esc(t.title)}</b><small>${who}</small></div></div></td>
			<td>${fmtT(t.duration)}</td>
			<td><div class="acts">
				${addPl}
				${off ? cpBtn : ""}
				${off || indis || !t.preview ? "" : '<button class="ibtn" data-tip="Tocar"><svg class="i f"><use href="#i-play"/></svg></button>'}
				${rem}
				${acao}
			</div></td>
			</tr>`;
	}

	function ligarPlayAlbum() {
		const btn = document.getElementById("a-play");
		if (!btn) return;
		btn.onclick = () => {
			if (!albumFila.length) return;
			tocarFila(albumFila, 0);
		};
		btn.disabled = !albumFila.length;
	}

	async function openAlbumData(a) {
		a.tracks = [];
		a.origem = a.origem || "search";
		a.origemView = a.origemView || (a.origem === "artist" ? "artist" : "search");
		curAlbum = a;
		albumFila = [];
		const afi = document.getElementById("a-filtro");
		if (afi) afi.value = "";

		const aAll = document.getElementById("a-all");
		if (aAll) aAll.style.display = "none";

		const backAlbum = document.querySelector("#v-album .sec-h .btn-ghost[data-view]");
		if (backAlbum) {
			backAlbum.dataset.view = a.origem === "search" ? "search" : a.origemView || "search";
		}

		document.getElementById("a-title").textContent = a.title;
		document.getElementById("a-artist").textContent = a.artist || "";
		document.getElementById("a-info").textContent = "Carregando...";

		const coverEl = document.getElementById("a-cover");
		coverEl.style.background = "";
		coverEl.style.backgroundImage = "";

		if (a.cover) {
			coverEl.style.background = `url("${esc(a.cover)}") center/cover`;
		}

		if (a.id) {
			capaLocal("album", a.id).then((url) => {
				if (url && curAlbum === a) coverEl.style.background = `url("${url}") center/cover`;
			});
		}

		const body = document.getElementById("t-album");
		body.innerHTML = '<tr><td colspan="5" style="color:var(--mut);padding:20px">Carregando faixas...</td></tr>';
		showView("album");

		ligarPlayAlbum();

		await atualizarOffline();

		const [resInfo, resTracks] = await Promise.all([
			backend.albumInfo
				? backend.albumInfo(a.id).catch(() => ({ ok: false }))
				: Promise.resolve({ ok: false }),
			backend.albumTracks(a.id).catch(() => ({ ok: false, error: "falha ao carregar" })),
		]);
		if (curAlbum !== a) return;

		if (!resTracks.ok) {
			document.getElementById("a-info").textContent = "";
			body.innerHTML = `<tr><td colspan="5" style="color:#ff4d6d;padding:20px">Não foi possível carregar (${esc(resTracks.error || "sem conexão")})</td></tr>`;
			return;
		}

		a.tracks = resTracks.data || [];

		const info = resInfo.ok ? resInfo.data : null;
		const artista = (info && info.artist && info.artist.name) || a.artist || "";
		const faixasN = (info && info.nb_tracks) || a.tracks.length;
		const data = (info && info.release_date) || "";

		document.getElementById("a-artist").textContent = artista;
		const partes = [`${faixasN} faixa${faixasN === 1 ? "" : "s"}`];
		if (data) partes.push(formatarData(data));
		document.getElementById("a-info").textContent = partes.join("  ·  ");

		albumPag.pagina = 0;
		renderAlbumTracks();

		albumFila = a.tracks
			.filter((t) => t.id && t.preview)
			.map((t) => {
				const artistaT = (t.artist && t.artist.name) || a.artist || "";
				return {
					id: String(t.id),
					preview: t.preview,
					title: t.title || "",
					artist: artistaT,
					cover: a.cover || (t.album && t.album.cover) || "",
				};
			});
		ligarPlayAlbum();
		marcarTocando();
		refreshSlots();
		aplicarFiltroOffline();

		// Capa do álbum: a mesma no cabeçalho e nas linhas das faixas. O hash do card pode ser o
		// quadrado cinza do CDN; aí usamos a capa local / do álbum, ou o gradiente se não houver.
		const melhor = await escolherCapaAlbum(a, info);
		if (curAlbum !== a) return;
		a.cover = melhor;
		coverEl.style.background = melhor ? `url("${esc(melhor)}") center/cover` : grad(1);
		renderAlbumTracks();
		marcarTocando();
		refreshSlots();
		aplicarFiltroOffline();
	}

	async function escolherCapaAlbum(a, info) {
		const cands = [];
		try {
			const loc = await capaLocal("album", (info && info.id) || a.id);
			if (loc) cands.push(loc);
		} catch (e) { /* segue */ }
		if (info) cands.push(info.cover_xl, info.cover_big, info.cover_medium);
		if (a.cover) cands.push(a.cover);
		for (const u of cands) {
			if (u && (await capaOk(u))) return u;
		}
		return "";
	}

	async function openPlaylist(row, origemView = "search") {
		const a = {
			id: row.dataset.id,
			title: row.querySelector(".t-cv b").textContent,
			artist: row.querySelector(".t-cv small").textContent,
			cover:
				(row.querySelector(".t-cv .cv").style.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1] || "",
			playlist: true,
			origem: "search",
			origemView,
			tracks: [],
		};
		curAlbum = a;
		albumFila = [];
		const afi = document.getElementById("a-filtro");
		if (afi) afi.value = "";

		const aAll = document.getElementById("a-all");
		if (aAll) aAll.style.display = "";

		const backAlbum = document.querySelector("#v-album .sec-h .btn-ghost[data-view]");
		if (backAlbum) backAlbum.dataset.view = origemView;

		document.getElementById("a-title").textContent = a.title;
		document.getElementById("a-artist").textContent = a.artist || "";
		document.getElementById("a-info").textContent = "Carregando...";

		const coverEl = document.getElementById("a-cover");
		coverEl.style.background = "";
		coverEl.style.backgroundImage = "";

		const body = document.getElementById("t-album");
		body.innerHTML = '<tr><td colspan="5" style="color:var(--mut);padding:20px">Carregando faixas...</td></tr>';
		showView("album");

		ligarPlayAlbum();

		await atualizarOffline();
		let res;
		try {
			res = await backend.playlistTracks(a.id);
		} catch (e) {
			res = { ok: false, error: e.message };
		}

		if (curAlbum !== a) return;
		if (!res.ok) {
			document.getElementById("a-info").textContent = "";
			body.innerHTML = `<tr><td colspan="5" style="color:#ff4d6d;padding:20px">Não foi possível carregar (${esc(res.error)})</td></tr>`;
			return;
		}
		a.tracks = res.data.tracks.map((t, i) => ({
			id: t.id,
			title: t.title,
			artist: { id: t.artistId || 0, name: t.artist || "" },
			album: { id: t.albumId || 0, title: t.album || "", cover: t.cover || "" },
			preview: t.preview,
			duration: t.duration,
			indisponivel: !!t.indisponivel,
			track_position: i + 1,
		}));

		const faixasN = a.tracks.length;
		const partes = [`${faixasN} faixa${faixasN === 1 ? "" : "s"}`];
		if (res.data.releaseDate) partes.push(formatarData(res.data.releaseDate));
		document.getElementById("a-info").textContent = partes.join("  ·  ");

		const coverDeFaixa = a.tracks.find((t) => t.album && t.album.cover);
		if (coverDeFaixa) {
			coverEl.style.background = `url("${esc(coverDeFaixa.album.cover)}") center/cover`;
		}
		if (a.id) {
			capaLocal("playlist", a.id).then((url) => {
				if (url && curAlbum === a) coverEl.style.background = `url("${url}") center/cover`;
			});
		}

		albumPag.pagina = 0;
		renderAlbumTracks();

		albumFila = a.tracks
			.filter((t) => t.id && t.preview)
			.map((t) => ({
				id: String(t.id),
				preview: t.preview,
				title: t.title || "",
				artist: (t.artist && t.artist.name) || a.artist || "",
				cover: (t.album && t.album.cover) || a.cover || "",
			}));
		ligarPlayAlbum();
		marcarTocando();
		refreshSlots();
		aplicarFiltroOffline();
	}

	function openAlbum(row) {
		const link = row.querySelector(".t-cv .artist-link");
		openAlbumData({
			id: row.dataset.id,
			title: row.querySelector(".t-cv b").textContent,
			artist: link ? link.textContent : row.querySelector(".t-cv small").textContent,
			cover:
				(row.querySelector(".t-cv .cv").style.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1] || "",
			origem: "search",
		});
	}
	document.getElementById("album-pag-prev")?.addEventListener("click", () => {
		albumPag.pagina--;
		renderAlbumTracks();
	});
	document.getElementById("album-pag-next")?.addEventListener("click", () => {
		albumPag.pagina++;
		renderAlbumTracks();
	});
	document.getElementById("t-results").addEventListener("click", (e) => {
		if (e.target.closest("button") || e.target.closest(".artist-link") || e.target.closest(".album-link")) return;
		const row = e.target.closest("tr.row");
		if (!row) return;
		if (row.dataset.type === "album") openAlbum(row);
		else if (row.dataset.type === "playlist") openPlaylist(row);
	});

	const jobs = {};
	const jobKey = (type, id) => `${type}:${id}`;

	// Download concluído no servidor, mas o organizer ainda não moveu/indexou os arquivos
	let tarefasProc = new Set();
	const procDesde = new Map();
	const PROC_TIMEOUT = 3 * 60 * 1000;
	const ocupado = (s) => s === "queue" || s === "run" || s === "proc";

	const meusIds = () =>
		new Set(Object.values(jobs).flatMap((j) => (typeof j === "string" ? [j] : j && j.tasks ? j.tasks.map((x) => String(x[0])) : [])));

	// done no servidor + iniciada nesta sessão + organizer ainda não indexou (e sem estourar o timeout)
	function aguardaProc(t) {
		const id = String(t.id);
		return (
			stateMap(t.state) === "done" &&
			meusIds().has(id) &&
			!tarefasProc.has(id) &&
			!String(t.result || "").includes("Recuperada") &&
			!(procDesde.has(id) && Date.now() - procDesde.get(id) > PROC_TIMEOUT)
		);
	}

	function tarefaProcessada(t) {
		const id = String(t.id);
		if (tarefasProc.has(id)) return true;
		if (String(t.result || "").includes("Recuperada")) return true;
		if (!procDesde.has(id)) procDesde.set(id, Date.now());
		return Date.now() - procDesde.get(id) > PROC_TIMEOUT;
	}

	function taskStatus(taskId, tipo, id) {
		let t = lastTasks.find((x) => String(x.id) === String(taskId));
		if (!t) {
			const campo = tipo === "album" ? "album_id" : tipo === "playlist" ? "playlist_url" : "track_id";
			const alvo = tipo === "playlist" ? String(id) : id;
			const re = new RegExp(campo + "['\"]?:\\s*['\"]?([^,}\\]]+)");
			t = lastTasks
				.filter((x) => {
					const m = re.exec(dec(String(x.args || "")));
					return m && String(m[1]).includes(String(alvo));
				})
				.pop();
		}
		if (!t) return "queue";
		const st = stateMap(t.state);
		if (st === "done" && !tarefaProcessada(t)) return "proc";
		return st;
	}

	// Playlist baixada já virou .m3u8 na biblioteca (o organizer cria depois que a fila esvazia)
	const playlistLocalPronta = (id) =>
		(playlistsState.todas || []).some((p) => String(p.playlistId) === String(id));

	let bibliotecaTimer = 0;
	function recarregarBibliotecaLeve() {
		if (Date.now() - bibliotecaTimer < 5000) return;
		bibliotecaTimer = Date.now();
		carregarBiblioteca().then(() => { try { refreshSlots(); } catch (e) { } }).catch(() => { });
	}

	// Faixa/álbum que não foi iniciado nesta sessão (ex.: reenfileirado pelo "Retomar"): acha pela fila do servidor
	function statusPorTarefas(key) {
		const [tipo, id] = key.split(":");
		if (tipo !== "track" && tipo !== "album") return "";
		const re = new RegExp((tipo === "album" ? "album_id" : "track_id") + "['\"]?:\\s*['\"]?(\\d+)");
		for (let i = lastTasks.length - 1; i >= 0; i--) {
			const tk = lastTasks[i];
			const m = tk.alvo ? null : re.exec(dec(String(tk.args || "")));
			const bate = tk.alvo ? tk.alvo.type === tipo && String(tk.alvo.id) === String(id) : m && m[1] === String(id);
			if (!bate) continue;
			const st = stateMap(tk.state);
			return st === "run" || st === "queue" ? st : "";
		}
		return "";
	}

	function jobStatus(key) {
		const j = jobs[key];
		if (j === undefined) return statusPorTarefas(key);
		if (j === "pending") return "queue";
		if (j === "error") return "err";

		if (typeof j === "object") {
			if (j.sending) return "run";
			if (!j.tasks.length) return "queue";
			const sts = j.tasks.map(([taskId, id]) => taskStatus(taskId, "track", id));
			if (sts.some((s) => s === "run" || s === "queue")) return "run";
			if (sts.some((s) => s === "proc")) return "proc";
			if (sts.every((s) => s === "err")) return "err";
			if (key.startsWith("playlist:") && !playlistLocalPronta(key.slice(9))) {
				if (!procDesde.has(key)) procDesde.set(key, Date.now());
				if (Date.now() - procDesde.get(key) < PROC_TIMEOUT) return "proc";
			}
			return "done";
		}

		const [tipo, id] = key.split(":");
		const st = taskStatus(j, tipo, id);

		const aindaNaFila = lastTasks.some((t) => String(t.id) === String(j));
		if (!aindaNaFila) {
			if (tipo === "track") {
				return offIds.has(String(id)) ? "done" : st;
			}
			return st;
		}

		return st;
	}

	const SLOT_HTML = {
		"": '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>',
		queue: STATUS_TAG.queue,
		run: STATUS_TAG.run,
		proc: STATUS_TAG.proc,
		done: STATUS_TAG.done,
		err: '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Erro, tentar de novo</button>',
	};

	function refreshSlots() {
		const albumEmAndamento = (() => {
			if (!curAlbum) return null;
			const key = jobKey(curAlbum.playlist ? "playlist" : "album", curAlbum.id);
			const st = jobStatus(key);
			return ocupado(st) ? st : null;
		})();

		document.querySelectorAll("#t-results tr.row, #t-artist-top tr.row, #t-album tr.row, #ex-tracks tr.row, #t-playlists-body tr.row[data-type=\"playlist\"], #lc-rows tr.row.so-online").forEach((row) => {
			const acts = row.querySelector(".acts");
			if (!acts) return;
			let slot = acts.querySelector(".dl-slot");
			if (!slot) {
				const btn = acts.querySelector(".dl");
				if (!btn) return;
				slot = document.createElement("span");
				slot.className = "dl-slot";
				btn.replaceWith(slot);
			}

			const emAlbum = row.closest("#t-album") && albumEmAndamento;
			const st = emAlbum ? albumEmAndamento : jobStatus(jobKey(row.dataset.type || "track", row.dataset.id));

			if (slot.dataset.st !== st) {
				slot.innerHTML = SLOT_HTML[st];
				slot.dataset.st = st;
			}
		});

		const lcAll = document.getElementById("lc-all");
		if (lcAll) {
			const baixaveis = [...document.querySelectorAll("#lc-rows tr.row.so-online")].filter((r) => r.dataset.id && !r.querySelector(".tag.s-err"));
			const ocupadoLc = baixaveis.length > 0 && baixaveis.every((r) => ocupado(jobStatus(jobKey("track", r.dataset.id))));
			lcAll.style.display = baixaveis.length ? "" : "none";
			lcAll.disabled = ocupadoLc;
			const tx = document.getElementById("lc-all-txt");
			if (tx) tx.textContent = ocupadoLc ? (baixaveis.some((r) => jobStatus(jobKey("track", r.dataset.id)) === "proc") && baixaveis.every((r) => jobStatus(jobKey("track", r.dataset.id)) !== "run" && jobStatus(jobKey("track", r.dataset.id)) !== "queue") ? "Processando..." : "Baixando...") : "Baixar todas online";
		}

		const aAll = document.getElementById("a-all");
		if (!aAll || !curAlbum) return;

		if (curAlbum.origem !== "search" && curAlbum.origem !== "explore") {
			aAll.style.display = "none";
			return;
		}
		const keyAlbum = jobKey(curAlbum.playlist ? "playlist" : "album", curAlbum.id);
		const stAlbum = jobStatus(keyAlbum);
		const label = aAll.lastChild;

		const todasOffline =
			curAlbum.tracks &&
			curAlbum.tracks.length > 0 &&
			curAlbum.tracks.every((t) => offIds.has(String(t.id)));

		if (stAlbum === "done" || todasOffline) {
			aAll.style.display = "none";
			aAll.disabled = false;
			if (label && label.nodeType === 3) label.textContent = "Baixar todas";
			return;
		}

		aAll.style.display = "";
		if (ocupado(stAlbum)) {
			aAll.disabled = true;
			if (label && label.nodeType === 3) label.textContent = stAlbum === "proc" ? "Processando..." : "Baixando...";
		} else {
			aAll.disabled = false;
			if (label && label.nodeType === 3) label.textContent = "Baixar todas";
		}
	}

	const slotObserver = new MutationObserver(refreshSlots);
	["t-results", "t-artist-top", "t-album", "ex-tracks"].forEach((id) => {
		const el = document.getElementById(id);
		if (el) slotObserver.observe(el, { childList: true });
	});

	const offlineObserver = new MutationObserver((mutations) => {
		for (const m of mutations) {
			for (const node of m.addedNodes) {
				if (node.nodeType !== 1) continue;
				const rows = node.matches?.("tr.row") ? [node] : [...(node.querySelectorAll?.("tr.row") || [])];
				for (const row of rows) {
					if (row.dataset.off === "1" && row.dataset.id && !row.dataset.preview?.startsWith("file:")) {
						prepararLinhaOffline(row, row.dataset.id);
					}
					const cv = row.querySelector?.(".t-cv .cv[data-cover-tipo]");
					if (cv) aplicarCapa(cv);
				}
			}
		}
		marcarTocando();
	});
	["t-results", "t-artist-top", "t-album", "lc-rows", "ar-albums", "t-favs", "ex-tracks"].forEach((id) => {
		const el = document.getElementById(id);
		if (el) offlineObserver.observe(el, { childList: true });
	});

	// Playlist: lista as faixas pela sessão logada (funciona em playlist privada, ao contrário do
	// /playlist/deezer do servidor, que só enxerga a parte pública) e baixa faixa por faixa.
	async function startPlaylist(row) {
		if (!(await garantirSessao())) return false;
		const key = jobKey("playlist", row.dataset.id);
		jobs[key] = "pending";
		refreshSlots();

		const falhar = (msg) => {
			jobs[key] = "error";
			refreshSlots();
			mostrarErro(`Falha ao baixar playlist ${row.dataset.id}: ${msg}`);
			return false;
		};

		let res;
		try {
			res = await backend.playlistTracks(row.dataset.id);
		} catch (e) {
			res = { ok: false, error: e.message };
		}
		if (!res || !res.ok) return falhar((res && res.error) || JSON.stringify(res));

		const titulo = row.querySelector(".t-cv b").textContent;
		const faixas = (res.data.tracks || []).filter((t) => t.id && /^\d+$/.test(String(t.id)) && !t.indisponivel);
		if (!faixas.length) return falhar("nenhuma faixa disponível");

		if (backend.registrarPlaylist) {
			try {
				await backend.registrarPlaylist({ id: row.dataset.id, title: titulo, trackIds: faixas.map((t) => String(t.id)) });
			} catch (e) {
				/* sem registro: as faixas baixam, mas o .m3u8 pode não ser gerado */
			}
		}

		const job = { sending: true, tasks: [] };
		jobs[key] = job;
		refreshSlots();

		let iniciadas = 0;
		const gen = filaGeracao;
		for (const t of faixas) {
			if (gen !== filaGeracao) break;
			if (offIds.has(String(t.id))) continue;
			const fake = document.createElement("tr");
			fake.dataset.id = String(t.id);
			fake.dataset.type = "track";
			const capa = t.cover ? `background:url('${esc(t.cover)}') center/cover` : "";
			fake.innerHTML = `<td><div class="t-cv"><div class="cv" style="${capa}"></div><div><b>${esc(t.title || "")}</b><small>${esc(t.artist || "")}</small></div></div></td>`;
			const ok = await startDownload(fake, { semSessao: true, semRegistro: true });
			const taskId = jobs[jobKey("track", t.id)];
			if (ok && typeof taskId === "string" && taskId !== "pending" && taskId !== "error") {
				job.tasks.push([taskId, String(t.id)]);
				iniciadas++;
				if (iniciadas === 1) { clearTimeout(pollTimer); pollQueue(); }
			}
		}
		job.sending = false;

		if (gen !== filaGeracao) {
			delete jobs[key];
			refreshSlots();
			return true;
		}

		if (!iniciadas) {
			delete jobs[key];
			refreshSlots();
			mostrarToast("Todas as faixas desta playlist já estão offline");
			return true;
		}
		clearTimeout(pollTimer);
		pollQueue();
		return true;
	}

	/* ==========================================================================
		YOUTUBE -> SALVAR NA BIBLIOTECA (modal com autocomplete de artista via Deezer)
		========================================================================== */
	const ytDlModal = document.getElementById("m-yt-dl");
	const ytDlArtista = document.getElementById("m-yt-dl-artista");
	const ytDlTitulo = document.getElementById("m-yt-dl-titulo");
	const ytDlAv = document.getElementById("m-yt-dl-av");
	const ytDlLista = document.getElementById("m-yt-dl-lista");
	const ytDlErro = document.getElementById("m-yt-dl-erro");
	const ytDlOk = document.getElementById("m-yt-dl-ok");
	const ytDlCancel = document.getElementById("m-yt-dl-cancel");
	const ytCanais = new Map(); // id do vídeo -> id do canal (vem da busca)
	const ytDl = { id: "", thumb: "", escolhido: null, itens: [], sel: -1, tok: 0, timer: null };

	const ytDlSetBg = (el, url) => {
		el.style.backgroundImage = url ? `url("${String(url).replace(/"/g, "%22")}")` : "";
	};

	// avatar do campo: foto do artista escolhido; senão a thumb do próprio vídeo
	const ytDlAvatar = () => {
		ytDlSetBg(ytDlAv, (ytDl.escolhido && ytDl.escolhido.picture) || ytDl.thumb);
	};

	const ytDlMsgErro = (txt) => {
		ytDlErro.textContent = txt || "";
		ytDlErro.classList.toggle("on", !!txt);
	};

	const ytDlFechar = () => {
		clearTimeout(ytDl.timer);
		ytDl.tok++;
		ytDlModal.classList.remove("on");
		ytDlLista.classList.remove("on");
		ytDlMsgErro("");
	};

	// "Artista - Música (Official Video)" -> { artista, titulo }
	const ytDlSugerir = (titulo, canal) => {
		let t = String(titulo || "")
			.replace(/[\(\[][^\)\]]*(official|oficial|video|vídeo|audio|áudio|lyric|letra|clipe|clip|hd|4k|visualizer)[^\)\]]*[\)\]]/gi, "")
			.replace(/\s+/g, " ")
			.trim();
		const c = String(canal || "").replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").trim();
		const i = t.indexOf(" - ");
		if (i > 0) return { artista: t.slice(0, i).trim(), titulo: t.slice(i + 3).trim() };
		return { artista: c, titulo: t };
	};

	const ytDlRender = () => {
		ytDlLista.innerHTML = "";
		if (!ytDl.itens.length) {
			const v = document.createElement("div");
			v.className = "ytdl-vazio";
			v.textContent = "Nenhum artista na Deezer. Será usado o nome digitado.";
			ytDlLista.appendChild(v);
		}
		ytDl.itens.forEach((a, i) => {
			const it = document.createElement("div");
			it.className = "ytdl-it" + (i === ytDl.sel ? " sel" : "");
			it.dataset.i = String(i);
			const av = document.createElement("div");
			av.className = "ytdl-av";
			if (a.picture) ytDlSetBg(av, a.picture);
			else av.textContent = (a.name || "?").charAt(0).toUpperCase();
			const nm = document.createElement("b");
			nm.textContent = a.name;
			it.append(av, nm);
			ytDlLista.appendChild(it);
		});
		ytDlLista.classList.add("on");
	};

	const ytDlEscolher = (i) => {
		const a = ytDl.itens[i];
		if (!a) return;
		ytDl.escolhido = a;
		ytDlArtista.value = a.name;
		ytDlLista.classList.remove("on");
		ytDlAvatar();
		ytDlTitulo.focus();
	};

	const ytDlBuscar = async (termo) => {
		const tok = ++ytDl.tok;
		const t = String(termo || "").trim();
		if (t.length < 2 || !backend.searchArtists) {
			ytDlLista.classList.remove("on");
			return;
		}
		let r;
		try { r = await backend.searchArtists(t); } catch (e) { r = { ok: false }; }
		if (tok !== ytDl.tok) return;
		if (!r || !r.ok) {
			ytDlLista.classList.remove("on");
			return;
		}
		ytDl.itens = r.data || [];
		ytDl.sel = -1;
		ytDlRender();
	};

	function ytDlAbrir(row) {
		if (!ytDlModal || !row) return;
		const titulo = (row.querySelector(".t-cv b") || {}).textContent || "";
		const canal = (row.querySelector(".t-cv small") || {}).textContent || "";
		const cv = row.querySelector(".t-cv .cv");
		const m = cv ? (cv.style.backgroundImage || "").match(/url\("?(.*?)"?\)/) : null;
		const sug = ytDlSugerir(titulo, canal);
		ytDl.id = row.dataset.id;
		ytDl.thumb = (m && m[1]) || "";
		ytDl.escolhido = null;
		ytDl.itens = [];
		ytDl.sel = -1;
		ytDlArtista.value = sug.artista;
		ytDlTitulo.value = sug.titulo;
		ytDlMsgErro("");
		ytDlLista.classList.remove("on");
		ytDlAvatar();
		ytDlOk.disabled = false;
		ytDlModal.classList.add("on");
		ytDlBuscar(sug.artista);
		setTimeout(() => { ytDlTitulo.focus(); ytDlTitulo.select(); }, 30);
	}

	ytDlArtista?.addEventListener("input", () => {
		ytDl.escolhido = null;
		ytDlAvatar();
		clearTimeout(ytDl.timer);
		ytDl.timer = setTimeout(() => ytDlBuscar(ytDlArtista.value), 300);
	});

	ytDlArtista?.addEventListener("keydown", (e) => {
		const aberta = ytDlLista.classList.contains("on") && ytDl.itens.length;
		if (e.key === "ArrowDown" && aberta) {
			e.preventDefault();
			ytDl.sel = (ytDl.sel + 1) % ytDl.itens.length;
			ytDlRender();
		} else if (e.key === "ArrowUp" && aberta) {
			e.preventDefault();
			ytDl.sel = (ytDl.sel - 1 + ytDl.itens.length) % ytDl.itens.length;
			ytDlRender();
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (aberta && ytDl.sel >= 0) ytDlEscolher(ytDl.sel);
			else { ytDlLista.classList.remove("on"); ytDlTitulo.focus(); }
		} else if (e.key === "Escape" && aberta) {
			e.stopPropagation();
			ytDlLista.classList.remove("on");
		}
	});

	ytDlLista?.addEventListener("mousedown", (e) => {
		const it = e.target.closest(".ytdl-it");
		if (!it) return;
		e.preventDefault();
		ytDlEscolher(Number(it.dataset.i));
	});

	ytDlModal?.addEventListener("mousedown", (e) => {
		if (e.target === ytDlModal) ytDlFechar();
		else if (!e.target.closest(".ytdl-ac")) ytDlLista.classList.remove("on");
	});

	ytDlTitulo?.addEventListener("keydown", (e) => {
		if (e.key === "Enter") { e.preventDefault(); ytDlOk.click(); }
		else if (e.key === "Escape") ytDlFechar();
	});

	ytDlCancel?.addEventListener("click", ytDlFechar);

	ytDlOk?.addEventListener("click", async () => {
		if (ytDlOk.disabled) return;
		const artista = (ytDl.escolhido ? ytDl.escolhido.name : ytDlArtista.value).trim();
		const titulo = ytDlTitulo.value.trim();
		if (!artista) { ytDlMsgErro("Digite o artista."); ytDlArtista.focus(); return; }
		if (!titulo) { ytDlMsgErro("Digite o nome da música."); ytDlTitulo.focus(); return; }
		if (!backend.youtubeSalvar) { ytDlMsgErro("Disponível só no app Electron."); return; }
		ytDlMsgErro("");
		ytDlOk.disabled = true;
		const rotulo = ytDlOk.textContent;
		ytDlOk.textContent = "Baixando...";
		try {
			const r = await backend.youtubeSalvar(ytDl.id, artista, titulo, ytDl.escolhido ? ytDl.escolhido.id : 0, ytCanais.get(ytDl.id) || "");
			if (!r || !r.ok) throw new Error((r && r.error) || "falha ao salvar");
			ytDlFechar();
			mostrarToast(`Salvo: ${artista} - ${titulo}`);
			try { await carregarBiblioteca(); } catch (e) { }
		} catch (e) {
			ytDlMsgErro(e.message || "erro ao salvar");
		} finally {
			ytDlOk.disabled = false;
			ytDlOk.textContent = rotulo;
		}
	});

	async function startDownload(row, opts = {}) {
		if (row && row.dataset.yt === "1") { ytDlAbrir(row); return false; }
		if (!opts.semSessao && !(await garantirSessao())) return false;
		const type = row.dataset.type || "track";

		if (row.closest("#t-album") && curAlbum) {
			const albumKeyJ = jobKey(curAlbum.playlist ? "playlist" : "album", curAlbum.id);
			const st = jobStatus(albumKeyJ);
			if (ocupado(st)) {
				return false;
			}
		}

		if (type === "playlist") return startPlaylist(row);

		const key = jobKey(type, row.dataset.id);
		jobs[key] = "pending";
		refreshSlots();

		if (type === "album" && backend.registrarAlbum) {
			try {
				const at = await backend.albumTracks(row.dataset.id);
				if (at.ok && at.data && at.data.length) {
					const artistLink = row.querySelector(".t-cv .artist-link");
					backend.registrarAlbum({
						id: row.dataset.id,
						title: row.querySelector(".t-cv b").textContent,
						artist: artistLink ? artistLink.textContent : row.querySelector(".t-cv small").textContent,
						trackIds: at.data.map((t) => t.id),
					});
				}
			} catch (e) {
				/* sem trackIds */
			}
		}

		if (type === "track" && backend.registrarAlbum && !opts.semRegistro) {
			if (curAlbum && !curAlbum.playlist && row.closest("#t-album") && curAlbum.tracks && curAlbum.tracks.length) {
				backend.registrarAlbum({
					id: curAlbum.id,
					title: curAlbum.title,
					artist: curAlbum.artist,
					trackIds: curAlbum.tracks.map((t) => t.id),
				});
			} else {
				(async () => {
					try {
						const info = await backend.trackInfo(row.dataset.id);
						if (!info.ok || !info.data || !info.data.album) return;
						const alb = info.data.album;
						const art = info.data.artist || {};
						const albTracks = await backend.albumTracks(alb.id);
						if (!albTracks.ok || !albTracks.data || !albTracks.data.length) return;
						backend.registrarAlbum({
							id: alb.id,
							title: alb.title || "",
							artist: art.name || "",
							trackIds: albTracks.data.map((t) => t.id),
						});
					} catch (e) {
						/* silencioso */
					}
				})();
			}
		}

		const res = await backend.download(type === "album" ? "album" : "track", row.dataset.id);

		if (!res.ok) {
			jobs[key] = "error";
			refreshSlots();
			mostrarErro(`Falha ao baixar ${type === "album" ? "álbum" : "faixa"} ${row.dataset.id}: ${(res && res.error) || JSON.stringify(res)}`);
			return false;
		}

		jobs[key] = String(res.data.task_id);
		dlMeta[String(res.data.task_id)] = {
			title: row.querySelector(".t-cv b").textContent,
			artist: row.querySelector(".t-cv small").textContent,
			cover:
				(row.querySelector(".t-cv .cv").style.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1] || "",
			id: row.dataset.id,
			type,
		};
		saveMeta();
		clearTimeout(pollTimer);
		pollQueue();
		return true;
	}

	["t-results", "t-artist-top", "t-album", "ex-tracks", "lc-rows"].forEach((id) => {
		const el = document.getElementById(id);
		if (!el) return;
		el.addEventListener("click", (e) => {
			const btn = e.target.closest(".dl");
			if (btn) startDownload(btn.closest("tr.row"));
		});
	});

	// Página local do álbum: baixa de uma vez as faixas que só existem online
	document.getElementById("lc-all")?.addEventListener("click", async (e) => {
		const btn = e.currentTarget;
		if (btn.disabled) return;
		const rows = [...document.querySelectorAll("#lc-rows tr.row.so-online")].filter(
			(r) => r.dataset.id && !r.querySelector(".tag.s-err") && !ocupado(jobStatus(jobKey("track", r.dataset.id)))
		);
		if (!rows.length) return;
		if (!(await garantirSessao())) return;
		btn.disabled = true;
		if (localAtual && localAtual.albumId && localAtual.trackIds.length && backend.registrarAlbum) {
			backend.registrarAlbum({ id: localAtual.albumId, title: localAtual.titulo, artist: localAtual.artist, trackIds: localAtual.trackIds });
		}
		for (const row of rows) await startDownload(row, { semSessao: true, semRegistro: true });
		refreshSlots();
	});

	document.getElementById("a-all").addEventListener("click", async (e) => {
		const btn = e.currentTarget;
		if (btn.disabled || !curAlbum) return;

		const keyAlbum = jobKey(curAlbum.playlist ? "playlist" : "album", curAlbum.id);
		const st = jobStatus(keyAlbum);
		if (ocupado(st)) return;

		const fake = document.createElement("tr");
		fake.dataset.id = curAlbum.id;
		fake.dataset.type = curAlbum.playlist ? "playlist" : "album";
		fake.innerHTML = `<td><div class="t-cv"><div class="cv" style="background:url('${esc(curAlbum.cover || "")}') center/cover"></div><div><b>${esc(curAlbum.title)}</b><small>${esc(curAlbum.artist)}</small></div></div></td>`;

		const ok = await startDownload(fake);

		if (ok) showView("downloads");
	});

	document.getElementById("t-album").addEventListener("click", async (e) => {
		const btn = e.target.closest("[data-remove-pl]");
		if (!btn) return;
		e.stopPropagation();
		const pl = btn.dataset.removePl;
		const id = btn.dataset.removeId;
		if (!pl || !id || !backend.playlistsRemoveFaixa) return;
		btn.disabled = true;
		try {
			const r = await backend.playlistsRemoveFaixa(pl, id);
			if (!r || !r.ok) throw new Error((r && r.error) || "falha ao remover");
			const fakeRow = document.createElement("tr");
			fakeRow.dataset.id = curAlbum.id;
			fakeRow.innerHTML = `<td><div class="t-cv"><div class="cv"></div><div><b>${esc(curAlbum.title)}</b><small>${esc(curAlbum.artist)}</small></div></div></td>`;
			openPlaylist(fakeRow);
		} catch (err) {
			btn.disabled = false;
			alert(err.message || "erro ao remover");
		}
	});

	/* ==========================================================================
		12. PÁGINA DO ARTISTA
		========================================================================== */
	let curArtist = null;
	const artistCache = new Map();

	const arMusicas = {
		todas: [],
		filtro: "",
		pagina: 0,
		porPagina: 20,
	};

	let arFila = [];

	// paginação client-side da aba Álbuns do artista
	const arAlbuns = { todas: [], pagina: 0, porPagina: 20, filtro: "" };

	// paginação client-side da página de álbum/playlist
	const albumPag = { pagina: 0, porPagina: 20 };

	// helper de paginação reutilizável
	function paginar(lista, estado) {
		const total = lista.length;
		const paginas = Math.max(1, Math.ceil(total / estado.porPagina));
		if (estado.pagina >= paginas) estado.pagina = paginas - 1;
		if (estado.pagina < 0) estado.pagina = 0;
		const ini = estado.pagina * estado.porPagina;
		return {
			total,
			paginas,
			ini,
			visiveis: lista.slice(ini, ini + estado.porPagina),
		};
	}

	// NOVO — ✓ verde no nome quando offline
	function checkOff(off) {
		return off
			? `<svg class="i sm" style="color:#1db954;vertical-align:-3px;margin-right:4px" title="Já está no disco"><use href="#i-check"/></svg>`
			: "";
	}


	function tabAtiva(name) {
		document.querySelectorAll("#ar-tabs .tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
		document.querySelectorAll("#v-artist .tab-panel").forEach((p) => p.classList.toggle("on", p.id === `ar-panel-${name}`));
	}

	document.querySelectorAll("#ar-tabs .tab").forEach((b) =>
		b.addEventListener("click", () => tabAtiva(b.dataset.tab))
	);

	function filaArtistaVisivel() {
		let lista = arMusicas.todas;
		if (soOffline) lista = lista.filter((x) => x.offline);
		const f = norm(arMusicas.filtro);
		if (f) lista = lista.filter((x) => norm(x.titulo).includes(f) || norm(x.album).includes(f));
		return lista;
	}

	function atualizarFilaArtista() {
		const lista = filaArtistaVisivel();
		arFila = lista
			.filter((x) => x.id)
			.map((x) => ({
				id: x.id,
				preview: x.url || "",
				title: x.titulo || "",
				artist: x.artista || "",
				cover: x.capaFixa ? x.coverRemota : "",
			}))
			.filter((x) => x.preview);
		return arFila;
	}

	function ligarPlayArtista() {
		const btn = document.getElementById("ar-play");
		if (!btn) return;
		btn.onclick = () => {
			const itens = atualizarFilaArtista();
			if (!itens.length) {
				mostrarToast("Nenhuma faixa tocável");
				return;
			}
			tocarFila(itens, 0);
		};
	}

	function renderMusicasOffline() {
		const body = document.getElementById("t-artist-top");
		const contagem = document.getElementById("ar-contagem");
		const pagInfo = document.getElementById("ar-pag-info");
		const prev = document.getElementById("ar-pag-prev");
		const next = document.getElementById("ar-pag-next");

		let lista = arMusicas.todas;
		if (soOffline) lista = lista.filter((x) => x.offline);
		const f = norm(arMusicas.filtro);
		if (f) lista = lista.filter((x) => norm(x.titulo).includes(f) || norm(x.album).includes(f));

		const total = lista.length;
		const paginas = Math.max(1, Math.ceil(total / arMusicas.porPagina));
		if (arMusicas.pagina >= paginas) arMusicas.pagina = paginas - 1;
		if (arMusicas.pagina < 0) arMusicas.pagina = 0;

		const ini = arMusicas.pagina * arMusicas.porPagina;
		const fim = ini + arMusicas.porPagina;
		const visiveis = lista.slice(ini, fim);

		const sufixos = [];
		if (soOffline) sufixos.push("offline");
		if (arMusicas.filtro) sufixos.push(`filtro: "${arMusicas.filtro}"`);
		const suf = sufixos.length ? ` (${sufixos.join(" · ")})` : "";
		contagem.textContent = `${total} música${total === 1 ? "" : "s"}${suf}`;

		pagInfo.textContent = `Página ${arMusicas.pagina + 1} de ${paginas}`;
		prev.disabled = arMusicas.pagina === 0;
		next.disabled = arMusicas.pagina >= paginas - 1;

		if (!visiveis.length) {
			body.innerHTML = `<tr><td colspan="5" style="color:var(--mut);padding:18px 0">${arMusicas.todas.length
				? "Nada casou com o filtro."
				: "Nenhuma faixa deste artista."
				}</td></tr>`;
			atualizarFilaArtista();
			marcarTocando();
			return;
		}

		body.innerHTML = visiveis
			.map((x, i) => {
				const n = ini + i + 1;
				const cAttrs = x.albumId && !x.capaFixa ? ` data-cover-tipo="album" data-cover-id="${esc(x.albumId)}"` : "";
				const coverRemota = x.coverRemota || '';
				const bg = x.coverRemota ? `background:url('${esc(x.coverRemota)}') center/cover` : `background:${grad(n + 1)}`;
				const album = x.album || "";
				const albLink =
					x.albumId && album
						? `<span class="album-link" data-album-id="${esc(x.albumId)}" data-artist="${esc(curArtist ? curArtist.name : "")}">${esc(album)}</span>`
						: album
							? esc(album)
							: "";
				const addPl = x.id
					? `<button class="ibtn pl-add" data-tip="Adicionar à playlist"><svg class="i sm"><use href="#i-plus"/></svg></button>`
					: "";
				const off = x.offline ? "1" : "0";
				const acaoDl = !x.offline && x.id ? '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>' : "";
				return `<tr class="row" data-i="${n}" data-id="${esc(x.id || "")}" data-preview="${esc(x.url)}" data-off="${off}" data-offline="${off}">
					${favCellHTML(x.id)}
					<td>${n}</td>
					<td><div class="t-cv"><div class="cv" style="${bg}"${cAttrs}></div><div><b>${checkOff(x.offline)}${esc(x.titulo)}</b><small>${albLink}</small></div></div></td>
					<td>${x.dur > 0 ? fmtT(x.dur) : "--:--"}</td>
					<td><div class="acts">${addPl}${x.offline ? cpBtn : ""}${x.url || x.offline ? '<button class="ibtn" data-tip="Tocar"><svg class="i f"><use href="#i-play"/></svg></button>' : ""}${acaoDl}</div></td>
					</tr>`;
			})
			.join("");

		[...body.querySelectorAll(".t-cv .cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));

		atualizarFilaArtista();
		marcarTocando();
	}

	function renderAlbunsArtista() {
		const grid = document.getElementById("ar-albums");
		const info = document.getElementById("ar-pag-albuns-info");
		const prev = document.getElementById("ar-pag-albuns-prev");
		const next = document.getElementById("ar-pag-albuns-next");
		if (!grid) return;

		let lista = arAlbuns.todas;
		if (soOffline) lista = lista.filter((a) => a.temOffline);
		const fa = norm(arAlbuns.filtro);
		if (fa) lista = lista.filter((a) => norm(a.title).includes(fa));
		const ctA = document.getElementById("ar-al-contagem");
		if (ctA) ctA.textContent = arAlbuns.todas.length ? (fa ? `${lista.length} de ${arAlbuns.todas.length}` : `${arAlbuns.todas.length}`) : "";

		const { total, paginas, ini, visiveis } = paginar(lista, arAlbuns);

		if (info) info.textContent = `${arAlbuns.pagina + 1} / ${paginas}`;
		if (prev) prev.disabled = arAlbuns.pagina === 0;
		if (next) next.disabled = arAlbuns.pagina >= paginas - 1;

		if (!visiveis.length) {
			grid.innerHTML = `<small style="color:var(--mut)">${fa ? "Nada casou com o filtro." : arAlbuns.todas.length ? "Nada offline nesta aba." : "Nenhum álbum disponível."
				}</small>`;
			return;
		}

		grid.innerHTML = visiveis
			.map((a, i) => {
				const cAttrs = a.id ? ` data-cover-tipo="album" data-cover-id="${esc(a.id)}"` : "";
				const bg = a.cover ? "" : `style="background:${grad(ini + i + 1)}"`;
				const img = a.cover ? `<img src="${esc(a.cover)}" alt="">` : "";
				const check = checkOff(a.temOffline);
				return `<div class="card" data-album-id="${esc(a.id)}" data-title="${esc(a.title)}" data-cover="${esc(a.cover || "")}" data-off="${a.temOffline ? "1" : "0"}">
				<div class="cv" ${bg}${cAttrs}>${img}</div>
				<b>${check}${esc(a.title)}</b>
				<small>${esc(a.artist || (curArtist ? curArtist.name : ""))}</small>
			</div>`;
			})
			.join("");

		[...grid.querySelectorAll(".cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));
	}
	function ligarFiltro() {
		const inp = document.getElementById("ar-filtro");
		if (inp.dataset.ligado === "1") return;
		inp.dataset.ligado = "1";
		let t;
		inp.addEventListener("input", () => {
			clearTimeout(t);
			t = setTimeout(() => {
				arMusicas.filtro = inp.value;
				arMusicas.pagina = 0;
				renderMusicasOffline();
			}, 200);
		});
	}

	function ligarPaginacao() {
		const prev = document.getElementById("ar-pag-prev");
		const next = document.getElementById("ar-pag-next");
		if (prev.dataset.ligado === "1") return;
		prev.dataset.ligado = "1";
		next.dataset.ligado = "1";
		prev.addEventListener("click", () => {
			arMusicas.pagina--;
			renderMusicasOffline();
		});
		next.addEventListener("click", () => {
			arMusicas.pagina++;
			renderMusicasOffline();
		});
	}

	function artistTopRowHTML(t, i) {
		const cover = (t.album && t.album.cover_small) || "";
		const albTitle = esc((t.album && t.album.title) || "");
		const albId = (t.album && t.album.id) || "";
		const albLink = albId && albTitle
			? `<span class="album-link" data-album-id="${albId}" data-artist="${esc(curArtist ? curArtist.name : "")}">${albTitle}</span>`
			: albTitle;
		const off = t.id && offIds.has(String(t.id));
		const acao = off
			? seloOffline
			: '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>';
		const cAttrs = albId ? ` data-cover-tipo="album" data-cover-id="${albId}"` : "";
		const bg = cover ? `background:url('${esc(cover)}') center/cover` : `background:${grad(i + 1)}`;
		const addPl = t.id
			? `<button class="ibtn pl-add" data-tip="Adicionar à playlist"><svg class="i sm"><use href="#i-plus"/></svg></button>`
			: "";
		return `<tr class="row" data-id="${t.id}" data-preview="${esc(t.preview)}" data-off="${off ? "1" : "0"}">
			${favCellHTML(t.id)}
			<td>${i + 1}</td>
			<td><div class="t-cv"><div class="cv" style="${bg}"${cAttrs}></div><div><b>${esc(t.title)}</b>${albLink ? `<small>${albLink}</small>` : ""}</div></div></td>
			<td>${fmtT(t.duration)}</td>
			<td><div class="acts">
				${addPl}
				${off ? cpBtn : ""}
				${off ? "" : '<button class="ibtn" data-tip="Tocar"><svg class="i f"><use href="#i-play"/></svg></button>'}
				${acao}
			</div></td>
			</tr>`;
	}

	function artistAlbumCardHTML(a) {
		const nomeArtista = curArtist ? curArtist.name : "";
		const off = (offAlbumsFaixas.get(albumKey(nomeArtista, a.title)) || 0) > 0;
		const selo = off ? ` ${seloOffline}` : "";
		return `<div class="card" data-album-id="${a.id}" data-title="${esc(a.title)}" data-cover="${esc(a.cover_small)}">
			<div class="cv" data-cover-tipo="album" data-cover-id="${a.id}"><img src="${esc(a.cover_medium || a.cover || "")}" alt=""></div>
			<b>${esc(a.title)}${selo}</b><small>${esc((a.release_date || "").slice(0, 4))}</small>
			</div>`;
	}

	function artistPlaylistCardHTML(p, i) {
		const cAttrs = p.playlistId ? ` data-cover-tipo="playlist" data-cover-id="${esc(p.playlistId)}"` : "";
		const bg = p.cover ? "" : `style="background:${grad(i + 1)}"`;
		const img = p.cover ? `<img src="${p.cover}" alt="">` : "";
		return `<div class="card" data-playlist-local="${esc(p.title)}">
			<div class="cv" ${bg}${cAttrs}>${img}</div>
			<b>${esc(p.title)}</b>
			<small>${p.faixasDoArtista} de ${p.faixasNoTotal} faixa${p.faixasNoTotal === 1 ? "" : "s"} deste artista</small>
			</div>`;
	}

	async function openArtist(link) {
		const row = link.closest && link.closest("tr.row");
		const token = { name: link.textContent };
		curArtist = token;
		arFila = [];

		// ===== CORREÇÃO 2: origem do botão "Voltar" =====
		const origemView = (link.dataset && link.dataset.origemView) || link.origem || "search";
		const backBtn = document.querySelector('#v-artist .art-head .btn-ghost[data-view]');
		if (backBtn) backBtn.dataset.view = origemView;

		const sub = document.getElementById("ar-sub");
		document.getElementById("ar-name").textContent = token.name;
		document.getElementById("ar-pic").style.backgroundImage = "";
		document.getElementById("t-artist-top").innerHTML = "";
		document.getElementById("ar-albums").innerHTML = "";
		document.getElementById("ar-pl-conteudo").innerHTML = "";
		arAlbuns.filtro = "";
		["ar-al-filtro", "ar-pl-filtro"].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ""; });
		["ar-al-contagem", "ar-pl-contagem"].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = ""; });
		document.getElementById("ar-contagem").textContent = "";
		sub.textContent = "Carregando...";
		tabAtiva("musicas");
		showView("artist");

		// 1) Tenta online
		let online = null;
		let id = link.dataset && link.dataset.artistId;
		try {
			if (!id && row && row.dataset.id && backend.trackInfo) {
				const r = await backend.trackInfo(row.dataset.id);
				if (r && r.ok && r.data && r.data.artist) id = r.data.artist.id;
			}
			if (id && backend.artistPage) {
				const res = await backend.artistPage(id);
				if (res && res.ok) online = res.data;
			}
		} catch (e) { /* cai no offline */ }
		if (curArtist !== token) return;

		// 2) Monta a lista de músicas e álbuns
		let todas = [];
		let albums = [];
		let artistaIdParaCapa = id;

		if (online) {
			const { info, top, albums: alb } = online;
			token.name = info.name;
			document.getElementById("ar-name").textContent = info.name;
			document.getElementById("ar-pic").style.backgroundImage = `url("${info.picture_big}")`;
			sub.textContent = `${(info.nb_fan || 0).toLocaleString("pt-BR")} fãs · ${info.nb_album || alb.length} álbuns`;
			artistaIdParaCapa = info.id;

			todas = (top || []).map((t) => {
				const tid = String(t.id);
				return {
					id: tid,
					titulo: t.title,
					artista: (t.artist && t.artist.name) || info.name,
					album: (t.album && t.album.title) || "",
					albumId: (t.album && t.album.id) || "",
					// ===== CORREÇÃO 1: capa remota do álbum =====
					coverRemota: (t.album && (t.album.cover_small || t.album.cover_medium)) || "",
					dur: t.duration || -1,
					url: t.preview || "",
					offline: offIds.has(tid),
				};
			});

			// junta as faixas do artista que estão no disco e não vieram no top da API
			try {
				const locais = (await backend.libraryArtist(token.name)) || [];
				if (curArtist !== token) return;
				const jaTem = new Set(todas.map((x) => x.id));
				for (const f of locais) {
					if (!f.id || jaTem.has(String(f.id))) continue;
					const sep = f.nome.indexOf(" - ");
					todas.push({
						id: String(f.id),
						titulo: sep > 0 ? f.nome.slice(sep + 3) : f.nome,
						artista: token.name,
						album: f.albumTitle || "",
						albumId: f.albumId || "",
						coverRemota: "",
						dur: f.dur || -1,
						url: f.url || "",
						offline: true,
					});
				}
			} catch (e) { /* segue só com o top */ }

			albums = (alb || [])
				.slice()
				.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || ""));

			// Quais álbuns deste artista têm pelo menos uma faixa no disco?
			let albunsComOffline = new Set();
			try {
				const lib = await backend.libraryArtistAlbums(token.name);
				(lib || []).forEach((a) => {
					if ((a.faixasNoDisco || 0) > 0 && a.albumId) {
						albunsComOffline.add(String(a.albumId));
					}
				});
			} catch (e) { /* segue sem o check */ }
			if (curArtist !== token) return;

			albums = albums.map((a) => ({
				id: a.id,
				title: a.title,
				artist: info.name,
				cover: a.cover_medium || a.cover || "",
				cover_small: a.cover_small || a.cover || "",
				temOffline: albunsComOffline.has(String(a.id)),
			}));
		} else {
			// 2b) Fallback offline
			let faixas = [];
			try { faixas = await backend.libraryArtist(token.name); } catch (e) { }
			if (curArtist !== token) return;

			todas = (faixas || [])
				.filter((f) => f.id)
				.map((f) => {
					const sep = f.nome.indexOf(" - ");
					const titulo = sep > 0 ? f.nome.slice(sep + 3) : f.nome;
					return {
						id: String(f.id),
						titulo,
						artista: token.name,
						album: f.albumTitle || "",
						albumId: f.albumId || "",
						// offline: capa virá do aplicarCapa() se estiver em disco
						coverRemota: "",
						dur: f.dur || -1,
						url: f.url || "",
						offline: true,
					};
				});
			sub.textContent = `${contar(todas.length)} · offline`;

			let lib = [];
			try { lib = (await backend.libraryArtistAlbums(token.name)) || []; } catch (e) { lib = []; }
			if (curArtist !== token) return;

			albums = lib.map((a) => ({
				id: a.albumId,
				title: a.title,
				artist: token.name,
				cover: a.cover || "",
				cover_small: a.cover || "",
				temOffline: (a.faixasNoDisco || 0) > 0,
			}));
		}
		if (curArtist !== token) return;

		// 3) Playlists locais do artista (sempre)
		let playlists = [];
		try { playlists = (await backend.libraryArtistPlaylists(token.name)) || []; } catch (e) { }
		if (curArtist !== token) return;

		// capa da música do YouTube = thumb do vídeo (sobrepõe a capa de álbum)
		try {
			const locaisCv = (await backend.libraryArtist(token.name)) || [];
			const capas = new Map(locaisCv.filter((f) => f.id && f.capa).map((f) => [String(f.id), f.capa]));
			if (capas.size) todas.forEach((x) => { const c = capas.get(String(x.id)); if (c) { x.coverRemota = c; x.capaFixa = true; } });
		} catch (e) { /* segue sem as thumbs */ }
		if (curArtist !== token) return;

		// 4) Aba Músicas
		arMusicas.todas = todas;
		arMusicas.filtro = "";
		arMusicas.pagina = 0;

		const inp = document.getElementById("ar-filtro");
		inp.value = "";
		inp.disabled = false;
		ligarFiltro();
		ligarPaginacao();
		renderMusicasOffline();
		ligarPlayArtista();

		arAlbuns.todas = albums;
		arAlbuns.pagina = 0;
		renderAlbunsArtista();

		// 6) Aba Playlists
		const plEl = document.getElementById("ar-pl-conteudo");
		plEl.innerHTML = playlists.length
			? `<div class="grid">${playlists.map((p, i) => artistPlaylistCardHTML(p, i)).join("")}</div>`
			: '<p style="color: var(--mut)">Nenhuma playlist com faixas deste artista.</p>';
		[...plEl.querySelectorAll(".cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));
		filtrarCards("ar-pl-filtro", "ar-pl-conteudo", "ar-pl-contagem");

		// 7) Capa do artista
		if (artistaIdParaCapa) {
			capaLocal("artist", artistaIdParaCapa).then((url) => {
				if (url && curArtist === token) {
					document.getElementById("ar-pic").style.backgroundImage = `url("${url}")`;
				}
			});
		}

		aplicarFiltroOffline();
		marcarTocando();
	}
	document.getElementById("ar-pag-albuns-prev")?.addEventListener("click", () => {
		arAlbuns.pagina--;
		renderAlbunsArtista();
	});
	document.getElementById("ar-pag-albuns-next")?.addEventListener("click", () => {
		arAlbuns.pagina++;
		renderAlbunsArtista();
	});
	document.getElementById("ar-al-filtro")?.addEventListener("input", (e) => {
		arAlbuns.filtro = e.target.value;
		arAlbuns.pagina = 0;
		renderAlbunsArtista();
	});



	["t-results", "t-album", "lc-rows", "t-favs", "ex-tracks"].forEach((id) => {
		const el = document.getElementById(id);
		if (!el) return;
		el.addEventListener("click", (e) => {
			const link = e.target.closest(".artist-link");
			if (link) {
				link.dataset.origemView = viewDoLink(id); // "search", "album", "local", "favs", "explore"
				openArtist(link);
			}
		});
	});

	const viewDoLink = (tabelaId) => {
		const map = {
			"t-results": "search",
			"t-artist-top": "artist",
			"t-album": "album",
			"lc-rows": "local",
			"t-favs": "favs",
			"ex-tracks": "explore",   // <-- adicione
		};
		return map[tabelaId] || "search";
	};

	["t-results", "t-artist-top", "t-album", "lc-rows", "t-favs", "ex-tracks"].forEach((id) => {
		const el = document.getElementById(id);
		if (!el) return;
		el.addEventListener("click", (e) => {
			const link = e.target.closest(".album-link");
			if (!link) return;
			const row = link.closest("tr.row");
			const artistaDoLink = link.dataset.artist || "";
			const artistaDoRow = row.querySelector(".t-cv small")?.textContent || "";
			openAlbumData({
				id: link.dataset.albumId,
				title: link.textContent,
				artist: artistaDoLink || artistaDoRow,
				cover:
					(row.querySelector(".t-cv .cv").style.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1] || "",
				origem: "album-link",
				origemView: viewDoLink(id),
			});
		});
	});

	const arAlbumsEl = document.getElementById("ar-albums");
	if (arAlbumsEl) {
		arAlbumsEl.addEventListener("click", (e) => {
			const card = e.target.closest(".card");
			if (!card || !curArtist) return;
			openAlbumData({
				id: card.dataset.albumId,
				title: card.dataset.title,
				artist: curArtist.name,
				cover: card.dataset.cover,
				origem: "artist",
				origemView: "artist",
			});
		});
	}

	const arPlEl = document.getElementById("ar-panel-playlists");
	if (arPlEl) {
		arPlEl.addEventListener("click", (e) => {
			const card = e.target.closest(".card[data-playlist-local]");
			if (!card) return;
			const titulo = card.dataset.playlistLocal;
			const rel = `Playlists/${titulo}.m3u8`;
			abrirLocal(rel, titulo, "artists");
		});
	}

	/* ==========================================================================
		13. FAVORITOS
		========================================================================== */
	let favsBusy = false;

	const favsState = { sig: "", faixas: [], orig: [], page: 1, datas: {}, filtro: "", ordemPos: true };

	async function renderFavs(forcar = false) {
		const tbl = document.getElementById("t-favs");
		if (!tbl) return;

		let ids = [];
		try {
			ids = (backend.favoritesList ? await backend.favoritesList() : []) || [];
		} catch (e) {
			ids = [];
		}
		offFavs.clear();
		ids.forEach((id) => offFavs.add(String(id)));
		try { atualizarAbas(); } catch (e) { }

		if (!ids.length) {
			favsState.sig = "";
			favsState.faixas = [];
			favsState.orig = [];
			tbl.innerHTML = linhaVazia(
				"Nenhuma faixa favorita ainda. Clique no ♥ em qualquer tabela para adicionar.",
				8
			);
			pagerRender(document.getElementById("fv-pager"), 1, 0, () => { });
			marcarTocando();
			return;
		}

		let datas = {};
		try { datas = (backend.favoritesDatas ? await backend.favoritesDatas() : {}) || {}; } catch (e) { datas = {}; }
		favsState.datas = datas;

		// Mesma lista de antes: não refaz o DOM
		const sig = ids.join(",") + "|" + Object.keys(datas).length;
		if (!forcar && sig === favsState.sig && tbl.children.length) {
			marcarTocando();
			return;
		}

		let faixas = [];
		try {
			faixas = await backend.faixas(FAVS_REL);
		} catch (e) {
			faixas = [];
		}

		if (!faixas.length) {
			tbl.innerHTML = linhaVazia("Não foi possível ler o arquivo de favoritos.", 8);
			pagerRender(document.getElementById("fv-pager"), 1, 0, () => { });
			marcarTocando();
			return;
		}

		favsState.sig = sig;
		favsState.faixas = faixas;
		favsState.orig = faixas.slice();
		favsState.ordemPos = true;
		favsRenderPagina();
	}

	function favsRenderPagina() {
		const tbl = document.getElementById("t-favs");
		const ff = norm(favsState.filtro);
		const lista = ff
			? favsState.faixas.filter((x) => norm(x.nome + " " + (x.albumTitle || "")).includes(ff))
			: favsState.faixas;
		const ctF = document.getElementById("fv-contagem");
		if (ctF) ctF.textContent = ff ? `${lista.length} de ${favsState.faixas.length}` : `${favsState.faixas.length}`;
		const pages = Math.max(1, Math.ceil(lista.length / PG));
		if (favsState.page > pages) favsState.page = pages;
		const ini = (favsState.page - 1) * PG;

		if (!lista.length) {
			tbl.innerHTML = linhaVazia("Nada casou com o filtro.", 8);
			pagerRender(document.getElementById("fv-pager"), 1, 0, () => { });
			marcarTocando();
			return;
		}

		const posMap = new Map(favsState.orig.map((x, n) => [x, n + 1]));
		const arrastavel = favsState.ordemPos && !ff;
		tbl.innerHTML = lista
			.slice(ini, ini + PG)
			.map((f, k) => {
				const i = ini + k;
				const sep = f.nome.indexOf(" - ");
				const artista = sep > 0 ? f.nome.slice(0, sep) : "";
				const titulo = sep > 0 ? f.nome.slice(sep + 3) : f.nome;
				const cAttrs = f.albumId ? ` data-cover-tipo="album" data-cover-id="${esc(f.albumId)}"` : "";
				const who = f.artistId
					? `<span class="artist-link" data-artist-id="${esc(f.artistId)}">${esc(artista)}</span>`
					: esc(artista);
				const addPl = f.id
					? `<button class="ibtn pl-add" data-tip="Adicionar à playlist"><svg class="i sm"><use href="#i-plus"/></svg></button>`
					: "";
				return `<tr class="row${arrastavel && f.id ? " fv-drag" : ""}"${arrastavel && f.id ? ' draggable="true"' : ""} data-i="${i + 1}" data-id="${esc(f.id || "")}" data-preview="${esc(f.url)}" data-offline="1">
					${favCellHTML(f.id)}
					<td>${posMap.get(f) || i + 1}</td>
					<td><div class="t-cv"><div class="cv" style="background:${grad(i + 1)}"${cAttrs}></div><div><b>${esc(titulo)}</b><small>${who}</small></div></div></td>
					<td>${esc(f.albumTitle || "")}</td>
					<td><span class="tag d">Deezer</span></td>
					<td>${fmtData(favsState.datas[String(f.id)])}</td>
					<td>${f.dur > 0 ? fmtT(f.dur) : "--:--"}</td>
					<td><div class="acts">${addPl}${cpBtn}<button class="ibtn" data-tip="Tocar"><svg class="i f"><use href="#i-play"/></svg></button></div></td>
					</tr>`;
			})
			.join("");

		[...tbl.querySelectorAll(".t-cv .cv[data-cover-tipo]")].forEach((el) => aplicarCapa(el));
		marcarTocando();
		pagerRender(document.getElementById("fv-pager"), favsState.page, lista.length, (p) => {
			favsState.page = p;
			favsRenderPagina();
		});
	}

	function favsOrdenar(col, dir) {
		const k = dir === "asc" ? 1 : -1;
		const tit = (f) => { const s = f.nome.indexOf(" - "); return s > 0 ? f.nome.slice(s + 3) : f.nome; };
		const keys = { 2: tit, 3: (f) => f.albumTitle || "", 4: () => "Deezer", 5: (f) => favsState.datas[String(f.id)] || 0, 6: (f) => f.dur || 0 };
		const key = keys[col];
		const base = favsState.orig.slice();
		if (key) {
			base.sort((a, b) => {
				const x = key(a), y = key(b);
				return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "pt-BR", { numeric: true })) * k;
			});
		} else if (k < 0) base.reverse();
		favsState.faixas = base;
		favsState.ordemPos = !key && k > 0;
		favsState.page = 1;
		favsRenderPagina();
	}

	// Arrastar para reordenar (só na ordem por Posição e sem filtro); a ordem é gravada no .m3u8
	{
		const tb = document.getElementById("t-favs");
		let dragId = null;
		const limparMarcas = () => tb.querySelectorAll(".fv-over-top, .fv-over-bot, .fv-dragging").forEach((el) => el.classList.remove("fv-over-top", "fv-over-bot", "fv-dragging"));
		tb?.addEventListener("dragstart", (e) => {
			const tr = e.target.closest("tr.fv-drag");
			if (!tr) return;
			dragId = tr.dataset.id;
			e.dataTransfer.effectAllowed = "move";
			e.dataTransfer.setData("text/plain", dragId);
			tr.classList.add("fv-dragging");
		});
		tb?.addEventListener("dragover", (e) => {
			if (!dragId) return;
			const tr = e.target.closest("tr.fv-drag");
			if (!tr) return;
			e.preventDefault();
			e.dataTransfer.dropEffect = "move";
			tb.querySelectorAll(".fv-over-top, .fv-over-bot").forEach((el) => el.classList.remove("fv-over-top", "fv-over-bot"));
			const r = tr.getBoundingClientRect();
			tr.classList.add(e.clientY > r.top + r.height / 2 ? "fv-over-bot" : "fv-over-top");
		});
		tb?.addEventListener("drop", async (e) => {
			const tr = e.target.closest("tr.fv-drag");
			if (!tr || !dragId) return;
			e.preventDefault();
			const alvoId = tr.dataset.id;
			const baixo = tr.classList.contains("fv-over-bot");
			const movido = dragId;
			dragId = null;
			limparMarcas();
			const orig = favsState.orig;
			const de = orig.findIndex((f) => String(f.id) === String(movido));
			if (de < 0 || String(movido) === String(alvoId)) return;
			const [item] = orig.splice(de, 1);
			const alvo = orig.findIndex((f) => String(f.id) === String(alvoId));
			if (alvo < 0) { orig.splice(de, 0, item); return; }
			orig.splice(alvo + (baixo ? 1 : 0), 0, item);
			favsState.faixas = orig.slice();
			favsState.sig = orig.filter((f) => f.id).map((f) => f.id).join(",") + "|" + Object.keys(favsState.datas).length;
			favsRenderPagina();
			let r = null;
			try { r = await backend.favoritesReorder(orig.filter((f) => f.id).map((f) => String(f.id))); } catch (err) { r = null; }
			if (!r || !r.ok) {
				mostrarErro((r && r.error) || "Não foi possível salvar a nova ordem.");
				renderFavs(true);
			}
		});
		tb?.addEventListener("dragend", () => { dragId = null; limparMarcas(); });
	}

	document.getElementById("fv-filtro")?.addEventListener("input", (e) => {
		favsState.filtro = e.target.value;
		favsState.page = 1;
		if (favsState.faixas.length) favsRenderPagina();
	});

	async function toggleFav(id, btnEl) {
		const fid = String(id || "");
		if (!/^\d+$/.test(fid)) return;
		if (favsBusy) return;

		const ja = offFavs.has(fid);
		if (btnEl) {
			btnEl.classList.add("loading");
			btnEl.disabled = true;
		}

		try {
			if (ja) {
				const r = await backend.favoritesRemove(fid);
				if (!r || !r.ok) throw new Error((r && r.error) || "falha ao remover");
				offFavs.delete(fid);
			} else {
				const r = await backend.favoritesAdd(fid);
				if (!r || !r.ok) throw new Error((r && r.error) || "falha ao adicionar");
				offFavs.add(fid);
				await atualizarOfflineLeve();
			}

			document.querySelectorAll(`.fav-btn[data-fav-id="${fid}"]`).forEach((b) => {
				b.classList.toggle("on", offFavs.has(fid));
				b.title = offFavs.has(fid) ? "Remover das mais queridas" : "Adicionar às mais queridas";
			});

			if (document.getElementById("v-favs")?.classList.contains("on")) {
				await renderFavs();
			}
		} catch (e) {
			alert(e.message || "erro ao favoritar");
		} finally {
			favsBusy = false;
			if (btnEl) {
				btnEl.classList.remove("loading");
				btnEl.disabled = false;
			}
		}
	}

	document.addEventListener("click", (e) => {
		const b = e.target.closest(".fav-btn");
		if (!b) return;
		e.stopPropagation();
		toggleFav(b.dataset.favId, b);
	});
	/* Badge "Disponível" — clique leva ao item (faixa/álbum/playlist) */
	document.addEventListener("click", (e) => {
		const badge = e.target.closest(".tag.s-off");
		if (!badge) return;
		e.stopPropagation();

		const row = badge.closest("tr.row");
		const card = badge.closest(".card");

		// 1) Linha de tabela (busca, álbum, artista, favoritas, local)
		if (row) {
			const tipo = row.dataset.type || "track";
			const id = row.dataset.id || "";

			if (tipo === "album") {
				openAlbumData({
					id,
					title: row.querySelector(".t-cv b")?.textContent || "",
					artist: row.querySelector(".t-cv small")?.textContent || "",
					cover:
						(row.querySelector(".t-cv .cv")?.style.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1] || "",
					origem: "search",
				});
				return;
			}
			if (tipo === "playlist") {
				openPlaylist(row);
				return;
			}

			// Faixa: se está na biblioteca local, abre a view da pasta/álbum dela.
			// Caso contrário, abre a página do álbum da faixa (se houver albumId).
			if (row.closest("#t-album, #lc-rows, #t-favs, #t-artist-top")) {
				// já estamos numa lista local — só toca
				if (row.dataset.preview) playRow(row);
				return;
			}
			if (curAlbum && row.closest("#t-album")) {
				if (row.dataset.preview) playRow(row);
				return;
			}
			if (row.dataset.preview) {
				playRow(row);
				return;
			}
			return;
		}

		// 2) Card da biblioteca (álbum ou artista)
		if (card) {
			if (card.dataset.rel) {
				const origem = card.closest("#g-lib-albums") ? "albums" : "playlists";
				abrirLocal(card.dataset.rel, card.querySelector("b")?.textContent || "", origem);
				return;
			}
			if (card.closest("#g-lib-artists")) {
				gArtists?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
				card.click();
				return;
			}
			if (card.dataset.albumId) {
				openAlbumData({
					id: card.dataset.albumId,
					title: card.querySelector("b")?.textContent || "",
					artist: card.querySelector("small")?.textContent || "",
					cover: card.dataset.cover || "",
					origem: "artist",
					origemView: "artist",
				});
			}
		}
	});


	/* ==========================================================================
		14. ADICIONAR À PLAYLIST (modal unificado)
		========================================================================== */
	const addPlModal = document.getElementById("m-add-pl");
	const addPlListaEl = document.getElementById("m-add-pl-lista");
	const addPlFiltro = document.getElementById("m-add-pl-filtro");
	const addPlNome = document.getElementById("m-add-pl-nome");
	const addPlCriar = document.getElementById("m-add-pl-criar");
	const addPlErro = document.getElementById("m-add-pl-erro");
	const addPlFecharBtn = document.getElementById("m-add-pl-fechar");
	const addPlTitulo = document.getElementById("m-add-pl-titulo");
	const addPlSub = document.getElementById("m-add-pl-sub");
	const bAddPl = document.getElementById("b-add-pl");

	let addPlFaixaId = null;
	let addPlFaixaNome = "";
	let addPlLista = [];

	const addPlFiltrada = () => {
		const f = norm(addPlFiltro?.value || "");
		if (!f) return addPlLista;
		return addPlLista.filter((p) => norm(p.title).includes(f));
	};

	const addPlRenderLista = () => {
		if (!addPlListaEl) return;
		const lista = addPlFiltrada();
		if (!lista.length) {
			addPlListaEl.innerHTML = "";
			return;
		}
		addPlListaEl.innerHTML = lista
			.map(
				(p) => `<div class="pl-item" data-title="${esc(p.title)}">
					<span class="pl-chk">+</span>
					<span class="pl-nome">${esc(p.title)}</span>
					<span class="pl-cont">${p.faixas || 0}</span>
				</div>`
			)
			.join("");
	};

	const addPlCarregar = async () => {
		if (!backend.playlistsList) return;
		try {
			addPlLista = (await backend.playlistsList()) || [];
		} catch (e) {
			addPlLista = [];
		}
		addPlRenderLista();
	};

	const addPlLimparErro = () => {
		if (!addPlErro) return;
		addPlErro.textContent = "";
		addPlErro.classList.remove("on");
	};

	const addPlMostrarErro = (msg) => {
		if (!addPlErro) return;
		addPlErro.textContent = msg;
		addPlErro.classList.add("on");
	};

	let toastTimer = null;
	const mostrarToast = (msg) => {
		const el = document.getElementById("toast");
		if (!el) return;
		el.classList.remove("erro");
		el.innerHTML = `<span class="toast-ok">✓</span>${esc(msg)}`;
		el.classList.add("on");
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => el.classList.remove("on"), 2500);
	};

	// Toast de erro: fica na tela até fechar, com botão para copiar a mensagem completa
	const mostrarErro = (msg) => {
		const el = document.getElementById("toast");
		try { backend.log && backend.log("error", String(msg || "erro desconhecido").slice(0, 2000)); } catch (e) { }
		if (!el) return;
		const texto = String(msg || "erro desconhecido");
		el.classList.add("erro");
		el.innerHTML = `<span class="toast-ok">✕</span><span class="toast-msg">${esc(texto)}</span><button type="button" class="toast-btn" data-toast-copy title="Copiar erro"><svg class="i sm"><use href="#i-copy"/></svg></button><button type="button" class="toast-btn" data-toast-close title="Fechar"><svg class="i sm"><use href="#i-x"/></svg></button>`;
		el.dataset.erro = texto;
		el.classList.add("on");
		clearTimeout(toastTimer);
	};

	document.getElementById("toast")?.addEventListener("click", async (e) => {
		const el = document.getElementById("toast");
		if (!el.classList.contains("erro")) return;
		if (e.target.closest("[data-toast-close]")) {
			el.classList.remove("on");
			return;
		}
		const b = e.target.closest("[data-toast-copy]");
		if (!b) return;
		const texto = el.dataset.erro || "";
		try {
			await navigator.clipboard.writeText(texto);
		} catch (err) {
			const ta = document.createElement("textarea");
			ta.value = texto;
			document.body.appendChild(ta);
			ta.select();
			try { document.execCommand("copy"); } catch (e2) { }
			ta.remove();
		}
		b.classList.add("copiado");
		b.title = "Copiado!";
		setTimeout(() => { b.classList.remove("copiado"); b.title = "Copiar erro"; }, 1500);
	});

	const addPlAbrir = async (id, nome) => {
		if (!backend.playlistsList || !backend.playlistsAddFaixa) return;
		addPlFaixaId = String(id || "");
		addPlFaixaNome = String(nome || "");
		if (!addPlFaixaId) return;

		if (addPlTitulo) addPlTitulo.textContent = addPlFaixaNome ? `Adicionar "${addPlFaixaNome}"` : "Adicionar à playlist";
		if (addPlSub) addPlSub.textContent = "Escolha uma playlist ou crie uma nova.";
		if (addPlFiltro) addPlFiltro.value = "";
		if (addPlNome) addPlNome.value = "";
		addPlLimparErro();

		addPlModal?.classList.add("on");
		await addPlCarregar();
		setTimeout(() => addPlFiltro?.focus(), 30);
	};

	const addPlFecharModal = () => {
		addPlModal?.classList.remove("on");
		addPlFaixaId = null;
		addPlFaixaNome = "";
		addPlLimparErro();
		if (addPlFiltro) addPlFiltro.value = "";
		if (addPlNome) addPlNome.value = "";
	};

	const addPlAdicionar = async (title) => {
		if (!addPlFaixaId || !backend.playlistsAddFaixa) return false;
		addPlLimparErro();
		try {
			const r = await backend.playlistsAddFaixa(title, addPlFaixaId);
			if (!r || !r.ok) throw new Error((r && r.error) || "falha ao adicionar");
			addPlFecharModal();
			mostrarToast(r.jaExistia ? `Já estava em "${title}"` : `Adicionado a "${title}"`);
			await addPlCarregar();
			carregarBiblioteca();
			return true;
		} catch (e) {
			addPlMostrarErro(e.message || "erro ao adicionar");
			return false;
		}
	};

	const addPlCriarEAdicionar = async () => {
		if (!addPlNome || !addPlFaixaId) return;
		const nome = addPlNome.value.trim();
		if (!nome) {
			addPlMostrarErro("Digite um nome.");
			addPlNome.focus();
			return;
		}

		addPlCriar.disabled = true;
		addPlLimparErro();
		try {
			const c = await backend.playlistsCreate(nome);
			if (!c || !c.ok) throw new Error((c && c.error) || "falha ao criar");
			const add = await backend.playlistsAddFaixa(nome, addPlFaixaId);
			if (!add || !add.ok) throw new Error((add && add.error) || "falha ao adicionar");
			addPlNome.value = "";
			addPlFecharModal();
			mostrarToast(c.jaExistia ? `Adicionado a "${nome}"` : `Playlist "${nome}" criada e faixa adicionada`);
			await addPlCarregar();
			carregarBiblioteca();
		} catch (e) {
			addPlMostrarErro(e.message || "erro ao criar/adicionar");
		} finally {
			addPlCriar.disabled = false;
		}
	};

	document.addEventListener(
		"click",
		async (e) => {
			const b = e.target.closest(".cp-path");
			if (!b) return;
			e.stopPropagation();
			e.preventDefault();
			const row = b.closest("tr.row");
			const id = row?.dataset.localId || row?.dataset.id || "";
			const prev = row?.dataset.preview || "";
			try {
				const p = await backend.libraryFsPath({ id, url: /^file:/i.test(prev) ? prev : "" });
				if (!p) {
					mostrarErro("Arquivo não encontrado no disco.");
					return;
				}
				await navigator.clipboard.writeText(p);
				mostrarToast("Caminho copiado");
			} catch (err) {
				mostrarErro("Não foi possível copiar: " + (err.message || err));
			}
		},
		true
	);

	document.addEventListener("click", (e) => {
		const b = e.target.closest(".pl-add");
		if (!b) return;
		e.stopPropagation();
		const row = b.closest("tr.row");
		const id = row?.dataset.id || "";
		const nome = row?.querySelector(".t-cv b")?.textContent || "";
		if (id) addPlAbrir(id, nome);
	});

	if (bAddPl) {
		bAddPl.addEventListener("click", (e) => {
			e.stopPropagation();
			if (!curRow?.dataset.id) return;
			const nome = curRow.querySelector(".t-cv b")?.textContent || "";
			addPlAbrir(curRow.dataset.id, nome);
		});
	}

	addPlFiltro?.addEventListener("input", addPlRenderLista);

	addPlListaEl?.addEventListener("click", async (e) => {
		const item = e.target.closest(".pl-item");
		if (!item) return;
		const title = item.dataset.title;
		if (title) await addPlAdicionar(title);
	});

	addPlCriar?.addEventListener("click", addPlCriarEAdicionar);

	addPlNome?.addEventListener("keydown", (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			addPlCriarEAdicionar();
		} else if (e.key === "Escape") {
			e.preventDefault();
			addPlFecharModal();
		}
	});

	addPlFecharBtn?.addEventListener("click", addPlFecharModal);
	addPlModal?.addEventListener("click", (e) => {
		if (e.target === addPlModal) addPlFecharModal();
	});

	/* ==========================================================================
		14b. NOVA PLAYLIST
		========================================================================== */
	const novaPlModal = document.getElementById("m-nova-pl");
	const novaPlNome = document.getElementById("m-nova-pl-nome");
	const novaPlErro = document.getElementById("m-nova-pl-erro");
	const novaPlOk = document.getElementById("m-nova-pl-ok");
	const novaPlCancel = document.getElementById("m-nova-pl-cancel");

	const novaPlFechar = () => {
		novaPlModal?.classList.remove("on");
		novaPlErro?.classList.remove("on");
		if (novaPlErro) novaPlErro.textContent = "";
	};

	const novaPlAbrir = () => {
		if (!backend.playlistsCreate) return;
		if (novaPlNome) novaPlNome.value = "";
		if (novaPlErro) {
			novaPlErro.textContent = "";
			novaPlErro.classList.remove("on");
		}
		novaPlModal?.classList.add("on");
		setTimeout(() => novaPlNome?.focus(), 30);
	};

	document.getElementById("pl-nova")?.addEventListener("click", novaPlAbrir);
	novaPlCancel?.addEventListener("click", novaPlFechar);

	novaPlOk?.addEventListener("click", async () => {
		if (!novaPlNome || !backend.playlistsCreate) return;
		const nome = novaPlNome.value.trim();
		if (!nome) {
			if (novaPlErro) {
				novaPlErro.textContent = "Digite um nome.";
				novaPlErro.classList.add("on");
			}
			novaPlNome.focus();
			return;
		}

		novaPlOk.disabled = true;
		try {
			const r = await backend.playlistsCreate(nome);

			if (r && r.ok && r.jaExistia) {
				if (novaPlErro) {
					novaPlErro.textContent = `Já existe uma playlist chamada "${nome}".`;
					novaPlErro.classList.add("on");
				}
				novaPlNome.select();
				return;
			}

			if (!r || !r.ok) throw new Error((r && r.error) || "falha ao criar");

			novaPlFechar();
			await carregarBiblioteca();
			mostrarToast(`Playlist "${nome}" criada`);
		} catch (e) {
			if (novaPlErro) {
				novaPlErro.textContent = e.message || "erro ao criar";
				novaPlErro.classList.add("on");
			}
		} finally {
			if (novaPlOk) novaPlOk.disabled = false;
		}
	});

	novaPlNome?.addEventListener("keydown", (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			novaPlOk?.click();
		} else if (e.key === "Escape") {
			e.preventDefault();
			novaPlFechar();
		}
	});

	novaPlModal?.addEventListener("click", (e) => {
		if (e.target === novaPlModal) novaPlFechar();
	});

	/* ==========================================================================
		15. CONFIGURAÇÕES
		========================================================================== */
	const form = document.getElementById("f-settings");

	const SETTINGS_DEFAULTS = {
		"download.base": "",
		"deezer.arl": "",
		"deezer.quality": "mp3_320",
		"server.host": "127.0.0.1",
		"server.port": "5000",
	};

	function loadSettings(cfg) {
		Object.entries(cfg).forEach(([k, v]) => {
			const el = form.elements[k];
			if (el) el.value = v;
		});
	}
	const getSettings = () => Object.fromEntries(new FormData(form));

	loadSettings(SETTINGS_DEFAULTS);

	form.addEventListener("submit", (e) => {
		e.preventDefault();
		console.log("salvar", getSettings());
		const lbl = document.querySelector("#s-save span");
		lbl.textContent = "Salvo!";
		setTimeout(() => {
			lbl.textContent = "Salvar";
		}, 1500);
	});

	document.getElementById("s-reset").addEventListener("click", () => loadSettings(SETTINGS_DEFAULTS));

	document.querySelectorAll("[data-eye]").forEach((b) =>
		b.addEventListener("click", () => {
			const inp = b.parentElement.querySelector("input");
			const show = inp.type === "password";
			inp.type = show ? "text" : "password";
			b.querySelector("use").setAttribute("href", show ? "#i-eye-off" : "#i-eye");
		})
	);

	document.querySelectorAll("[data-pick]").forEach((b) =>
		b.addEventListener("click", async () => {
			if (!backend.pickBase) return;
			b.disabled = true;
			const res = await backend.pickBase();
			b.disabled = false;
			if (!res.ok) return;
			basePath = res.basePath;
			form.elements[b.dataset.pick].value = basePath;
			carregarBiblioteca();
			initServidor();
		})
	);

	/* ---- Contas das plataformas (Deezer / Spotify / YouTube) ----
		Mesmo padrão nos três cards: pílula de status + mensagem + Entrar/Sair.
		status: ok | expired | unknown | nocfg | none | checking */
	const loginBtn = document.getElementById("s-login");
	const loginMsg = document.getElementById("s-login-msg");

	const ACC = {
		deezer: { nome: "Deezer", entrar: "Entrar com Deezer" },
		spotify: { nome: "Spotify", entrar: "Entrar com Spotify" },
		youtube: { nome: "YouTube", entrar: "Entrar com Google" },
	};
	const accEl = (plat, suf) => document.getElementById(`acc-${plat}-${suf}`);

	function accMsg(plat, texto, tipo) {
		const el = plat === "deezer" ? loginMsg : accEl(plat, "msg");
		if (!el) return;
		el.textContent = texto || "";
		el.classList.toggle("err", tipo === "err");
		el.classList.toggle("ok", tipo === "ok");
	}

	// logado = tem credencial salva (mesmo vencida), para mostrar o botão Sair
	function accPintar(plat, status, { logado, rotulo } = {}) {
		const pill = accEl(plat, "pill");
		const txt = {
			ok: "Conectado",
			expired: logado ? "Sessão vencida" : "Desconectado",
			unknown: "Não deu para verificar",
			nocfg: plat === "youtube" ? "Sem login (opcional)" : "Configure primeiro",
			none: "Desconectado",
			checking: "Verificando…",
		}[status] || "Desconectado";
		if (pill) {
			pill.textContent = rotulo || txt;
			pill.dataset.st = status === "nocfg" ? "none" : status;
		}
		const btnIn = plat === "deezer" ? loginBtn : accEl(plat, "in");
		const btnOut = accEl(plat, "out");
		if (btnOut) btnOut.hidden = !logado;
		if (btnIn) btnIn.textContent = logado && status !== "ok" ? "Entrar de novo" : ACC[plat].entrar;
		if (plat === "spotify") {
			const bi = document.getElementById("acc-spotify-import");
			if (bi) bi.hidden = !(logado && status === "ok");
		}
	}

	async function accVerificarDeezer(forcar) {
		if (!backend.deezerRequireSession) return;
		accPintar("deezer", "checking");
		try {
			const [st, cfg] = await Promise.all([
				backend.deezerRequireSession({ forcar }),
				backend.configGet ? backend.configGet() : null,
			]);
			const status = st && st.status ? st.status : "unknown";
			accPintar("deezer", status, { logado: !!(cfg && cfg.arl === "saved") });
			if (status === "expired") accMsg("deezer", cfg && cfg.arl === "saved" ? "Sessão vencida — entre de novo" : "", "err");
			else if (status === "unknown") accMsg("deezer", "Sem conexão com o Deezer (não deu para verificar)");
			else accMsg("deezer", "");
		} catch (e) {
			accPintar("deezer", "unknown");
		}
	}

	async function accVerificarSpotify(forcar) {
		if (!backend.spotifyState) return;
		accPintar("spotify", "checking");
		try {
			const est = await backend.spotifyState();
			if (est && est.ok) {
				const cid = document.getElementById("s-cid");
				if (cid && !cid.value) cid.value = est.clientId || "";
				if (!accVerificarSpotify._viu) {
					accVerificarSpotify._viu = true;
					const g = document.getElementById("acc-spotify-guia");
					if (g) g.open = !est.clientId;
				}
				const sec = document.getElementById("s-csec");
				if (sec) sec.placeholder = est.hasSecret ? "•••••• (salvo — deixe em branco para manter)" : "Opcional";
				const red = document.getElementById("acc-spotify-redirect");
				if (red && est.redirectUri) red.textContent = est.redirectUri;
			}
			const logado = !!(est && est.loggedIn);
			const status = await backend.spotifySessao({ forcar });
			accPintar("spotify", status, { logado });
			if (status === "nocfg") accMsg("spotify", "Cole o Client ID do seu app e salve para poder entrar.");
			else if (status === "expired" && logado) accMsg("spotify", "Sessão vencida ou conta fora da lista de usuários do app.", "err");
			else if (status === "unknown") accMsg("spotify", "Não consegui falar com o Spotify agora.");
			else accMsg("spotify", "");
		} catch (e) {
			accPintar("spotify", "unknown");
		}
	}

	async function accVerificarYoutube(forcar) {
		if (!backend.youtubeSessao) return;
		accPintar("youtube", "checking");
		try {
			const est = await backend.youtubeState();
			const status = await backend.youtubeSessao({ forcar });
			const logado = !!(est && est.hasCookies);
			accPintar("youtube", status, { logado });
			if (status === "expired") accMsg("youtube", "Os cookies venceram — exporte e importe de novo.", "err");
			else if (status === "ok" && est && est.expiraEm) accMsg("youtube", `Cookies válidos até ${new Date(est.expiraEm).toLocaleDateString("pt-BR")} (podem cair antes).`);
			else accMsg("youtube", "");
		} catch (e) {
			accPintar("youtube", "unknown");
		}
	}

	async function verificarContaNaTela(forcar = false) {
		await Promise.all([accVerificarDeezer(forcar), accVerificarSpotify(forcar), accVerificarYoutube(forcar)]);
	}

	// Leva ao card da conta (usado pelos avisos "faça login" nas buscas/importações)
	function irParaConta(plat) {
		showView("settings");
		const card = document.getElementById("acc-" + plat);
		if (!card) return;
		card.scrollIntoView({ behavior: "smooth", block: "center" });
		card.classList.remove("acc-flash");
		void card.offsetWidth;
		card.classList.add("acc-flash");
	}

	// ---- Deezer
	loginBtn.addEventListener("click", async () => {
		if (!backend.deezerLogin) return accMsg("deezer", "Disponível só no app Electron", "err");
		loginBtn.disabled = true;
		try {
			const temPasta = await garantirBasePath();
			if (!temPasta) {
				accMsg("deezer", "Escolha a pasta para continuar a conexão.");
				return;
			}
			accMsg("deezer", "Faça login na janela do Deezer...");
			const res = await backend.deezerLogin();
			if (!res) return;
			if (res.ok) {
				accMsg("deezer", "Conectado! Servidor reiniciado ✅", "ok");
				try { await backend.deezerSessao?.({ forcar: true }); } catch (e) { }
				const cfg = backend.configGet ? await backend.configGet() : null;
				accPintar("deezer", "ok", { logado: !!(cfg && cfg.arl === "saved") });
			} else {
				accMsg("deezer", (res && res.error) || "login cancelado", "err");
			}
		} finally {
			loginBtn.disabled = false;
		}
	});
	accEl("deezer", "out")?.addEventListener("click", async (ev) => {
		const b = ev.currentTarget;
		b.disabled = true;
		const r = backend.deezerLogout ? await backend.deezerLogout() : { ok: false, error: "Disponível só no app Electron" };
		b.disabled = false;
		if (r.ok) { accMsg("deezer", "Você saiu da conta do Deezer."); await accVerificarDeezer(true); }
		else accMsg("deezer", r.error, "err");
	});

	// ---- Spotify
	accEl("spotify", "save")?.addEventListener("click", async (ev) => {
		const b = ev.currentTarget;
		b.disabled = true;
		const r = await backend.spotifySaveConfig?.({
			clientId: document.getElementById("s-cid").value,
			clientSecret: document.getElementById("s-csec").value,
		});
		b.disabled = false;
		if (r && r.ok) {
			document.getElementById("s-csec").value = "";
			await accVerificarSpotify(true);
			accMsg("spotify", "Client ID salvo ✅ — agora clique em Entrar com Spotify.", "ok");
		} else accMsg("spotify", (r && r.error) || "Disponível só no app Electron", "err");
	});
	accEl("spotify", "in")?.addEventListener("click", async (ev) => {
		const b = ev.currentTarget;
		if (!backend.spotifyLogin) return accMsg("spotify", "Disponível só no app Electron", "err");
		const cidEl = document.getElementById("s-cid");
		const cid = (cidEl?.value || "").trim();
		const guia = document.getElementById("acc-spotify-guia");
		if (!cid) {
			if (guia) guia.open = true;
			accMsg("spotify", "Falta o Client ID. Siga o passo a passo abaixo e cole o ID no campo.", "err");
			guia?.scrollIntoView({ behavior: "smooth", block: "center" });
			cidEl?.focus();
			return;
		}
		b.disabled = true;
		// salva o ID digitado (e o secret, se houver) antes de abrir o navegador
		const sv = await backend.spotifySaveConfig?.({
			clientId: cid,
			clientSecret: document.getElementById("s-csec")?.value || "",
		});
		if (!sv || !sv.ok) {
			b.disabled = false;
			if (guia) guia.open = true;
			accMsg("spotify", (sv && sv.error) || "Não consegui salvar o Client ID", "err");
			cidEl?.focus();
			return;
		}
		document.getElementById("s-csec").value = "";
		accMsg("spotify", "Autorize no navegador que abriu… (até 5 min)");
		const r = await backend.spotifyLogin();
		b.disabled = false;
		await accVerificarSpotify(true);
		if (r.ok) accMsg("spotify", "Conectado ao Spotify ✅", "ok");
		else accMsg("spotify", r.error, "err");
	});
	accEl("spotify", "out")?.addEventListener("click", async () => {
		await backend.spotifyLogout?.();
		accMsg("spotify", "Você saiu do Spotify.");
		await accVerificarSpotify(true);
	});
	accEl("spotify", "copy")?.addEventListener("click", async () => {
		const t = document.getElementById("acc-spotify-redirect")?.textContent || "";
		try { await navigator.clipboard.writeText(t); mostrarToast("Redirect URI copiado"); } catch (e) { }
	});

	// ---- Importar do Spotify (playlists + curtidas; o áudio vem do Deezer) ----
	// Sem fechar por Esc/clique fora de propósito: o cancelamento passa pelo botão,
	// que interrompe o laço entre uma chamada e outra.
	const spImpModal = document.getElementById("m-sp-import");
	const spImpFontes = document.getElementById("m-sp-import-fontes");
	const spImpProg = document.getElementById("m-sp-import-prog");
	const spImpBar = document.getElementById("m-sp-import-bar");
	const spImpFase = document.getElementById("m-sp-import-fase");
	const spImpResult = document.getElementById("m-sp-import-result");
	const spImpMsg = document.getElementById("m-sp-import-msg");
	const spImpCancel = document.getElementById("m-sp-import-cancel");
	const spImpGo = document.getElementById("m-sp-import-go");
	let spImpItens = [];
	let spImpRodando = false;
	let spImpCancelar = false;

	const spImpFechar = () => { spImpModal?.classList.remove("on"); };
	const spImpFalar = (t) => { if (spImpFase) spImpFase.textContent = t || ""; };
	const spImpErro = (t) => { if (spImpMsg) spImpMsg.textContent = t || ""; };
	const spImpBarra = (pct) => { if (spImpBar) spImpBar.style.width = Math.max(0, Math.min(100, pct)) + "%"; };

	function spImpEtapa(nome) {
		if (spImpFontes) spImpFontes.hidden = nome !== "fontes";
		if (spImpProg) spImpProg.hidden = nome !== "prog";
		if (spImpResult) spImpResult.hidden = nome !== "result";
		if (spImpGo) spImpGo.style.display = nome === "fontes" ? "" : "none";
	}

	async function spImpAbrir() {
		if (!backend.spotifyFontes) { accMsg("spotify", "Disponível só no app Electron", "err"); return; }
		spImpErro("");
		if (spImpResult) spImpResult.innerHTML = "";
		spImpEtapa("fontes");
		if (spImpFontes) spImpFontes.innerHTML = '<div class="sp-fonte"><span class="n">Carregando suas playlists…</span></div>';
		if (spImpGo) spImpGo.disabled = true;
		spImpModal?.classList.add("on");
		try {
			// O áudio vem do Deezer, então ele precisa estar pronto antes
			const st = backend.serverStatus ? await backend.serverStatus() : null;
			if (!st || !st.ready) {
				const dica = !st || st.engine === "missing"
					? "Falta o componente de download. Reinstale o app e tente de novo."
					: st.arl !== "saved"
						? "Entre com o Deezer primeiro (na mesma tela, acima) — o áudio da importação vem de lá."
						: "O Deezer está desligado. Ligue o servidor na tela inicial e tente de novo.";
				if (spImpFontes) spImpFontes.innerHTML = "";
				spImpErro(dica);
				return;
			}
			const f = await backend.spotifyFontes();
			if (!f || !f.ok) {
				if (spImpFontes) spImpFontes.innerHTML = "";
				spImpErro((f && f.error) || "não consegui falar com o Spotify");
				await accVerificarSpotify(true);
				return;
			}
			const itens = [];
			if (f.curtidas > 0) itens.push({ tipo: "curtidas", id: "", nome: "Músicas curtidas", total: f.curtidas });
			for (const p of (f.playlists || [])) {
				if (!p.total) continue;
				itens.push({ tipo: "playlist", id: p.id, nome: p.nome, total: p.total });
			}
			if (!itens.length) {
				if (spImpFontes) spImpFontes.innerHTML = "";
				spImpErro("Nada para importar: nenhuma playlist com músicas nem curtidas.");
				return;
			}
			if (spImpFontes) {
				spImpFontes.innerHTML = itens.map((it, i) =>
					`<label class="sp-fonte"><input type="radio" name="sp-fonte" value="${i}"${i === 0 ? " checked" : ""}>` +
					`<span class="n">${esc(it.nome)}</span><span class="t">${it.total} música${it.total === 1 ? "" : "s"}</span></label>`
				).join("");
			}
			spImpItens = itens;
			if (spImpGo) spImpGo.disabled = false;
		} catch (e) {
			if (spImpFontes) spImpFontes.innerHTML = "";
			spImpErro("não consegui abrir a importação");
		}
	}

	function spImpMostrarResultado({ titulo, feitas, total, naoCasadas, falhas, cortado, ignoradas }) {
		spImpEtapa("result");
		let html = `<p class="sp-resumo">Playlist <b>${esc(titulo)}</b>: <b>${feitas}</b> de ${total} baixadas.</p>`;
		if (cortado) html += `<p class="sp-resumo">A fonte passou do limite de 2000 músicas — o restante ficou de fora.</p>`;
		if (ignoradas > 0) html += `<p class="sp-resumo">${ignoradas} indisponível(eis) no Spotify ${ignoradas === 1 ? "foi ignorada" : "foram ignoradas"}.</p>`;
		const pendentes = naoCasadas.map((de) => ({ de, motivo: "não achei no Deezer" }))
			.concat((falhas || []).map((x) => ({ de: x.de, motivo: x.erro })));
		if (pendentes.length) {
			const MAX = 50;
			html += `<p class="sp-resumo">Não entraram (${pendentes.length}):</p><ul class="sp-nao">` +
				pendentes.slice(0, MAX).map((p) => `<li>${esc(p.de)} — ${esc(p.motivo)}</li>`).join("") +
				`</ul>` + (pendentes.length > MAX ? `<p class="sp-resumo">+${pendentes.length - MAX} outras.</p>` : "");
		}
		if (spImpResult) spImpResult.innerHTML = html;
		mostrarToast(`"${titulo}" importada (${feitas}/${total})`);
	}

	async function spImpExecutar() {
		const idx = Number((spImpFontes?.querySelector('input[name="sp-fonte"]:checked') || {}).value);
		const fonte = spImpItens[idx];
		if (!fonte) { spImpErro("Escolha uma fonte."); return; }
		spImpRodando = true;
		spImpCancelar = false;
		spImpErro("");
		spImpEtapa("prog");
		if (spImpCancel) { spImpCancel.textContent = "Cancelar"; spImpCancel.disabled = false; }
		spImpBarra(0);
		try {
			// 1) faixas do Spotify
			spImpFalar("Buscando músicas no Spotify…");
			const fx = await backend.spotifyFaixas({ tipo: fonte.tipo, id: fonte.id });
			if (!fx || !fx.ok) throw new Error((fx && fx.error) || "falha no Spotify");
			const faixas = fx.faixas || [];
			if (!faixas.length) throw new Error("Essa fonte veio vazia.");
			if (spImpCancelar) return;

			// 2) casar com a Deezer (lotes de 25)
			const casadas = [];
			const naoCasadas = [];
			const LOTE = 25;
			for (let i = 0; i < faixas.length; i += LOTE) {
				if (spImpCancelar) return;
				const lote = faixas.slice(i, i + LOTE);
				spImpFalar(`Localizando no Deezer ${Math.min(i + LOTE, faixas.length)}/${faixas.length}…`);
				spImpBarra((i / faixas.length) * 50);
				const r = await backend.spotifyCasar(lote);
				if (!r || !r.ok) throw new Error((r && r.error) || "falha no casamento");
				(r.resultados || []).forEach((m, j) => {
					const orig = lote[j] || {};
					const de = `${(orig.artistas || []).join(", ")} — ${orig.nome || "?"}`;
					if (m && m.ok) casadas.push({ ...m, de });
					else naoCasadas.push(de);
				});
			}
			if (spImpCancelar) return;
			if (!casadas.length) throw new Error("Nenhuma música foi localizada no Deezer.");

			// 3) playlist nova (nome único)
			spImpFalar("Criando a playlist…");
			spImpBarra(50);
			const base = `Spotify - ${fonte.nome}`.slice(0, 80);
			let titulo = "";
			for (let n = 0; n < 25 && !titulo; n++) {
				const cand = n === 0 ? base : `${base} (${n + 1})`;
				const c = await backend.playlistsCreate(cand);
				if (!c || !c.ok) throw new Error((c && c.error) || "não consegui criar a playlist");
				if (!c.jaExistia) titulo = c.title || cand;
			}
			if (!titulo) throw new Error("Não consegui um nome livre para a playlist.");
			if (spImpCancelar) return;

			// 4) baixar + adicionar uma a uma (usa a fila normal de download)
			const falhas = [];
			let feitas = 0;
			for (const m of casadas) {
				if (spImpCancelar) return;
				spImpFalar(`Baixando ${feitas + 1}/${casadas.length} — ${m.artista} — ${m.titulo}`);
				spImpBarra(50 + ((feitas / casadas.length) * 50));
				try {
					const a = await backend.playlistsAddFaixa(titulo, m.id);
					if (a && a.ok) feitas++;
					else falhas.push({ de: m.de, erro: (a && a.error) || "falha" });
				} catch (e) {
					falhas.push({ de: m.de, erro: (e && e.message) || "falha" });
				}
			}
			spImpBarra(100);

			// 5) resultado
			carregarBiblioteca();
			spImpMostrarResultado({
				titulo, feitas, total: casadas.length, naoCasadas, falhas,
				cortado: !!fx.cortado, ignoradas: fx.ignoradas || 0
			});
		} catch (e) {
			spImpEtapa("fontes");
			spImpErro((e && e.message) || "falha na importação");
		} finally {
			spImpRodando = false;
			const cancelou = spImpCancelar;
			spImpCancelar = false;
			if (spImpCancel) { spImpCancel.textContent = "Fechar"; spImpCancel.disabled = false; }
			if (spImpGo) spImpGo.disabled = false;
			if (cancelou) {
				spImpFechar();
				mostrarToast("Importação cancelada");
			}
		}
	}

	document.getElementById("acc-spotify-import")?.addEventListener("click", () => spImpAbrir());
	spImpGo?.addEventListener("click", () => { if (!spImpRodando) spImpExecutar(); });
	spImpCancel?.addEventListener("click", () => {
		if (spImpRodando) {
			spImpCancelar = true;
			spImpCancel.disabled = true;
			spImpCancel.textContent = "Cancelando…";
		} else spImpFechar();
	});

	// ---- YouTube
	accEl("youtube", "in")?.addEventListener("click", async (ev) => {
		const b = ev.currentTarget;
		if (!backend.youtubeLogin) return accMsg("youtube", "Disponível só no app Electron", "err");
		b.disabled = true;
		accMsg("youtube", "Entre na sua conta Google na janela que abriu…");
		const r = await backend.youtubeLogin();
		b.disabled = false;
		if (r.ok) {
			await accVerificarYoutube(true);
			accMsg("youtube", `Conectado ao YouTube ✅ (${r.count} cookies). Vale já nos próximos downloads.`, "ok");
		} else if (r.error === "cancelado") accMsg("youtube", "");
		else accMsg("youtube", r.error, "err");
	});
	document.getElementById("acc-youtube-file")?.addEventListener("click", async (e) => {
		e.preventDefault();
		if (!backend.youtubeImportar) return accMsg("youtube", "Disponível só no app Electron", "err");
		const r = await backend.youtubeImportar();
		if (r.ok) {
			await accVerificarYoutube(true);
			accMsg("youtube", `Cookies importados (${r.count}) ✅ Valem já nos próximos downloads.`, "ok");
		} else if (r.error !== "cancelado") accMsg("youtube", r.error, "err");
	});
	accEl("youtube", "out")?.addEventListener("click", async () => {
		await backend.youtubeLogout?.();
		accMsg("youtube", "Você saiu do YouTube.");
		await accVerificarYoutube(true);
	});

	// links externos dentro dos cards
	document.querySelectorAll(".acc-card [data-ext]").forEach((a) =>
		a.addEventListener("click", (e) => { e.preventDefault(); backend.openExternal?.(a.dataset.ext); })
	);

	const checkBtn = document.getElementById("s-check");
	const checkMsg = document.getElementById("s-check-msg");

	checkBtn.addEventListener("click", async () => {
		if (!backend.serverStatus) {
			checkMsg.style.color = "#ff4d6d";
			checkMsg.textContent = "Disponível só no app Electron";
			return;
		}
		checkBtn.disabled = true;
		const st = await backend.serverStatus();
		checkBtn.disabled = false;
		if (st.ready) {
			checkMsg.style.color = "#1db954";
			checkMsg.textContent = "Tudo certo ✅";
		} else if (checarServidor) {
			checkMsg.style.color = "var(--mut)";
			checkMsg.textContent = "Abrindo o passo a passo...";
			checarServidor();
		}
	});

	/* ==========================================================================
		16. BANNER DE "SEM CONEXÃO"
		========================================================================== */
	const bannerEl = document.getElementById("aviso-sessao");
	const bannerTxt = bannerEl ? bannerEl.querySelector("span") : null;
	const bannerBtn = document.getElementById("aviso-sessao-btn");
	const bannerRetest = document.getElementById("aviso-retestar");
	const bannerFechar = document.getElementById("aviso-fechar");
	let bannerMotivo = "";
	let bannerFechado = ""; // motivo que o usuário fechou: não reaparece até o problema sumir

	function mostrarBannerOffline(motivo, forcar = false) {
		if (!bannerEl || !bannerTxt) return;
		if (forcar) bannerFechado = "";
		else if (bannerFechado === motivo) return;
		if (bannerEl.classList.contains("on") && bannerMotivo === motivo) return;
		bannerMotivo = motivo;

		if (motivo === "sessao") {
			bannerTxt.textContent =
				"⚠️ Sua sessão do Deezer venceu. Você pode ouvir e navegar no que já baixou; os downloads vão falhar até entrar de novo.";
			if (bannerBtn) {
				bannerBtn.style.display = "";
				bannerBtn.textContent = "Entrar novamente";
			}
		} else if (motivo === "rede") {
			bannerTxt.textContent =
				"⚠️ Sem conexão com o Deezer. Você pode ouvir e navegar no que já baixou; buscas online e downloads voltam quando a conexão voltar.";
			if (bannerBtn) bannerBtn.style.display = "none";
		} else {
			bannerTxt.textContent =
				"⚠️ Sem conexão com o servidor local. Você pode ouvir e navegar no que já baixou; os downloads vão falhar até o servidor voltar.";
			if (bannerBtn) bannerBtn.style.display = "none";
		}

		if (bannerRetest) bannerRetest.style.display = motivo === "sessao" ? "none" : "";
		bannerEl.classList.add("on");
	}

	function esconderBannerOffline() {
		if (!bannerEl) return;
		bannerEl.classList.remove("on");
		bannerMotivo = "";
		bannerFechado = "";
	}

	// true quando há ARL guardado (distingue "nunca logou" de "sessão venceu")
	async function temArlSalvo() {
		try {
			const cfg = backend.configGet ? await backend.configGet() : null;
			return !!(cfg && cfg.arl === "saved");
		} catch (e) { return false; }
	}

	bannerFechar?.addEventListener("click", () => {
		bannerEl.classList.remove("on");
		bannerFechado = bannerMotivo;
	});

	bannerRetest?.addEventListener("click", async () => {
		const rotulo = bannerRetest.textContent;
		bannerRetest.disabled = true;
		bannerRetest.textContent = "Testando...";
		let ok = false;
		try {
			if (bannerMotivo === "servidor") {
				const st = backend.serverStatus ? await backend.serverStatus() : null;
				ok = !!(st && st.ready);
			} else if (backend.deezerSessao) {
				const s = await backend.deezerSessao({ forcar: true });
				ok = s === "ok";
				if (s === "expired") mostrarBannerOffline("sessao", true);
			}
		} catch (e) { ok = false; }
		bannerRetest.disabled = false;
		bannerRetest.textContent = rotulo;
		if (ok) {
			esconderBannerOffline();
			mostrarToast("Conexão restabelecida ✅");
		} else if (bannerMotivo !== "sessao") {
			mostrarToast("Ainda sem conexão");
		}
	});

	let saudeTimer = null;
	let saudeIntervalo = 30000;
	let falhasSeguidas = 0;

	async function checarSaude() {
		if (!backend.serverStatus) return;
		const st = await backend.serverStatus();
		if (st.ready) {
			falhasSeguidas = 0;
			saudeIntervalo = 30000;
			if (bannerMotivo === "servidor") esconderBannerOffline();
		} else {
			falhasSeguidas++;
			if (falhasSeguidas >= 4 && saudeIntervalo !== 60000) {
				saudeIntervalo = 60000;
			}
			const lib = backend.biblioteca ? await backend.biblioteca().catch(() => null) : null;
			const tem =
				lib &&
				((lib.artists && lib.artists.length) ||
					(lib.albums && lib.albums.length) ||
					(lib.playlists && lib.playlists.length));
			if (tem && bannerMotivo !== "sessao") mostrarBannerOffline("servidor");
		}

		clearTimeout(saudeTimer);
		saudeTimer = setTimeout(checarSaude, saudeIntervalo);
	}

	if (bannerBtn) {
		bannerBtn.addEventListener("click", async () => {
			if (!backend.deezerLogin) return;
			bannerBtn.disabled = true;
			bannerBtn.textContent = "Aguarde...";
			const r = await backend.deezerLogin();
			bannerBtn.disabled = false;
			bannerBtn.textContent = "Entrar novamente";
			if (r && r.ok) esconderBannerOffline();
		});
	}

	let sessaoTimer = null;
	let sessaoOcupado = false;

	function abrirModalLogin() {
		if (typeof checarServidor === "function") {
			checarServidor();
			return;
		}
		document.getElementById("s-login")?.click();
	}
	// ===== Modal da pasta base (#m-basepath) =====
	// Usuário novo clicava em "Entrar com Deezer" e caía direto no seletor
	// de pastas sem entender por quê. Agora o modal explica antes e só abre
	// o seletor depois do "Escolher pasta". Retorna true para seguir o login.
	const modalBase = document.getElementById("m-basepath");
	const baseAtual = document.getElementById("m-basepath-atual");
	const baseMsg = document.getElementById("m-basepath-msg");
	const basePick = document.getElementById("m-basepath-pick");
	const baseCancel = document.getElementById("m-basepath-cancel");

	function garantirBasePath() {
		return new Promise((resolve) => {
			(async () => {
				try {
					if (!backend.configGet) return resolve(true); // fora do Electron: o login trata
					const cfg = await backend.configGet();
					if (cfg && cfg.basePath) return resolve(true);
				} catch (e) {
					return resolve(true); // falhou: segue o fluxo antigo (backend pede a pasta)
				}
				if (baseAtual) {
					baseAtual.textContent = "Nenhuma pasta escolhida ainda";
					baseAtual.classList.add("empty");
				}
				if (baseMsg) baseMsg.textContent = "";
				if (basePick) basePick.disabled = false;
				modalBase?.classList.add("on");
				basePick?.focus();

				const limpar = () => {
					modalBase?.classList.remove("on");
					basePick?.removeEventListener("click", onPick);
					baseCancel?.removeEventListener("click", onCancel);
					modalBase?.removeEventListener("click", onFora);
					document.removeEventListener("keydown", onKey);
				};
				const onPick = async () => {
					if (!backend.pickBase) {
						if (baseMsg) baseMsg.textContent = "Disponível só no app Electron";
						return;
					}
					basePick.disabled = true;
					try {
						const r = await backend.pickBase();
						if (r && r.ok) {
							if (baseAtual) {
								baseAtual.textContent = r.basePath;
								baseAtual.classList.remove("empty");
							}
							limpar();
							resolve(true);
						} else if (baseMsg) {
							baseMsg.textContent = (r && r.error) || "cancelado";
						}
					} finally {
						basePick.disabled = false;
					}
				};
				const onCancel = () => { limpar(); resolve(false); };
				const onFora = (e) => { if (e.target === modalBase) { limpar(); resolve(false); } };
				const onKey = (e) => {
					if (e.key === "Escape") { e.preventDefault(); limpar(); resolve(false); }
					else if (e.key === "Enter") { e.preventDefault(); onPick(); }
				};

				basePick?.addEventListener("click", onPick);
				baseCancel?.addEventListener("click", onCancel);
				modalBase?.addEventListener("click", onFora);
				document.addEventListener("keydown", onKey);
			})();
		});
	}

	// ===== Assistente de primeira execução (#m-wizard) =====
	// Passo a passo: boas-vindas -> pasta -> Deezer -> fim. Os passos do meio
	// só entram quando falta algo; quem já tem tudo nunca vê o assistente.
	// Sem fechar por Esc/clique fora: a saída é pelos botões ("Agora não"
	// dispensa de vez; dá para reabrir em Configurações > Assistente).
	const wizModal = document.getElementById("m-wizard");
	const wizDots = document.getElementById("m-wizard-dots");
	const wizTitle = document.getElementById("m-wizard-title");
	const wizSub = document.getElementById("m-wizard-sub");
	const wizInfo = document.getElementById("m-wizard-info");
	const wizMsgEl = document.getElementById("m-wizard-msg");
	const wizSkip = document.getElementById("m-wizard-skip");
	const wizBack = document.getElementById("m-wizard-back");
	const wizNext = document.getElementById("m-wizard-next");
	let wizPassos = [];
	let wizIdx = 0;
	let wizCfg = {};

	const wizMsg = (t) => { if (wizMsgEl) wizMsgEl.textContent = t || ""; };
	const wizTravado = (d) => {
		if (wizNext) wizNext.disabled = d;
		if (wizBack) wizBack.disabled = d;
		if (wizSkip) wizSkip.disabled = d;
	};

	function wizRender() {
		const passo = wizPassos[wizIdx];
		if (wizDots) {
			wizDots.innerHTML = wizPassos.map((_, i) => `<i class="${i <= wizIdx ? "on" : ""}"></i>`).join("");
		}
		const conf = {
			ola: {
				titulo: "Bem-vindo ao OpenSound",
				sub: "Vamos deixar tudo pronto em menos de 1 minuto: a pasta das suas músicas e a conexão com o Deezer.",
				next: "Começar", back: false, skip: true, info: ""
			},
			pasta: {
				titulo: "Onde salvar suas músicas?",
				sub: "Escolha a pasta onde o app vai guardar seus downloads. Dá para trocar depois nas Configurações.",
				next: "Escolher pasta", back: true, skip: true, info: ""
			},
			deezer: {
				titulo: "Conecte seu Deezer",
				sub: "Entre com sua conta para baixar e ouvir. Vai abrir uma janela do Deezer — é só fazer login nela.",
				next: "Entrar com Deezer", back: true, skip: true, info: ""
			},
			fim: {
				titulo: "Tudo pronto!",
				sub: "Sua pasta está escolhida e o Deezer conectado. Boa música!",
				next: "Começar a usar", back: false, skip: false,
				info: wizCfg.basePath ? `Pasta: ${wizCfg.basePath}` : ""
			}
		}[passo] || {};
		if (wizTitle) wizTitle.textContent = conf.titulo || "";
		if (wizSub) wizSub.textContent = conf.sub || "";
		if (wizInfo) {
			if (conf.info) {
				wizInfo.textContent = conf.info;
				wizInfo.classList.remove("empty");
				wizInfo.hidden = false;
			} else wizInfo.hidden = true;
		}
		if (wizNext) wizNext.textContent = conf.next || "Avançar";
		if (wizBack) wizBack.style.display = conf.back ? "" : "none";
		if (wizSkip) wizSkip.style.display = conf.skip ? "" : "none";
	}

	function wizAbrir(cfg) {
		wizCfg = cfg || {};
		wizPassos = ["ola"];
		if (!wizCfg.basePath) wizPassos.push("pasta");
		if (wizCfg.arl !== "saved") wizPassos.push("deezer");
		wizPassos.push("fim");
		wizIdx = 0;
		wizMsg("");
		wizTravado(false);
		wizRender();
		wizModal?.classList.add("on");
	}

	async function wizVerificar() {
		if (!backend.configGet) return;
		const cfg = await backend.configGet();
		if (!cfg || cfg.wizardVisto) return;
		if (cfg.basePath && cfg.arl === "saved") {
			// Gente que já usava o app antes do assistente existir: marca e não mostra
			try { await backend.configWizardVisto?.(); } catch (e) { /* segue */ }
			return;
		}
		wizAbrir(cfg);
	}

	wizNext?.addEventListener("click", async () => {
		const passo = wizPassos[wizIdx];
		if (passo === "fim") {
			try { await backend.configWizardVisto?.(); } catch (e) { /* segue */ }
			wizModal?.classList.remove("on");
			return;
		}
		if (passo === "ola") {
			wizIdx++;
			wizMsg("");
			wizRender();
			return;
		}
		wizTravado(true);
		try {
			if (passo === "pasta") {
				const ok = await garantirBasePath();
				if (!ok) {
					wizMsg('Escolha a pasta para continuar — ou pule com "Agora não".');
					return;
				}
				try {
					const cfg = await backend.configGet();
					if (cfg) wizCfg = cfg;
				} catch (e) { /* segue */ }
				wizIdx++;
				wizMsg("");
				wizRender();
			} else if (passo === "deezer") {
				if (!backend.deezerLogin) { wizMsg("Disponível só no app Electron"); return; }
				wizMsg("Faça login na janela do Deezer…");
				const res = await backend.deezerLogin();
				if (res && res.ok) {
					wizMsg("");
					try { await backend.deezerSessao?.({ forcar: true }); } catch (e) { /* segue */ }
					try { await accVerificarDeezer(true); } catch (e) { /* segue */ }
					try { carregarBiblioteca(); } catch (e) { /* segue */ }
					wizCfg.arl = "saved";
					wizIdx++;
					wizRender();
				} else {
					wizMsg((res && res.error) || "login cancelado");
				}
			}
		} finally {
			wizTravado(false);
		}
	});

	wizBack?.addEventListener("click", () => {
		if (wizIdx > 0) {
			wizIdx--;
			wizMsg("");
			wizRender();
		}
	});

	wizSkip?.addEventListener("click", async () => {
		try { await backend.configWizardVisto?.(); } catch (e) { /* segue */ }
		wizModal?.classList.remove("on");
	});

	document.getElementById("s-wizard")?.addEventListener("click", async () => {
		let cfg = {};
		try { cfg = (backend.configGet && await backend.configGet()) || {}; } catch (e) { /* segue */ }
		wizAbrir(cfg);
	});

	// ===== Modal de pré-requisitos (#m-prereq) =====
	const modalPrereq = document.getElementById("m-prereq");
	const prereqTitle = document.getElementById("m-prereq-title");
	const prereqSub = document.getElementById("m-prereq-sub");
	const prereqSteps = document.getElementById("m-prereq-steps");
	const prereqMsg = document.getElementById("m-prereq-msg");
	const prereqAction = document.getElementById("m-prereq-action");
	const prereqActionLabel = document.getElementById("m-prereq-action-label");
	const prereqRecheck = document.getElementById("m-prereq-recheck");

	let prereqAcao = null; // 'login' | 'start' | null

	function prereqFechar() {
		modalPrereq?.classList.remove("on");
		prereqAcao = null;
	}

	async function checarServidor() {
		if (!backend.serverStatus) return;
		if (prereqMsg) prereqMsg.textContent = "";
		if (prereqRecheck) prereqRecheck.disabled = true;

		const st = await backend.serverStatus();
		if (prereqRecheck) prereqRecheck.disabled = false;

		if (st && st.ready) {
			prereqFechar();
			const checkMsg = document.getElementById("s-check-msg");
			if (checkMsg) {
				checkMsg.style.color = "#1db954";
				checkMsg.textContent = "Tudo certo ✅";
			}
			return;
		}

		let titulo = "";
		let sub = "";
		let passos = [];
		let acaoLabel = "";
		let acao = null;

		if (!st || st.engine === "missing") {
			titulo = "Falta o componente de download";
			sub = "O app precisa do Python com o pacote deezer_downloader para baixar.";
			passos = [
				"Feche o app.",
				"Reinstale o OpenSound (o instalador já traz o Python embutido).",
				"Abra o app de novo.",
			];
		} else if (st.arl !== "saved") {
			titulo = "Falta entrar com o Deezer";
			sub = "O app baixa usando a sua conta Deezer. Entre uma vez para autorizar.";
			passos = [
				"Clique em Entrar com Deezer.",
				"Faça login na janela que abrir.",
				"Volte pro app — o servidor sobe sozinho.",
			];
			acaoLabel = "Entrar com Deezer";
			acao = "login";
		} else if (!st.running) {
			titulo = "O Deezer está desligado";
			sub = "O servidor local está parado. Ligue para poder baixar.";
			passos = [
				"Clique em Ligar o Deezer.",
				"Aguarde alguns segundos.",
				"Verifique de novo.",
			];
			acaoLabel = "Ligar o Deezer";
			acao = "start";
		} else {
			titulo = "O Deezer não respondeu";
			sub = "O servidor está rodando mas não respondeu à verificação.";
			passos = [
				"Clique em Entrar novamente para renovar a sessão.",
				"Se continuar, feche e abra o app.",
			];
			acaoLabel = "Entrar novamente";
			acao = "login";
		}

		if (prereqTitle) prereqTitle.textContent = titulo;
		if (prereqSub) prereqSub.textContent = sub;
		if (prereqSteps) {
			prereqSteps.innerHTML = passos
				.map((p) => `<li>${esc(p)}</li>`)
				.join("");
		}
		if (prereqActionLabel) prereqActionLabel.textContent = acaoLabel || "";
		if (prereqAction) prereqAction.style.display = acao ? "" : "none";
		prereqAcao = acao;
		modalPrereq?.classList.add("on");
	}

	prereqRecheck?.addEventListener("click", () => checarServidor());

	prereqAction?.addEventListener("click", async () => {
		if (!prereqAcao) return;
		prereqAction.disabled = true;
		try {
			if (prereqAcao === "login") {
				const temPasta = await garantirBasePath();
				if (!temPasta) {
					if (prereqMsg) prereqMsg.textContent = "Escolha a pasta para continuar a conexão.";
					return;
				}
				const r = await backend.deezerLogin?.();
				if (r && r.ok) {
					esconderBannerOffline();
					await checarServidor();
					try { await backend.deezerSessao?.({ forcar: true }); } catch (e) { }
					carregarBiblioteca();
				} else if (prereqMsg) {
					prereqMsg.textContent = (r && r.error) || "login cancelado";
				}
			} else if (prereqAcao === "start") {
				const r = await backend.serverStart?.();
				if (r && r.ready) {
					await checarServidor();
				} else if (prereqMsg) {
					prereqMsg.textContent = (r && r.error) || "não subiu";
				}
			}
		} finally {
			prereqAction.disabled = false;
		}
	});

	modalPrereq?.addEventListener("click", (e) => {
		if (e.target === modalPrereq) prereqFechar();
	});




	// (não duplicar: o botão acima já tem handler único para login/start)

	let garantindo = false;
	/* ==========================================================================
		ABAS LOCAL | ONLINE (Mais queridas e Playlists)
		========================================================================== */
	const ON_PAGE = 30;
	const onPl = { index: 0, filtro: "todas", busca: "", carregando: false, baixando: false, total: null };
	const onFav = { index: 0, carregando: false, rodando: false, parar: false, total: null, filtro: false, pend: [], locais: {}, indisp: new Set(), ids: [], lista: [], det: new Map(), page: 1, tok: 0, datas: {}, ordem: "desc", busca: "", buscaSet: null };

	// Fila do "Baixar todas" dos favoritos (só existe no renderer: o servidor conhece apenas a faixa em andamento)
	const favQ = { itens: [], mapa: new Map(), todos: new Set(), ok: 0, page: 1, carregando: false, tentados: new Set() };

	function favQLinha(id) {
		const row = document.querySelector(`#t-online-fav tr.row[data-id="${id}"]`);
		const acts = row && row.querySelector(".acts");
		if (acts) acts.innerHTML = onFavAcaoHTML(id, row.dataset.localId);
	}

	function favQIniciar(ids) {
		favQ.itens = ids.map((id) => ({ id: String(id), estado: "fila", erro: "" }));
		favQ.mapa = new Map(favQ.itens.map((x) => [x.id, x]));
		favQ.todos = new Set(favQ.itens.map((x) => x.id));
		favQ.ok = 0;
		favQ.page = 1;
		favQ.tentados.clear();
		favQ.itens.forEach((x) => favQLinha(x.id));
		renderFavQ();
	}

	function favQEstado(id, estado, erro = "") {
		const it = favQ.mapa.get(String(id));
		if (!it) return;
		it.estado = estado;
		it.erro = erro;
		favQLinha(it.id);
		renderFavQ();
	}

	function favQRemover(id, contarOk = false) {
		const it = favQ.mapa.get(String(id));
		if (!it) return;
		favQ.mapa.delete(it.id);
		favQ.itens = favQ.itens.filter((x) => x !== it);
		if (contarOk) favQ.ok++;
		renderFavQ();
	}

	// Fim do lote: o que sobrou na fila/andamento volta a ser botão "Baixar"; erros ficam listados
	function favQFinalizar() {
		const sobras = favQ.itens.filter((x) => x.estado === "fila" || x.estado === "run");
		sobras.forEach((x) => { favQ.mapa.delete(x.id); });
		favQ.itens = favQ.itens.filter((x) => !sobras.includes(x));
		sobras.forEach((x) => favQLinha(x.id));
		renderFavQ();
	}

	async function renderFavQ() {
		const box = document.getElementById("dl-favq");
		const pager = document.getElementById("dl-favq-pager");
		if (!box) return;
		const its = favQ.itens;
		if (!its.length) {
			box.innerHTML = "";
			if (pager) pager.innerHTML = "";
			return;
		}
		const run = its.filter((x) => x.estado === "run");
		const fila = its.filter((x) => x.estado === "fila");
		const err = its.filter((x) => x.estado === "err");
		const ordem = [...run, ...fila, ...err];
		const pages = Math.max(1, Math.ceil(ordem.length / PG));
		if (favQ.page > pages) favQ.page = pages;
		const ini = (favQ.page - 1) * PG;
		const vis = ordem.slice(ini, ini + PG);

		const resumo = [
			`${run.length} baixando`,
			`${fila.length} na fila`,
			err.length ? `${err.length} com erro` : "",
			favQ.ok ? `${favQ.ok} concluída(s)` : "",
		].filter(Boolean).join(" · ");

		const linhas = vis.map((it, i) => {
			const t = onFav.det.get(it.id);
			const cls = it.estado === "run" ? "run" : it.estado === "err" ? "err" : "queue";
			const info = it.estado === "run" ? "Baixando..." : it.estado === "err" ? it.erro || "Erro" : "Na fila";
			const bg = t && t.cover ? `url('${esc(t.cover)}') center/cover` : grad(ini + i + 3);
			return `<div class="dl-item ${cls}" data-id="${esc(it.id)}">
				<div class="cv" style="background:${bg}"></div>
				<div><b>${esc(t ? t.title : "Faixa " + it.id)}</b><small>${esc(t ? t.artist : "")}</small></div>
				<div class="dl-prog"><div class="bar"><i style="width:${it.estado === "err" ? 100 : 0}%"></i></div><small class="dl-info">${esc(info)}</small></div>
				<span class="dl-pct"></span><span></span><span></span><span></span>
				</div>`;
		}).join("");

		box.innerHTML = `<div class="favq-h"><b>Fila de favoritos</b><span>${resumo}</span>${onFav.rodando ? '<button type="button" class="btn-ghost" id="dl-favq-parar" style="margin-left:auto">Parar</button>' : ""}</div>${linhas}`;
		pagerRender(pager, favQ.page, ordem.length, (p) => {
			favQ.page = p;
			renderFavQ();
		});

		// Metadados (título/artista/capa) das faixas visíveis que ainda não foram carregadas
		const faltam = vis.map((x) => x.id).filter((id) => !onFav.det.has(id) && !favQ.tentados.has(id));
		if (faltam.length && !favQ.carregando && backend.profileFavorites) {
			favQ.carregando = true;
			faltam.forEach((id) => favQ.tentados.add(id));
			try {
				const r = await backend.profileFavorites({ ids: faltam });
				if (r && r.ok) r.data.tracks.forEach((t) => onFav.det.set(String(t.id), t));
			} catch (e) { /* mantém "Faixa id" */ }
			favQ.carregando = false;
			if (favQ.itens.length) renderFavQ();
		}
	}
	const abas = { fv: "local", pl: "local", al: "local" };
	const onAl = { index: 0, busca: "", carregando: false, total: null };
	const onEl = (id) => document.getElementById(id);

	function onErroMsg(r) {
		if (r && r.error === "sessao-expirada") return "Sessão expirada. Entre na sua conta em Configurações.";
		return "Não foi possível carregar: " + ((r && r.error) || "erro desconhecido");
	}

	function atualizarAbas() {
		const on = (n) => (n === null ? "…" : n < 0 ? "—" : n);
		const set = (id, txt) => {
			const el = onEl(id);
			if (el) el.textContent = txt;
		};
		set("fv-tab-local", `Local (${offFavs.size})`);
		set("fv-tab-online", `Online (${on(onFav.total)})`);
	}

	// Contagem "Online" (usa o cache do backend, então é barato repetir)
	async function onContagens(forcar = false) {
		if (!backend.profilePlaylists) return;
		try {
			const r = await backend.profileFavoriteIds({ forcar });
			onFav.total = r && r.ok ? r.data.total : -1;
		} catch (e) { onFav.total = -1; }
		try {
			const r = await backend.profilePlaylists({ index: 0, limit: 1, forcar });
			onPl.total = r && r.ok ? r.data.totalGeral : -1;
		} catch (e) { onPl.total = -1; }
		try {
			const r = await backend.profileAlbums({ index: 0, limit: 1, forcar });
			onAl.total = r && r.ok ? r.data.totalGeral : -1;
		} catch (e) { onAl.total = -1; }
		atualizarAbas();
	}

	function abaSet(pref, nome) {
		abas[pref] = nome;
		document.querySelectorAll(`#${pref}-tabs .tab`).forEach((b) => b.classList.toggle("on", b.dataset.tab === nome));
		onEl(`${pref}-panel-local`).classList.toggle("on", nome === "local");
		onEl(`${pref}-panel-online`).classList.toggle("on", nome === "online");

		if (nome === "local") {
			if (pref === "fv") renderFavs();
			return;
		}
		if (pref === "fv" && !onEl("t-online-fav").children.length) onFavoritasCarregar(true);
	}

	function onAbrirAbas(name) {
		if (!backend.profilePlaylists) return;
		atualizarAbas();
		onContagens();
		if (name === "albums" && libAl.online === null) onAlbunsCarregar(true);
		if (name === "playlists" && playlistsState.online === null) onPlaylistsCarregar(true);
		const pref = name === "favs" ? "fv" : name === "albums" ? "al" : "pl";
		if (abas[pref] === "online") abaSet(pref, "online");
	}

	["fv"].forEach((pref) =>
		document.querySelectorAll(`#${pref}-tabs .tab`).forEach((b) => b.addEventListener("click", () => abaSet(pref, b.dataset.tab)))
	);

	/* ---------- Online: álbuns favoritados ---------- */
	function onAlCardHTML(a, i) {
		const off = (offAlbumsFaixas.get(albumKey(a.artist, a.title)) || 0) > 0;
		const img = a.cover ? `<img src="${esc(a.cover)}" alt="">` : "";
		return `<div class="card" data-al-id="${esc(a.id)}" data-title="${esc(a.title)}" data-artist="${esc(a.artist)}" data-cover="${esc(a.cover)}" data-off="${off ? "1" : "0"}" style="cursor: pointer">
			<div class="cv" style="background:${grad(i + 1)}">${img}</div>
			<b>${checkOff(off)}${esc(a.title)}</b><small>${esc(a.artist)}${a.nbTracks ? ` • ${a.nbTracks} faixa${a.nbTracks === 1 ? "" : "s"}` : ""}</small>
			</div>`;
	}

	// Carrega TODOS os álbuns favoritados (o main guarda em cache) e redesenha a grade única
	async function onAlbunsCarregar(reset, forcar = false) {
		if (onAl.carregando) return;
		onAl.carregando = true;
		try {
			const todos = [];
			libAl.erroOnline = "";
			for (let idx = 0; idx < 5000; idx += 100) {
				const r = await backend.profileAlbums({ index: idx, limit: 100, forcar: forcar && idx === 0 });
				if (!r || !r.ok) {
					libAl.erroOnline = onErroMsg(r);
					break;
				}
				todos.push(...r.data.items);
				onAl.total = r.data.totalGeral;
				if (!r.data.hasMore || !r.data.items.length) break;
			}
			libAl.online = todos.length ? todos : libAl.erroOnline ? null : [];
			atualizarAbas();
			renderLibAlbums(true);
			completarCapasAlbuns();
			setTimeout(completarCapasAlbuns, 2500);
			setTimeout(completarCapasAlbuns, 7000);
		} catch (e) {
			libAl.erroOnline = String((e && e.message) || e);
			renderLibAlbums(true);
		} finally {
			onAl.carregando = false;
		}
	}

	/* ---------- Online: playlists ---------- */
	// Carrega TODAS as playlists do perfil (o main guarda em cache) e redesenha a tabela única
	async function onPlaylistsCarregar(reset, forcar = false) {
		if (onPl.carregando) return;
		onPl.carregando = true;
		try {
			const todas = [];
			playlistsState.erroOnline = "";
			for (let idx = 0; idx < 5000; idx += 100) {
				const r = await backend.profilePlaylists({ index: idx, limit: 100, filtro: "todas", forcar: forcar && idx === 0 });
				if (!r || !r.ok) {
					playlistsState.erroOnline = onErroMsg(r);
					break;
				}
				todas.push(...r.data.items);
				onPl.total = r.data.totalGeral;
				if (!r.data.hasMore || !r.data.items.length) break;
			}
			playlistsState.online = todas.length ? todas : playlistsState.erroOnline ? null : [];
		} catch (e) {
			playlistsState.erroOnline = String((e && e.message) || e);
		} finally {
			onPl.carregando = false;
		}
		renderPlaylistsTable();
	}

	async function onPlBaixarTudo() {
		if (onPl.baixando) return;
		if (!(await garantirSessao())) return;

		const lista = [];
		for (let idx = 0; ; idx += 100) {
			const r = await backend.profilePlaylists({ index: idx, limit: 100, filtro: onPl.filtro });
			if (!r || !r.ok) { mostrarErro(onErroMsg(r)); return; }
			lista.push(...r.data.items);
			if (!r.data.hasMore || !r.data.items.length) break;
		}
		if (!lista.length) return;

		const faixas = lista.reduce((n, p) => n + p.nbTracks, 0);
		const ok = await pedirConfirmacao({
			titulo: "Baixar playlists",
			msg: `Baixar ${lista.length} playlists (cerca de ${faixas} faixas)? Pode demorar bastante.`,
			textoOk: "Baixar todas",
		});
		if (!ok) return;

		onPl.baixando = true;
		const btn = onEl("on-pl-tudo");
		btn.disabled = true;
		let enviadas = 0;
		try {
			for (const p of lista) {
				const st = jobStatus(jobKey("playlist", p.id));
				if (ocupado(st)) continue;
				const fake = document.createElement("tr");
				fake.dataset.id = p.id;
				fake.dataset.type = "playlist";
				fake.innerHTML = `<td><div class="t-cv"><div class="cv" style="background:url('${esc(p.cover)}') center/cover"></div><div><b>${esc(p.title)}</b><small>${esc(p.owner)}</small></div></div></td>`;
				if (await startPlaylist(fake)) enviadas++;
			}
		} finally {
			onPl.baixando = false;
			btn.disabled = false;
		}
		mostrarToast(`${enviadas} playlist(s) enviadas para a fila`);
		if (enviadas) showView("downloads");
	}

	/* ---------- Online: favoritas ---------- */
	function onFavAcaoHTML(id, idLocal) {
		const lid = String(idLocal || id);
		if (offFavs.has(String(id)) || offFavs.has(lid)) return cpBtn + STATUS_TAG.done;
		if (onFav.indisp.has(String(id))) return STATUS_TAG.indisp;
		const q = favQ.mapa.get(String(id));
		if (q && q.estado === "fila") return STATUS_TAG.queue;
		if (q && q.estado === "run") return STATUS_TAG.run;
		return '<button class="dl"><svg class="i sm"><use href="#i-download"/></svg>Baixar</button>';
	}

	// Faixa baixada: usa o arquivo local (música inteira) no lugar da DEMO
	async function resolverFavLocal(row) {
		if (!row || !backend.libraryPath || row.dataset.offline === "1") return;
		try {
			const url = await backend.libraryPath(row.dataset.localId || row.dataset.id);
			if (!url) return;
			trocarFonteAtual(row, url);
			row.dataset.preview = url;
			row.dataset.offline = "1";
			[fila, filaFixa].forEach((arr) => arr.forEach((x) => { if (x.rowRef === row) x.preview = url; }));
		} catch (e) { /* mantém a demo */ }
	}

	function marcarFavOffline(row, idLocal) {
		if (!row) return;
		row.dataset.localId = String(idLocal || row.dataset.id);
		row.dataset.isOff = "1";
		delete row.dataset.offline;
		const b = row.querySelector(".t-cv b");
		if (b && !b.querySelector("svg")) b.insertAdjacentHTML("afterbegin", checkOff(true));
		const acts = row.querySelector(".acts");
		if (acts) acts.innerHTML = STATUS_TAG.done;
		resolverFavLocal(row);
	}

	function onFavRowHTML(t, n) {
		const bg = t.cover ? `url('${esc(t.cover)}') center/cover` : grad(n);
		const lid = String(t.idLocal || onFav.locais[String(t.id)] || t.id);
		const off = offFavs.has(String(t.id)) || offFavs.has(lid);
		const dataFav = fmtData(onFav.datas[String(t.id)]);
		return `<tr class="row" data-id="${esc(t.id)}" data-local-id="${esc(lid)}" data-is-off="${off ? "1" : "0"}" data-preview="${esc(t.preview || "")}">
			<td>${n}</td>
			<td><div class="t-cv"><div class="cv" style="background:${bg}"></div><div><b>${checkOff(off)}${esc(t.title)}</b><small>${esc(t.artist)}</small></div></div></td>
			<td>${esc(t.album)}</td>
			<td>${dataFav}</td>
			<td>${t.duration > 0 ? fmtT(t.duration) : "--:--"}</td>
			<td><div class="acts">${onFavAcaoHTML(t.id, lid)}</div></td>
			</tr>`;
	}

	async function onFavoritasCarregar(reset, forcar = false) {
		if (onFav.carregando) return;
		onFav.carregando = true;
		const body = onEl("t-online-fav");
		try {
			if (reset) {
				body.innerHTML = linhaVazia("Carregando…", 6);
				onEl("on-fav-pager").innerHTML = "";
				onFav.busca = "";
				onFav.buscaSet = null;
				if (onEl("on-fav-busca")) onEl("on-fav-busca").value = "";
				const ri = await backend.profileFavoritePendentes({ forcar });
				if (!ri || !ri.ok) {
					body.innerHTML = linhaVazia(onErroMsg(ri), 6);
					if (ri && ri.error === "sessao-expirada") abrirModalLogin();
					return;
				}
				await atualizarOfflineLeve();
				onFav.ids = ri.data.ids.map(String);
				onFav.total = ri.data.total;
				onFav.locais = ri.data.locais || {};
				onFav.indisp = new Set((ri.data.indisp || []).map(String));
				onFav.datas = ri.data.datas || {};
				if (forcar) onFav.det.clear();
				onFav.page = 1;
				atualizarAbas();
			}
			onFavMontarLista();
			await onFavRenderPagina();
		} catch (e) {
			body.innerHTML = linhaVazia("Erro: " + (e.message || e), 6);
		} finally {
			onFav.carregando = false;
		}
	}

	function onFavMontarLista() {
		onFav.pend = onFav.ids.filter((id) => !offFavs.has(id) && !offFavs.has(String(onFav.locais[id] || "")));
		let base = onFav.filtro ? onFav.pend : onFav.ids;
		if (onFav.buscaSet) base = base.filter((id) => onFav.buscaSet.has(id));
		onFav.lista = onFav.ordem === "asc" ? base.slice().reverse() : base;
		onEl("on-fav-contagem").textContent = onFav.filtro
			? `${onFav.pend.length} fora do Local de ${onFav.ids.length}` + (onFav.indisp.size ? ` · ${onFav.indisp.size} indisponíveis` : "")
			: `${onFav.ids.length} no total`;
		if (onFav.buscaSet) onEl("on-fav-contagem").textContent += ` · ${base.length} encontradas`;
	}

	async function onFavRenderPagina() {
		const body = onEl("t-online-fav");
		const pager = onEl("on-fav-pager");
		const tok = ++onFav.tok;
		const lista = onFav.lista;
		const pages = Math.max(1, Math.ceil(lista.length / PG));
		if (onFav.page > pages) onFav.page = pages;
		const ini = (onFav.page - 1) * PG;
		const ids = lista.slice(ini, ini + PG);

		if (!ids.length) {
			body.innerHTML = linhaVazia(onFav.buscaSet ? "Nada casou com o filtro." : onFav.filtro ? "Todas as favoritas já foram baixadas." : "Nenhuma música favoritada.", 6);
			pagerRender(pager, 1, 0, () => { });
			return;
		}

		const faltam = ids.filter((id) => !onFav.det.has(id));
		if (faltam.length) {
			body.innerHTML = linhaVazia("Carregando…", 6);
			const r = await backend.profileFavorites({ ids: faltam });
			if (tok !== onFav.tok) return;
			if (!r || !r.ok) {
				body.innerHTML = linhaVazia(onErroMsg(r), 6);
				if (r && r.error === "sessao-expirada") abrirModalLogin();
				return;
			}
			r.data.tracks.forEach((t) => onFav.det.set(String(t.id), t));
		}

		body.innerHTML = ids.map((id, i) => (onFav.det.has(id) ? onFavRowHTML(onFav.det.get(id), ini + i + 1) : "")).join("");
		body.querySelectorAll('tr.row[data-is-off="1"]').forEach((r) => resolverFavLocal(r));
		pagerRender(pager, onFav.page, lista.length, (p) => {
			onFav.page = p;
			onFavRenderPagina();
		});
	}
	// Baixar uma favorita online -> entra em "Mais queridas" e pula para a aba Local
	async function onFavBaixarUma(btn) {
		const row = btn.closest("tr.row");
		const id = row && row.dataset.id;
		if (!id || btn.disabled) return;
		if (!(await garantirSessao())) return;

		const html = btn.innerHTML;
		btn.disabled = true;
		btn.textContent = "Baixando…";
		try {
			const r = await backend.favoritesAdd(id);
			if (r && r.ok) {
				offFavs.add(String(id));
				if (r.id) offIds.add(String(r.id));
				mostrarToast("Adicionada às Mais queridas");
				atualizarAbas();
				marcarFavOffline(row, r.id);
				return;
			}
			if (r && r.indisponivel) {
				onFav.indisp.add(String(id));
				const acts = row.querySelector(".acts");
				if (acts) acts.innerHTML = STATUS_TAG.indisp;
				mostrarToast("Faixa indisponível no Deezer");
				return;
			}
			if (r && r.error === "sessao-expirada") abrirModalLogin();
			else mostrarErro(`Falha ao baixar faixa ${id}: ${(r && r.error) || "erro"}`);
		} catch (e) {
			mostrarErro(`Falha ao baixar faixa ${id}: ${e.stack || e.message || e}`);
		}
		btn.disabled = false;
		btn.innerHTML = html;
	}

	// Downloads simultâneos do "Baixar todas" (o servidor Python tem 4 workers; 3 deixa 1 livre p/ downloads manuais)
	const FAV_PARALELO = 3;

	async function onFavBaixarTudo() {
		if (onFav.rodando) return;
		if (!(await garantirSessao())) return;

		const ri = await backend.profileFavoritePendentes({ forcar: true });
		if (!ri || !ri.ok) { mostrarErro(onErroMsg(ri)); return; }
		const locais = ri.data.locais || {};
		onFav.indisp = new Set((ri.data.indisp || []).map(String));

		try {
			const l = (backend.favoritesList ? await backend.favoritesList() : []) || [];
			offFavs.clear();
			l.forEach((id) => offFavs.add(String(id)));
		} catch (e) { }

		const ids = ri.data.ids.filter((id) => !offFavs.has(String(id)) && !offFavs.has(String(locais[String(id)] || "")) && !onFav.indisp.has(String(id)));
		if (!ids.length) { mostrarToast("Todas as favoritas já estão em Mais queridas"); return; }

		const ok = await pedirConfirmacao({
			titulo: "Baixar favoritas",
			msg: `Baixar ${ids.length} músicas para "Mais queridas"? Uma por vez, pode demorar. Dá para parar a qualquer momento.`,
			textoOk: "Baixar todas",
		});
		if (!ok) return;

		onFav.rodando = true;
		onFav.parar = false;
		const btn = onEl("on-fav-tudo");
		const parar = onEl("on-fav-parar");
		const prog = onEl("on-fav-prog");
		btn.disabled = true;
		parar.style.display = "";

		let feitas = 0, erros = 0, indisp = 0, expirou = false;
		const errosMsgs = [];
		favQIniciar(ids);
		try {
			let prox = 0;
			const trabalhar = async () => {
				while (!onFav.parar && !expirou) {
					const i = prox++;
					if (i >= ids.length) break;
					const id = String(ids[i]);
					favQEstado(id, "run");
					prog.textContent = `Baixando ${feitas + erros + indisp + 1}/${ids.length}` + (erros ? ` · ${erros} erro(s)` : "");
					const r = await backend.favoritesAdd(id);
					if (r && r.ok) {
						feitas++;
						offFavs.add(id);
						favQRemover(id, true);
						marcarFavOffline(document.querySelector(`#t-online-fav tr.row[data-id="${id}"]`), r.id);
					}
					else if (r && r.indisponivel) {
						indisp++;
						onFav.indisp.add(id);
						favQRemover(id);
						const acts = document.querySelector(`#t-online-fav tr.row[data-id="${id}"] .acts`);
						if (acts) acts.innerHTML = STATUS_TAG.indisp;
					}
					else if (r && r.error === "sessao-expirada") { if (!expirou) { expirou = true; abrirModalLogin(); } favQEstado(id, "fila"); }
					else { erros++; errosMsgs.push(`${id}: ${(r && r.error) || "erro"}`); favQEstado(id, "err", (r && r.error) || "erro"); }
				}
			};
			await Promise.all(Array.from({ length: Math.min(FAV_PARALELO, ids.length) }, trabalhar));
		} finally {
			onFav.rodando = false;
			favQFinalizar();
			btn.disabled = false;
			parar.style.display = "none";
			await atualizarOfflineLeve();
		}
		onFavMontarLista();
		prog.textContent = `${feitas} baixada(s)` + (indisp ? ` · ${indisp} indisponível(is)` : "") + (erros ? ` · ${erros} erro(s)` : "") + (onFav.parar ? " · interrompido" : "") + (expirou ? " · sessão expirada" : "");
		if (errosMsgs.length) mostrarErro(`${feitas} baixada(s), ${errosMsgs.length} erro(s):\n` + errosMsgs.join("\n"));
		else mostrarToast(`${feitas} música(s) em Mais queridas` + (indisp ? ` · ${indisp} indisponível(is)` : ""));
		atualizarAbas();
	}

	/* ---------- eventos ---------- */
	// Capa ausente/quebrada nos cards online (o hash de capa do gw costuma vir vazio ou morto
	// em álbuns antigos). Tenta, em ordem: 1) capa do álbum pelo ID (API) 2) busca pelo nome.
	// Cada URL candidata é testada carregando a imagem antes de aplicar.
	const normCapa = (s) =>
		String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
	const imgCarrega = (url) =>
		new Promise((ok) => {
			const im = new Image();
			im.onload = () => ok(im.naturalWidth > 2);
			im.onerror = () => ok(false);
			im.src = url;
		});
	// Capa do CDN do Deezer: confere o conteúdo no processo principal (placeholder cinza conta
	// como inválida). Outras origens (capa local) só precisam carregar.
	const capaOk = async (url) => {
		if (/^https:\/\/cdn-images\.dzcdn\.net\//.test(url)) {
			try {
				if (backend.coverValida) return !!(await backend.coverValida(url));
			} catch (e) { /* cai no teste simples */ }
		}
		return imgCarrega(url);
	};
	async function resolverCapa(card, quebrada = "") {
		if (!card || card.dataset.capaAlt) return;
		card.dataset.capaAlt = "1";
		const cv = card.querySelector(".cv");
		if (!cv) return;
		const candidatas = [];
		try {
			const loc = await capaLocal("album", card.dataset.alId);   // mesma fonte da tela de detalhes
			if (loc) candidatas.push(loc);
		} catch (e) { /* segue */ }
		try {
			if (backend.albumInfo) {
				const r = await backend.albumInfo(card.dataset.alId);
				const d = r && r.ok && r.data;
				if (d) candidatas.push(d.cover_big, d.cover_medium, d.cover);
			}
		} catch (e) { /* tenta a busca */ }
		try {
			if (backend.searchAlbums) {
				const r = await backend.searchAlbums(`${card.dataset.title} ${card.dataset.artist}`);
				const alvo = normCapa(card.dataset.title);
				for (const x of (r && r.ok && r.data) || []) {
					if (x && normCapa(x.title) === alvo) candidatas.push(x.cover_medium, x.cover);
				}
			}
		} catch (e) { /* sem busca */ }

		console.debug("[capa]", card.dataset.alId, card.dataset.title, { quebrada, candidatas });
		for (const url of candidatas) {
			if (!url || url === quebrada) continue;
			if (await capaOk(url)) {
				cv.querySelector("img")?.remove();
				cv.insertAdjacentHTML("beforeend", `<img src="${esc(url)}" alt="">`);
				return;
			}
		}
		// nenhuma capa válida: tira o quadrado cinza e deixa o gradiente do card
		if (quebrada) cv.querySelector("img")?.remove();
		console.warn("[capa] nenhuma candidata válida para", card.dataset.alId, card.dataset.title);
	}
	// Varre os cards: sem <img> (hash vazio) ou com imagem que falhou/veio vazia. Não depende de
	// eventos de erro (que podem não disparar); roda de novo depois, para imagens ainda carregando.
	async function completarCapasAlbuns() {
		const cards = [...document.querySelectorAll("#g-lib-albums .card[data-al-id]")].filter((c) => !c.dataset.capaAlt);
		let k = 0;
		const worker = async () => {
			while (k < cards.length) {
				const c = cards[k++];
				const im = c.querySelector("img");
				const src = im ? im.src : "";
				if (src && (await capaOk(src))) continue;   // capa boa: não mexe
				await resolverCapa(c, src);
			}
		};
		await Promise.all(Array.from({ length: Math.min(4, cards.length) }, worker));
	}
	const gOnAl = onEl("g-lib-albums");
	gOnAl?.addEventListener("error", (e) => {
		if (e.target.tagName === "IMG") resolverCapa(e.target.closest(".card[data-al-id]"), e.target.src);
	}, true);
	gOnAl?.addEventListener("load", (e) => {
		if (e.target.tagName === "IMG" && e.target.naturalWidth <= 2) resolverCapa(e.target.closest(".card[data-al-id]"), e.target.src);
	}, true);

	onEl("g-lib-albums")?.addEventListener("click", (e) => {
		const card = e.target.closest(".card[data-al-id]");
		if (!card) return;
		openAlbumData({
			id: card.dataset.alId,
			title: card.dataset.title,
			artist: card.dataset.artist,
			cover: card.dataset.cover,
			origem: "explore",
			origemView: "albums",
		});
	});
	document.querySelector('#v-albums [data-refresh="albums"]')?.addEventListener("click", () => {
		onContagens(true);
		onAlbunsCarregar(true, true);
	});
	onEl("fv-refresh")?.addEventListener("click", () => {
		onContagens(true);
		if (abas.fv === "online") onFavoritasCarregar(true, true);
		else renderFavs(true);
	});
	document.querySelector('#v-playlists [data-refresh="playlists"]')?.addEventListener("click", () => {
		onContagens(true);
		onPlaylistsCarregar(true, true);
	});
	const onDebounce = (fn, ms = 350) => {
		let t;
		return (...a) => {
			clearTimeout(t);
			t = setTimeout(() => fn(...a), ms);
		};
	};
	const onEsperar = async (est) => {
		for (let k = 0; k < 100 && est.carregando; k++) await new Promise((r) => setTimeout(r, 100));
	};

	onEl("on-fav-busca")?.addEventListener(
		"input",
		onDebounce(async () => {
			const inp = onEl("on-fav-busca");
			const termo = inp.value.trim();
			if (!onFav.ids.length) return;
			onFav.busca = termo;
			if (!termo) {
				onFav.buscaSet = null;
			} else {
				onEl("t-online-fav").innerHTML = linhaVazia("Buscando…", 6);
				const r = await backend.profileFavoriteBusca({ termo });
				if (inp.value.trim() !== termo) return;
				if (!r || !r.ok) {
					onEl("t-online-fav").innerHTML = linhaVazia(onErroMsg(r), 6);
					if (r && r.error === "sessao-expirada") abrirModalLogin();
					return;
				}
				onFav.buscaSet = new Set(r.data.ids.map(String));
			}
			onFav.page = 1;
			onFavMontarLista();
			await onFavRenderPagina();
		})
	);
	onEl("on-fav-th-data")?.addEventListener("click", () => {
		onFav.ordem = onFav.ordem === "desc" ? "asc" : "desc";
		onEl("on-fav-th-data").textContent = "Adicionado em " + (onFav.ordem === "desc" ? "▾" : "▴");
		if (!onFav.ids.length) return;
		onFav.page = 1;
		onFavMontarLista();
		onFavRenderPagina();
	});
	onEl("on-fav-pendentes")?.addEventListener("change", (e) => {
		onFav.filtro = e.target.checked;
		onEl("t-online-fav").classList.toggle("so-pendentes", e.target.checked);
		if (!onFav.ids.length) { onFavoritasCarregar(true); return; }
		onFav.page = 1;
		onFavMontarLista();
		onFavRenderPagina();
	});
	onEl("on-pl-tudo")?.addEventListener("click", onPlBaixarTudo);
	onEl("on-fav-tudo")?.addEventListener("click", onFavBaixarTudo);
	onEl("on-fav-parar")?.addEventListener("click", () => { onFav.parar = true; });
	onEl("t-online-fav")?.addEventListener("click", async (e) => {
		const btn = e.target.closest(".dl");
		if (btn) { onFavBaixarUma(btn); return; }
		const row = e.target.closest("tr.row");
		if (!row || !row.dataset.id) return;
		if (row === curRow && audio.src) { audio.paused ? safePlay() : audio.pause(); return; }
		// Baixada: toca o arquivo local. Não baixada: toca a DEMO (data-preview)
		if (row.dataset.isOff === "1" && row.dataset.offline !== "1") await resolverFavLocal(row);
		if (!row.dataset.preview) return;
		playRow(row);
	});
	async function garantirSessao() {
		if (!backend.deezerRequireSession) return true;
		if (garantindo) return false;
		garantindo = true;
		try {
			const st = await backend.deezerRequireSession();
			if (st && st.ok) return true;

			if (st && st.status === "expired") {
				// sem ARL salvo = nunca logou: o modal de pré-requisitos já explica; sem banner de "venceu"
				if (await temArlSalvo()) mostrarBannerOffline("sessao", true);
				abrirModalLogin();
				return false;
			}

			// 'unknown' = rede/gateway. NÃO é sessão vencida.
			// Deixa o download tentar; se falhar, o servidor retorna o erro.
			mostrarBannerOffline("rede", true);
			return false;
		} finally {
			garantindo = false;
		}
	}

	async function verificarSessao() {
		if (!backend.deezerSessao) return;
		if (sessaoOcupado) return;
		sessaoOcupado = true;
		try {
			const s = await backend.deezerSessao();
			if (s === "expired") {
				// sem ARL salvo = nunca logou: não mostra "sessão venceu" (ex.: 1ª execução)
				if (await temArlSalvo()) mostrarBannerOffline("sessao");
				else if (bannerMotivo === "sessao") esconderBannerOffline();
			} else if (s === "unknown") {
				// rede caiu / gateway fora: avisa, mas não fala em "sessão vencida"
				mostrarBannerOffline("rede");
			} else if (s === "ok" && (bannerMotivo === "sessao" || bannerMotivo === "rede")) {
				esconderBannerOffline();
			}
		} finally {
			sessaoOcupado = false;
		}
		clearTimeout(sessaoTimer);
		sessaoTimer = setTimeout(verificarSessao, 60000);
	}

	/* ==========================================================================
		17. JANELA
		========================================================================== */
	document
		.querySelectorAll("[data-win]")
		.forEach((b) => b.addEventListener("click", () => backend.win(b.dataset.win)));

	/* ==========================================================================
		18. MINI PLAYER (modo compactado)
		========================================================================== */
	let modoMini = false;

	function miniSync() {
		const capa = document.getElementById("mp-capa");
		const titulo = document.getElementById("mp-titulo");
		const artista = document.getElementById("mp-artista");

		const row = curRow;
		const it = curItem;
		const rowOk = row && row.isConnected;
		const b = rowOk ? row.querySelector(".t-cv b") : null;
		const small = rowOk ? row.querySelector(".t-cv small") : null;
		const cv = rowOk ? row.querySelector(".t-cv .cv") : null;
		const urlCapaAtual = (it && it.cover) || (cv ? urlDeBg(cv.style.backgroundImage) : "");
		if (titulo) titulo.textContent = (b && b.textContent) || (it && it.title) || "\u2014";
		if (artista) artista.textContent = (small && small.textContent) || (it && it.artist) || "\u2014";
		if (capa) capa.style.background = bgCapa(urlCapaAtual) || grad(1);

		if (mpUVol) mpUVol.setAttribute("href", audio.muted || audio.volume === 0 ? "#i-mute" : "#i-vol");
		if (mpTempo) mpTempo.textContent = `${fmtT(audio.currentTime)} / ${fmtT(audio.duration)}`;
		if (mpSeek && audio.duration) {
			mpSeek.value = (audio.currentTime / audio.duration) * 1000;
			fill(mpSeek);
		}

		const mpShuffle = document.getElementById("mp-shuffle");
		const bSh = document.getElementById("b-shuffle");
		if (mpShuffle && bSh) mpShuffle.classList.toggle("on", bSh.classList.contains("on"));

		miniListaRender();
	}

	let miniListaAberta = false;

	let miniListaFilaRef = null;

	function miniListaRender() {
		const box = document.getElementById("ml-itens");
		if (!box || !miniListaAberta) return;
		const qf = normFiltro(document.getElementById("ml-q")?.value);

		if (miniListaFilaRef !== fila) {
			miniListaFilaRef = fila;
			box.textContent = "";

			if (!fila.length) {
				const v = document.createElement("div");
				v.className = "ml-vazio";
				v.textContent = "Fila vazia";
				box.appendChild(v);
				return;
			}

			fila.forEach((item, idx) => {
				if (qf && !itemCasa(item, qf)) return;
				const el = document.createElement("div");
				el.className = "ml-item";
				el.dataset.idx = String(idx);

				const n = document.createElement("span");
				n.className = "ml-n";
				n.textContent = String(idx + 1);

				const cv = document.createElement("div");
				cv.className = "ml-cv";
				const urlLive = item.cover || (item.rowRef && item.rowRef.isConnected ? urlDeBg(item.rowRef.querySelector(".t-cv .cv")?.style.backgroundImage) : "");
				cv.style.background = bgCapa(urlLive) || grad(1);
				if (!urlLive) cv._miniItem = item;

				const meta = document.createElement("div");
				meta.className = "ml-meta";
				const b = document.createElement("b");
				b.textContent = item.title || "—";
				const s = document.createElement("small");
				s.textContent = item.artist || "";
				meta.append(b, s);

				el.append(n, cv, meta);
				el.addEventListener("click", () => {
					limparFiltro(document.getElementById("ml-q"));
					miniListaFilaRef = null;
					filaIdx = idx;
					miniListaRender();
					tocarItem(fila[filaIdx]);
				});
				box.appendChild(el);
			});

			if (qf && !box.children.length) {
				const v = document.createElement("div");
				v.className = "ml-vazio";
				v.textContent = "Nada encontrado";
				box.appendChild(v);
			}
		}

		let atualEl = null;
		box.querySelectorAll(".ml-item").forEach((el) => {
			const on = Number(el.dataset.idx) === filaIdx;
			el.classList.toggle("on", on);
			if (on) atualEl = el;
		});
		if (!qf) atualEl?.scrollIntoView({ block: "nearest" });
		miniListaCapas();
	}

	// Capas da lista do mini: sem IntersectionObserver (a janela redimensiona ao abrir)
	let miniCapasTimer = 0;
	const miniCapasBuscando = new WeakSet();

	function miniListaCapas() {
		clearTimeout(miniCapasTimer);
		miniCapasTimer = setTimeout(() => {
			const box = document.getElementById("ml-itens");
			if (!box || !miniListaAberta) return;
			const r = box.getBoundingClientRect();
			if (r.height < 10) return;
			box.querySelectorAll(".ml-cv").forEach((cv) => {
				const item = cv._miniItem;
				if (!item || miniCapasBuscando.has(cv)) return;
				const c = cv.getBoundingClientRect();
				if (c.bottom < r.top - 60 || c.top > r.bottom + 60) return;
				miniCapasBuscando.add(cv);
				capaDoItem(item).then((url) => {
					if (url) {
						cv.style.background = bgCapa(url);
						cv._miniItem = null;
						if (curItem === item) {
							document.getElementById("np-cover").style.background = bgCapa(url);
							if (backend.playerCapa) backend.playerCapa(url);
						}
					}
				}).catch(() => { }).finally(() => miniCapasBuscando.delete(cv));
			});
		}, 150);
	}
	document.getElementById("ml-itens")?.addEventListener("scroll", miniListaCapas, { passive: true });
	ligarFiltroFila(document.getElementById("ml-q"), document.getElementById("ml-q-x"), () => {
		miniListaFilaRef = null;
		miniListaRender();
	});

	function miniListaReset() {
		miniListaAberta = false;
		miniListaFilaRef = null;
		document.body.classList.remove("mini-lista-on");
		document.getElementById("mp-lista")?.classList.remove("on");
	}

	async function setMiniLista(ativo) {
		if (ativo === miniListaAberta) return;
		if (ativo) {
			miniListaAberta = true;
			miniListaFilaRef = null;
			await backend.winMiniLista?.(true);
			document.body.classList.add("mini-lista-on");
			miniListaRender();
			setTimeout(miniListaCapas, 350);
		} else {
			miniListaAberta = false;
			miniListaFilaRef = null;
			document.body.classList.remove("mini-lista-on");
			await backend.winMiniLista?.(false);
		}
		document.getElementById("mp-lista")?.classList.toggle("on", miniListaAberta);
	}

	async function setModoMini(ativo) {
		if (ativo === modoMini) return;
		modoMini = ativo;
		document.body.classList.toggle("modo-mini", ativo);

		if (ativo) {
			miniSync();
			await backend.winCompactar?.();
		} else {
			miniListaReset();
			await backend.winDescompactar?.();
		}
	}

	document.getElementById("b-mini")?.addEventListener("click", () => setModoMini(true));
	document.getElementById("mp-max")?.addEventListener("click", () => setModoMini(false));
	document.getElementById("mp-prev")?.addEventListener("click", () => step(-1));
	document.getElementById("mp-next")?.addEventListener("click", () => step(1));
	document.getElementById("mp-shuffle")?.addEventListener("click", () => {
		document.getElementById("b-shuffle")?.click();
		miniSync();
	});
	document.getElementById("mp-lista")?.addEventListener("click", () => setMiniLista(!miniListaAberta));
	document.getElementById("mp-play")?.addEventListener("click", () => {
		if (!audio.src) {
			const tbody =
				document.querySelector(".view.on table.tracks tbody") ||
				document.getElementById("t-results");
			if (tbody) {
				const completa = filaCompleta(tbody);
				if (completa) {
					tocarFila(completa, 0);
					completarDetalhes(completa);
					return;
				}
				const rows = [...tbody.querySelectorAll("tr.row")].filter((r) => r.dataset.preview);
				if (rows.length) {
					tocarFila(rows.map(montarItem), 0);
					return;
				}
			}
		}
		audio.paused ? safePlay() : audio.pause();
	});

	if (backend.onModoMini) {
		backend.onModoMini((v) => {
			modoMini = v;
			document.body.classList.toggle("modo-mini", v);
			if (v) miniSync();
			else miniListaReset();
		});
	}

	/* ==========================================================================
		18b. INÍCIO (histórico de escutas, gráficos, favoritas recentes)
		========================================================================== */
	const hm = {
		raw: { tracks: {}, plays: [] },
		periodo: 7, // 7 | 30 | 0 (sempre)
		metrica: "n", // n = faixas | m = minutos
		dia: "", // filtro de dia clicado no gráfico (yyyy-mm-dd)
		token: 0,
		listas: { recent: [], top: [], favs: [] },
		urls: new Map(),
		infos: new Map(),
		refT: null,
		limparT: null,
	};
	const HM_SEM = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
	const HM_SEM_LONGO = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
	const hmQ = (id) => document.getElementById(id);
	const hmNum = (n) => Number(n || 0).toLocaleString("pt-BR");
	const hmDur = (min) => {
		min = Math.round(min || 0);
		if (min < 60) return `${min} min`;
		const h = Math.floor(min / 60);
		const m = min % 60;
		return m ? `${h}h ${m}min` : `${h}h`;
	};
	const hmIni = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
	const hmKey = (ts) => {
		const d = new Date(ts);
		return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
	};
	const hmDDMM = (ts) => String(new Date(ts).getDate()).padStart(2, "0") + "/" + String(new Date(ts).getMonth() + 1).padStart(2, "0");
	const hmSemIdx = (ts) => (new Date(ts).getDay() + 6) % 7; // 0 = segunda
	const hmCapa = (c, i) => (c ? `background-image:url('${esc(c)}')` : `background:${grad((i || 0) + 1)}`);
	const hmTrack = (id) => {
		const t = hm.raw.tracks[id] || (hm.infos.get(String(id)) || {});
		return { id: String(id), t: t.t || `Faixa ${id}`, a: t.a || "", c: t.c || "" };
	};
	function hmAgo(ts) {
		const m = Math.floor((Date.now() - ts) / 60000);
		if (m < 1) return "agora";
		if (m < 60) return `há ${m} min`;
		const h = Math.floor(m / 60);
		const dias = Math.round((hmIni(Date.now()) - hmIni(ts)) / 864e5);
		if (dias < 1) return `há ${h} h`;
		if (dias === 1) return "ontem";
		return `há ${dias} dias`;
	}
	const hmVazio = (emoji, txt) => `<div class="hm-empty"><span class="em">${emoji}</span>${txt}</div>`;

	function hmMarcarTocando() {
		const id = String((typeof tocandoAgora !== "undefined" && tocandoAgora.id) || "");
		document.querySelectorAll("#v-home [data-play]").forEach((el) => el.classList.toggle("hm-now", !!id && el.dataset.play === id));
	}

	function hmAposGravar() {
		const v = hmQ("v-home");
		if (!v || !v.classList.contains("on")) return;
		clearTimeout(hm.refT);
		hm.refT = setTimeout(() => carregarInicio(true), 700);
	}

	async function carregarInicio(silencioso) {
		const tk = ++hm.token;
		const v = hmQ("v-home");
		if (!v) return;
		try {
			if (backend.histGet) {
				const r = await backend.histGet();
				if (r && r.plays) hm.raw = r;
			}
		} catch (e) { /* segue com o que tem */ }
		if (tk !== hm.token) return;
		const sc = hmQ("hm-recent") ? hmQ("hm-recent").scrollLeft : 0;
		v.classList.toggle("hm-quiet", !!silencioso);
		hmRender();
		if (silencioso && hmQ("hm-recent")) hmQ("hm-recent").scrollLeft = sc;
		if (!silencioso || !hmQ("hm-favs").children.length) hmFavs(tk);
	}

	/* ---------- helpers de dados ---------- */
	function hmSerie(plays, nDias, fn) {
		const hoje0 = hmIni(Date.now());
		const b = Array.from({ length: nDias }, () => []);
		for (const x of plays) {
			const idx = nDias - 1 - Math.round((hoje0 - hmIni(x.ts)) / 864e5);
			if (idx >= 0 && idx < nDias) b[idx].push(x);
		}
		return b.map(fn);
	}
	function hmSpark(vals) {
		const max = Math.max(1, ...vals);
		const n = vals.length;
		const pts = vals.map((v, i) => [n === 1 ? 50 : (i * 100) / (n - 1), 30 - (v / max) * 26]);
		const l = pts.map((q, i) => (i ? "L" : "M") + q[0].toFixed(1) + " " + q[1].toFixed(1)).join(" ");
		return `<svg class="hm-spark" viewBox="0 0 100 34" preserveAspectRatio="none"><path class="a" d="${l} L100 34 L0 34 Z"/><path class="l" d="${l}"/></svg>`;
	}
	function hmDelta(a, b) {
		if (!hm.periodo) return "";
		if (!b) return a ? `<span class="hm-delta up">novo</span>` : "";
		const d = Math.round(((a - b) / b) * 100);
		if (!d) return `<span class="hm-delta">=</span>`;
		return `<span class="hm-delta ${d > 0 ? "up" : "down"}">${d > 0 ? "▲" : "▼"} ${Math.abs(d)}%</span>`;
	}
	function hmStreak(plays) {
		const dias = new Set(plays.map((x) => hmKey(x.ts)));
		let t = hmIni(Date.now());
		if (!dias.has(hmKey(t))) t -= 864e5;
		let n = 0;
		while (dias.has(hmKey(t))) { n++; t = hmIni(t - 864e5 + 36e5); }
		return n;
	}
	const hmArtistas = (pl) => {
		const s = new Set();
		pl.forEach((x) => { const a = (hm.raw.tracks[x.id] || {}).a; if (a) s.add(a); });
		return s.size;
	};
	function hmContar(root, quieto) {
		root.querySelectorAll(".hm-num").forEach((el) => {
			const alvo = Number(el.dataset.v) || 0;
			const f = el.dataset.f;
			const fmt = (v) => (f === "m" ? hmDur(v) : f === "d" ? `${Math.round(v)} dia${Math.round(v) === 1 ? "" : "s"}` : hmNum(Math.round(v)));
			if (quieto) { el.textContent = fmt(alvo); return; }
			const t0 = performance.now();
			const tick = (t) => {
				const k = Math.min(1, (t - t0) / 700);
				el.textContent = fmt(alvo * (1 - Math.pow(1 - k, 3)));
				if (k < 1) requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		});
	}
	function hmAnimar(root, quieto) {
		const go = () => {
			root.querySelectorAll("[data-w]").forEach((el) => { el.style.width = el.dataset.w + "%"; });
			root.querySelectorAll("[data-h]").forEach((el) => { el.style.height = el.dataset.h + "%"; });
			root.querySelectorAll(".hm-donut .fg").forEach((c) => { c.style.strokeDasharray = c.dataset.d; });
		};
		if (quieto) go();
		else requestAnimationFrame(() => requestAnimationFrame(go));
	}

	/* ---------- render ---------- */
	function hmRender() {
		const { plays } = hm.raw;
		const quieto = hmQ("v-home").classList.contains("hm-quiet");
		const agora = new Date();
		const hr = agora.getHours();
		hmQ("hm-greet").textContent = (hr < 5 ? "Boa madrugada" : hr < 12 ? "Bom dia" : hr < 18 ? "Boa tarde" : "Boa noite") + " 👋";
		const hojeN = plays.filter((x) => x.ts >= hmIni(Date.now())).length;
		hmQ("hm-sub").textContent = plays.length
			? `Hoje você ouviu ${hojeN} faixa${hojeN === 1 ? "" : "s"} · ${hmNum(plays.length)} escutas no histórico`
			: "Seu histórico começa agora: toque qualquer música e volte aqui para ver seus números.";
		hmQ("hm-seg").querySelectorAll("button").forEach((b) => b.classList.toggle("on", Number(b.dataset.p) === hm.periodo));
		hmQ("hm-metrica").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.m === hm.metrica));
		hmRStats(quieto);
		hmRRecent(quieto);
		hmRTop(quieto);
		hmRDias(quieto);
		hmRHeat();
		hmMarcarTocando();
	}

	function hmPlaysPeriodo() {
		const p = hm.periodo;
		const desde = p ? hmIni(Date.now()) - (p - 1) * 864e5 : 0;
		const atuais = hm.raw.plays.filter((x) => x.ts >= desde);
		const ant = p ? hm.raw.plays.filter((x) => x.ts >= desde - p * 864e5 && x.ts < desde) : [];
		return { atuais, ant, desde };
	}

	function hmRStats(quieto) {
		const box = hmQ("hm-stats");
		const { plays } = hm.raw;
		const { atuais, ant } = hmPlaysPeriodo();
		const rot = hm.periodo === 7 ? "semana" : hm.periodo === 30 ? "mês" : "total";
		const n = atuais.length;
		const min = atuais.reduce((a, x) => a + x.s, 0) / 60;
		const minAnt = ant.reduce((a, x) => a + x.s, 0) / 60;
		const art = hmArtistas(atuais);
		const off = atuais.filter((x) => x.o).length;
		const pct = n ? Math.round((off / n) * 100) : 0;
		const streak = hmStreak(plays);
		const card = (i, titulo, v, f, delta, extra) =>
			`<div class="hm-stat" style="--i:${i}"><small>${titulo}</small><div class="hm-big"><span class="hm-num" data-v="${v}" data-f="${f}">0</span>${delta}</div>${extra}</div>`;
		box.innerHTML =
			`<svg width="0" height="0" style="position:absolute"><defs><linearGradient id="hm-sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f5e642" stop-opacity=".35"/><stop offset="1" stop-color="#f5e642" stop-opacity="0"/></linearGradient></defs></svg>` +
			card(0, `Faixas · ${rot}`, n, "n", hmDelta(n, ant.length), hmSpark(hmSerie(plays, 14, (b) => b.length))) +
			card(1, `Tempo ouvido · ${rot}`, min, "m", hmDelta(min, minAnt), hmSpark(hmSerie(plays, 14, (b) => b.reduce((a, x) => a + x.s, 0) / 60))) +
			card(2, `Artistas · ${rot}`, art, "n", hmDelta(art, hmArtistas(ant)), hmSpark(hmSerie(plays, 14, (b) => new Set(b.map((x) => (hm.raw.tracks[x.id] || {}).a).filter(Boolean)).size))) +
			`<div class="hm-stat" style="--i:3"><small>Sequência</small><div class="hm-big"><span class="hm-fire">🔥</span><span class="hm-num" data-v="${streak}" data-f="d">0</span></div><span style="color:var(--mut);font-size:11px">${streak ? "dias seguidos ouvindo" : "toque algo hoje para começar"}</span></div>` +
			`<div class="hm-stat" style="--i:4"><small>Offline x Deezer</small><div class="hm-donut-wrap"><svg class="hm-donut" viewBox="0 0 36 36"><circle class="bg" cx="18" cy="18" r="15.9155"/><circle class="fg" cx="18" cy="18" r="15.9155" style="stroke-dasharray:0 100${pct ? "" : ";stroke-linecap:butt"}" data-d="${pct} ${100 - pct}"/></svg><div><b>${pct}%</b><span>${hmNum(off)} do disco<br>${hmNum(n - off)} prévias online</span></div></div></div>`;
		hmContar(box, quieto);
		hmAnimar(box, quieto);
	}

	function hmCardHTML(t, i, lista, sub) {
		return `<div class="hm-cd" data-play="${esc(t.id)}" data-lista="${lista}" data-idx="${i}" style="--i:${i}"><div class="hm-cv" style="${hmCapa(t.c, i)}"><span class="hm-pb">▶</span></div><b title="${esc(t.t)}">${esc(t.t)}</b><small>${esc(t.a)}</small>${sub ? `<em>${esc(sub)}</em>` : ""}</div>`;
	}

	function hmRRecent() {
		const { plays } = hm.raw;
		const box = hmQ("hm-recent");
		const chip = hmQ("hm-dia-chip");
		const base = hm.dia ? plays.filter((x) => hmKey(x.ts) === hm.dia) : plays;
		const vistos = new Set();
		const rec = [];
		for (let i = base.length - 1; i >= 0 && rec.length < 24; i--) {
			const x = base[i];
			if (vistos.has(x.id)) continue;
			vistos.add(x.id);
			rec.push(x);
		}
		chip.style.display = hm.dia ? "" : "none";
		if (hm.dia) {
			const [y, m, d] = hm.dia.split("-");
			chip.textContent = `📅 ${d}/${m} ✕ limpar filtro`;
		}
		hm.listas.recent = rec.map((x) => hmTrack(x.id));
		box.innerHTML = rec.length
			? rec.map((x, i) => hmCardHTML(hm.listas.recent[i], i, "recent", hm.dia ? new Date(x.ts).toTimeString().slice(0, 5) : hmAgo(x.ts))).join("")
			: hmVazio("🎧", hm.dia ? "Nada tocado nesse dia." : "Nada tocado ainda. Dê play em qualquer faixa!");
	}

	function hmRTop(quieto) {
		const { atuais } = hmPlaysPeriodo();
		const mapa = new Map();
		for (const x of atuais) {
			const c = mapa.get(x.id) || { id: x.id, n: 0, s: 0, ult: 0 };
			c.n++; c.s += x.s; c.ult = Math.max(c.ult, x.ts);
			mapa.set(x.id, c);
		}
		const top = [...mapa.values()].sort((a, b) => b.n - a.n || b.ult - a.ult).slice(0, 10);
		hm.listas.top = top.map((x) => hmTrack(x.id));
		const max = top.length ? top[0].n : 1;
		hmQ("hm-top").innerHTML = top.length
			? top.map((x, i) => {
				const t = hm.listas.top[i];
				return `<div class="hm-row" data-play="${esc(t.id)}" data-lista="top" data-idx="${i}" style="--i:${i}"><span class="hm-rk">${i + 1}</span><div class="hm-th" style="${hmCapa(t.c, i)}"><div class="hm-eq"><u></u><u></u><u></u></div></div><div class="hm-tx"><b>${esc(t.t)}</b><small>${esc(t.a)}</small><div class="hm-bar"><i data-w="${Math.round((x.n / max) * 100)}"></i></div></div><div class="hm-ct">${x.n}<small>${x.n === 1 ? "vez" : "vezes"}</small></div></div>`;
			}).join("")
			: hmVazio("🔥", "Suas mais escutadas aparecem aqui.");

		// artistas
		const arts = new Map();
		for (const x of atuais) {
			const tr = hm.raw.tracks[x.id] || {};
			if (!tr.a) continue;
			const a = arts.get(tr.a) || { nome: tr.a, n: 0, s: 0, porFaixa: new Map() };
			a.n++; a.s += x.s;
			a.porFaixa.set(x.id, (a.porFaixa.get(x.id) || 0) + 1);
			arts.set(tr.a, a);
		}
		const lista = [...arts.values()].sort((a, b) => b.n - a.n || b.s - a.s).slice(0, 8);
		const maxA = lista.length ? lista[0].n : 1;
		hmQ("hm-artists").innerHTML = lista.length
			? lista.map((a, i) => {
				const idTop = [...a.porFaixa.entries()].sort((p, q) => q[1] - p[1])[0][0];
				const cv = (hm.raw.tracks[idTop] || {}).c || "";
				return `<div class="hm-row art" data-artista="${esc(a.nome)}" data-faixa="${esc(idTop)}" style="--i:${i}"><span class="hm-rk">${i + 1}</span><div class="hm-th" style="${hmCapa(cv, i + 3)}"></div><div class="hm-tx"><b>${esc(a.nome)}</b><small>${hmDur(a.s / 60)} ouvidos</small><div class="hm-bar pu"><i data-w="${Math.round((a.n / maxA) * 100)}"></i></div></div><div class="hm-ct">${a.n}<small>escutas</small></div></div>`;
			}).join("")
			: hmVazio("🎤", "Seus artistas favoritos do momento aparecem aqui.");
		hmAnimar(hmQ("hm-top"), quieto);
		hmAnimar(hmQ("hm-artists"), quieto);
	}

	function hmRDias(quieto) {
		const { plays } = hm.raw;
		const nDias = hm.periodo === 7 ? 7 : hm.periodo === 30 ? 30 : 90;
		const hoje0 = hmIni(Date.now());
		const dias = [];
		for (let i = nDias - 1; i >= 0; i--) {
			const t = hoje0 - i * 864e5 + 36e5;
			dias.push({ t, key: hmKey(t), n: 0, s: 0 });
		}
		const idx = new Map(dias.map((d, i) => [d.key, i]));
		for (const x of plays) {
			const i = idx.get(hmKey(x.ts));
			if (i !== undefined) { dias[i].n++; dias[i].s += x.s; }
		}
		const val = (d) => (hm.metrica === "m" ? d.s / 60 : d.n);
		const max = Math.max(1, ...dias.map(val));
		hmQ("hm-days").innerHTML = dias
			.map((d) => {
				const v = val(d);
				const tip = `<b>${HM_SEM[hmSemIdx(d.t)]}, ${hmDDMM(d.t)}</b> · ${d.n} faixa${d.n === 1 ? "" : "s"} · ${hmDur(d.s / 60)}`;
				return `<div class="hm-day${v ? "" : " z"}${hm.dia === d.key ? " sel" : ""}" data-dia="${d.key}" data-tip="${esc(tip)}"><i data-h="${v ? Math.max(4, Math.round((v / max) * 100)) : 2}"></i></div>`;
			})
			.join("");
		const passo = nDias === 7 ? 1 : nDias === 30 ? 5 : 15;
		hmQ("hm-axis").innerHTML = dias
			.map((d, i) => `<span>${(nDias - 1 - i) % passo === 0 ? `<em>${nDias === 7 ? HM_SEM[hmSemIdx(d.t)] : hmDDMM(d.t)}</em>` : ""}</span>`)
			.join("");
		hmAnimar(hmQ("hm-days"), quieto);
	}

	function hmRHeat() {
		const { atuais } = hmPlaysPeriodo();
		const g = Array.from({ length: 7 }, () => Array(24).fill(0));
		for (const x of atuais) g[hmSemIdx(x.ts)][new Date(x.ts).getHours()]++;
		const max = Math.max(1, ...g.flat());
		const box = hmQ("hm-heat");
		const ins = hmQ("hm-insights");
		if (!atuais.length) {
			box.style.display = "block";
			box.innerHTML = hmVazio("🕐", "Ouça algumas músicas para ver seus horários favoritos.");
			ins.innerHTML = "";
			return;
		}
		box.style.display = "";
		let h = `<span></span>` + Array.from({ length: 24 }, (_, i) => `<span class="hh">${i % 3 === 0 ? i : ""}</span>`).join("");
		g.forEach((linha, d) => {
			h += `<span class="hl">${HM_SEM[d]}</span>`;
			linha.forEach((v, hh) => {
				const a = v ? (0.16 + 0.84 * (v / max)).toFixed(2) : 0.05;
				h += `<div class="hc" style="--a:${a}" data-tip="${esc(`<b>${HM_SEM[d]} ${hh}h</b> · ${v} faixa${v === 1 ? "" : "s"}`)}"></div>`;
			});
		});
		box.innerHTML = h;
		const porHora = Array(24).fill(0);
		const porDia = Array(7).fill(0);
		g.forEach((l, d) => l.forEach((v, hh) => { porHora[hh] += v; porDia[d] += v; }));
		const hTop = porHora.indexOf(Math.max(...porHora));
		const dTop = porDia.indexOf(Math.max(...porDia));
		const turno = hTop < 6 ? "madrugada" : hTop < 12 ? "manhã" : hTop < 18 ? "tarde" : "noite";
		ins.innerHTML = `<span>Horário favorito: <b>${hTop}h–${(hTop + 1) % 24}h</b></span><span>Dia mais musical: <b>${HM_SEM_LONGO[dTop]}</b></span><span>Você é do(a) <b>${turno}</b> ${turno === "noite" || turno === "madrugada" ? "🌙" : "☀️"}</span>`;
	}

	async function hmInfo(id) {
		id = String(id);
		const doRaw = hm.raw.tracks[id];
		if (doRaw) return { id, t: doRaw.t, a: doRaw.a, c: doRaw.c };
		if (hm.infos.has(id)) return hm.infos.get(id);
		let r = { id, t: `Faixa ${id}`, a: "", c: "" };
		try {
			const x = await backend.trackInfo(id);
			if (x && x.ok && x.data) {
				r = { id, t: x.data.title || r.t, a: (x.data.artist && x.data.artist.name) || "", c: (x.data.album && (x.data.album.cover_medium || x.data.album.cover)) || "" };
				r = { id: r.id, t: r.t, a: r.a, c: r.c };
			}
		} catch (e) { /* placeholder */ }
		hm.infos.set(id, r);
		return r;
	}

	async function hmFavs(tk) {
		const box = hmQ("hm-favs");
		if (!box) return;
		box.innerHTML = Array.from({ length: 8 }, () => `<div class="hm-cd"><div class="hm-cv hm-skel"></div></div>`).join("");
		let ids = [];
		let datas = {};
		try {
			ids = (backend.favoritesList ? await backend.favoritesList() : []) || [];
			datas = (backend.favoritesDatas ? await backend.favoritesDatas() : {}) || {};
		} catch (e) { /* vazio */ }
		if (tk !== hm.token) return;
		ids = ids.map(String);
		const ordem = new Map(ids.map((id, i) => [id, i]));
		ids.sort((a, b) => (datas[b] || 0) - (datas[a] || 0) || ordem.get(b) - ordem.get(a));
		const topo = ids.slice(0, 14);
		if (!topo.length) {
			hm.listas.favs = [];
			box.innerHTML = hmVazio("❤️", "Favorite faixas com o ♥ e elas aparecem aqui.");
			return;
		}
		const infos = await Promise.all(topo.map(hmInfo));
		if (tk !== hm.token) return;
		hm.listas.favs = infos;
		box.innerHTML = infos.map((t, i) => hmCardHTML(t, i, "favs", datas[t.id] ? hmAgo(datas[t.id] * 1000) : "")).join("");
		hmMarcarTocando();
	}

	/* ---------- tocar a partir da Início ---------- */
	async function hmUrl(id) {
		id = String(id);
		const c = hm.urls.get(id);
		if (c && Date.now() - c.t < 6e5) return c.u;
		let u = "";
		try { if (offIds.has(id) && backend.libraryPath) u = (await backend.libraryPath(id)) || ""; } catch (e) { /* tenta online */ }
		if (!u) {
			try {
				const r = await backend.trackInfo(id);
				if (r && r.ok && r.data) u = r.data.preview || "";
			} catch (e) { /* sem url */ }
		}
		if (u) hm.urls.set(id, { u, t: Date.now() });
		return u;
	}

	async function hmTocar(lista, idx) {
		if (!lista || !lista.length) return;
		const rot = lista.slice(idx).concat(lista.slice(0, idx));
		const mk = (x, u) => ({ id: String(x.id), preview: u, title: x.t, artist: x.a, cover: x.c || "" });
		const primeiro = rot[0];
		const u = await hmUrl(primeiro.id);
		if (!u) { mostrarToast("Faixa indisponível para tocar agora"); return; }
		tocarFila([mk(primeiro, u)], 0);
		const resto = rot.slice(1, 25);
		const us = await Promise.all(resto.map((x) => hmUrl(x.id)));
		if (tocandoAgora.id !== String(primeiro.id)) return; // o usuário já trocou de faixa
		const q = [mk(primeiro, u)];
		resto.forEach((x, i) => { if (us[i]) q.push(mk(x, us[i])); });
		if (q.length > 1) {
			fila = q;
			filaFixa = q.slice();
			filaIdx = 0;
			salvarFila();
			filaPanelRender();
		}
	}

	async function hmAbrirArtista(nome, idFaixa) {
		const a = document.createElement("span");
		a.textContent = nome;
		a.dataset.origemView = "home";
		try {
			const r = await backend.trackInfo(idFaixa);
			if (r && r.ok && r.data && r.data.artist) a.dataset.artistId = r.data.artist.id;
		} catch (e) { /* abre pelo nome */ }
		openArtist(a);
	}

	/* ---------- eventos ---------- */
	(() => {
		const v = hmQ("v-home");
		if (!v) return;
		const tip = document.createElement("div");
		tip.id = "hm-tip";
		document.body.appendChild(tip);
		document.addEventListener("mousemove", (e) => {
			const t = e.target.closest && e.target.closest("#v-home [data-tip]");
			if (!t) { tip.classList.remove("on"); return; }
			tip.innerHTML = t.dataset.tip;
			tip.classList.add("on");
			const w = tip.offsetWidth;
			let x = e.clientX + 14;
			if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
			tip.style.left = x + "px";
			tip.style.top = Math.max(6, e.clientY - 36) + "px";
		});

		v.addEventListener("click", async (e) => {
			const seg = e.target.closest("#hm-seg button");
			if (seg) { hm.periodo = Number(seg.dataset.p); hm.dia = ""; v.classList.remove("hm-quiet"); hmRender(); return; }
			const met = e.target.closest("#hm-metrica button");
			if (met) { hm.metrica = met.dataset.m; hmRender(); return; }
			if (e.target.closest("#hm-dia-chip")) { hm.dia = ""; hmRRecent(); hmRDias(true); return; }
			const dia = e.target.closest(".hm-day");
			if (dia) {
				hm.dia = hm.dia === dia.dataset.dia ? "" : dia.dataset.dia;
				v.querySelectorAll(".hm-day").forEach((d) => d.classList.toggle("sel", d.dataset.dia === hm.dia));
				hmRRecent();
				hmMarcarTocando();
				return;
			}
			const arr = e.target.closest("#hm-rc-prev, #hm-rc-next");
			if (arr) { hmQ("hm-recent").scrollBy({ left: arr.id === "hm-rc-next" ? 520 : -520, behavior: "smooth" }); return; }
			if (e.target.closest("#hm-refresh")) { v.classList.remove("hm-quiet"); carregarInicio(); return; }
			if (e.target.closest("#hm-mix")) {
				if (!hm.listas.top.length) { mostrarToast("Ainda não há faixas no histórico"); return; }
				hmTocar(hm.listas.top, 0);
				return;
			}
			const lim = e.target.closest("#hm-limpar");
			if (lim) {
				if (!hm.limparT) {
					lim.textContent = "Clique de novo para confirmar";
					hm.limparT = setTimeout(() => { hm.limparT = null; lim.textContent = "Limpar histórico"; }, 4000);
					return;
				}
				clearTimeout(hm.limparT);
				hm.limparT = null;
				lim.textContent = "Limpar histórico";
				try { await backend.histLimpar(); } catch (x) { /* segue */ }
				hm.dia = "";
				mostrarToast("Histórico limpo");
				carregarInicio();
				return;
			}
			const art = e.target.closest(".hm-row.art");
			if (art) { hmAbrirArtista(art.dataset.artista, art.dataset.faixa); return; }
			const pl = e.target.closest("[data-play]");
			if (pl) {
				const lista = hm.listas[pl.dataset.lista] || [];
				pl.style.opacity = ".6";
				try { await hmTocar(lista, Number(pl.dataset.idx) || 0); } finally { pl.style.opacity = ""; }
			}
		});
	})();

	/* ==========================================================================
		19. INICIALIZAÇÃO
		========================================================================== */
	initBase();
	restaurarFila();
	checarSaude();
	verificarSessao();
	verificarContaNaTela();
	pollQueue();

	async function initBase() {
		try {
			const cfg = backend.configGet ? await backend.configGet() : null;
			if (cfg && cfg.basePath) {
				const el = document.getElementById("s-base");
				if (el) el.value = cfg.basePath;
			}
		} catch (e) { /* segue */ }
		try {
			await carregarBiblioteca();
		} catch (e) { /* segue */ }

		// abre direto na Início e já carrega o conteúdo
		try {
			await carregarInicio();
		} catch (e) { /* segue */ }

		// assistente de primeira execução (só aparece para quem nunca configurou)
		try {
			await wizVerificar();
		} catch (e) { /* segue */ }




	}

	backend.winEstadoMini?.()
		.then((s) => {
			if (s && s.modoMini) setModoMini(true);
		})
		.catch(() => { });
})();