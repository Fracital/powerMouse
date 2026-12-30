// In-page STomp onAdSlot replacement over zero-SW DirectLoader (@sysce/stomp/direct).
// Keeps the host page layout untouched (no sidebar or overlay) and mounts slots via closed ShadowRoot.
(function () {
	'use strict';

	const params = new URLSearchParams(location.search);
	const DISABLED_BY_ENV = location.protocol === 'file:' || params.has('noads');

	const AD_FREE_KEY = 'fr:adFreeUntil';
	const AD_FREE_LEGACY_KEY = 'fr:music-adfree';
	const AD_FRAME_PATH = '/_/v';
	const CANONICAL_AD_HOST = 'fracit.al';
	const SLOT_TTL_MS = 120_000;
	const REVEALED_TTL_MS = 30 * 60_000;
	const MAX_TRACKED_SLOTS = 64;
	const MAX_PAGE_SLOTS = 2;
	const STAGGER_BASE_MS = 0;
	const STAGGER_STEP_MS = 100;

	const DIRECT_AD_PREFETCH_URLS = [
		'https://js.rev.iq/fracit.al',
		'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
	];

	// Ad-network hostnames allowed to ride holyWisp transparent HTTP/S streams
	// (Wisp v2 extension 0xE5, stream type 0x04).
	const AD_TRANSPARENT_DOMAINS = [
		'rev.iq',
		'*.rev.iq',
		'*.r9x.in',
		'gvl.inth.app',
		'user.consent.rocks',
		'*.escalated.io',
		'*.doubleclick.net',
		'googlesyndication.com',
		'*.googlesyndication.com',
		'*.googleadservices.com',
		'*.googletagservices.com',
		'*.adtrafficquality.google',
		'imasdk.googleapis.com',
		'*.2mdn.net',
		'*.risecodes.com',
		'*.onlinemediasolutions.com',
		'*.pubx.ai',
		'*.pubmatic.com',
		'*.openx.net',
		'*.adnxs.com',
		'*.adnxs-simple.com',
		'*.3lift.com',
		'*.criteo.com',
		'*.criteo.net',
		'*.rlcdn.com',
		'id5-sync.com',
		'*.id5-sync.com',
		'*.adsrvr.org',
		'*.media.net',
		'*.gumgum.com',
		'*.inmobi.com',
		'*.missena.io',
		'*.sparteo.com',
		'*.smilewanted.com',
		'*.trustedstack.com',
		'*.richaudience.com',
		'*.nexx360.io',
		'*.omni-dex.io',
		'*.servenobids.com',
		'*.yellowblue.io',
		'*.dotomi.com',
		'*.cootlogix.com',
		'*.marphezis.com',
		'*.bbvms.com',
		'bids.ws',
		'*.bids.ws',
		'*.genieesspv.jp',
		'*.gssprt.jp',
		'*.iionads.com',
		'*.apester.com',
		'*.amazon-adsystem.com',
		'*.rubiconproject.com',
		'*.casalemedia.com',
		'*.indexww.com',
		'*.flashtalking.com',
		'*.adform.net',
		'*.serving-sys.com',
		'*.sharethrough.com',
		'*.smartadserver.com',
		'*.yieldmo.com',
		'*.kargo.com',
		'*.adroll.com',
		'*.stackadapt.com',
	];

	const DEST_PARAMS = [
		'adurl',
		'dest',
		'destination',
		'redirect',
		'redirect_uri',
		'url',
		'u',
		'q',
		'target',
		'r',
	];

	const cfg = () => window.STOMP_CONFIG || {};

	function resolveStompAssets() {
		const c = cfg();
		const remote =
			'proxyOrigin' in c &&
			c.proxyOrigin &&
			c.proxyOrigin !== location.origin &&
			!c.dial;
		const base = remote ? c.proxyOrigin : location.origin;
		const assets = window.STOMP_ASSETS || {};
		const asset = (key, fallback) => assets[key] || fallback;
		return {
			directModule: new URL(
				`/stomp/${asset('direct', 'direct.mjs')}`,
				location.origin,
			).href,
			controllerModule: new URL(
				`/stomp/${asset('controller', 'controller.mjs')}`,
				location.origin,
			).href,
			transportWorker: new URL(
				`/stomp/${asset('transportWorker', 'transportWorker.js')}`,
				location.origin,
			).href,
			vdomWorker: new URL(
				`/stomp/${asset('vdomWorker', 'vdomWorker.js')}`,
				location.origin,
			).href,
			coreWasm: new URL(
				`/stomp/${asset('coreWasm', 'core.wasm')}`,
				location.origin,
			).href,
			holywispModule: new URL(
				`/stomp/${asset('holywisp', 'holywisp.mjs')}`,
				location.origin,
			).href,
			wispUrl:
				c.relay ||
				c.wisp ||
				`${base.startsWith('http') ? `ws${base.slice(4)}` : base}/wisp/`,
		};
	}

	function readAdFreeUntil() {
		try {
			const rawPrimary = Number(localStorage.getItem(AD_FREE_KEY));
			const rawLegacy = Number(localStorage.getItem(AD_FREE_LEGACY_KEY));
			const primary =
				Number.isFinite(rawPrimary) && rawPrimary > 0 ? rawPrimary : 0;
			const legacy =
				Number.isFinite(rawLegacy) && rawLegacy > 0 ? rawLegacy : 0;
			return Math.max(primary, legacy);
		} catch {
			return 0;
		}
	}

	function isAdFreeNow() {
		return readAdFreeUntil() > Date.now();
	}

	function isAdsEnabled() {
		return !DISABLED_BY_ENV && !isAdFreeNow();
	}

	function extractAdDestination(rawUrl) {
		try {
			const parsed = new URL(rawUrl);
			for (const key of DEST_PARAMS) {
				const val = parsed.searchParams.get(key);
				if (!val) continue;
				if (!/^https?:\/\//i.test(val)) continue;
				const target = new URL(val);
				if (target.hostname !== parsed.hostname) return target.href;
			}
		} catch {
			// ignore malformed url
		}
		return null;
	}

	let lastOpened = { url: '', at: 0 };
	function openAdDestination(rawUrl, opts = {}) {
		const trimmed = String(rawUrl || '').trim();
		if (!/^https?:\/\//i.test(trimmed)) return;
		try {
			if (new URL(trimmed).pathname === AD_FRAME_PATH) return;
		} catch {
			return;
		}
		const fromAd = opts.fromAd !== false;
		const target = fromAd ? trimmed : extractAdDestination(trimmed) || trimmed;
		const now = Date.now();
		if (lastOpened.url === target && now - lastOpened.at < 1500) return;
		lastOpened = { url: target, at: now };
		if (typeof window.__pmAdsOpenUrl === 'function') {
			window.__pmAdsOpenUrl(target, { fromAd });
			return;
		}
		window.open(target, '_blank', 'noopener,noreferrer');
	}

	function buildAdFrameUrl({ slot, maxWidth, tag }) {
		const q = new URLSearchParams();
		if (slot) q.set('slot', slot);
		if (maxWidth) q.set('mw', String(Math.round(maxWidth)));
		if (tag) q.set('t', tag);
		return `https://${CANONICAL_AD_HOST}${AD_FRAME_PATH}?${q.toString()}`;
	}

	function renderInstantAdFrameHtml({ slot, tag }) {
		const cleanSlot = /^[a-z0-9-]+$/i.test(String(slot || ''))
			? String(slot)
			: 'box';
		const cleanTag = /^[a-z0-9_-]{1,32}$/i.test(String(tag || ''))
			? String(tag)
			: '';
		return (
			'<!doctype html><html lang="en"><head><meta charset="utf-8" />' +
			'<meta name="viewport" content="width=device-width, initial-scale=1.0" />' +
			'<meta name="color-scheme" content="dark" /><base target="_blank" />' +
			`<link rel="preconnect" href="https://js.rev.iq" crossorigin />` +
			`<link rel="preconnect" href="https://securepubads.g.doubleclick.net" crossorigin />` +
			'<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}' +
			'#v-wrap{width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden}' +
			'#v-wrap>div{width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden}' +
			'#v-wrap img,#v-wrap iframe,#v-wrap video{max-width:100%;max-height:100%}</style>' +
			'<script>(function(){' +
			'var TAG=' +
			JSON.stringify(cleanTag) +
			';var SLOT=' +
			JSON.stringify(cleanSlot) +
			';var live=false;' +
			'var emit=function(st,ex){var p=Object.assign({__frAd:true,state:st,tag:TAG},ex||{});' +
			'try{if(typeof window.__frAdBridge==="function"){window.__frAdBridge(p);return;}}catch(e){}' +
			'try{var t=window.top&&window.top!==window?window.top:window.parent;if(t&&t!==window)t.postMessage(p,"*");}catch(e){}};' +
			'var markPlaying=function(k){if(live)return;live=true;emit("playing",{kind:k||"display"});};' +
			'var checkPainted=function(){try{' +
			'var imgs=document.querySelectorAll("img");for(var i=0;i<imgs.length;i++){var im=imgs[i];if(im.complete&&im.naturalWidth>=48&&im.naturalHeight>=32){markPlaying("image");return;}if(!im.__frB){im.__frB=1;im.addEventListener("load",function(){if(this.naturalWidth>=48)markPlaying("image");},{once:true});}}' +
			'var frs=document.querySelectorAll("iframe,video,canvas");for(var j=0;j<frs.length;j++){var r=frs[j].getBoundingClientRect?frs[j].getBoundingClientRect():null;if(r&&r.width>=80&&r.height>=40){markPlaying("frame");return;}}' +
			'}catch(e){}};' +
			'window.__frRevErr=function(){emit("empty",{reason:"rev-error"});};' +
			'document.addEventListener("DOMContentLoaded",function(){' +
			'checkPainted();' +
			'var obs=new MutationObserver(checkPainted);' +
			'if(document.body)obs.observe(document.body,{childList:true,subtree:true,attributes:true});' +
			'},{once:true});' +
			'var g=(window.googletag=window.googletag||{});g.cmd=g.cmd||[];' +
			'g.cmd.push(function(){try{var p=g.pubads&&g.pubads();if(p&&p.addEventListener){' +
			'p.addEventListener("slotRenderEnded",function(ev){if(ev&&ev.isEmpty)emit("empty",{slot:SLOT});else{markPlaying("gpt");}});' +
			'p.addEventListener("impressionViewable",function(){markPlaying("gpt");});' +
			'}}catch(e){}});' +
			'})();</script>' +
			'</head><body><div id="v-wrap">' +
			`<div data-ad="${cleanSlot}"></div>` +
			`<script src="https://js.rev.iq/${CANONICAL_AD_HOST}" async onerror="window.__frRevErr&&window.__frRevErr()"></script>` +
			'</div></body></html>'
		);
	}

	function mapStompSlotKind(kind) {
		switch (kind) {
			case 'leaderboard':
			case 'billboard':
			case 'mobile-banner':
				return 'leaderboard';
			case 'half-page':
			case 'skyscraper':
				return 'skyscraper';
			case 'medium-rect':
			case 'large-rect':
			default:
				return 'box';
		}
	}

	function pickRevSlotName(kind, index) {
		if (kind === 'skyscraper') {
			return index % 2 === 0 ? 'left-rail-2' : 'right-rail-2';
		}
		if (kind === 'leaderboard') {
			return `leaderboard-swap-${index + 1}`;
		}
		return `mobile-unit-swap-${index + 1}`;
	}

	// ---- DirectLoader singleton + click interception -----------------------

	let boundController = null;
	let directLoaderPromise = null;
	let directLoader = null;

	const frameMessageHandlers = new Set();

	function installDirectAdFrameHooks(win) {
		if (win.__frDirectClickBound) return;
		win.__frDirectClickBound = true;
		win.addEventListener(
			'click',
			(e) => {
				if (!e || !e.isTrusted) return;
				const target = e.target;
				const el =
					target && typeof target.closest === 'function'
						? target.closest('a[href]')
						: null;
				if (!el) return;
				const raw = el.getAttribute('href') || '';
				if (!raw || raw.startsWith('#') || /^javascript:/i.test(raw)) return;
				const href = el.href || raw;
				if (!/^https?:/i.test(href)) return;
				e.preventDefault();
				e.stopImmediatePropagation();
				openAdDestination(href, { fromAd: true });
			},
			true,
		);
	}

	function dispatchBridgeMessage(msg) {
		if (!msg || typeof msg !== 'object') return;
		if (msg.state === 'open' && typeof msg.url === 'string') {
			openAdDestination(msg.url, { fromAd: true });
		}
		for (const handler of frameMessageHandlers) {
			try {
				handler(msg);
			} catch {
				// ignore listener errors
			}
		}
	}

	window.addEventListener('message', (event) => {
		const data = event.data;
		if (!data || data.__frAd !== true) return;
		dispatchBridgeMessage(data);
	});

	async function bootDirectLoader(opts) {
		if (DISABLED_BY_ENV) return null;
		if (directLoader) return directLoader;
		if (directLoaderPromise) return directLoaderPromise;

		const needWasm = !opts || opts.needWasm !== false;

		directLoaderPromise = (async () => {
			const paths = resolveStompAssets();
			const [directMod, sharedWasm] = await Promise.all([
				import(paths.directModule),
				boundController && typeof boundController.getWasmModule === 'function'
					? boundController.getWasmModule().catch(() => undefined)
					: Promise.resolve(undefined),
			]);

			// Reuse the controller's transport worker and Wisp connection first;
			// fall back to window.StompController.createDirectTransport so we
			// avoid importing a duplicate 1.94 MB controller.mjs bundle.
			let transport = null;
			if (
				boundController &&
				boundController.isReady &&
				typeof boundController.directTransport === 'function'
			) {
				try {
					transport = boundController.directTransport({
						transparentDomains: AD_TRANSPARENT_DOMAINS,
					});
				} catch {
					transport = null;
				}
			}

			if (!transport) {
				let createDirect =
					typeof window.StompController?.createDirectTransport === 'function'
						? window.StompController.createDirectTransport
						: null;
				if (!createDirect) {
					const ctrlMod = await import(paths.controllerModule).catch(
						() => null,
					);
					if (ctrlMod && typeof ctrlMod.createDirectTransport === 'function') {
						createDirect = ctrlMod.createDirectTransport;
					}
				}
				if (createDirect) {
					try {
						const c = cfg();
						transport = await createDirect({
							worker: paths.transportWorker,
							transport: {
								module: paths.holywispModule,
								options: [{ wisp: paths.wispUrl, wisp_v2: true }],
								webTransport:
									c.webTransport !== undefined ? c.webTransport : true,
								transparentDomains: AD_TRANSPARENT_DOMAINS,
							},
						});
					} catch {
						transport = null;
					}
				}
			}

			if (!transport) {
				throw new Error('Ad DirectLoader transport unavailable');
			}

			const wasmSource = sharedWasm || (needWasm ? paths.coreWasm : undefined);
			const loader = await directMod.createDirectLoader({
				transport,
				...(wasmSource ? { wasm: wasmSource } : {}),
				obfuscateDom: true,
				frameBridge: '__frAdBridge',
				onFrameMessage: (data) => {
					dispatchBridgeMessage(data);
				},
				onOpen: (url) => {
					openAdDestination(url, { fromAd: true });
				},
				onNavigate: (url) => {
					try {
						if (new URL(url).pathname === AD_FRAME_PATH) return true;
					} catch {
						return false;
					}
					openAdDestination(url, { fromAd: true });
					return false;
				},
				onFrameInit: installDirectAdFrameHooks,
			});

			directLoader = loader;
			void loader.prefetch(DIRECT_AD_PREFETCH_URLS, 'script').catch(() => {});
			return loader;
		})().catch((err) => {
			directLoaderPromise = null;
			throw err;
		});

		return directLoaderPromise;
	}

	// ---- In-page STomp onAdSlot replacement --------------------------------

	const activeSlotsByTag = new Map();
	const activeFrames = new Set();
	const pageSlotCounts = new Map();

	function isBlockedForUrl(pageUrl) {
		if (window.__pmAdblockDisabled === true) return true;
		try {
			const parsed = new URL(pageUrl);
			const host = parsed.hostname.toLowerCase();
			const selfHost = location.hostname.toLowerCase();
			if (
				parsed.pathname === AD_FRAME_PATH ||
				host === selfHost ||
				host === CANONICAL_AD_HOST ||
				host.endsWith(`.${CANONICAL_AD_HOST}`)
			) {
				return true;
			}
			const shields = boundController?.shields;
			if (shields && typeof shields.get === 'function') {
				const state = shields.get(host);
				if (state && state.enabled && state.mode === 'aggressive') return true;
			}
		} catch {
			return true;
		}
		return false;
	}

	function frameElement(frame) {
		return frame?.element || frame?.container || null;
	}

	function sameFrame(a, b) {
		if (!a || !b) return false;
		return (
			a === b || (a.shadow && a.shadow === b) || (b.shadow && b.shadow === a)
		);
	}

	function isFrameActive(frame) {
		if (document.hidden) return false;
		if (!frame) return true;
		const el = frameElement(frame);
		if (!el || !el.isConnected) return false;
		for (const active of activeFrames) {
			if (sameFrame(active, frame)) return true;
		}
		return !el.classList.contains('hidden') && !el.inert;
	}

	function cancelSlotPending(entry) {
		if (entry.timer !== null) {
			clearTimeout(entry.timer);
			entry.timer = null;
		}
		if (entry.io) {
			entry.io.disconnect();
			entry.io = null;
		}
	}

	function disposeSlot(entry, collapse = true) {
		cancelSlotPending(entry);
		entry.dead = true;
		entry.mounted = false;
		entry.revealed = false;
		if (entry.directFrame) {
			try {
				entry.directFrame.destroy();
			} catch {
				// ignore
			}
			entry.directFrame = null;
		}
		activeSlotsByTag.delete(entry.tag);
		if (collapse) {
			try {
				entry.slot.collapse();
			} catch {
				// ignore
			}
		}
	}

	function collapseAllSlots() {
		for (const entry of [...activeSlotsByTag.values()]) {
			disposeSlot(entry, true);
		}
		pageSlotCounts.clear();
	}

	function pruneStaleSlots() {
		const now = Date.now();
		for (const entry of activeSlotsByTag.values()) {
			const el = frameElement(entry.frame);
			const disconnected = Boolean(entry.frame && (!el || !el.isConnected));
			const navigatedAway = Boolean(
				entry.frame?.url && entry.frame.url !== entry.slot.url,
			);
			const expiredUnrevealed =
				!entry.revealed &&
				!entry.mounted &&
				now - entry.createdAt > SLOT_TTL_MS;
			const expiredRevealed =
				entry.revealed && now - entry.createdAt > REVEALED_TTL_MS;
			if (
				disconnected ||
				navigatedAway ||
				expiredUnrevealed ||
				expiredRevealed
			) {
				disposeSlot(entry, !disconnected);
			}
		}
		while (activeSlotsByTag.size > MAX_TRACKED_SLOTS) {
			const oldest = activeSlotsByTag.values().next().value;
			if (!oldest) break;
			disposeSlot(oldest, true);
		}
		if (pageSlotCounts.size > 32) {
			const oldestKey = pageSlotCounts.keys().next().value;
			if (oldestKey) pageSlotCounts.delete(oldestKey);
		}
	}

	function liveSlotsForPage(pageKey) {
		const out = [];
		for (const entry of activeSlotsByTag.values()) {
			if (!entry.dead && entry.pageKey === pageKey) out.push(entry);
		}
		return out;
	}

	function scheduleSlotMount(entry) {
		if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) return;
		cancelSlotPending(entry);
		if (!isFrameActive(entry.frame)) return;

		const liveOnPage = liveSlotsForPage(entry.pageKey);
		while (liveOnPage.length > MAX_PAGE_SLOTS) {
			const victimIdx = liveOnPage.findIndex((e) => e !== entry && !e.revealed);
			const idx =
				victimIdx >= 0 ? victimIdx : liveOnPage.findIndex((e) => e !== entry);
			if (idx < 0) break;
			const [victim] = liveOnPage.splice(idx, 1);
			disposeSlot(victim, true);
		}

		const delayMs =
			STAGGER_BASE_MS +
			Math.min(entry.staggerIndex, MAX_PAGE_SLOTS - 1) * STAGGER_STEP_MS;

		if (
			typeof entry.slot.ensureShadowHost === 'function' &&
			isAdsEnabled() &&
			!isBlockedForUrl(entry.slot.url)
		) {
			void bootDirectLoader().catch(() => {});
		}

		entry.timer = setTimeout(() => {
			entry.timer = null;
			if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) {
				return;
			}
			if (!isAdsEnabled() || isBlockedForUrl(entry.slot.url)) {
				disposeSlot(entry, true);
				return;
			}
			if (!isFrameActive(entry.frame)) return;

			const doMount = () => {
				if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) {
					return;
				}
				if (
					!isFrameActive(entry.frame) ||
					!isAdsEnabled() ||
					isBlockedForUrl(entry.slot.url)
				) {
					return;
				}
				const adUrl = buildAdFrameUrl({
					slot: entry.revSlot,
					maxWidth: entry.mw,
					tag: entry.tag,
				});
				const slotOpts = {
					width: entry.slot.width,
					height: entry.slot.height,
					waitForReady: true,
				};
				const useShadow = typeof entry.slot.ensureShadowHost === 'function';

				if (!useShadow) {
					if (typeof entry.slot.mount === 'function') {
						entry.mounted = true;
						entry.slot.mount(adUrl, slotOpts);
					} else {
						disposeSlot(entry, true);
					}
					return;
				}

				const hostPromise = entry.slot.ensureShadowHost(slotOpts);
				const vdomWorkerUrl = resolveStompAssets().vdomWorker;

				void Promise.all([bootDirectLoader(), hostPromise])
					.then(([loader, host]) => {
						if (
							!loader ||
							!host ||
							typeof loader.mountShadow !== 'function' ||
							entry.dead ||
							!activeSlotsByTag.has(entry.tag) ||
							!isFrameActive(entry.frame)
						) {
							disposeSlot(entry, true);
							return null;
						}
						entry.mounted = true;
						const adHtml = renderInstantAdFrameHtml({
							slot: entry.revSlot,
							tag: entry.tag,
						});
						return loader.mountShadow(host, adUrl, {
							html: adHtml,
							preload: true,
							workerUrl: vdomWorkerUrl,
							// Dedicated worker per slot; cookies (__gads, __gpi, CMP),
							// binary assets, window.open and the frame bridge are wired
							// by DirectLoader.mountShadow from the loader's options.
							isolation: 'ad',
						});
					})
					.then((df) => {
						if (!df) return;
						if (entry.dead || !activeSlotsByTag.has(entry.tag)) {
							df.destroy();
							return;
						}
						entry.directFrame = df;
					})
					.catch(() => disposeSlot(entry, true));
			};

			const targetEl = frameElement(entry.frame);
			if (targetEl && typeof IntersectionObserver === 'function') {
				const io = new IntersectionObserver(
					(entries) => {
						if (!entries.some((e) => e.isIntersecting)) return;
						io.disconnect();
						entry.io = null;
						doMount();
					},
					{ threshold: 0.01 },
				);
				entry.io = io;
				io.observe(targetEl);
			} else {
				doMount();
			}
		}, delayMs);
	}

	frameMessageHandlers.add((msg) => {
		if (!msg.tag) return;
		const entry = activeSlotsByTag.get(msg.tag);
		if (!entry || entry.dead) return;
		if (msg.state === 'playing') {
			entry.revealed = true;
			try {
				entry.slot.reveal();
			} catch {
				// ignore
			}
		} else if (msg.state === 'empty' || msg.state === 'error') {
			disposeSlot(entry, true);
		}
	});

	document.addEventListener('visibilitychange', () => {
		if (document.hidden) return;
		pruneStaleSlots();
		for (const entry of activeSlotsByTag.values()) {
			if (!entry.dead && !entry.mounted && isFrameActive(entry.frame)) {
				scheduleSlotMount(entry);
			}
		}
	});

	function handleAdSlot(slot, frame) {
		if (!slot) return;
		if (!isAdsEnabled() || isBlockedForUrl(slot.url)) {
			try {
				slot.collapse();
			} catch {
				// ignore
			}
			return;
		}
		pruneStaleSlots();
		const pageKey = `${slot.frameId}:${slot.url}`;
		let counts = pageSlotCounts.get(pageKey);
		if (!counts) {
			counts = { leaderboard: 0, skyscraper: 0, box: 0 };
			pageSlotCounts.set(pageKey, counts);
		}
		const live = liveSlotsForPage(pageKey);
		while (live.length >= MAX_PAGE_SLOTS) {
			const victimIdx = live.findIndex((e) => !e.revealed);
			const [victim] = live.splice(victimIdx >= 0 ? victimIdx : 0, 1);
			if (victim) disposeSlot(victim, true);
		}
		const staggerIndex = live.length;
		const revKind = mapStompSlotKind(slot.kind);
		const revSlot = pickRevSlotName(revKind, counts[revKind]++);
		const tag = `st-${Math.random().toString(36).slice(2, 10)}`;
		const entry = {
			tag,
			pageKey,
			slot,
			frame: frame || null,
			directFrame: null,
			revSlot,
			mw: Math.round(slot.width),
			staggerIndex,
			createdAt: Date.now(),
			mounted: false,
			revealed: false,
			dead: false,
			timer: null,
			io: null,
		};
		activeSlotsByTag.set(tag, entry);
		if (isFrameActive(entry.frame)) {
			scheduleSlotMount(entry);
		}
	}

	function setActiveFrame(frame) {
		activeFrames.clear();
		if (frame) activeFrames.add(frame);
		pruneStaleSlots();
		for (const entry of activeSlotsByTag.values()) {
			if (entry.dead) continue;
			if (sameFrame(entry.frame, frame)) {
				if (!entry.mounted && isAdsEnabled()) scheduleSlotMount(entry);
			} else {
				cancelSlotPending(entry);
				if (entry.mounted) {
					entry.mounted = false;
					entry.revealed = false;
					if (entry.directFrame) {
						try {
							entry.directFrame.destroy();
						} catch {
							// ignore
						}
						entry.directFrame = null;
					}
					try {
						entry.slot.collapse();
					} catch {
						// ignore
					}
				}
			}
		}
	}

	function clearFrameSlots(frame) {
		if (!frame) return;
		const frameEl = frameElement(frame);
		for (const entry of [...activeSlotsByTag.values()]) {
			if (!sameFrame(entry.frame, frame)) continue;
			pageSlotCounts.delete(entry.pageKey);
			disposeSlot(entry, Boolean(frameEl?.isConnected));
		}
		if (!frameEl?.isConnected) {
			activeFrames.delete(frame);
		}
	}

	function bindController(ctrl) {
		boundController = ctrl || null;
	}

	window.__pmAds = {
		bindController,
		onControllerReady: bindController,
		handleAdSlot,
		setActiveFrame,
		clearFrameSlots,
		collapseAllSlots,
		openAdDestination,
		isEnabled: isAdsEnabled,
		isAdFreeNow,
		bootDirectLoader,
	};

	if (window.controller?.isReady) {
		bindController(window.controller);
	}
})();
