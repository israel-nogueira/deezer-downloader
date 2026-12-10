// ===== AudioFX: equalizador (10 bandas) + visualizador =====
// Grafo: <audio> -> preamp -> 10 filtros -> saída (destination)
//                                      \-> analisador do mini (barras)
//                                      \-> audioMotion (só enquanto o painel está aberto)
//
// O <audio> só soa dentro do Web Audio se a fonte for "same-origin/CORS". Por isso
// file:/// e as previews do Deezer (*.dzcdn.net) são reescritos para o protocolo
// dtmedia:// (servido pelo main.js, com CORS liberado e validação de pasta).
// Qualquer falha aqui NÃO pode derrubar o player: tudo é protegido com try/catch.

(function () {
	"use strict";

	const BANDAS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
	const ROTULOS = ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
	const GANHO_MAX = 12;
	const CHAVE = "eq-state";

	const PRESETS = {
		"Plano": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		"Rock": [5, 4, 3, 1, -1, -1, 1, 3, 4, 5],
		"Pop": [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
		"Graves": [7, 6, 5, 3, 1, 0, 0, 0, 0, 0],
		"Agudos": [0, 0, 0, 0, 0, 1, 3, 5, 6, 7],
		"Vocal": [-2, -2, -1, 1, 4, 4, 3, 1, 0, -1],
		"Eletrônica": [6, 5, 2, 0, -2, 1, 0, 2, 5, 6],
		"Clássica": [0, 0, 0, 0, 0, 0, -2, -2, -2, -4],
		"Jazz": [3, 2, 1, 2, -2, -2, 0, 1, 2, 3],
		"Noite": [4, 3, 1, 0, 0, 0, -1, -2, -3, -3]
	};

	// Estilos do painel (audioMotion). Todos trazem as mesmas chaves para um não herdar do outro.
	const BASE_VIZ = { mode: 4, radial: false, ledBars: false, lumiBars: false, roundBars: false, barSpace: 0.25, reflexRatio: 0, reflexAlpha: 0.25, reflexBright: 1, fillAlpha: 1, lineWidth: 0, showPeaks: true, mirror: 0, spinSpeed: 0, maxFreq: 16000 };
	const VIZ = {
		"Barras": { ...BASE_VIZ, mode: 4, roundBars: true },
		"LED": { ...BASE_VIZ, mode: 6, ledBars: true, barSpace: 0.2 },
		"Espelho": { ...BASE_VIZ, mode: 4, reflexRatio: 0.45, reflexAlpha: 0.35, roundBars: true },
		"Radial": { ...BASE_VIZ, mode: 5, radial: true, spinSpeed: 1, showPeaks: false, barSpace: 0.15 },
		"Brilho": { ...BASE_VIZ, mode: 6, lumiBars: true, showPeaks: false, barSpace: 0.1 },
		"Linha": { ...BASE_VIZ, mode: 10, fillAlpha: 0.35, lineWidth: 2, showPeaks: false }
	};

	// Gráfico do sidebar (audioMotion). A escolha é feita em Sistema.
	const SB_MODOS = [[0, "Frequências discretas"], [1, "Bandas 1/24 de oitava"], [2, "Bandas 1/12 de oitava"], [3, "Bandas 1/8 de oitava"], [4, "Bandas 1/6 de oitava"], [5, "Bandas 1/4 de oitava"], [6, "Bandas 1/3 de oitava"], [7, "Bandas 1/2 oitava"], [8, "Bandas de oitava inteira"], [10, "Gráfico (linha/área)"]];
	const SB_GRADS = [["offtune", "Offtune"], ["classic", "Classic"], ["prism", "Prism"], ["rainbow", "Rainbow"], ["orangered", "Orange Red"], ["steelblue", "Steel Blue"]];
	const SB_ESPELHO = [[0, "Desligado"], [-1, "Esquerda"], [1, "Direita"]];
	const SB_FLAGS = ["radial", "led", "lumi", "round", "reflex", "peaks"];
	const SB_PADRAO = { mode: 6, gradient: "offtune", radial: false, led: false, lumi: false, round: true, reflex: false, mirror: 0, peaks: false };

	function sbValida(o) {
		const r = { ...SB_PADRAO };
		if (SB_MODOS.some((m) => m[0] === o.mode)) r.mode = o.mode;
		if (SB_GRADS.some((g) => g[0] === o.gradient)) r.gradient = o.gradient;
		if (SB_ESPELHO.some((m) => m[0] === o.mirror)) r.mirror = o.mirror;
		SB_FLAGS.forEach((k) => { if (typeof o[k] === "boolean") r[k] = o[k]; });
		if (r.led && r.lumi) r.lumi = false;
		return r;
	}

	let audio = null;
	let ctx = null;
	let fonte = null;
	let pre = null;
	let saida = null;
	let filtros = [];
	let anaMini = null;
	let am = null; // instância do audioMotion (painel)
	let amSb = null; // instância do audioMotion (sidebar)
	let sbEl = null;
	let sbTimer = 0;
	let falhou = false;

	let estado = { on: true, pre: 0, gains: BANDAS.map(() => 0), preset: "Plano", viz: "Barras", sb: { ...SB_PADRAO } };

	// ---------- persistência ----------
	function carregar() {
		try {
			const s = JSON.parse(localStorage.getItem(CHAVE));
			if (!s || typeof s !== "object") return;
			if (typeof s.on === "boolean") estado.on = s.on;
			if (Number.isFinite(s.pre)) estado.pre = clamp(s.pre);
			if (Array.isArray(s.gains) && s.gains.length === BANDAS.length) estado.gains = s.gains.map((g) => clamp(Number(g) || 0));
			if (typeof s.preset === "string") estado.preset = s.preset;
			if (typeof s.viz === "string" && VIZ[s.viz]) estado.viz = s.viz;
			if (s.sb && typeof s.sb === "object") estado.sb = sbValida(s.sb);
		} catch (e) { /* usa o padrão */ }
	}
	function salvar() {
		try { localStorage.setItem(CHAVE, JSON.stringify(estado)); } catch (e) { /* ignora */ }
	}
	const clamp = (v) => Math.max(-GANHO_MAX, Math.min(GANHO_MAX, v));

	// ---------- reescrita de URL para o protocolo dtmedia ----------
	function paraMidia(v) {
		const s = String(v || "");
		if (/^file:/i.test(s)) return "dtmedia://local/?p=" + encodeURIComponent(s);
		if (/^https:\/\/[^/]*\.(dzcdn\.net|googlevideo\.com)\//i.test(s)) return "dtmedia://remote/?u=" + encodeURIComponent(s);
		return s;
	}

	// ---------- grafo de áudio ----------
	function montarGrafo() {
		if (ctx || falhou) return !!ctx;
		try {
			const AC = window.AudioContext || window.webkitAudioContext;
			ctx = new AC();
			fonte = ctx.createMediaElementSource(audio);
			pre = ctx.createGain();
			filtros = BANDAS.map((f, i) => {
				const b = ctx.createBiquadFilter();
				b.type = i === 0 ? "lowshelf" : i === BANDAS.length - 1 ? "highshelf" : "peaking";
				b.frequency.value = f;
				if (b.type === "peaking") b.Q.value = 1.1;
				return b;
			});
			saida = ctx.createGain();
			anaMini = ctx.createAnalyser();
			anaMini.fftSize = 2048;
			anaMini.smoothingTimeConstant = 0.8;
			anaMini.minDecibels = -90;
			anaMini.maxDecibels = -18;

			let no = fonte;
			no.connect(pre);
			no = pre;
			filtros.forEach((b) => { no.connect(b); no = b; });
			no.connect(saida);
			saida.connect(ctx.destination);
			saida.connect(anaMini);
			aplicar(true);
			criarSb();
			return true;
		} catch (e) {
			// Se falhou ANTES de createMediaElementSource, o <audio> segue normal.
			falhou = true;
			try { console.warn("AudioFX: desligado", e); } catch (_) { /* ignora */ }
			return false;
		}
	}

	function retomar() {
		if (!ctx) return;
		if (ctx.state !== "running") ctx.resume().catch(() => { });
	}

	const dB = (v) => Math.pow(10, v / 20);

	function aplicar(imediato) {
		if (!ctx) return;
		const t = ctx.currentTime;
		const k = imediato ? 0.001 : 0.02;
		pre.gain.setTargetAtTime(estado.on ? dB(estado.pre) : 1, t, k);
		filtros.forEach((b, i) => b.gain.setTargetAtTime(estado.on ? estado.gains[i] : 0, t, k));
	}

	// ---------- API do equalizador ----------
	function setBanda(i, v) {
		if (!(i >= 0 && i < BANDAS.length)) return;
		estado.gains[i] = clamp(Number(v) || 0);
		estado.preset = "Personalizado";
		aplicar(); salvar(); sincronizarUI();
	}
	function setPre(v) { estado.pre = clamp(Number(v) || 0); aplicar(); salvar(); sincronizarUI(); }
	function setOn(v) { estado.on = !!v; aplicar(); salvar(); sincronizarUI(); }
	function setPreset(nome) {
		if (!PRESETS[nome]) return;
		estado.gains = PRESETS[nome].slice();
		estado.preset = nome;
		aplicar(); salvar(); sincronizarUI();
	}

	// ---------- painel (UI) ----------
	let ui = null;

	function montarUI() {
		const painel = document.getElementById("eq-panel");
		if (!painel || ui) return;
		ui = {
			painel,
			viz: document.getElementById("eq-viz"),
			bandas: document.getElementById("eq-bands"),
			on: document.getElementById("eq-on"),
			preset: document.getElementById("eq-preset"),
			vizSel: document.getElementById("eq-viz-sel"),
			zerar: document.getElementById("eq-reset"),
			fechar: document.getElementById("eq-close"),
			sliders: []
		};

		// presets
		ui.preset.innerHTML = "";
		const optPers = document.createElement("option");
		optPers.value = "Personalizado"; optPers.textContent = "Personalizado"; optPers.hidden = true;
		ui.preset.appendChild(optPers);
		Object.keys(PRESETS).forEach((n) => {
			const o = document.createElement("option");
			o.value = n; o.textContent = n;
			ui.preset.appendChild(o);
		});
		ui.preset.addEventListener("change", () => setPreset(ui.preset.value));

		// estilos do visualizador
		ui.vizSel.innerHTML = "";
		Object.keys(VIZ).forEach((n) => {
			const o = document.createElement("option");
			o.value = n; o.textContent = n;
			ui.vizSel.appendChild(o);
		});
		ui.vizSel.addEventListener("change", () => {
			estado.viz = ui.vizSel.value;
			salvar();
			aplicarViz();
		});

		// sliders: preamp + 10 bandas
		ui.bandas.innerHTML = "";
		const criar = (rotulo, onInput, extra) => {
			const col = document.createElement("div");
			col.className = "eq-col" + (extra ? " " + extra : "");
			const val = document.createElement("span");
			val.className = "eq-val";
			const r = document.createElement("input");
			r.type = "range"; r.min = -GANHO_MAX; r.max = GANHO_MAX; r.step = 0.5; r.value = 0;
			r.addEventListener("input", () => onInput(Number(r.value)));
			r.addEventListener("dblclick", () => onInput(0));
			const lb = document.createElement("span");
			lb.className = "eq-lb"; lb.textContent = rotulo;
			col.append(val, r, lb);
			ui.bandas.appendChild(col);
			return { r, val };
		};
		ui.sliderPre = criar("Pré", setPre, "eq-pre");
		BANDAS.forEach((f, i) => ui.sliders.push(criar(ROTULOS[i], (v) => setBanda(i, v))));

		ui.on.addEventListener("change", () => setOn(ui.on.checked));
		ui.zerar.addEventListener("click", () => { estado.pre = 0; setPreset("Plano"); });
		ui.fechar.addEventListener("click", () => abrirPainel(false));

		const btn = document.getElementById("b-eq");
		btn && btn.addEventListener("click", () => abrirPainel(!ui.painel.classList.contains("on")));
		document.addEventListener("keydown", (e) => {
			if (e.key === "Escape" && ui.painel.classList.contains("on")) abrirPainel(false);
		});
		// abrir a fila fecha o equalizador (ocupam o mesmo canto)
		const bFila = document.getElementById("b-fila");
		bFila && bFila.addEventListener("click", () => { if (ui.painel.classList.contains("on")) abrirPainel(false); }, true);

		sincronizarUI();
	}

	function sincronizarUI() {
		if (!ui) return;
		ui.on.checked = estado.on;
		ui.painel.classList.toggle("eq-off", !estado.on);
		ui.preset.value = PRESETS[estado.preset] ? estado.preset : "Personalizado";
		ui.vizSel.value = estado.viz;
		const fmt = (v) => (v > 0 ? "+" : "") + (Math.round(v * 10) / 10);
		ui.sliderPre.r.value = estado.pre;
		ui.sliderPre.val.textContent = fmt(estado.pre);
		paint(ui.sliderPre.r);
		ui.sliders.forEach((s, i) => {
			s.r.value = estado.gains[i];
			s.val.textContent = fmt(estado.gains[i]);
			paint(s.r);
		});
	}
	// preenchimento da trilha: parte do centro (0 dB) até o valor
	function paint(r) {
		const p = ((Number(r.value) + GANHO_MAX) / (GANHO_MAX * 2)) * 100;
		const lo = Math.min(50, p), hi = Math.max(50, p);
		r.style.background = `linear-gradient(to top, #34343b 0 ${lo}%, var(--acc) ${lo}% ${hi}%, #34343b ${hi}% 100%)`;
	}

	function abrirPainel(ativo) {
		if (!ui) return;
		if (ativo) {
			// fecha a fila se estiver aberta
			const fila = document.getElementById("fila-panel");
			if (fila && fila.classList.contains("on")) document.getElementById("fp-close")?.click();
			if (montarGrafo()) retomar();
		}
		ui.painel.classList.toggle("on", ativo);
		document.getElementById("b-eq")?.classList.toggle("on", ativo);
		if (ativo) { criarViz(); } else { destruirViz(); }
	}

	// ---------- visualizador do painel (audioMotion) ----------
	function criarViz() {
		if (am || !ctx || !ui || typeof window.AudioMotionAnalyzer !== "function") return;
		try {
			am = new window.AudioMotionAnalyzer(ui.viz, {
				source: saida,
				connectSpeakers: false,
				showScaleX: false,
				showScaleY: false,
				overlay: true,
				showBgColor: false,
				bgAlpha: 0,
				smoothing: 0.7,
				minFreq: 30,
				maxFreq: 16000,
				weightingFilter: "D",
				peakLine: false
			});
			am.registerGradient("offtune", { bgColor: "#0b0b0d", colorStops: ["#f5e642", { color: "#ffb703", pos: 0.55 }, "#a238ff"] });
			aplicarViz();
		} catch (e) {
			try { console.warn("AudioFX: visualizador indisponível", e); } catch (_) { /* ignora */ }
			am = null;
		}
	}
	function aplicarViz() {
		if (!am) return;
		try { am.setOptions({ ...VIZ[estado.viz], gradient: "offtune" }); } catch (e) { /* ignora */ }
	}
	function destruirViz() {
		if (!am) return;
		try { am.destroy(); } catch (e) { /* ignora */ }
		am = null;
		if (ui && ui.viz) ui.viz.innerHTML = "";
	}

	// ---------- gráfico do sidebar (audioMotion) ----------
	function criarSb() {
		sbEl = sbEl || document.getElementById("sb-viz");
		if (amSb || !ctx || !saida || !sbEl || typeof window.AudioMotionAnalyzer !== "function") return;
		try {
			amSb = new window.AudioMotionAnalyzer(sbEl, {
				source: saida,
				connectSpeakers: false,
				showScaleX: false,
				showScaleY: false,
				overlay: true,
				showBgColor: false,
				bgAlpha: 0,
				smoothing: 0.7,
				minFreq: 30,
				maxFreq: 16000,
				weightingFilter: "D",
				peakLine: false
			});
			amSb.registerGradient("offtune", { bgColor: "#0b0b0d", colorStops: ["#f5e642", { color: "#ffb703", pos: 0.55 }, "#a238ff"] });
			aplicarSb();
			sbSincronizar();
		} catch (e) {
			try { console.warn("AudioFX: gráfico do sidebar indisponível", e); } catch (_) { /* ignora */ }
			amSb = null;
		}
	}
	function aplicarSb() {
		if (!amSb) return;
		const s = estado.sb;
		const grafo = s.mode === 10;
		const barras = s.mode !== 0 && !grafo;
		try {
			amSb.setOptions({
				mode: s.mode,
				gradient: s.gradient,
				radial: s.radial,
				ledBars: barras && s.led,
				lumiBars: barras && s.lumi,
				roundBars: barras && s.round,
				reflexRatio: s.reflex ? 0.45 : 0,
				reflexAlpha: 0.35,
				reflexBright: 1,
				mirror: s.mirror,
				showPeaks: s.peaks,
				barSpace: s.lumi ? 0.1 : s.led ? 0.2 : s.radial ? 0.15 : 0.5,
				fillAlpha: grafo ? 0.35 : 1,
				lineWidth: grafo ? 2 : 0,
				spinSpeed: s.radial ? 1 : 0
			});
		} catch (e) { /* ignora */ }
	}
	function sbLigar(on) {
		if (!amSb) return;
		try { if (amSb.isOn !== on) amSb.toggleAnalyzer(on); } catch (e) { /* ignora */ }
	}
	// roda só com o sidebar visível e música tocando (para ~1,5s depois de pausar)
	function sbSincronizar() {
		clearTimeout(sbTimer);
		if (!amSb || !audio) return;
		const visivel = !!sbEl && sbEl.offsetWidth > 0 && sbEl.offsetHeight > 0;
		if (!visivel) return sbLigar(false);
		if (!audio.paused) return sbLigar(true);
		sbTimer = setTimeout(() => { if (audio.paused) sbLigar(false); }, 1500);
	}
	function setSb(k, v) {
		estado.sb[k] = v;
		if (k === "led" && v) estado.sb.lumi = false;
		if (k === "lumi" && v) estado.sb.led = false;
		salvar(); aplicarSb(); sincronizarSbUI();
	}
	function montarSbUI() {
		sbEl = document.getElementById("sb-viz");
		const modo = document.getElementById("sb-mode");
		const grad = document.getElementById("sb-grad");
		const esp = document.getElementById("sb-mirror");
		if (!sbEl || !modo || !grad || !esp) return;
		const preencher = (sel, lista, onChange) => {
			sel.innerHTML = "";
			lista.forEach(([v, t]) => {
				const o = document.createElement("option");
				o.value = String(v); o.textContent = t;
				sel.appendChild(o);
			});
			sel.addEventListener("change", () => onChange(sel.value));
		};
		preencher(modo, SB_MODOS, (v) => setSb("mode", Number(v)));
		preencher(grad, SB_GRADS, (v) => setSb("gradient", v));
		preencher(esp, SB_ESPELHO, (v) => setSb("mirror", Number(v)));
		SB_FLAGS.forEach((k) => {
			const el = document.getElementById("sb-" + k);
			if (el) el.addEventListener("change", () => setSb(k, el.checked));
		});
		sincronizarSbUI();
	}
	function sincronizarSbUI() {
		const s = estado.sb;
		const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
		set("sb-mode", s.mode); set("sb-grad", s.gradient); set("sb-mirror", s.mirror);
		SB_FLAGS.forEach((k) => { const el = document.getElementById("sb-" + k); if (el) el.checked = !!s[k]; });
		// LED / luminância / arredondadas só existem nos modos de bandas
		const semBarras = s.mode === 0 || s.mode === 10;
		["led", "lumi", "round"].forEach((k) => {
			const el = document.getElementById("sb-" + k);
			if (el && el.closest(".sb-opt")) el.closest(".sb-opt").classList.toggle("off", semBarras);
		});
	}

	// ---------- barras do mini-player ----------
	// Um único laço desenha em todos os canvases visíveis. Para sozinho quando está pausado e sem sinal.
	const alvos = []; // { canvas, g, passo, largura, opacidade }
	let raf = 0;
	let ocioso = 0;

	function desenharAlvo(a, buf, sr) {
		const c = a.canvas;
		const w = c.clientWidth, h = c.clientHeight;
		if (!w || !h) return 0;
		const dpr = window.devicePixelRatio || 1;
		if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
			c.width = Math.round(w * dpr);
			c.height = Math.round(h * dpr);
		}
		const g = a.g;
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.clearRect(0, 0, w, h);

		const N = Math.max(12, Math.floor(w / a.passo));
		const slot = w / N;
		const larg = Math.max(2, slot * a.largura);
		const grad = g.createLinearGradient(0, h, 0, 0);
		grad.addColorStop(0, "#a238ff");
		grad.addColorStop(0.55, "#ffb703");
		grad.addColorStop(1, "#f5e642");
		g.fillStyle = grad;

		const hz = sr / 2 / buf.length; // largura de cada bin
		const fMin = 40, fMax = 16000;
		let soma = 0;
		for (let i = 0; i < N; i++) {
			const f0 = fMin * Math.pow(fMax / fMin, i / N);
			const f1 = fMin * Math.pow(fMax / fMin, (i + 1) / N);
			const k0 = Math.min(buf.length - 1, Math.floor(f0 / hz));
			const k1 = Math.min(buf.length - 1, Math.max(k0, Math.floor(f1 / hz)));
			let m = 0;
			for (let k = k0; k <= k1; k++) if (buf[k] > m) m = buf[k];
			soma += m;
			const v = Math.min(1, (m / 255) * (1 + (i / N) * 0.6)); // leve realce dos agudos
			const alt = Math.max(v > 0 ? 2 : 0, v * h * 0.96);
			const x = i * slot + (slot - larg) / 2;
			g.beginPath();
			if (g.roundRect) g.roundRect(x, h - alt, larg, alt, Math.min(larg / 2, 3)); else g.rect(x, h - alt, larg, alt);
			g.fill();
		}
		return soma;
	}

	function laco() {
		raf = 0;
		if (!anaMini) return;
		const buf = new Uint8Array(anaMini.frequencyBinCount);
		anaMini.getByteFrequencyData(buf);
		let soma = 0;
		alvos.forEach((a) => { soma += desenharAlvo(a, buf, ctx.sampleRate); });
		// pausado e sem sinal por ~0,5s: para o laço (o play reinicia)
		if (soma === 0 && audio && audio.paused) { if (++ocioso > 30) return; } else ocioso = 0;
		raf = requestAnimationFrame(laco);
	}

	function ligarLaco() {
		if (!anaMini || !alvos.length) return;
		ocioso = 0;
		if (!raf) raf = requestAnimationFrame(laco);
	}

	function registrarAlvo(id, passo, largura) {
		const canvas = document.getElementById(id);
		if (!canvas) return;
		const g = canvas.getContext("2d");
		if (g) alvos.push({ canvas, g, passo, largura });
	}

	// ---------- init ----------
	function init(el) {
		if (audio || !el) return;
		audio = el;
		carregar();

		// 1) CORS: necessário para o Web Audio não silenciar a fonte
		audio.crossOrigin = "anonymous";

		// 2) reescreve toda atribuição de audio.src (file:/// e dzcdn -> dtmedia://)
		try {
			const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
			Object.defineProperty(audio, "src", {
				configurable: true,
				enumerable: true,
				get() { return desc.get.call(this); },
				set(v) { desc.set.call(this, paraMidia(v)); }
			});
		} catch (e) { /* sem reescrita: o player segue como antes */ }

		// 3) o grafo é criado no primeiro play (precisa de gesto do usuário)
		audio.addEventListener("play", () => {
			if (montarGrafo()) retomar();
			ligarLaco();
			sbSincronizar();
		});
		audio.addEventListener("pause", sbSincronizar);
		audio.addEventListener("ended", sbSincronizar);

		const start = () => {
			montarUI();
			montarSbUI();
			registrarAlvo("mp-viz", 9, 0.78);
			// ao entrar/sair do mini os canvases mudam de visibilidade: religa o laço
			new MutationObserver(() => { if (anaMini) ligarLaco(); sbSincronizar(); }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
			if (!audio.paused) { if (montarGrafo()) { retomar(); ligarLaco(); } }
		};
		if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
		else start();
	}

	window.AudioFX = { init, PRESETS, BANDAS, getState: () => ({ ...estado, gains: estado.gains.slice() }), setBanda, setPre, setOn, setPreset };
})();
