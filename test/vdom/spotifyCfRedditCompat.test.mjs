import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';

const vdomMod = await import(pathToFileURL(resolve('dist/vdom.mjs')).href);
const {
	createShadowFrame,
	WorkerPool,
	EdgeBundleClient,
	PB_ENTRY_TYPE,
	PB_ENCODING_RAW,
	PB_KEY_LEN,
	deriveResponseKey,
	fnv1a64UrlHash,
	scopeCSS,
	setScopedCssWasmEnabled,
} = vdomMod;

const workerBundlePath = resolve('dist/vdomWorker.js');

const workerBootstrap = `
	const { readFileSync } = require('node:fs');
	const { parentPort, workerData } = require('node:worker_threads');
	const listeners = new Set();
	globalThis.DedicatedWorkerGlobalScope = function DedicatedWorkerGlobalScope() {};
	Object.defineProperty(globalThis.DedicatedWorkerGlobalScope, Symbol.hasInstance, {
		value: (inst) => inst === globalThis,
	});
	globalThis.self = globalThis;
	globalThis.location = new URL('https://stomp.fracit.al/stomp/vdomWorker.js');
	globalThis.postMessage = (msg, transfer) => {
		const xfer = Array.isArray(transfer)
			? transfer.filter((t) => t instanceof ArrayBuffer)
			: [];
		parentPort.postMessage(msg, xfer);
	};
	globalThis.addEventListener = (type, fn) => {
		if (type === 'message') listeners.add(fn);
	};
	globalThis.removeEventListener = (type, fn) => {
		listeners.delete(fn);
	};
	parentPort.on('message', (data) => {
		const ev = { data, ports: [] };
		for (const fn of listeners) fn(ev);
		if (typeof globalThis.onmessage === 'function') globalThis.onmessage(ev);
	});
	const code = readFileSync(workerData.bundlePath, 'utf8');
	(0, eval)(code);
`;

class NodeWorkerAdapter {
	constructor() {
		this._listeners = new Map();
		this._worker = new NodeWorker(workerBootstrap, {
			eval: true,
			workerData: { bundlePath: workerBundlePath },
		});
		this._worker.on('message', (data) => {
			const ev = { data };
			if (typeof this.onmessage === 'function') this.onmessage(ev);
			const set = this._listeners.get('message');
			if (set) for (const fn of set) fn(ev);
		});
	}
	postMessage(msg, transfer) {
		const xfer = Array.isArray(transfer)
			? transfer.filter((t) => t instanceof ArrayBuffer)
			: [];
		this._worker.postMessage(msg, xfer);
	}
	addEventListener(type, fn) {
		if (!this._listeners.has(type)) this._listeners.set(type, new Set());
		this._listeners.get(type).add(fn);
	}
	removeEventListener(type, fn) {
		this._listeners.get(type)?.delete(fn);
	}
	terminate() {
		return this._worker.terminate();
	}
}

function createMockHostDoc() {
	const makeEl = (tag) => {
		const el = {
			tagName: tag.toUpperCase(),
			nodeType: 1,
			parentNode: null,
			childNodes: [],
			children: [],
			style: {
				setProperty(k, v) {
					this[k] = v;
				},
				removeProperty(k) {
					delete this[k];
				},
				cssText: '',
			},
			attributes: new Map(),
			dataset: {},
			shadowRoot: null,
			setAttribute(k, v) {
				this.attributes.set(k, String(v));
			},
			getAttribute(k) {
				return this.attributes.get(k) ?? null;
			},
			removeAttribute(k) {
				this.attributes.delete(k);
			},
			hasAttribute(k) {
				return this.attributes.has(k);
			},
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			appendChild(c) {
				if (c.parentNode) c.parentNode.removeChild(c);
				c.parentNode = this;
				this.childNodes.push(c);
				if (c.nodeType === 1) this.children.push(c);
				return c;
			},
			insertBefore(c, ref) {
				if (c.parentNode) c.parentNode.removeChild(c);
				c.parentNode = this;
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx >= 0) this.childNodes.splice(idx, 0, c);
				else this.childNodes.push(c);
				this.children = this.childNodes.filter((x) => x.nodeType === 1);
				return c;
			},
			removeChild(c) {
				const idx = this.childNodes.indexOf(c);
				if (idx >= 0) this.childNodes.splice(idx, 1);
				this.children = this.childNodes.filter((x) => x.nodeType === 1);
				c.parentNode = null;
				return c;
			},
			replaceChildren(...nodes) {
				for (const c of this.childNodes) c.parentNode = null;
				this.childNodes = [];
				this.children = [];
				for (const n of nodes) this.appendChild(n);
			},
			addEventListener() {},
			removeEventListener() {},
			getBoundingClientRect() {
				return {
					left: 0,
					top: 0,
					width: 1280,
					height: 800,
					right: 1280,
					bottom: 800,
				};
			},
			attachShadow(init) {
				const sr = makeEl('#shadow-root');
				sr.nodeType = 11;
				sr.mode = init?.mode ?? 'open';
				sr.host = this;
				sr.adoptedStyleSheets = [];
				this.shadowRoot = sr;
				return sr;
			},
			get textContent() {
				return this.childNodes
					.map((c) => (c.nodeType === 3 ? c.data : c.textContent))
					.join('');
			},
			set textContent(v) {
				this.replaceChildren({
					nodeType: 3,
					data: String(v ?? ''),
					parentNode: null,
				});
			},
		};
		return el;
	};
	return {
		createElement: (t) => makeEl(t),
		createElementNS: (_ns, t) => makeEl(t),
		createTextNode: (d) => ({
			nodeType: 3,
			data: String(d),
			parentNode: null,
			get textContent() {
				return this.data;
			},
			set textContent(v) {
				this.data = String(v ?? '');
			},
		}),
		createComment: (d) => ({ nodeType: 8, data: String(d), parentNode: null }),
		head: makeEl('head'),
		body: makeEl('body'),
		documentElement: makeEl('html'),
		addEventListener() {},
		removeEventListener() {},
	};
}

function findHostElementByTag(root, tagUpper) {
	if (!root) return null;
	if (root.nodeType === 1 && root.tagName === tagUpper) return root;
	if (root.shadowRoot) {
		const hit = findHostElementByTag(root.shadowRoot, tagUpper);
		if (hit) return hit;
	}
	for (const child of root.childNodes ?? []) {
		const hit = findHostElementByTag(child, tagUpper);
		if (hit) return hit;
	}
	return null;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 40) {
	const deadline = Date.now() + timeoutMs;
	let lastVal;
	while (Date.now() < deadline) {
		lastVal = await predicate();
		if (lastVal) return lastVal;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return lastVal;
}

function encodeTestPageBundleResponse(requestBytes, entries) {
	const reqKey = requestBytes.slice(0, PB_KEY_LEN);
	const respKey = deriveResponseKey(reqKey);
	const enc = new TextEncoder();
	const maskBytes = (buf) => {
		for (let i = 0; i < buf.length; i++) {
			buf[i] ^= respKey[i % respKey.length];
		}
	};
	const makeFrame = (entry) => {
		const urlBytes = enc.encode(entry.finalUrl ?? '');
		const ctBytes = enc.encode(entry.contentType ?? '');
		const hdrs = (entry.headers ?? []).map(([k, v]) => [
			enc.encode(k),
			enc.encode(v),
		]);
		let hdrLen = 0;
		for (const [k, v] of hdrs) hdrLen += 4 + k.length + v.length;
		const payload =
			entry.payload instanceof Uint8Array
				? entry.payload
				: enc.encode(String(entry.payload ?? ''));
		const raw = new Uint8Array(
			1 +
				1 +
				2 +
				8 +
				2 +
				urlBytes.length +
				2 +
				ctBytes.length +
				2 +
				hdrLen +
				4 +
				payload.length,
		);
		const v = new DataView(raw.buffer);
		let o = 0;
		v.setUint8(o++, entry.entryType);
		v.setUint8(o++, PB_ENCODING_RAW);
		v.setUint16(o, entry.status ?? 200, true);
		o += 2;
		v.setBigUint64(
			o,
			entry.finalUrl ? fnv1a64UrlHash(entry.finalUrl) : 0n,
			true,
		);
		o += 8;
		v.setUint16(o, urlBytes.length, true);
		o += 2;
		raw.set(urlBytes, o);
		o += urlBytes.length;
		v.setUint16(o, ctBytes.length, true);
		o += 2;
		raw.set(ctBytes, o);
		o += ctBytes.length;
		v.setUint16(o, hdrs.length, true);
		o += 2;
		for (const [k, val] of hdrs) {
			v.setUint16(o, k.length, true);
			o += 2;
			raw.set(k, o);
			o += k.length;
			v.setUint16(o, val.length, true);
			o += 2;
			raw.set(val, o);
			o += val.length;
		}
		v.setUint32(o, payload.length, true);
		o += 4;
		raw.set(payload, o);
		maskBytes(raw);
		const framed = new Uint8Array(4 + raw.length);
		new DataView(framed.buffer).setUint32(0, raw.length, true);
		framed.set(raw, 4);
		return framed;
	};
	const trailerPayload = new Uint8Array(8);
	new DataView(trailerPayload.buffer).setUint16(0, entries.length, true);
	const frames = [
		...entries.map(makeFrame),
		makeFrame({
			entryType: PB_ENTRY_TYPE.TRAILER,
			status: 200,
			payload: trailerPayload,
		}),
	];
	const total = frames.reduce((n, f) => n + f.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const f of frames) {
		out.set(f, offset);
		offset += f.length;
	}
	return out;
}

test('Cloudflare 403 cf-mitigated challenge renders HTML, runs detached iframe Function.prototype.bind + Blob Worker + Turnstile iframe + cf_clearance reload', async () => {
	const hostDoc = createMockHostDoc();
	const container = hostDoc.createElement('div');
	const pool = new WorkerPool({
		workerFactory: () => new NodeWorkerAdapter(),
	});

	let hasClearance = false;
	const fetchedUrls = [];
	const frameErrors = [];

	const challengeHtml = `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>
		<div id="cf-root"><noscript>Enable JavaScript</noscript></div>
		<script>
			window._cf_chl_opt = { cRay: 'abc123', cType: 'managed', cZone: 'kits4beats.com' };
			var s = document.createElement('script');
			s.src = '/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=abc123';
			document.head.appendChild(s);
		</script>
	</body></html>`;

	const orchestrateJs = `
		(function() {
			// 1. Cloudflare's exact detached about:blank iframe realm probe:
			// grabs contentWindow, removes iframe in finally, then reads Function.prototype.bind.bind(Function.prototype.call)
			var iframe = document.createElement('iframe');
			iframe.style.display = 'none';
			document.body.appendChild(iframe);
			var cw;
			try {
				cw = iframe.contentWindow;
			} finally {
				iframe.remove();
			}
			var bindCall = cw.Function.prototype.bind.bind(cw.Function.prototype.call);
			var slice = bindCall(cw.Array.prototype.slice);
			window.__cfProbeOk = slice([1, 2, 3], 1).join(',') === '2,3';

			// 2. Render verification UI (no white screen)
			var root = document.getElementById('cf-root');
			root.innerHTML = '<h1>kits4beats.com</h1><p id="cf-status">Performing security verification</p><div id="turnstile-host"></div>';

			// 3. Blob Web Worker
			var blob = new Blob(['self.onmessage = function(e) { self.postMessage("pow:" + e.data); };'], { type: 'application/javascript' });
			var worker = new Worker(URL.createObjectURL(blob));
			worker.onmessage = function(ev) {
				window.__cfWorkerResult = ev.data;
				// 4. Mount cross-origin Turnstile iframe inside closed ShadowRoot
				var host = document.getElementById('turnstile-host');
				var sr = host.attachShadow({ mode: 'closed' });
				var frame = document.createElement('iframe');
				frame.src = 'https://challenges.cloudflare.com/turnstile/widget';
				sr.appendChild(frame);
			};
			worker.postMessage('ray-abc123');

			// 5. Receive Turnstile token via postMessage -> set cf_clearance -> location.reload()
			window.addEventListener('message', function(ev) {
				if (ev.origin === 'https://challenges.cloudflare.com' && ev.data && ev.data.type === 'turnstile-pass') {
					document.cookie = 'cf_clearance=' + ev.data.token + '; path=/';
					fetch('/cdn-cgi/challenge-platform/verify', {
						method: 'POST',
						body: ev.data.token,
					}).then(function() {
						location.reload();
					});
				}
			});
		})();
	`;

	const turnstileIframeHtml = `<!DOCTYPE html><html><body>
		<div id="turnstile-widget">Verify you are human</div>
		<script>
			setTimeout(function() {
				window.parent.postMessage({ type: 'turnstile-pass', token: 'cf-ok-token-99' }, 'https://kits4beats.com');
			}, 30);
		</script>
	</body></html>`;

	const unlockedHtml = `<!DOCTYPE html><html><head><title>Kits4Beats - Home</title></head><body><main id="unlocked">Welcome to Kits4Beats!</main></body></html>`;

	const frame = createShadowFrame(container, {
		inProcess: false,
		workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
		pool,
		hostDocument: hostDoc,
		fetchHtml: async (url) => {
			fetchedUrls.push(url);
			if (
				url.startsWith('https://challenges.cloudflare.com/turnstile/widget')
			) {
				return { html: turnstileIframeHtml, url, cookies: '' };
			}
			if (hasClearance) {
				return {
					html: unlockedHtml,
					url: 'https://kits4beats.com/',
					cookies: 'cf_clearance=cf-ok-token-99',
				};
			}
			// Simulate HTTP 403 cf-mitigated: challenge HTML response
			return {
				html: challengeHtml,
				url: 'https://kits4beats.com/',
				cookies: '',
			};
		},
		fetchResource: async (url) => {
			fetchedUrls.push(url);
			if (
				url.includes('/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1')
			) {
				return orchestrateJs;
			}
			return '';
		},
		fetchBinaryResource: async (url, init) => {
			fetchedUrls.push(url);
			if (url.includes('/cdn-cgi/challenge-platform/verify')) {
				const bodyText =
					typeof init?.body === 'string'
						? init.body
						: new TextDecoder().decode(init?.body ?? new Uint8Array());
				if (bodyText === 'cf-ok-token-99') {
					hasClearance = true;
				}
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: {
						'content-type': 'application/json',
						'set-cookie': 'cf_clearance=cf-ok-token-99; Path=/; HttpOnly',
					},
					body: new TextEncoder().encode('{"ok":true}'),
				};
			}
			return {
				status: 404,
				statusText: 'Not Found',
				url,
				headers: {},
				body: new Uint8Array(0),
			};
		},
		onError: (err) => frameErrors.push(err),
	});

	try {
		await frame.navigate('https://kits4beats.com/');

		const unlocked = await waitFor(async () => {
			try {
				const res = await frame.eval(
					`JSON.stringify({ title: document.title, text: document.getElementById('unlocked')?.textContent || '' })`,
				);
				const parsed = JSON.parse(String(res));
				return parsed.text.includes('Welcome to Kits4Beats!') ? parsed : null;
			} catch {
				return null;
			}
		}, 5000);

		assert.ok(
			unlocked,
			'kits4beats should complete challenge and reload into unlocked page',
		);
		assert.equal(unlocked.title, 'Kits4Beats - Home');
		assert.equal(hasClearance, true);
		assert.equal(frameErrors.length, 0);
		assert.ok(
			fetchedUrls.some((u) => u.includes('orchestrate/chl_page/v1')),
			'orchestrate script should be fetched',
		);
		assert.ok(
			fetchedUrls.some((u) =>
				u.includes('challenges.cloudflare.com/turnstile/widget'),
			),
			'Turnstile iframe should be mounted and fetched',
		);
	} finally {
		frame.dispose();
		pool.dispose();
	}
});

test('EdgeBundleClient + ShadowFrame renders 403 cf-mitigated: challenge HTML without white screen', async () => {
	const hostDoc = createMockHostDoc();
	const container = hostDoc.createElement('div');
	const challengeHtml = `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><h1 id="chl">Performing security verification</h1></body></html>`;

	const edgeBundle = new EdgeBundleClient({
		endpoint: '/_pb',
		fetchImpl: async (_url, init) => {
			const reqBytes = new Uint8Array(init.body);
			const respBytes = encodeTestPageBundleResponse(reqBytes, [
				{
					entryType: PB_ENTRY_TYPE.HTML,
					status: 403,
					finalUrl: 'https://kits4beats.com/',
					contentType: 'text/html; charset=UTF-8',
					headers: [
						['cf-mitigated', 'challenge'],
						['content-type', 'text/html; charset=UTF-8'],
					],
					payload: challengeHtml,
				},
			]);
			return new Response(respBytes, { status: 200 });
		},
	});

	const frame = createShadowFrame(container, {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle,
	});

	try {
		await frame.navigate('https://kits4beats.com/');
		const state = JSON.parse(
			String(
				await frame.eval(
					`JSON.stringify({ title: document.title, h1: document.getElementById('chl')?.textContent || '' })`,
				),
			),
		);
		assert.equal(state.title, 'Just a moment...');
		assert.equal(state.h1, 'Performing security verification');
	} finally {
		frame.dispose();
	}
});

test('Spotify boot path: Error.prepareStackTrace Sentry wrapping, documentPictureInPicture EventTarget, EME requestMediaKeySystemAccess, Text.nodeValue, and webpack chunk hydration', async () => {
	const hostDoc = createMockHostDoc();
	const container = hostDoc.createElement('div');
	const pool = new WorkerPool({
		workerFactory: () => new NodeWorkerAdapter(),
	});
	const frameErrors = [];

	const spotifyHtml = `<!DOCTYPE html><html><head><title>Spotify – Web Player</title></head><body>
		<script id="appServerConfig" type="text/plain">${Buffer.from(JSON.stringify({ appName: 'web_player', market: 'US' })).toString('base64')}</script>
		<div id="main"><div class="skeleton">Loading...</div></div>
		<script src="https://open.spotifycdn.com/cdn/build/web-player/web-player.js"></script>
	</body></html>`;

	const webPlayerJs = `
		(async function() {
			const results = {};

			// 1. Sentry-style Error.prepareStackTrace wrapping must not cause RangeError recursion
			const prevPrepare = Error.prepareStackTrace;
			Error.prepareStackTrace = function(err, frames) {
				if (typeof prevPrepare === 'function') {
					return prevPrepare(err, frames);
				}
				return String(err);
			};
			const testErr = new Error('sentry-check');
			results.stackOk = typeof testErr.stack === 'string' && testErr.stack.includes('sentry-check');

			// 2. documentPictureInPicture must be an EventTarget (Spotify root component crash)
			let pipFired = false;
			const onPipEnter = () => { pipFired = true; };
			window.documentPictureInPicture.addEventListener('enter', onPipEnter);
			window.documentPictureInPicture.dispatchEvent(new Event('enter'));
			window.documentPictureInPicture.removeEventListener('enter', onPipEnter);
			results.pipOk = pipFired;

			// 3. EME navigator.requestMediaKeySystemAccess must resolve with MediaKeySystemAccess
			const access = await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [
				{ initDataTypes: ['cenc'], audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }] },
			]);
			const keys = await access.createMediaKeys();
			const session = keys.createSession();
			await session.generateRequest('cenc', new Uint8Array([1, 2, 3]));
			results.emeOk = access.keySystem === 'com.widevine.alpha' && typeof session.sessionId === 'string' && session.sessionId.length > 0;

			// 4. Text.prototype.nodeValue and Comment.prototype.nodeValue (html-dom-parser)
			const parsed = new DOMParser().parseFromString('<p>Hello Spotify<!--note--></p>', 'text/html');
			const p = parsed.querySelector('p');
			results.textNodeValue = p.childNodes[0].nodeValue;
			results.commentNodeValue = p.childNodes[1].nodeValue;

			// 5. BroadcastChannel, navigator.locks, PerformanceObserver, appServerConfig
			const bc = new BroadcastChannel('spotify-tab');
			results.hasBc = typeof bc.postMessage === 'function';
			bc.close();
			results.locksOk = await navigator.locks.request('spotify-lock', async () => 'locked');
			const po = new PerformanceObserver(() => {});
			po.observe({ entryTypes: ['mark'] });
			performance.mark('spotify-boot');
			po.disconnect();
			const cfg = JSON.parse(atob(document.getElementById('appServerConfig').textContent));
			results.cfgMarket = cfg.market;

			// 6. Dynamic webpack chunk load
			await new Promise((resolve, reject) => {
				const chunk = document.createElement('script');
				chunk.src = 'https://open.spotifycdn.com/cdn/build/web-player/home-v2.js';
				chunk.onload = () => resolve();
				chunk.onerror = () => reject(new Error('chunk failed'));
				document.head.appendChild(chunk);
			});

			document.getElementById('main').innerHTML = '<div class="Root">Spotify Ready: ' + window.__homeChunkLoaded + '</div>';
			window.__spotifyResults = results;
		})();
	`;

	const homeChunkJs = `window.__homeChunkLoaded = 'home-v2-hydrated';`;

	const frame = createShadowFrame(container, {
		inProcess: false,
		workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
		pool,
		hostDocument: hostDoc,
		fetchHtml: async (url) => ({ html: spotifyHtml, url, cookies: '' }),
		fetchResource: async (url) => {
			if (url.endsWith('web-player.js')) return webPlayerJs;
			if (url.endsWith('home-v2.js')) return homeChunkJs;
			return '';
		},
		onError: (err) => frameErrors.push(err),
	});

	try {
		await frame.navigate('https://open.spotify.com/');
		const state = await waitFor(async () => {
			const raw = await frame.eval(
				`window.__spotifyResults ? JSON.stringify({ results: window.__spotifyResults, mainText: document.getElementById('main')?.textContent || '' }) : ''`,
			);
			return raw ? JSON.parse(String(raw)) : null;
		}, 5000);

		assert.ok(state, 'Spotify boot path should complete without crashing');
		assert.equal(frameErrors.length, 0);
		assert.equal(state.results.stackOk, true);
		assert.equal(state.results.pipOk, true);
		assert.equal(state.results.emeOk, true);
		assert.equal(state.results.textNodeValue, 'Hello Spotify');
		assert.equal(state.results.commentNodeValue, 'note');
		assert.equal(state.results.hasBc, true);
		assert.equal(state.results.locksOk, 'locked');
		assert.equal(state.results.cfgMarket, 'US');
		assert.equal(state.mainText, 'Spotify Ready: home-v2-hydrated');
	} finally {
		frame.dispose();
		pool.dispose();
	}
});

test('Reddit Shreddit: declarative ShadowRoot + <slot> projection, ES module imports, IntersectionObserver rootMargin, and <faceplate-partial> feed hydration', async () => {
	const hostDoc = createMockHostDoc();
	const container = hostDoc.createElement('div');
	const pool = new WorkerPool({
		workerFactory: () => new NodeWorkerAdapter(),
	});
	const frameErrors = [];

	const redditHtml = `<!DOCTYPE html><html><head><title>Reddit - Dive into anything</title></head><body>
		<shreddit-app>
			<template shadowrootmode="open">
				<style>:host { display: block; } .grid { display: grid; grid-template-columns: 240px 1fr 240px; }</style>
				<div class="grid">
					<aside class="left"><slot name="left-sidebar"></slot></aside>
					<main class="feed"><slot><div class="skeleton-fallback">Loading...</div></slot></main>
					<aside class="right"><slot name="right-sidebar"></slot></aside>
				</div>
			</template>
			<div slot="left-sidebar">Home / Popular</div>
			<shreddit-feed id="feed">
				<faceplate-partial id="feed-partial" loading="lazy" src="/svc/shreddit/feeds/popular-feed">
					<div class="skeleton">Loading posts...</div>
				</faceplate-partial>
			</shreddit-feed>
		</shreddit-app>
		<script type="module" src="/static/shreddit-entry.js"></script>
	</body></html>`;

	const shredditEntryJs = `
		import { parseFragment } from './shreddit-utils.js';

		class FaceplatePartial extends HTMLElement {
			connectedCallback() {
				const src = this.getAttribute('src');
				if (!src) return;
				// Element is positioned slightly below fold (900px) in a 800px viewport;
				// rootMargin: '300px 0px' must trigger intersection!
				this.getBoundingClientRect = () => ({
					x: 260, y: 900, left: 260, top: 900, right: 900, bottom: 1000, width: 640, height: 100
				});
				const io = new IntersectionObserver((entries) => {
					for (const entry of entries) {
						if (entry.isIntersecting) {
							io.disconnect();
							fetch(src).then((r) => r.text()).then((html) => {
								const frag = parseFragment(html);
								this.replaceWith(frag);
								window.__redditFeedHydrated = true;
							});
						}
					}
				}, { rootMargin: '300px 0px' });
				io.observe(this);
			}
		}
		customElements.define('faceplate-partial', FaceplatePartial);
	`;

	const shredditUtilsJs = `
		export function parseFragment(html) {
			return document.createRange().createContextualFragment(html);
		}
	`;

	const popularFeedHtml = `
		<shreddit-post post-title="First Post">First Post Body</shreddit-post>
		<shreddit-post post-title="Second Post">Second Post Body</shreddit-post>
	`;

	const frame = createShadowFrame(container, {
		inProcess: false,
		workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
		pool,
		hostDocument: hostDoc,
		fetchHtml: async (url) => ({ html: redditHtml, url, cookies: '' }),
		fetchResource: async (url) => {
			if (url.endsWith('/static/shreddit-entry.js')) return shredditEntryJs;
			if (url.endsWith('/static/shreddit-utils.js')) return shredditUtilsJs;
			return '';
		},
		fetchBinaryResource: async (url) => {
			if (url.endsWith('/svc/shreddit/feeds/popular-feed')) {
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'text/html; charset=utf-8' },
					body: new TextEncoder().encode(popularFeedHtml),
				};
			}
			return {
				status: 404,
				statusText: 'Not Found',
				url,
				headers: {},
				body: new Uint8Array(0),
			};
		},
		onError: (err) => frameErrors.push(err),
	});

	try {
		await frame.navigate('https://www.reddit.com/');
		const hydrated = await waitFor(async () => {
			const raw = await frame.eval(
				`window.__redditFeedHydrated ? JSON.stringify({ posts: Array.from(document.querySelectorAll('shreddit-post')).map((p) => p.getAttribute('post-title')), skeletons: document.querySelectorAll('.skeleton').length }) : ''`,
			);
			return raw ? JSON.parse(String(raw)) : null;
		}, 5000);

		assert.ok(
			hydrated,
			'Reddit Shreddit feed should hydrate via faceplate-partial + IntersectionObserver rootMargin + ES module',
		);
		assert.equal(frameErrors.length, 0);
		assert.deepEqual(hydrated.posts, ['First Post', 'Second Post']);
		assert.equal(hydrated.skeletons, 0);

		// Verify ViewportHost attached a real native ShadowRoot on <shreddit-app> with <slot> and shadow-scoped <style>
		const shredditAppEl = findHostElementByTag(container, 'SHREDDIT-APP');
		assert.ok(shredditAppEl, 'Host DOM should contain <shreddit-app>');
		assert.ok(
			shredditAppEl.shadowRoot,
			'<shreddit-app> should have a real native ShadowRoot for <slot> projection',
		);
		const slotEl = findHostElementByTag(shredditAppEl.shadowRoot, 'SLOT');
		assert.ok(slotEl, 'ShadowRoot should contain native <slot> element');
		const srStyleEl = findHostElementByTag(shredditAppEl.shadowRoot, 'STYLE');
		assert.ok(
			srStyleEl && srStyleEl.textContent.includes('grid-template-columns'),
			'ShadowRoot should contain shadow-scoped <style> with grid layout rules',
		);
	} finally {
		frame.dispose();
		pool.dispose();
	}
});

test('Reddit live fixes: Tailwind escaped quotes in ScopedCSS (TS + WASM), streaming SSR after </html>, new DocumentFragment(), and shared ShadowRoot adoptedStyleSheets', async () => {
	// 1. Verify both TS and Rust WASM ScopedCSS handle Tailwind escaped quotes
	//    (`.before\:content-\[\'\'\]:before`) without truncating following @media rules.
	const tailwindCss = [
		'.before\\:content-\\[\\\'\\\'\\]:before{--tw-content:"";content:var(--tw-content)}',
		'.before\\:content-\\[\\\'\\B7\\\'\\]:before{--tw-content:"\\B7";content:var(--tw-content)}',
		'@media (min-width:1200px){.m\\:col-start-2{grid-column-start:2}.m\\:w-\\[1120px\\]{width:1120px}}',
	].join('');
	const mediaEnv = {
		width: 1280,
		height: 803,
		colorScheme: 'light',
		mediaType: 'screen',
		dpr: 1,
	};
	for (const useWasm of [false, true]) {
		setScopedCssWasmEnabled(useWasm);
		const scoped = scopeCSS(tailwindCss, {
			instanceId: 'reddit-css',
			namespaceCustomProps: true,
			scopeViewportUnits: true,
			mediaEnv,
		});
		assert.ok(
			scoped.css.includes('.m\\:col-start-2'),
			`useWasm=${useWasm}: .m\\:col-start-2 should survive escaped quotes`,
		);
		assert.ok(
			scoped.css.includes('grid-column-start: 2'),
			`useWasm=${useWasm}: grid-column-start: 2 should survive escaped quotes`,
		);
		assert.ok(
			scoped.css.includes('.m\\:w-\\[1120px\\]'),
			`useWasm=${useWasm}: .m\\:w-\\[1120px\\] should survive escaped quotes`,
		);
	}

	// Verify shadowRootMode preserves :host / ::slotted while namespacing --custom-props.
	const srScoped = scopeCSS(
		':host { display: block; color: var(--color-neutral-content); } ::slotted(article) { padding: 1rem; }',
		{
			instanceId: 'reddit-sr',
			namespaceCustomProps: true,
			scopeViewportUnits: true,
			shadowRootMode: true,
			mediaEnv,
		},
	);
	assert.ok(srScoped.css.includes(':host'), 'shadowRootMode keeps :host');
	assert.ok(
		srScoped.css.includes('::slotted(article)'),
		'shadowRootMode keeps ::slotted',
	);
	assert.ok(
		srScoped.css.includes('--stomp-reddit-sr-color-neutral-content'),
		'shadowRootMode namespaces custom properties with viewport prefix',
	);

	// 2. End-to-end Worker test for:
	//    - streaming SSR <template for="s_0"> + <suspense-replace> AFTER </body></html>
	//    - `new DocumentFragment()`, `new Text()`, `new Comment()`
	//    - shared Lit `CSSStyleSheet` on multiple ShadowRoots via `adoptedStyleSheets`
	//    - `<faceplate-partial src="...">` not fetched as a media blob URL
	const redditStreamingHtml = `<!doctype html>
<html>
<head>
	<style>
		:root { --color-neutral-content: #1a1a1b; }
		.before\\:content-\\[\\'\\'\\]:before { --tw-content: ""; content: var(--tw-content); }
		@media (min-width:1200px) { .m\\:col-start-2 { grid-column-start: 2; } }
	</style>
	<script>
		const sharedPostSheet = new CSSStyleSheet();
		sharedPostSheet.replaceSync(':host { display: block; color: var(--color-neutral-content); }');

		customElements.define('suspense-placeholder', class extends HTMLElement {
			replaceWith(...nodes) {
				const frag = new DocumentFragment();
				frag.append(...nodes);
				super.replaceWith(frag);
			}
		});
		customElements.define('suspense-replace', class extends HTMLElement {
			connectedCallback() {
				const root = this.getRootNode();
				const target = root.querySelector(this.getAttribute('target'));
				const tpl = root.querySelector(this.getAttribute('template'));
				if (target && tpl) {
					const adopted = document.adoptNode(tpl.content);
					customElements.upgrade(adopted);
					target.replaceWith(adopted);
					tpl.remove();
				}
				this.remove();
			}
		});
		customElements.define('shreddit-post', class extends HTMLElement {
			connectedCallback() {
				if (!this.shadowRoot) {
					const sr = this.attachShadow({ mode: 'open' });
					sr.adoptedStyleSheets = [sharedPostSheet];
					const frag = new DocumentFragment();
					const slot = document.createElement('slot');
					const label = new Text(this.getAttribute('post-title') || '');
					const marker = new Comment('lit-part');
					frag.appendChild(marker);
					frag.appendChild(label);
					frag.appendChild(slot);
					sr.appendChild(frag);
				}
			}
		});
		window.__ctorChecks = {
			fragInstance: new DocumentFragment() instanceof DocumentFragment,
			textVal: new Text('hello').nodeValue,
			commentVal: new Comment('note').nodeValue,
		};
	</script>
</head>
<body>
	<faceplate-partial src="/svc/shreddit/feeds/popular-feed" loading="programmatic"></faceplate-partial>
	<div class="subgrid-container m:col-start-2">
		<suspense-placeholder id="s_feed_0"><div class="skeleton">Loading...</div></suspense-placeholder>
	</div>
</body>
</html>
<template for="s_feed_0">
	<shreddit-feed>
		<shreddit-post post-title="Streamed Post 1"><span>Body 1</span></shreddit-post>
		<shreddit-post post-title="Streamed Post 2"><span>Body 2</span></shreddit-post>
	</shreddit-feed>
</template>
<suspense-replace target="#s_feed_0" template="template[for=s_feed_0]"></suspense-replace>`;

	const hostDoc = createMockHostDoc();
	const container = hostDoc.createElement('div');
	const pool = new WorkerPool({
		workerFactory: () => new NodeWorkerAdapter(),
	});
	const frameErrors = [];
	const blobFetchedUrls = [];

	const frame = createShadowFrame(container, {
		inProcess: false,
		instanceId: 'reddit-streaming-live-fix',
		workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
		pool,
		hostDocument: hostDoc,
		fetchHtml: async (url) => ({ html: redditStreamingHtml, url, cookies: '' }),
		fetchResource: async () => '',
		fetchBinaryResource: async (url) => {
			blobFetchedUrls.push(url);
			return {
				status: 200,
				statusText: 'OK',
				url,
				headers: { 'content-type': 'text/plain' },
				body: new Uint8Array(0),
			};
		},
		onError: (err) => frameErrors.push(err),
	});

	try {
		await frame.navigate('https://www.reddit.com/');
		const state = await waitFor(async () => {
			const raw = await frame.eval(
				`JSON.stringify({
					posts: Array.from(document.querySelectorAll('shreddit-post')).map((p) => p.getAttribute('post-title')),
					skeletons: document.querySelectorAll('.skeleton').length,
					ctorChecks: window.__ctorChecks,
				})`,
			);
			const parsed = JSON.parse(String(raw));
			return parsed.posts.length === 2 ? parsed : null;
		}, 5000);

		assert.ok(
			state,
			'Streaming SSR posts after </html> should mount and replace placeholder',
		);
		assert.equal(frameErrors.length, 0);
		assert.deepEqual(state.posts, ['Streamed Post 1', 'Streamed Post 2']);
		assert.equal(state.skeletons, 0);
		assert.deepEqual(state.ctorChecks, {
			fragInstance: true,
			textVal: 'hello',
			commentVal: 'note',
		});

		// Both <shreddit-post> host elements should have native open ShadowRoots with
		// the shared adoptedStyleSheet scoped with viewport-namespaced custom props.
		const hostPosts = await waitFor(() => {
			const found = [];
			const collectPosts = (node) => {
				if (!node) return;
				if (node.tagName === 'SHREDDIT-POST') found.push(node);
				if (node.shadowRoot) collectPosts(node.shadowRoot);
				for (const c of node.childNodes || []) collectPosts(c);
			};
			collectPosts(container);
			return found.length === 2 ? found : null;
		}, 3000);
		assert.ok(
			hostPosts && hostPosts.length === 2,
			'Host DOM should have 2 <shreddit-post> elements',
		);
		for (const postEl of hostPosts) {
			assert.ok(
				postEl.shadowRoot,
				'<shreddit-post> should have a native open ShadowRoot',
			);
			const styleEl = findHostElementByTag(postEl.shadowRoot, 'STYLE');
			assert.ok(
				styleEl &&
					styleEl.textContent.includes(':host') &&
					/--stomp-[a-z0-9-]+-color-neutral-content/.test(styleEl.textContent),
				`Each <shreddit-post> ShadowRoot should receive the shared adoptedStyleSheet with namespaced custom properties, got: ${styleEl?.textContent}`,
			);
		}

		// <faceplate-partial src="..."> must NOT trigger media blob fetches.
		assert.equal(
			blobFetchedUrls.some((u) =>
				u.includes('/svc/shreddit/feeds/popular-feed'),
			),
			false,
			'ViewportHost must not fetch custom element <faceplate-partial src> as a media blob',
		);
	} finally {
		frame.dispose();
		pool.dispose();
	}
});

test('Reddit Shreddit posts: named <slot> projection, :not(:defined) host marker, adopted declarative ShadowRoot sheets, and dark-mode :root text color cascade', async () => {
	// 1. Verify :root -> .stomp-html unification and :not(:defined) / :defined rewriting
	//    in both TS and Rust WASM ScopedCSS so Reddit dark-mode text color and
	//    worker-upgraded custom elements match real browser behavior.
	const redditThemeAndDefinedCss = [
		'.theme-light,:root{--color-tone-1:#1a1a1b;--color-tone-7:#ffffff;--color-neutral-content:#33464c}',
		'@media (prefers-color-scheme:dark){:root:not(.theme-light){--color-tone-1:#d7dadc;--color-tone-7:#0e1113;--color-neutral-content:#b7cad4}}',
		'.theme-dark,.theme-light,:root{background:var(--color-tone-7);color:var(--color-tone-1)}',
		'shreddit-post:not(:defined){display:none}',
		'shreddit-post:defined{display:block}',
	].join('\n');

	for (const useWasm of [false, true]) {
		setScopedCssWasmEnabled(useWasm);
		const darkScoped = scopeCSS(redditThemeAndDefinedCss, {
			instanceId: 'reddit-dark',
			namespaceCustomProps: true,
			scopeViewportUnits: true,
			mediaEnv: {
				width: 1280,
				height: 800,
				colorScheme: 'dark',
				mediaType: 'screen',
				dpr: 1,
			},
		});
		// Both :root and :root:not(.theme-light) must target .stomp-html (same element)
		// so dark-mode --color-tone-1 overrides light-mode --color-tone-1 before color: var(...) resolves.
		assert.ok(
			!darkScoped.css.includes(':host'),
			`useWasm=${useWasm}: bare :root should map to .stomp-html, not :host`,
		);
		assert.ok(
			darkScoped.css.includes('.theme-light,.stomp-html {') &&
				darkScoped.css.includes('.stomp-html:not(.theme-light) {'),
			`useWasm=${useWasm}: :root and :root:not(.theme-light) should share .stomp-html`,
		);
		assert.ok(
			darkScoped.css.includes(
				'shreddit-post:not(:defined):not([data-vdom-defined])',
			),
			`useWasm=${useWasm}: :not(:defined) should exclude worker-defined custom elements`,
		);
		assert.ok(
			darkScoped.css.includes(
				'shreddit-post:is(:defined, [data-vdom-defined])',
			),
			`useWasm=${useWasm}: :defined should include worker-defined custom elements`,
		);
	}

	// shadowRootMode should also rewrite :not(:defined) / :defined for nested custom elements.
	const srDefScoped = scopeCSS(
		':host { color: var(--color-neutral-content); } faceplate-img:not(:defined) { visibility: hidden; }',
		{
			instanceId: 'reddit-dark-sr',
			namespaceCustomProps: true,
			shadowRootMode: true,
		},
	);
	assert.ok(
		srDefScoped.css.includes(
			'faceplate-img:not(:defined):not([data-vdom-defined])',
		),
		'shadowRootMode should rewrite :not(:defined)',
	);

	// 2. End-to-end Worker test: streamed <shreddit-post> with Declarative Shadow DOM
	//    named <slot>s, Light DOM slotted children, adoptedStyleSheets, and customElements.define.
	const redditPostsHtml = `<!doctype html>
<html class="theme-beta" dir="ltr" lang="en">
<head>
	<style>
		.theme-light, :root { --color-tone-1: #1a1a1b; --color-tone-7: #ffffff; }
		@media (prefers-color-scheme: dark) {
			:root:not(.theme-light) { --color-tone-1: #d7dadc; --color-tone-7: #0e1113; }
		}
		.theme-dark, .theme-light, :root { background: var(--color-tone-7); color: var(--color-tone-1); }
		shreddit-post:not(:defined) { display: none; }
		shreddit-post:defined { display: block; }
	</style>
	<script>
		const postSheet = new CSSStyleSheet();
		postSheet.replaceSync(':host { display: block; color: var(--color-tone-1); }');

		customElements.define('suspense-replace', class extends HTMLElement {
			connectedCallback() {
				const root = this.getRootNode();
				const target = root.querySelector(this.getAttribute('target'));
				const tpl = root.querySelector(this.getAttribute('template'));
				if (target && tpl) {
					const adopted = document.adoptNode(tpl.content);
					customElements.upgrade(adopted);
					target.replaceWith(adopted);
					tpl.remove();
				}
				this.remove();
			}
		});

		customElements.define('shreddit-post', class extends HTMLElement {
			connectedCallback() {
				const sr = this.shadowRoot || this.attachShadow({ mode: 'open' });
				sr.adoptedStyleSheets = [postSheet];
			}
		});
	</script>
</head>
<body>
	<shreddit-feed>
		<div id="feed-slot"></div>
	</shreddit-feed>
</body>
</html>
<template for="feed-slot">
	<article>
		<shreddit-post id="post-1" post-title="Real Reddit Post">
			<template shadowrootmode="open">
				<div class="post-shell" part="shell">
					<slot name="credit-bar"></slot>
					<slot name="title"></slot>
					<slot name="post-media-container"></slot>
					<slot name="full-post-link"></slot>
				</div>
			</template>
			<a slot="full-post-link" href="/r/test/comments/1">Full link</a>
			<span slot="credit-bar">r/programming • 2h ago</span>
			<a slot="title" href="/r/test/comments/1">Named slot title renders</a>
			<div slot="post-media-container"><p>Post body content</p></div>
		</shreddit-post>
	</article>
	<hr>
</template>
<suspense-replace target="#feed-slot" template="template[for=feed-slot]"></suspense-replace>`;

	const hostDoc = createMockHostDoc();
	const container = hostDoc.createElement('div');
	const pool = new WorkerPool({
		workerFactory: () => new NodeWorkerAdapter(),
	});
	const frameErrors = [];

	const frame = createShadowFrame(container, {
		inProcess: false,
		instanceId: 'reddit-named-slots',
		workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
		pool,
		hostDocument: hostDoc,
		hostEnv: { colorScheme: 'dark' },
		fetchHtml: async (url) => ({ html: redditPostsHtml, url, cookies: '' }),
		fetchResource: async () => '',
		onError: (err) => frameErrors.push(err),
	});

	try {
		await frame.navigate('https://www.reddit.com/');
		const postHost = await waitFor(
			() => findHostElementByTag(container, 'SHREDDIT-POST'),
			5000,
		);
		assert.ok(postHost, 'Host DOM should contain <shreddit-post>');
		assert.equal(frameErrors.length, 0);

		// 1. Host <shreddit-post> must receive data-vdom-defined marker while guest DOM does not see it.
		assert.equal(
			postHost.getAttribute('data-vdom-defined'),
			'',
			'Upgraded host <shreddit-post> should carry data-vdom-defined attribute',
		);
		const guestHasMarker = await frame.eval(
			`document.getElementById('post-1')?.hasAttribute('data-vdom-defined')`,
		);
		assert.equal(
			guestHasMarker,
			false,
			'data-vdom-defined must remain host-only and invisible to guest DOM',
		);

		// 2. Light DOM slotted children must preserve their slot attributes in ViewportHost.
		const lightSlotAttrs = postHost.children
			.map((c) => c.getAttribute('slot'))
			.filter(Boolean)
			.sort();
		assert.deepEqual(lightSlotAttrs, [
			'credit-bar',
			'full-post-link',
			'post-media-container',
			'title',
		]);

		// 3. Adopted Declarative ShadowRoot must be mounted with named <slot>s AND synced adoptedStyleSheets.
		assert.ok(
			postHost.shadowRoot,
			'<shreddit-post> should have native open ShadowRoot',
		);
		const collectSlots = (node, out = []) => {
			if (!node) return out;
			if (node.tagName === 'SLOT') out.push(node.getAttribute('name'));
			for (const c of node.childNodes || []) collectSlots(c, out);
			return out;
		};
		assert.deepEqual(collectSlots(postHost.shadowRoot).sort(), [
			'credit-bar',
			'full-post-link',
			'post-media-container',
			'title',
		]);
		const srStyle = await waitFor(
			() => findHostElementByTag(postHost.shadowRoot, 'STYLE'),
			3000,
		);
		assert.ok(
			srStyle && /--stomp-[a-z0-9-]+-color-tone-1/.test(srStyle.textContent),
			`Adopted declarative ShadowRoot should receive adoptedStyleSheets, got: ${srStyle?.textContent}`,
		);
	} finally {
		frame.dispose();
		pool.dispose();
	}
});
