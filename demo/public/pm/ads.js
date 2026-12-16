// Fracital 1:1 SideAd, RewardedAdOverlay, fallback card, and STomp onAdSlot
// integration over zero-SW DirectLoader (@sysce/stomp/direct).
(function () {
	'use strict';

	const params = new URLSearchParams(location.search);
	const DISABLED_BY_ENV = location.protocol === 'file:' || params.has('noads');

	const AD_FREE_KEY = 'fr:adFreeUntil';
	const AD_FREE_LEGACY_KEY = 'fr:music-adfree';
	const AD_FRAME_PATH = '/_/v';
	const CANONICAL_AD_HOST = 'fracit.al';
	const SKYSCRAPER_MIN_HEIGHT = 600;
	const CLOSE_COOLDOWN_MIN_MS = 5 * 60_000;
	const CLOSE_COOLDOWN_MAX_EXTRA_MS = 5 * 60_000;
	const SLOT_FILL_TIMEOUT_MS = 26_000;
	const SLOT_TTL_MS = 120_000;
	const REVEALED_TTL_MS = 30 * 60_000;
	const MAX_TRACKED_SLOTS = 64;
	const MAX_PAGE_SLOTS = 2;
	const STAGGER_BASE_MS = 1200;
	const STAGGER_STEP_MS = 2500;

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

	const BUILTIN_HOUSE_CARDS = [
		{
			id: 'house-support',
			badge: 'Sponsored',
			title: 'Keep Browsing Fast & Free',
			body: 'Allow ads on this site or grab Premium to help cover relay bandwidth and hosting.',
			cta: 'Support Us',
			url: 'https://fracit.al/',
			accent: '#3b82f6',
		},
		{
			id: 'house-premium',
			badge: 'Sponsored',
			title: 'Go Ad-Free with Premium',
			body: 'Remove ads across browsing and music, unlock cloud perks, and keep the servers fast.',
			cta: 'Support Us',
			url: 'https://fracit.al/',
			accent: '#7c5cff',
		},
	];

	const DEST_PARAMS = [
		'adurl',
		'url',
		'dest',
		'destination',
		'redirect',
		'u',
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
			wispUrl: c.relay || c.wisp || `${base.replace(/^http/, 'ws')}/wisp/`,
		};
	}

	function readAdFreeUntil() {
		try {
			const primary = Number(localStorage.getItem(AD_FREE_KEY)) || 0;
			const legacy = Number(localStorage.getItem(AD_FREE_LEGACY_KEY)) || 0;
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

	function slotDimensions(name, maxWidth) {
		const w = maxWidth ? Math.min(maxWidth, 300) : 300;
		if (name === 'left-rail-2' || name === 'right-rail-2') {
			return { width: w, height: 600 };
		}
		return { width: w, height: 250 };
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

	// ---- DirectLoader singleton + frame bridge -------------------------------

	let boundController = null;
	let directLoaderPromise = null;
	let directLoader = null;
	let adFreeTimer = 0;

	const frameMessageHandlers = new Set();

	function installDirectAdFrameHooks(win, ctx) {
		if (!win.__frDirectClickBound) {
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
					openAdDestination(href);
				},
				true,
			);
		}

		if (!ctx || !ctx.isTop || !/[?&]t=rewarded(?:&|$)/.test(ctx.url)) return;

		let anchorTries = 0;
		const ensureAnchor = () => {
			try {
				const doc = win.document;
				if (!doc || !doc.body) {
					if (++anchorTries < 60) win.setTimeout(ensureAnchor, 50);
					return;
				}
				if (doc.querySelector("[data-av-rewarded='true']")) return;
				const btn = doc.createElement('button');
				btn.setAttribute('data-av-rewarded', 'true');
				btn.setAttribute('aria-hidden', 'true');
				btn.tabIndex = -1;
				btn.style.cssText =
					'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
				doc.body.appendChild(btn);
			} catch {
				// ignore detached document
			}
		};
		ensureAnchor();
		win.document?.addEventListener('DOMContentLoaded', ensureAnchor, {
			once: true,
		});
		win.addEventListener('load', ensureAnchor, { once: true });

		const g = (win.googletag = win.googletag || {});
		g.cmd = g.cmd || [];
		g.cmd.push(() => {
			ensureAnchor();
			const gt = win.googletag;
			const p = gt && typeof gt.pubads === 'function' ? gt.pubads() : null;
			if (!p || !gt) return;
			const origOn = p.addEventListener;
			const origDestroy = gt.destroySlots;
			let heldSlot = null;
			let heldEntry = null;
			let activeSlot = null;
			let visTimer = 0;
			let shownAt = 0;
			let earned = 0;

			const notifyHost = (detail) => {
				if (typeof win.__frAdBridge === 'function') {
					win.__frAdBridge({ tag: 'rewarded', ...detail });
				}
			};
			const stopVisPoll = () => {
				if (visTimer) {
					win.clearInterval(visTimer);
					visTimer = 0;
				}
			};
			const startVisPoll = (entry) => {
				stopVisPoll();
				visTimer = win.setInterval(() => {
					if (!activeSlot) {
						stopVisPoll();
						return;
					}
					notifyHost({
						state: 'rewarded-visible',
						visible: entry.adOnScreen(),
					});
				}, 450);
			};

			win.addEventListener('message', (ev) => {
				const cmd = ev?.data?.__frAdCmd;
				if (!cmd || !heldEntry) return;
				if (cmd === 'show-rewarded') {
					try {
						const opened = heldEntry.show();
						if (opened === false) {
							notifyHost({ state: 'rewarded-closed', seconds: 0 });
						} else {
							startVisPoll(heldEntry);
						}
					} catch {
						notifyHost({ state: 'rewarded-closed', seconds: 0 });
					}
				} else if (cmd === 'refresh-rewarded') {
					heldEntry.refresh();
				}
			});

			const hold = (e) => {
				if (!e || e.__frHeld || typeof e.makeRewardedVisible !== 'function') {
					return;
				}
				e.__frHeld = true;
				const rawShow = e.makeRewardedVisible;
				e.makeRewardedVisible = () => true;
				heldSlot = e.slot;
				heldEntry = {
					show: () => {
						activeSlot = e.slot;
						shownAt = Date.now();
						earned = 0;
						return rawShow.call(e) !== false;
					},
					adOnScreen: () => {
						try {
							const doc = win.document;
							if (!doc) return false;
							const frames = doc.querySelectorAll('iframe');
							for (let i = 0; i < frames.length; i++) {
								const r = frames[i].getBoundingClientRect();
								if (r.width >= 200 && r.height >= 200) return true;
							}
						} catch {
							// ignore
						}
						return false;
					},
					refresh: () => {
						try {
							if (typeof p.refresh === 'function') p.refresh([e.slot]);
						} catch {
							// ignore
						}
					},
				};
				notifyHost({ state: 'rewarded-ready' });
			};

			if (typeof origDestroy === 'function') {
				gt.destroySlots = (slots) => {
					if (heldSlot && (!slots || slots.includes(heldSlot))) {
						heldSlot = null;
						heldEntry = null;
						activeSlot = null;
						stopVisPoll();
						notifyHost({ state: 'rewarded-cleared' });
					}
					return origDestroy.call(gt, slots);
				};
			}

			if (typeof origOn === 'function') {
				p.addEventListener = (type, fn) => {
					if (type === 'rewardedSlotReady' && typeof fn === 'function') {
						return origOn.call(p, type, (ev) => {
							hold(ev);
							return fn(ev);
						});
					}
					return origOn.call(p, type, fn);
				};
				origOn.call(p, 'rewardedSlotReady', hold);
				origOn.call(p, 'rewardedSlotGranted', (ev) => {
					if (activeSlot && ev && ev.slot === activeSlot) {
						earned = Math.max(1, Math.round((Date.now() - shownAt) / 1000));
						notifyHost({ state: 'rewarded-granted', seconds: earned });
					}
				});
				origOn.call(p, 'rewardedSlotClosed', (ev) => {
					if (activeSlot && ev && ev.slot === activeSlot) {
						stopVisPoll();
						activeSlot = null;
						notifyHost({ state: 'rewarded-closed', seconds: earned });
					}
				});
			}
		});
	}

	function dispatchBridgeMessage(msg) {
		if (!msg || typeof msg !== 'object') return;
		if (msg.state === 'open' && typeof msg.url === 'string') {
			openAdDestination(msg.url);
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

	async function bootDirectLoader() {
		if (DISABLED_BY_ENV) return null;
		if (directLoader) return directLoader;
		if (directLoaderPromise) return directLoaderPromise;

		directLoaderPromise = (async () => {
			const paths = resolveStompAssets();
			const [directMod, ctrlMod, sharedWasm] = await Promise.all([
				import(paths.directModule),
				import(paths.controllerModule),
				boundController && typeof boundController.getWasmModule === 'function'
					? boundController.getWasmModule().catch(() => undefined)
					: Promise.resolve(undefined),
			]);

			let transport = null;
			if (typeof ctrlMod.createDirectTransport === 'function') {
				try {
					const c = cfg();
					transport = await ctrlMod.createDirectTransport({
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

			if (
				!transport &&
				boundController &&
				boundController.isReady &&
				typeof boundController.directTransport === 'function'
			) {
				transport = boundController.directTransport({
					transparentDomains: AD_TRANSPARENT_DOMAINS,
				});
			}

			if (!transport) {
				throw new Error('Ad DirectLoader transport unavailable');
			}

			const loader = await directMod.createDirectLoader({
				transport,
				wasm: sharedWasm || paths.coreWasm,
				obfuscateDom: true,
				frameBridge: '__frAdBridge',
				onFrameMessage: (data) => {
					dispatchBridgeMessage(data);
				},
				onOpen: (url) => {
					openAdDestination(url);
				},
				onNavigate: (url) => {
					try {
						if (new URL(url).pathname === AD_FRAME_PATH) return true;
					} catch {
						return false;
					}
					openAdDestination(url);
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

	// ---- Rewarded Ad Overlay (Fracital 1:1) --------------------------------

	let rewardedOverlay = null;
	let rewardedIframe = null;
	let rewardedDirectFrame = null;
	let rewardedReady = false;
	let rewardedShowing = false;
	let rewardedVisible = false;
	let rewardedBootTimer = 0;
	let rewardedWatchTimer = 0;
	let rewardedEarned = 0;
	let rewardedShownAt = 0;
	let rewardedSeenOnScreen = false;
	let rewardedGoneCount = 0;
	let giftButton = null;

	function syncGiftButton() {
		if (!giftButton) return;
		giftButton.hidden = !rewardedReady || rewardedShowing || !isAdsEnabled();
	}

	function destroyRewardedFrame() {
		if (rewardedBootTimer) {
			clearTimeout(rewardedBootTimer);
			rewardedBootTimer = 0;
		}
		if (rewardedWatchTimer) {
			clearInterval(rewardedWatchTimer);
			rewardedWatchTimer = 0;
		}
		if (rewardedDirectFrame) {
			try {
				rewardedDirectFrame.destroy();
			} catch {
				// ignore
			}
			rewardedDirectFrame = null;
		}
		rewardedReady = false;
		rewardedShowing = false;
		rewardedVisible = false;
		if (rewardedOverlay) {
			rewardedOverlay.classList.remove('active');
			rewardedOverlay.setAttribute('aria-hidden', 'true');
		}
		syncGiftButton();
	}

	function finishRewardedAd(seconds) {
		if (rewardedWatchTimer) {
			clearInterval(rewardedWatchTimer);
			rewardedWatchTimer = 0;
		}
		rewardedShowing = false;
		rewardedVisible = false;
		if (rewardedOverlay) {
			rewardedOverlay.classList.remove('active');
			rewardedOverlay.setAttribute('aria-hidden', 'true');
		}
		if (seconds > 0) {
			grantAdFreeHour();
			return;
		}
		if (rewardedDirectFrame) {
			try {
				rewardedDirectFrame.postMessage({ __frAdCmd: 'refresh-rewarded' });
			} catch {
				// ignore
			}
		}
		syncGiftButton();
	}

	function ensureRewardedHost() {
		if (rewardedOverlay) return rewardedOverlay;
		const overlay = document.createElement('div');
		overlay.className = 'pmRewardedOverlay';
		overlay.setAttribute('aria-hidden', 'true');

		const iframe = document.createElement('iframe');
		iframe.className = 'pmRewardedFrame';
		iframe.tabIndex = -1;
		iframe.title = 'Rewarded ad';

		overlay.append(iframe);
		document.body.append(overlay);
		rewardedOverlay = overlay;
		rewardedIframe = iframe;
		return overlay;
	}

	function scheduleRewardedFrame(delayMs = 1500) {
		if (!isAdsEnabled() || rewardedDirectFrame || rewardedBootTimer) return;
		ensureRewardedHost();
		rewardedBootTimer = setTimeout(() => {
			rewardedBootTimer = 0;
			if (!isAdsEnabled() || rewardedDirectFrame || !rewardedIframe) return;
			const target = buildAdFrameUrl({ slot: 'rewarded', tag: 'rewarded' });
			void bootDirectLoader()
				.then((loader) => {
					if (!loader || !isAdsEnabled() || !rewardedIframe) return;
					return loader.mount(rewardedIframe, target, { preload: true });
				})
				.then((frame) => {
					if (!frame) return;
					if (!isAdsEnabled()) {
						frame.destroy();
						return;
					}
					rewardedDirectFrame = frame;
				})
				.catch(() => {});
		}, delayMs);
	}

	function watchForAdFree() {
		if (!rewardedReady || rewardedShowing || !rewardedDirectFrame) return;
		rewardedReady = false;
		rewardedShowing = true;
		rewardedVisible = false;
		rewardedEarned = 0;
		rewardedShownAt = Date.now();
		rewardedSeenOnScreen = false;
		rewardedGoneCount = 0;
		syncGiftButton();

		if (rewardedOverlay) {
			rewardedOverlay.classList.add('active');
			rewardedOverlay.setAttribute('aria-hidden', 'false');
		}
		if (rewardedIframe) rewardedIframe.tabIndex = 0;

		try {
			rewardedDirectFrame.postMessage({ __frAdCmd: 'show-rewarded' });
		} catch {
			finishRewardedAd(0);
			return;
		}

		rewardedWatchTimer = setInterval(() => {
			if (rewardedVisible) {
				rewardedSeenOnScreen = true;
				rewardedGoneCount = 0;
			} else if (
				rewardedSeenOnScreen
					? ++rewardedGoneCount >= 4
					: Date.now() - rewardedShownAt > 10_000
			) {
				finishRewardedAd(rewardedEarned);
			}
		}, 500);
	}

	frameMessageHandlers.add((msg) => {
		if (msg.tag !== 'rewarded') return;
		if (msg.state === 'rewarded-ready') {
			rewardedReady = true;
			syncGiftButton();
		} else if (msg.state === 'rewarded-cleared') {
			rewardedReady = false;
			syncGiftButton();
		} else if (msg.state === 'rewarded-visible') {
			rewardedVisible = Boolean(msg.visible);
		} else if (msg.state === 'rewarded-granted') {
			rewardedEarned =
				typeof msg.seconds === 'number' && msg.seconds > 0
					? msg.seconds
					: Math.max(1, Math.round((Date.now() - rewardedShownAt) / 1000));
		} else if (msg.state === 'rewarded-closed') {
			const earned =
				rewardedEarned > 0
					? rewardedEarned
					: typeof msg.seconds === 'number' && msg.seconds > 0
						? msg.seconds
						: 0;
			finishRewardedAd(earned);
		}
	});

	// ---- SideAd widget (#pmSideAd, Fracital 1:1) ----------------------------

	let sidePanel = null;
	let sideStage = null;
	let sideMount = null;
	let sideSlotName =
		typeof window !== 'undefined' && window.innerHeight < 700
			? 'left-rail-1'
			: 'left-rail-2';
	let sideSlotTag = '';
	let sideClosed = false;
	let sideCloseTimer = 0;
	let sideFillTimer = 0;
	let sideResizeTimer = 0;
	let sideFallbackIdx = 0;
	let sideFilled = false;
	let sideDead = false;
	let sideMountSeq = 0;
	let sideResizeObserver = null;

	function svgXMark() {
		return '<svg class="pmSideAdIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12"/></svg>';
	}

	function svgHeart() {
		return '<svg class="pmSideAdIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M21 8.25c0-2.485-2.099-4.5-4.688-4.5-1.935 0-3.597 1.126-4.312 2.733-.715-1.607-2.377-2.733-4.313-2.733C5.1 3.75 3 5.765 3 8.25c0 7.22 9 12 9 12s9-4.78 9-12Z"/></svg>';
	}

	function svgGift() {
		return '<svg class="pmSideAdIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M21 11.25v8.25a1.5 1.5 0 0 1-1.5 1.5H5.25a1.5 1.5 0 0 1-1.5-1.5v-8.25M12 4.875A2.625 2.625 0 1 0 9.375 7.5H12m0-2.625V7.5m0-2.625A2.625 2.625 0 1 1 14.625 7.5H12m0 0V21m-8.625-9.75h18c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125h-18c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125Z"/></svg>';
	}

	function clearSideMount() {
		sideMountSeq += 1;
		if (sideFillTimer) {
			clearTimeout(sideFillTimer);
			sideFillTimer = 0;
		}
		if (sideMount) {
			try {
				sideMount.destroy();
			} catch {
				// ignore
			}
			sideMount = null;
		}
		if (sideStage) sideStage.replaceChildren();
	}

	function renderFallbackCard() {
		clearSideMount();
		if (!sideStage) return;
		const card =
			BUILTIN_HOUSE_CARDS[sideFallbackIdx++ % BUILTIN_HOUSE_CARDS.length];
		const box = document.createElement('div');
		box.className = 'pmFallbackCard';

		const badge = document.createElement('div');
		badge.className = 'pmFallbackBadge';
		badge.textContent = card.badge || 'Sponsored';

		const title = document.createElement('div');
		title.className = 'pmFallbackTitle';
		title.textContent = card.title;

		const body = document.createElement('div');
		body.className = 'pmFallbackBody';
		body.textContent = card.body;

		const cta = document.createElement('button');
		cta.type = 'button';
		cta.className = 'pmFallbackCta';
		cta.style.background = card.accent || '#3b82f6';
		cta.textContent = card.cta || 'Support Us';
		cta.addEventListener('click', () =>
			openAdDestination(card.url, { fromAd: false }),
		);

		box.append(badge, title, body, cta);
		sideStage.replaceChildren(box);
	}

	function handleSideSlotFailure() {
		if (sideSlotName === 'left-rail-2') {
			sideSlotName = 'left-rail-1';
			mountSideCreative();
			return;
		}
		sideDead = true;
		renderFallbackCard();
	}

	function mountSideCreative() {
		if (!sideStage || !isAdsEnabled() || sideClosed || sideDead) return;
		clearSideMount();
		sideFilled = false;
		const seq = ++sideMountSeq;
		const dims = slotDimensions(sideSlotName, 300);
		sideSlotTag = `pm-side-${sideSlotName}-${seq}`;
		const url = buildAdFrameUrl({
			slot: sideSlotName,
			maxWidth: dims.width,
			tag: sideSlotTag,
		});

		const host = document.createElement('div');
		host.className = 'pmSideAdSlot';
		host.style.width = `${dims.width}px`;
		host.style.height = `${dims.height}px`;
		sideStage.append(host);

		sideFillTimer = setTimeout(() => {
			sideFillTimer = 0;
			if (seq !== sideMountSeq || sideFilled || sideClosed) return;
			handleSideSlotFailure();
		}, SLOT_FILL_TIMEOUT_MS);

		const vdomWorkerUrl = resolveStompAssets().vdomWorker;

		void bootDirectLoader()
			.then(async (loader) => {
				if (!loader || seq !== sideMountSeq || sideClosed || !isAdsEnabled()) {
					return null;
				}
				if (typeof loader.mountShadow === 'function') {
					try {
						return await loader.mountShadow(host, url, {
							preload: true,
							workerUrl: vdomWorkerUrl,
						});
					} catch {
						// Fall back to direct iframe mount when ShadowRoot mount fails.
					}
				}
				if (seq !== sideMountSeq || sideClosed || !isAdsEnabled()) {
					return null;
				}
				host.replaceChildren();
				const iframe = document.createElement('iframe');
				iframe.className = 'pmSideAdFrame';
				iframe.style.width = `${dims.width}px`;
				iframe.style.height = `${dims.height}px`;
				iframe.title = 'Sponsored';
				host.append(iframe);
				return await loader.mount(iframe, url, { preload: true });
			})
			.then((mounted) => {
				if (!mounted) return;
				if (seq !== sideMountSeq || sideClosed || !isAdsEnabled()) {
					mounted.destroy();
					return;
				}
				sideMount = mounted;
			})
			.catch(() => {
				if (seq !== sideMountSeq || sideClosed) return;
				sideDead = true;
				renderFallbackCard();
			});
	}

	frameMessageHandlers.add((msg) => {
		if (!sideSlotTag || msg.tag !== sideSlotTag) return;
		if (msg.state === 'playing') {
			sideFilled = true;
			if (sideFillTimer) {
				clearTimeout(sideFillTimer);
				sideFillTimer = 0;
			}
		} else if (msg.state === 'empty' || msg.state === 'error') {
			sideFilled = false;
			if (sideFillTimer) {
				clearTimeout(sideFillTimer);
				sideFillTimer = 0;
			}
			handleSideSlotFailure();
		}
	});

	function updateSideAdLayout() {
		if (!sidePanel) return;
		const visible = isAdsEnabled() && !sideClosed;
		sidePanel.classList.toggle('hidden', !visible);
		sidePanel.setAttribute('aria-hidden', String(!visible));
		document.body.classList.toggle('pm-ads-open', visible);
	}

	function closeSideAd() {
		sideClosed = true;
		clearSideMount();
		updateSideAdLayout();
		if (sideCloseTimer) clearTimeout(sideCloseTimer);
		const cooldown =
			CLOSE_COOLDOWN_MIN_MS + Math.random() * CLOSE_COOLDOWN_MAX_EXTRA_MS;
		sideCloseTimer = setTimeout(() => {
			sideCloseTimer = 0;
			sideClosed = false;
			sideDead = false;
			syncAdVisibility();
		}, cooldown);
	}

	function measureSideSlot(immediate) {
		if (!sidePanel) return;
		const usable = sidePanel.clientHeight - 76;
		const next =
			usable >= SKYSCRAPER_MIN_HEIGHT ? 'left-rail-2' : 'left-rail-1';
		if (next === sideSlotName) return;
		const apply = () => {
			if (sideSlotName === next) return;
			sideSlotName = next;
			sideDead = false;
			if (isAdsEnabled() && !sideClosed) mountSideCreative();
		};
		if (immediate) {
			apply();
			return;
		}
		clearTimeout(sideResizeTimer);
		sideResizeTimer = setTimeout(apply, 150);
	}

	function ensureSideAdElement() {
		if (sidePanel) return sidePanel;
		let panel = document.getElementById('pmSideAd');
		if (!panel) {
			panel = document.createElement('aside');
			panel.id = 'pmSideAd';
			panel.className = 'pmSideAd hidden';
			panel.setAttribute('aria-label', 'Sponsored');
			document.body.append(panel);
		}
		panel.replaceChildren();

		const head = document.createElement('div');
		head.className = 'pmSideAdHead';

		const closeBtn = document.createElement('button');
		closeBtn.type = 'button';
		closeBtn.className = 'pmSideAdBtn';
		closeBtn.title = 'Close ads';
		closeBtn.innerHTML = `${svgXMark()}<span>Close</span>`;
		closeBtn.addEventListener('click', closeSideAd);

		const supportBtn = document.createElement('button');
		supportBtn.type = 'button';
		supportBtn.className = 'pmSideAdBtn';
		supportBtn.title = 'Support Us';
		supportBtn.innerHTML = `${svgHeart()}<span>Support Us</span>`;
		supportBtn.addEventListener('click', () =>
			openAdDestination('https://fracit.al/', { fromAd: false }),
		);

		giftButton = document.createElement('button');
		giftButton.type = 'button';
		giftButton.className = 'pmSideAdBtn pmSideAdGift';
		giftButton.hidden = true;
		giftButton.title = 'Watch a short ad for 1 hour without ads';
		giftButton.innerHTML = `${svgGift()}<span>1 hour without ads</span>`;
		giftButton.addEventListener('click', watchForAdFree);

		head.append(closeBtn, supportBtn, giftButton);

		const stage = document.createElement('div');
		stage.className = 'pmSideAdStage';
		panel.append(head, stage);

		sidePanel = panel;
		sideStage = stage;

		if (typeof ResizeObserver === 'function') {
			sideResizeObserver = new ResizeObserver(() => measureSideSlot(false));
			sideResizeObserver.observe(panel);
		}
		return panel;
	}

	function scheduleAdFreeExpiry(until) {
		if (adFreeTimer) {
			clearTimeout(adFreeTimer);
			adFreeTimer = 0;
		}
		const left = until - Date.now();
		if (left <= 0) return;
		adFreeTimer = setTimeout(
			() => {
				adFreeTimer = 0;
				syncAdVisibility();
			},
			Math.min(left + 50, 2_147_483_647),
		);
	}

	function grantAdFreeHour() {
		const until = Date.now() + 3600_000;
		try {
			localStorage.setItem(AD_FREE_KEY, String(until));
		} catch {
			// storage blocked: lasts for this session via timer
		}
		scheduleAdFreeExpiry(until);
		collapseAllSlots();
		destroyRewardedFrame();
		clearSideMount();
		updateSideAdLayout();
	}

	function syncAdVisibility() {
		if (DISABLED_BY_ENV) {
			updateSideAdLayout();
			return;
		}
		const until = readAdFreeUntil();
		if (until > Date.now()) {
			scheduleAdFreeExpiry(until);
			clearSideMount();
			destroyRewardedFrame();
			collapseAllSlots();
			updateSideAdLayout();
			return;
		}
		ensureSideAdElement();
		updateSideAdLayout();
		if (!sideClosed) {
			measureSideSlot(true);
			if (!sideMount && !sideDead) {
				mountSideCreative();
			}
		}
		scheduleRewardedFrame();
		for (const entry of activeSlotsByTag.values()) {
			if (!entry.dead && !entry.mounted && isFrameActive(entry.frame)) {
				scheduleSlotMount(entry);
			}
		}
	}

	// ---- In-page STomp onAdSlot replacement (Fracital 1:1) -----------------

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

	function isFrameActive(frame) {
		if (document.hidden) return false;
		if (!frame) return true;
		const el = frame.element;
		if (!el || !el.isConnected) return false;
		if (activeFrames.has(frame)) return true;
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
			const el = entry.frame?.element;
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
				const useFrame = typeof entry.slot.ensureFrame === 'function';

				if (!useShadow && !useFrame) {
					entry.mounted = true;
					entry.slot.mount(adUrl, slotOpts);
					return;
				}

				const hostPromise = useShadow
					? entry.slot.ensureShadowHost(slotOpts)
					: entry.slot.ensureFrame(slotOpts);
				const vdomWorkerUrl = resolveStompAssets().vdomWorker;

				void Promise.all([bootDirectLoader(), hostPromise])
					.then(([loader, host]) => {
						if (
							!loader ||
							!host ||
							entry.dead ||
							!activeSlotsByTag.has(entry.tag) ||
							!isFrameActive(entry.frame)
						) {
							disposeSlot(entry, true);
							return null;
						}
						entry.mounted = true;
						if (useShadow && typeof loader.mountShadow === 'function') {
							return loader.mountShadow(host, adUrl, {
								preload: true,
								workerUrl: vdomWorkerUrl,
							});
						}
						return loader.mount(host, adUrl, { preload: true });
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

			const targetEl = entry.frame?.element;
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
			if (entry.frame === frame) {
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
		for (const entry of [...activeSlotsByTag.values()]) {
			if (entry.frame !== frame) continue;
			pageSlotCounts.delete(entry.pageKey);
			disposeSlot(entry, Boolean(frame.element?.isConnected));
		}
		if (!frame.element?.isConnected) {
			activeFrames.delete(frame);
		}
	}

	function onControllerReady(ctrl) {
		boundController = ctrl || null;
		if (!isAdsEnabled()) return;
		if (!directLoader && !directLoaderPromise) {
			void bootDirectLoader()
				.then(() => {
					if (sidePanel && !sideClosed && !sideMount && !sideDead) {
						mountSideCreative();
					}
					scheduleRewardedFrame();
				})
				.catch(() => {});
		}
	}

	window.__pmAds = {
		onControllerReady,
		handleAdSlot,
		setActiveFrame,
		clearFrameSlots,
		collapseAllSlots,
		grantAdFreeHour,
		isEnabled: isAdsEnabled,
		isAdFreeNow,
		closeSideAd,
		bootDirectLoader,
	};

	function start() {
		if (DISABLED_BY_ENV) return;
		if (window.controller?.isReady) {
			onControllerReady(window.controller);
		}
		syncAdVisibility();
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', start, { once: true });
	} else {
		start();
	}
})();
