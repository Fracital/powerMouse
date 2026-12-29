import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { handlePageBundleBuffer } from '../../demo/pageBundle.js';
import {
	buildViewportRequestHeaders,
	createShadowFrame,
	decodeDomSnapshotPayload,
	decodePageBundleRequest,
	decodePageBundleStream,
	decodeStateHydratePayload,
	deriveResponseKey,
	encodePageBundleFrame,
	encodePageBundleRequest,
	encodeTrailerPayload,
	ENTRY_DOM_SNAPSHOT,
	ENTRY_STATE_HYDRATE,
	fetchSubresourcesFast,
	fnv1a64UrlHash,
	liftScopesForSuspend,
	parseViewportRequestHeaders,
	PB_ENTRY_TYPE,
	PB_FLAG,
	renderPageServerSide,
	selectSrcsetCandidate,
} from '../../dist/vdom.mjs';

const textEncoder = new TextEncoder();

let swTempDir;
let Cookies;
let SwEdgeBundleManager;
let getPublicSuffix;

before(async () => {
	swTempDir = mkdtempSync(join(tmpdir(), 'stomp-sw-edge-ssr-'));
	const outFile = join(swTempDir, 'swEdgeBundle.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { default as Cookies } from './src/server/Cookies.ts';
				export { SwEdgeBundleManager } from './src/server/edgeBundle.ts';
				export { getPublicSuffix } from './src/suffix.ts';
			`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	Cookies = mod.Cookies;
	SwEdgeBundleManager = mod.SwEdgeBundleManager;
	getPublicSuffix = mod.getPublicSuffix;
});

after(() => {
	if (swTempDir) {
		rmSync(swTempDir, { recursive: true, force: true });
	}
});

function concatBytes(chunks) {
	const total = chunks.reduce((s, c) => s + c.byteLength, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

function makeMinimalHostDoc() {
	const makeStyle = () => {
		const map = new Map();
		return {
			setProperty(k, v) {
				map.set(k, String(v));
			},
			removeProperty(k) {
				map.delete(k);
			},
			getPropertyValue(k) {
				return map.get(k) ?? '';
			},
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(_v) {
				map.clear();
			},
		};
	};
	const makeEl = (tag) => {
		const el = {
			tagName: tag.toUpperCase(),
			children: [],
			childNodes: [],
			attributes: new Map(),
			style: makeStyle(),
			textContent: '',
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			setAttribute(k, v) {
				this.attributes.set(k, String(v));
			},
			getAttribute(k) {
				return this.attributes.get(k) ?? null;
			},
			removeAttribute(k) {
				this.attributes.delete(k);
			},
			appendChild(child) {
				child.parentNode = this;
				this.childNodes.push(child);
				if (child.tagName) this.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				child.parentNode = this;
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx === -1) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				if (child.tagName && !this.children.includes(child)) {
					this.children.push(child);
				}
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				const cidx = this.children.indexOf(child);
				if (cidx !== -1) this.children.splice(cidx, 1);
				child.parentNode = null;
				return child;
			},
			addEventListener() {},
			removeEventListener() {},
			attachShadow() {
				const sr = makeEl('#shadow-root');
				sr.mode = 'closed';
				sr.host = this;
				sr.adoptedStyleSheets = [];
				this._shadowRoot = sr;
				return sr;
			},
		};
		return el;
	};
	return {
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (data) => ({
			nodeType: 3,
			data: String(data),
			textContent: String(data),
		}),
		createComment: (data) => ({ nodeType: 8, data: String(data) }),
	};
}

function makeMemoryJarDB() {
	const map = new Map();
	return {
		async getAll() {
			return Array.from(map.values());
		},
		async getAllFromIndex(_store, index, key) {
			const out = [];
			for (const rec of map.values()) {
				if (rec[index] === key) out.push(rec);
			}
			return out;
		},
		async get(_store, id) {
			return map.get(id);
		},
		async put(_store, rec) {
			map.set(rec.id, rec);
		},
		async delete(_store, id) {
			map.delete(id);
		},
		async clear() {
			map.clear();
		},
	};
}

test('Wire PBv1: ENTRY_DOM_SNAPSHOT (9) + ENTRY_STATE_HYDRATE (10) + PB_FLAG.SSR + viewport headers round-trip', async () => {
	assert.equal(PB_ENTRY_TYPE.DOM_SNAPSHOT, 9);
	assert.equal(PB_ENTRY_TYPE.STATE_HYDRATE, 10);
	assert.equal(ENTRY_DOM_SNAPSHOT, 9);
	assert.equal(ENTRY_STATE_HYDRATE, 10);

	const vpHeaders = buildViewportRequestHeaders({
		width: 1440,
		height: 900,
		dpr: 2,
	});
	const encodedReq = encodePageBundleRequest({
		url: 'https://spa.test/dashboard',
		method: 'GET',
		flags: PB_FLAG.JS | PB_FLAG.CSS | PB_FLAG.SSR,
		headers: [['Accept', 'text/html'], ...vpHeaders],
	});
	const decodedReq = decodePageBundleRequest(encodedReq.bytes);
	assert.equal(decodedReq.url, 'https://spa.test/dashboard');
	assert.equal((decodedReq.flags & PB_FLAG.SSR) !== 0, true);
	const parsedVp = parseViewportRequestHeaders(decodedReq.headers);
	assert.deepEqual(parsedVp, { width: 1440, height: 900, dpr: 2 });

	const ssr = await renderPageServerSide({
		url: 'https://spa.test/dashboard',
		html: '<!doctype html><html><head><title>SSR</title></head><body><div id="app"></div><script>document.getElementById("app").textContent="Ready";window.__DATA__={ok:true};</script></body></html>',
		ssrBudgetMs: 2000,
		viewport: parsedVp,
	});
	assert.equal(ssr.fellBackToRaw, false);

	const respKey = deriveResponseKey(encodedReq.key);
	const wireStream = concatBytes([
		encodePageBundleFrame(ssr.stateEntry, respKey),
		encodePageBundleFrame(ssr.snapshotEntry, respKey),
		encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.TRAILER,
				status: 200,
				urlHash: 0n,
				payload: encodeTrailerPayload({
					totalEntries: 2,
					edgeElapsedMs: 5,
					skippedCached: 0,
				}),
			},
			respKey,
		),
	]);

	const decoded = await decodePageBundleStream(wireStream, respKey);
	assert.ok(decoded.domSnapshotEntry);
	assert.ok(decoded.stateHydrateEntry);
	assert.equal(decoded.domSnapshotEntry.entryType, 9);
	assert.equal(decoded.stateHydrateEntry.entryType, 10);

	const snap = decodeDomSnapshotPayload(decoded.domSnapshotEntry.payload);
	const state = decodeStateHydratePayload(decoded.stateHydrateEntry.payload);
	assert.ok(snap.html.includes('data-stomp-ssr="1"'));
	assert.ok(snap.html.includes('Ready'));
	assert.deepEqual(state.globals.__DATA__, { ok: true });
	assert.equal(state.stats.scriptsExecuted, 1);
	assert.ok(state.stats.domMutations > 0);
});

test('E2E Resumable Edge SSR + AST Heap Suspend/Resume: zero boot re-exec, live closure clicks, cyclic heap + Map/Set, storage/cookies, and pending timer', async () => {
	const pageUrl = 'https://resumable.test/app';
	const html = `<!doctype html>
<html>
<head><title>Resumable SPA</title><style>.badge { color: green; }</style></head>
<body>
  <div id="app">
    <span id="count">0</span>
    <button id="btn">Increment</button>
    <div id="status">loading</div>
  </div>
  <script>
    (function bootSpa() {
      window.__BOOT_COUNT__ = (window.__BOOT_COUNT__ || 0) + 1;
      let clicks = 41;
      const label = document.getElementById('count');
      const button = document.getElementById('btn');
      const status = document.getElementById('status');

      label.textContent = String(clicks);
      status.textContent = 'hydrated-on-edge';

      // Cyclic object graph + Map + Set + Date + RegExp + Uint8Array
      const graph = { name: 'root', version: 7 };
      graph.self = graph;
      const metaMap = new Map([['role', 'admin'], ['graph', graph]]);
      const tagSet = new Set(['ssr', 'resumable']);
      window.__APP_DATA__ = {
        graph,
        metaMap,
        tagSet,
        created: new Date(1700000000000),
        pattern: /stomp-[0-9]+/i,
        bytes: new Uint8Array([1, 2, 3, 4]),
      };

      localStorage.setItem('theme', 'midnight');
      sessionStorage.setItem('sessionTab', 'edge-42');
      document.cookie = 'ssr_tok=abc123; path=/';

      button.addEventListener('click', () => {
        clicks++;
        label.textContent = String(clicks);
      });

      setTimeout(() => {
        clicks += 10;
        label.textContent = String(clicks);
        window.__TIMER_FIRED__ = true;
      }, 1000);
    })();
  </script>
</body>
</html>`;

	// Verify AST scope lifting produces deterministic registered factories.
	const liftCheck = liftScopesForSuspend(
		'let c = 1; btn.addEventListener("click", () => { c++; });',
		'test-script',
	);
	assert.equal(liftCheck.lifted, true);
	assert.equal(liftCheck.fnIds.length, 1);

	// 1. Server executes initial JS, suspends cyclic heap + closures + DOM listeners + timers.
	const ssr = await renderPageServerSide({
		url: pageUrl,
		html,
		ssrBudgetMs: 2000,
		viewport: { width: 1440, height: 900, dpr: 2 },
	});
	assert.equal(ssr.fellBackToRaw, false);
	assert.ok(ssr.snapshot.html.includes('data-stomp-ssr="1"'));
	assert.ok(ssr.snapshot.html.includes('hydrated-on-edge'));
	assert.ok(ssr.snapshot.html.includes('>41<'));
	assert.equal(ssr.state.executedScripts.length, 1);
	assert.equal(ssr.state.storage.localStorage.theme, 'midnight');
	assert.equal(ssr.state.storage.sessionStorage.sessionTab, 'edge-42');
	assert.ok(ssr.state.cookies.some((c) => c.includes('ssr_tok=abc123')));
	assert.ok(ssr.state.heap, 'Expected suspended cyclic heap snapshot');
	assert.ok(
		ssr.state.heap.domListeners.length >= 1,
		'Expected serialized DOM click listener',
	);
	assert.ok(
		ssr.state.heap.timers.length >= 1,
		'Expected serialized pending setTimeout',
	);

	// 2. Ship ENTRY_STATE_HYDRATE (10) + ENTRY_DOM_SNAPSHOT (9) over 1-RTT XOR PBv1 into a FRESH client ShadowFrame.
	const hostDoc = makeMinimalHostDoc();
	const hostEl = hostDoc.createElement('div');
	const frame = createShadowFrame(hostEl, {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: {
			enabled: true,
			fetchImpl: async (_endpoint, init) => {
				const req = decodePageBundleRequest(new Uint8Array(init.body));
				const respKey = req.responseKey;
				const stream = concatBytes([
					encodePageBundleFrame(ssr.stateEntry, respKey),
					encodePageBundleFrame(ssr.snapshotEntry, respKey),
					encodePageBundleFrame(
						{
							entryType: PB_ENTRY_TYPE.TRAILER,
							status: 200,
							urlHash: 0n,
							payload: encodeTrailerPayload({
								totalEntries: 2,
								edgeElapsedMs: 12,
								skippedCached: 0,
							}),
						},
						respKey,
					),
				]);
				return new Response(stream, { status: 200 });
			},
		},
	});

	try {
		await frame.navigate(pageUrl);
		// Let microtasks settle (load completes with zero boot script execution).
		await new Promise((r) => setTimeout(r, 15));

		// 3. Verify pre-rendered DOM, hydrated globals/cyclic graph/Map/Set, storage, cookies, and ZERO double-boot!
		const initialState = await frame
			.eval(
				`JSON.stringify({
			bootCount: window.__BOOT_COUNT__,
			countText: document.getElementById('count').textContent,
			statusText: document.getElementById('status').textContent,
			theme: localStorage.getItem('theme'),
			sessionTab: sessionStorage.getItem('sessionTab'),
			cookie: document.cookie,
			cyclicOk: window.__APP_DATA__.graph.self === window.__APP_DATA__.graph,
			mapRole: window.__APP_DATA__.metaMap.get('role'),
			mapGraphSame: window.__APP_DATA__.metaMap.get('graph') === window.__APP_DATA__.graph,
			setHasResumable: window.__APP_DATA__.tagSet.has('resumable'),
			dateMs: window.__APP_DATA__.created.getTime(),
			regexMatch: window.__APP_DATA__.pattern.test('STOMP-99'),
			bytesSum: window.__APP_DATA__.bytes[0] + window.__APP_DATA__.bytes[3],
		})`,
			)
			.then((s) => JSON.parse(String(s)));

		assert.equal(
			initialState.bootCount,
			1,
			'Boot script must NOT re-execute on the client!',
		);
		assert.equal(initialState.countText, '41');
		assert.equal(initialState.statusText, 'hydrated-on-edge');
		assert.equal(initialState.theme, 'midnight');
		assert.equal(initialState.sessionTab, 'edge-42');
		assert.ok(initialState.cookie.includes('ssr_tok=abc123'));
		assert.equal(initialState.cyclicOk, true);
		assert.equal(initialState.mapRole, 'admin');
		assert.equal(initialState.mapGraphSame, true);
		assert.equal(initialState.setHasResumable, true);
		assert.equal(initialState.dateMs, 1700000000000);
		assert.equal(initialState.regexMatch, true);
		assert.equal(initialState.bytesSum, 5);

		// 4. Dispatch real clicks on #btn: invokes resurrected closure with exact server lexical `clicks` + `label` ref!
		const afterClick1 = await frame.eval(`(() => {
			document.getElementById('btn').dispatchEvent(new Event('click', { bubbles: true }));
			return document.getElementById('count').textContent;
		})()`);
		assert.equal(afterClick1, '42');

		const afterClick2 = await frame.eval(`(() => {
			document.getElementById('btn').dispatchEvent(new Event('click', { bubbles: true }));
			return document.getElementById('count').textContent;
		})()`);
		assert.equal(afterClick2, '43');

		// 5. Wait for the resumed pending setTimeout to fire with the SAME resurrected closure state!
		await new Promise((r) => setTimeout(r, 1150));
		const afterTimer = await frame
			.eval(
				`JSON.stringify({
			fired: window.__TIMER_FIRED__ === true,
			countText: document.getElementById('count').textContent,
		})`,
			)
			.then((s) => JSON.parse(String(s)));
		assert.equal(afterTimer.fired, true);
		assert.equal(afterTimer.countText, '53');
	} finally {
		frame.dispose();
	}
});

test('Requester viewport (1440x900@2) propagates to server SSR window/matchMedia + srcset selection, and slow subresource spills cleanly to lazy-load', async () => {
	// 1. Verify srcset candidate selection for 1440x900@2 (target width = 2880w, density = 2x).
	assert.equal(
		selectSrcsetCandidate(
			'hero-640.jpg 640w, hero-1440.jpg 1440w, hero-2880.jpg 2880w, hero-4096.jpg 4096w',
			{ width: 1440, height: 900, dpr: 2 },
		),
		'hero-2880.jpg',
	);
	assert.equal(
		selectSrcsetCandidate('icon-1x.png 1x, icon-2x.png 2x, icon-3x.png 3x', {
			width: 1440,
			height: 900,
			dpr: 2,
		}),
		'icon-2x.png',
	);

	// 2. Verify server SSR window.innerWidth / innerHeight / devicePixelRatio / matchMedia reflect 1440x900@2.
	const ssr = await renderPageServerSide({
		url: 'https://viewport.test/',
		html: `<!doctype html><html><body><div id="vp"></div><script>
			window.__VP__ = {
				w: window.innerWidth,
				h: window.innerHeight,
				dpr: window.devicePixelRatio,
				desktop: window.matchMedia('(min-width: 1200px)').matches,
				mobile: window.matchMedia('(max-width: 600px)').matches,
			};
			document.getElementById('vp').textContent = window.innerWidth + 'x' + window.innerHeight + '@' + window.devicePixelRatio;
		</script></body></html>`,
		ssrBudgetMs: 2000,
		viewport: { width: 1440, height: 900, dpr: 2 },
	});
	assert.equal(ssr.fellBackToRaw, false);
	assert.deepEqual(ssr.state.globals.__VP__, {
		w: 1440,
		h: 900,
		dpr: 2,
		desktop: true,
		mobile: false,
	});
	assert.ok(ssr.snapshot.html.includes('1440x900@2'));

	// 3. Verify fast parallel subresource fetching + slow asset spillover without stalling 1-RTT bundle.
	const fastRes = await fetchSubresourcesFast(
		[
			{ url: 'https://cdn.test/fast.css', entryType: PB_ENTRY_TYPE.CSS },
			{ url: 'https://cdn.test/fast.js', entryType: PB_ENTRY_TYPE.JS },
			{ url: 'https://cdn.test/slow-hero.png', entryType: PB_ENTRY_TYPE.ICON },
		],
		async (task, signal) => {
			if (task.url.includes('slow-hero')) {
				await new Promise((resolve, reject) => {
					const t = setTimeout(resolve, 2000);
					signal.addEventListener('abort', () => {
						clearTimeout(t);
						reject(new Error('aborted'));
					});
				});
			}
			return `body:${task.url}`;
		},
		{ maxWorkers: 16, perAssetTimeoutMs: 60, totalDeadlineMs: 250 },
	);
	assert.equal(fastRes.completed.length, 2);
	assert.equal(fastRes.deferredLazy.length, 1);
	assert.equal(
		fastRes.deferredLazy[0].task.url,
		'https://cdn.test/slow-hero.png',
	);
	assert.equal(fastRes.deferredLazy[0].reason, 'timeout');
	assert.ok(
		fastRes.elapsedMs < 350,
		`Slow asset must not stall fast bundle (elapsed=${fastRes.elapsedMs}ms)`,
	);

	// 4. Verify demo/pageBundle.js `handlePageBundleBuffer` picks 2880w hero, skips loading="lazy", and spills slow asset.
	const vpHeaders = buildViewportRequestHeaders({
		width: 1440,
		height: 900,
		dpr: 2,
	});
	const pbReq = encodePageBundleRequest({
		url: 'https://site.test/',
		method: 'GET',
		flags: PB_FLAG.CSS | PB_FLAG.JS | PB_FLAG.ICONS | PB_FLAG.SSR,
		headers: [['Accept', 'text/html'], ...vpHeaders],
	});

	const seenUrls = [];
	const pbOut = await handlePageBundleBuffer(pbReq.bytes, {
		allowLoopback: true,
		perAssetTimeoutMs: 60,
		totalDeadlineMs: 250,
		fetchImpl: async (url, init) => {
			const u = String(url);
			seenUrls.push(u);
			if (u === 'https://site.test/') {
				return new Response(
					`<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body>
						<img srcset="/hero-1440.jpg 1440w, /hero-2880.jpg 2880w" src="/hero-1440.jpg">
						<img loading="lazy" src="/below-fold-lazy.jpg">
						<img src="/slow-banner.png">
						<div id="out"></div>
						<script>document.getElementById('out').textContent = 'w=' + window.innerWidth;</script>
					</body></html>`,
					{ status: 200, headers: { 'content-type': 'text/html' } },
				);
			}
			if (u.endsWith('/slow-banner.png')) {
				await new Promise((resolve, reject) => {
					const t = setTimeout(resolve, 2000);
					init?.signal?.addEventListener('abort', () => {
						clearTimeout(t);
						reject(new Error('aborted'));
					});
				});
			}
			return new Response('ok', {
				status: 200,
				headers: { 'content-type': 'text/css' },
			});
		},
	});

	assert.equal(pbOut.emittedSsr, true);
	assert.equal(pbOut.deferredLazyCount, 1);
	assert.ok(seenUrls.includes('https://site.test/hero-2880.jpg'));
	assert.equal(
		seenUrls.includes('https://site.test/below-fold-lazy.jpg'),
		false,
	);
	const pbDecoded = await decodePageBundleStream(
		pbOut.bytes,
		pbReq.responseKey,
	);
	assert.ok(pbDecoded.domSnapshotEntry);
	assert.ok(
		decodeDomSnapshotPayload(pbDecoded.domSnapshotEntry.payload).html.includes(
			'w=1440',
		),
	);
});

test('SSR budget guard: runaway server script aborts cleanly within ssrBudgetMs and falls back to raw HTML', async () => {
	const rawHtml =
		'<!doctype html><html><body><div id="x">raw</div><script>while (true) {}</script></body></html>';
	const t0 = Date.now();
	const res = await renderPageServerSide({
		url: 'https://runaway.test/',
		html: rawHtml,
		ssrBudgetMs: 80,
	});
	const elapsed = Date.now() - t0;
	assert.equal(res.fellBackToRaw, true);
	assert.equal(res.state.stats.abortedByBudget, true);
	assert.equal(res.snapshot.html, rawHtml);
	assert.ok(
		elapsed < 1000,
		`Runaway script should abort quickly (elapsed=${elapsed}ms)`,
	);
});

test('Transparent fallback: ShadowFrame renders normal ENTRY_HTML when ENTRY_DOM_SNAPSHOT is absent', async () => {
	const hostDoc = makeMinimalHostDoc();
	const hostEl = hostDoc.createElement('div');
	const frame = createShadowFrame(hostEl, {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: {
			enabled: true,
			fetchImpl: async (_endpoint, init) => {
				const req = decodePageBundleRequest(new Uint8Array(init.body));
				const htmlFrame = encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						status: 200,
						urlHash: fnv1a64UrlHash('https://plain.test/'),
						finalUrl: 'https://plain.test/',
						contentType: 'text/html',
						payload: textEncoder.encode(
							'<html><body><div id="p">plain</div><script>window.__PLAIN__=123;</script></body></html>',
						),
					},
					req.responseKey,
				);
				const trailer = encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
						payload: encodeTrailerPayload({
							totalEntries: 1,
							edgeElapsedMs: 2,
							skippedCached: 0,
						}),
					},
					req.responseKey,
				);
				return new Response(concatBytes([htmlFrame, trailer]), { status: 200 });
			},
		},
	});
	try {
		await frame.navigate('https://plain.test/');
		await new Promise((r) => setTimeout(r, 15));
		const val = await frame.eval('window.__PLAIN__');
		assert.equal(val, 123);
	} finally {
		frame.dispose();
	}
});

test('SW SwEdgeBundleManager: serves ENTRY_DOM_SNAPSHOT with inline hydration bootstrap and applies SSR cookies', async () => {
	const cookies = new Cookies(makeMemoryJarDB(), getPublicSuffix);
	const ssr = await renderPageServerSide({
		url: 'https://sw-ssr.test/home',
		html: '<!doctype html><html><head><title>SW SSR</title></head><body><main id="m"></main><script>document.getElementById("m").textContent="rendered-on-edge";window.__SW_STATE__={user:"ada"};localStorage.setItem("k","v");document.cookie="sw_ssr=1; path=/";</script></body></html>',
		ssrBudgetMs: 2000,
	});
	assert.equal(ssr.fellBackToRaw, false);

	const manager = new SwEdgeBundleManager({
		publicSuffix: getPublicSuffix,
		viewport: { width: 1440, height: 900, dpr: 2 },
		fetchImpl: async (_url, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			const vp = parseViewportRequestHeaders(req.headers);
			assert.deepEqual(vp, { width: 1440, height: 900, dpr: 2 });
			const stream = concatBytes([
				encodePageBundleFrame(ssr.stateEntry, req.responseKey),
				encodePageBundleFrame(ssr.snapshotEntry, req.responseKey),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
						payload: encodeTrailerPayload({
							totalEntries: 2,
							edgeElapsedMs: 8,
							skippedCached: 0,
						}),
					},
					req.responseKey,
				),
			]);
			return new Response(stream, { status: 200 });
		},
	});

	const nav = await manager.fetchNavigation({
		url: new URL('https://sw-ssr.test/home'),
		method: 'GET',
		requestHeaders: new Headers({ Accept: 'text/html' }),
		cookies,
		cookieContext: { site: 'same-origin', navigation: true, method: 'GET' },
		allowCookies: true,
	});
	assert.ok(nav);
	const body = await nav.response.text();
	assert.ok(body.includes('rendered-on-edge'));
	assert.ok(body.includes('data-stomp-ssr-bootstrap="1"'));
	assert.ok(body.includes('__SW_STATE__'));
	await nav.background;

	const jarCookies = await cookies.get('https://sw-ssr.test/home', {
		site: 'same-origin',
		navigation: true,
		method: 'GET',
	});
	assert.ok(jarCookies.some((c) => c.name === 'sw_ssr' && c.value === '1'));
});
