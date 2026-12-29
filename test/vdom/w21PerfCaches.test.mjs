import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let ScopedCSS;
let EdgeBundle;
let ShadowFrameMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w21-perf-caches-'));
	const outScoped = path.join(tmpDir, 'scoped.mjs');
	const outEdge = path.join(tmpDir, 'edge.mjs');
	const outShadow = path.join(tmpDir, 'shadow.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vdom/ScopedCSS.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outScoped,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/EdgeBundleClient.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outEdge,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/ShadowFrame.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outShadow,
		}),
	]);

	[ScopedCSS, EdgeBundle, ShadowFrameMod] = await Promise.all([
		import(pathToFileURL(outScoped).href),
		import(pathToFileURL(outEdge).href),
		import(pathToFileURL(outShadow).href),
	]);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('ScopedCSS LRU cache', () => {
	test('caches identical scopeCSS calls and tracks hit/miss stats', () => {
		ScopedCSS.clearScopedCSSCache();
		const css =
			'.card { background: url(img/bg.png); color: var(--fg); padding: 1rem; }';
		const opts = {
			instanceId: 'tab-1',
			baseUrl: 'https://example.com/app/',
			namespaceCustomProps: true,
		};

		const first = ScopedCSS.scopeCSS(css, opts);
		let stats = ScopedCSS.getScopedCSSCacheStats();
		assert.equal(stats.misses, 1);
		assert.equal(stats.hits, 0);
		assert.equal(stats.entries, 1);
		assert.ok(stats.bytes > 0);

		const second = ScopedCSS.scopeCSS(css, opts);
		stats = ScopedCSS.getScopedCSSCacheStats();
		assert.equal(stats.misses, 1);
		assert.equal(stats.hits, 1);
		assert.equal(stats.entries, 1);
		assert.equal(second.css, first.css);
		assert.equal(second.fontFacesCss, first.fontFacesCss);
		assert.equal(second.propertiesCss, first.propertiesCss);
		assert.equal(second.hasMediaRules, first.hasMediaRules);
	});

	test('isolates cache keys by baseUrl, instanceId, flags, and mediaEnv', () => {
		ScopedCSS.clearScopedCSSCache();
		const css =
			'@media (prefers-color-scheme: dark) { body { color: white; width: 50vw; background: url(a.png); font-size: 1rem; --c: red; } }';
		const base = {
			instanceId: 'tab-a',
			baseUrl: 'https://one.test/',
		};

		const rBase = ScopedCSS.scopeCSS(css, base);
		const rBaseUrl = ScopedCSS.scopeCSS(css, {
			...base,
			baseUrl: 'https://two.test/',
		});
		const rInstance = ScopedCSS.scopeCSS(css, {
			...base,
			instanceId: 'tab-b',
		});
		const rNs = ScopedCSS.scopeCSS(css, {
			...base,
			namespaceCustomProps: true,
		});
		const rVp = ScopedCSS.scopeCSS(css, {
			...base,
			scopeViewportUnits: true,
		});
		const rRem = ScopedCSS.scopeCSS(css, {
			...base,
			scopeRemUnits: false,
		});
		const rHoistFont = ScopedCSS.scopeCSS(css, {
			...base,
			hoistFontFaces: true,
		});
		const rHoistProp = ScopedCSS.scopeCSS(css, {
			...base,
			hoistProperties: true,
		});
		const rShadow = ScopedCSS.scopeCSS(css, {
			...base,
			shadowRootMode: true,
		});
		const rMediaLight = ScopedCSS.scopeCSS(css, {
			...base,
			mediaEnv: {
				width: 1024,
				height: 768,
				colorScheme: 'light',
				mediaType: 'screen',
			},
		});
		const rMediaDark = ScopedCSS.scopeCSS(css, {
			...base,
			mediaEnv: {
				width: 1024,
				height: 768,
				colorScheme: 'dark',
				mediaType: 'screen',
			},
		});

		const stats = ScopedCSS.getScopedCSSCacheStats();
		assert.equal(stats.misses, 11);
		assert.equal(stats.hits, 0);
		assert.equal(stats.entries, 11);
		assert.notEqual(rBase.css, rBaseUrl.css);
		assert.notEqual(rBase.css, rNs.css);
		assert.notEqual(rBase.css, rVp.css);
		assert.notEqual(rBase.css, rRem.css);
		assert.notEqual(rMediaLight.css, rMediaDark.css);
		assert.ok(rInstance && rHoistFont && rHoistProp && rShadow);
	});

	test('evicts least-recently-used entries past maxEntries (64)', () => {
		ScopedCSS.clearScopedCSSCache();
		const opts = { instanceId: 'lru-entry' };
		const statsInit = ScopedCSS.getScopedCSSCacheStats();
		assert.equal(statsInit.maxEntries, 64);

		// Populate 64 entries: 0..63
		for (let i = 0; i < 64; i++) {
			ScopedCSS.scopeCSS(`.c${i} { color: red; }`, opts);
		}
		assert.equal(ScopedCSS.getScopedCSSCacheStats().entries, 64);
		assert.equal(ScopedCSS.getScopedCSSCacheStats().evictions, 0);

		// Touch entry 0 so entry 1 becomes LRU.
		ScopedCSS.scopeCSS('.c0 { color: red; }', opts);
		assert.equal(ScopedCSS.getScopedCSSCacheStats().hits, 1);

		// Insert entry 64 -> should evict entry 1, NOT entry 0.
		ScopedCSS.scopeCSS('.c64 { color: red; }', opts);
		const afterEvict = ScopedCSS.getScopedCSSCacheStats();
		assert.equal(afterEvict.entries, 64);
		assert.equal(afterEvict.evictions, 1);

		// Entry 0 must still be a hit.
		const hitsBefore0 = afterEvict.hits;
		ScopedCSS.scopeCSS('.c0 { color: red; }', opts);
		assert.equal(ScopedCSS.getScopedCSSCacheStats().hits, hitsBefore0 + 1);

		// Entry 1 must be a miss (evicted).
		const missesBefore1 = ScopedCSS.getScopedCSSCacheStats().misses;
		ScopedCSS.scopeCSS('.c1 { color: red; }', opts);
		assert.equal(ScopedCSS.getScopedCSSCacheStats().misses, missesBefore1 + 1);
	});

	test('evicts entries when total bytes exceed maxBytes (~4 MiB) and skips oversized single entries', () => {
		ScopedCSS.clearScopedCSSCache();
		const opts = { instanceId: 'lru-bytes' };
		const maxBytes = ScopedCSS.getScopedCSSCacheStats().maxBytes;
		assert.equal(maxBytes, 4 * 1024 * 1024);

		// ~600 KiB stylesheet (raw + scoped ~= 1.2 MiB estimated bytes each).
		const pad = 'a'.repeat(600_000);
		const sheets = [];
		for (let i = 0; i < 5; i++) {
			sheets.push(`.b${i}::after { content: "${pad}"; }`);
		}
		for (const sheet of sheets) {
			ScopedCSS.scopeCSS(sheet, opts);
		}
		const afterFive = ScopedCSS.getScopedCSSCacheStats();
		assert.ok(afterFive.bytes <= maxBytes);
		assert.ok(afterFive.evictions > 0);
		assert.ok(afterFive.entries < 5);

		// Single oversized stylesheet (> maxBytes) must be skipped without clearing existing entries.
		const huge = `.huge::after { content: "${'x'.repeat(2_200_000)}"; }`;
		const beforeHuge = ScopedCSS.getScopedCSSCacheStats();
		const res = ScopedCSS.scopeCSS(huge, opts);
		assert.ok(res.css.includes('.huge::after'));
		const afterHuge = ScopedCSS.getScopedCSSCacheStats();
		assert.equal(afterHuge.entries, beforeHuge.entries);
		assert.equal(afterHuge.bytes, beforeHuge.bytes);
		assert.equal(afterHuge.evictions, beforeHuge.evictions);
	});

	test('bypasses cache for custom URL resolvers when CSS has URL refs, and caches shared maps with fingerprinting', () => {
		ScopedCSS.clearScopedCSSCache();
		const css =
			'@keyframes spin { to { transform: rotate(360deg); } } .a { background: url(x.png); }';
		let calls = 0;
		const resolveUrl = (raw) => {
			calls += 1;
			return `https://custom.test/${raw}`;
		};
		ScopedCSS.scopeCSS(css, { instanceId: 's1', resolveUrl });
		ScopedCSS.scopeCSS(css, { instanceId: 's1', resolveUrl });
		assert.equal(calls, 2);
		assert.equal(ScopedCSS.getScopedCSSCacheStats().entries, 0);

		ScopedCSS.scopeCSS(css, {
			instanceId: 's1',
			resolveFontUrl: (u) => u,
		});
		assert.equal(ScopedCSS.getScopedCSSCacheStats().entries, 0);

		// sharedKeyframes / sharedFonts are fingerprinted in the cache key and
		// merged back into caller maps on hit.
		const sharedKeyframes1 = new Map();
		ScopedCSS.scopeCSS(css, {
			instanceId: 's1',
			sharedKeyframes: sharedKeyframes1,
		});
		assert.equal(ScopedCSS.getScopedCSSCacheStats().entries, 1);
		assert.equal(ScopedCSS.getScopedCSSCacheStats().misses, 1);
		assert.ok(sharedKeyframes1.has('spin'));

		const sharedKeyframes2 = new Map();
		ScopedCSS.scopeCSS(css, {
			instanceId: 's1',
			sharedKeyframes: sharedKeyframes2,
		});
		assert.equal(ScopedCSS.getScopedCSSCacheStats().hits, 1);
		assert.equal(sharedKeyframes2.get('spin'), sharedKeyframes1.get('spin'));

		const cssWithFont =
			'@font-face { font-family: "SpinFont"; src: url("spin.woff2"); }';
		const sharedFonts1 = new Map();
		ScopedCSS.scopeCSS(cssWithFont, {
			instanceId: 's1',
			sharedFonts: sharedFonts1,
		});
		assert.equal(ScopedCSS.getScopedCSSCacheStats().entries, 2);
		assert.ok(sharedFonts1.has('spinfont'));

		const sharedFonts2 = new Map();
		ScopedCSS.scopeCSS(cssWithFont, {
			instanceId: 's1',
			sharedFonts: sharedFonts2,
		});
		assert.equal(ScopedCSS.getScopedCSSCacheStats().hits, 2);
		assert.equal(sharedFonts2.get('spinfont'), sharedFonts1.get('spinfont'));

		// Different pre-populated shared map contents must produce distinct cache keys.
		const sharedKeyframes3 = new Map([['other', 'custom-other-name']]);
		ScopedCSS.scopeCSS(css, {
			instanceId: 's1',
			sharedKeyframes: sharedKeyframes3,
		});
		assert.equal(ScopedCSS.getScopedCSSCacheStats().entries, 3);
		assert.equal(sharedKeyframes3.get('other'), 'custom-other-name');
	});

	test('clones mutable imports/keyframes/fonts on cache hit', () => {
		ScopedCSS.clearScopedCSSCache();
		const css =
			'@import url("https://a.test/x.css"); @keyframes fade { from { opacity: 0; } to { opacity: 1; } } @font-face { font-family: "MyFont"; src: url("f.woff2"); }';
		const opts = { instanceId: 'clone-test', baseUrl: 'https://a.test/' };

		const first = ScopedCSS.scopeCSS(css, opts);
		first.imports.push('https://mutated.test/bad.css');
		first.keyframes.set('hack', 'hacked');
		first.fonts.set('hack', 'hacked');

		const second = ScopedCSS.scopeCSS(css, opts);
		assert.ok(!second.imports.includes('https://mutated.test/bad.css'));
		assert.equal(second.keyframes.has('hack'), false);
		assert.equal(second.fonts.has('hack'), false);
		assert.ok(second.keyframes.has('fade'));
		assert.ok(second.fonts.has('myfont'));
	});
});

describe('EdgeBundleClient fetchBundle optimizations', () => {
	test('deduplicates headers case-insensitively and caps merged cacheHashes at 4096', async () => {
		const manifest = new EdgeBundle.ClientCacheManifest(5000);
		for (let i = 0; i < 4200; i++) {
			manifest.addHash(BigInt(i + 1));
		}

		let capturedBody = null;
		const client = new EdgeBundle.EdgeBundleClient({
			cacheManifest: manifest,
			brotli: false,
			gzip: false,
			fetchImpl: async (_url, init) => {
				capturedBody = new Uint8Array(init.body);
				const reqDecoded = EdgeBundle.decodePageBundleRequest(capturedBody);
				const trailer = EdgeBundle.encodePageBundleFrame(
					{
						entryType: EdgeBundle.PB_ENTRY_TYPE.TRAILER,
						status: 200,
						payload: EdgeBundle.encodeTrailerPayload({
							entries: 0,
							totalBytes: 0,
							elapsedMs: 1,
						}),
					},
					reqDecoded.responseKey,
				);
				return new Response(trailer, { status: 200 });
			},
		});

		const requestHashes = [99999n, 1n, 99999n];
		await client.fetchBundle({
			url: 'https://example.com/',
			headers: {
				'user-agent': 'CustomAgent/1.0',
				'Accept-Language': 'fr-FR',
			},
			cacheHashes: requestHashes,
		});

		assert.ok(capturedBody);
		const decoded = EdgeBundle.decodePageBundleRequest(capturedBody);
		assert.equal(decoded.cacheHashes.length, 4096);
		assert.equal(decoded.cacheHashes[0], 99999n);
		assert.equal(decoded.cacheHashes[1], 1n);

		const uaHeaders = decoded.headers.filter(
			([k]) => k.toLowerCase() === 'user-agent',
		);
		assert.equal(uaHeaders.length, 1);
		assert.equal(uaHeaders[0][1], 'CustomAgent/1.0');

		const langHeaders = decoded.headers.filter(
			([k]) => k.toLowerCase() === 'accept-language',
		);
		assert.equal(langHeaders.length, 1);
		assert.equal(langHeaders[0][1], 'fr-FR');
	});
});

describe('ShadowFrame hot-path caches', () => {
	function createMinimalShadowFrame(extraOpts = {}) {
		const hostDoc = {
			createElement(tag) {
				const attrs = new Map();
				return {
					nodeType: 1,
					tagName: tag.toUpperCase(),
					className: '',
					textContent: '',
					style: {
						setProperty() {},
						removeProperty() {},
						getPropertyValue() {
							return '';
						},
					},
					children: [],
					childNodes: [],
					parentNode: null,
					setAttribute(k, v) {
						attrs.set(k, String(v));
					},
					getAttribute(k) {
						return attrs.get(k) ?? null;
					},
					removeAttribute(k) {
						attrs.delete(k);
					},
					appendChild(child) {
						this.children.push(child);
						this.childNodes.push(child);
						child.parentNode = this;
						return child;
					},
					removeChild(child) {
						const idx = this.children.indexOf(child);
						if (idx !== -1) this.children.splice(idx, 1);
						const idx2 = this.childNodes.indexOf(child);
						if (idx2 !== -1) this.childNodes.splice(idx2, 1);
						return child;
					},
					addEventListener() {},
					removeEventListener() {},
					attachShadow() {
						return hostDoc.createElement('shadow-root');
					},
					getBoundingClientRect() {
						return {
							left: 0,
							top: 0,
							width: 1280,
							height: 720,
							right: 1280,
							bottom: 720,
						};
					},
				};
			},
			createTextNode(text) {
				return { nodeType: 3, textContent: text, parentNode: null };
			},
			createComment(text) {
				return { nodeType: 8, textContent: text, parentNode: null };
			},
		};
		const hostEl = hostDoc.createElement('div');
		return new ShadowFrameMod.ShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			edgeBundle: new EdgeBundle.EdgeBundleClient({
				brotli: false,
				gzip: false,
				fetchImpl: async () => new Response(null, { status: 404 }),
			}),
			...extraOpts,
		});
	}

	test('resolveResourceLoader caches decoded text on PreloadedEdgeResource across repeated lookups', async () => {
		const frame = createMinimalShadowFrame();
		try {
			const jsBytes = new TextEncoder().encode('console.log("cached");');
			frame.hydrateEdgeBundleEntry({
				entryType: EdgeBundle.PB_ENTRY_TYPE.JS,
				status: 200,
				urlHash: 1n,
				finalUrl: 'https://example.com/app.js',
				contentType: 'application/javascript',
				headers: [['X-Stomp-Request-Url', 'https://example.com/alias.js']],
				payload: jsBytes,
			});

			const loader = frame.resolveResourceLoader();
			assert.equal(typeof loader, 'function');
			const first = await loader('https://example.com/app.js');
			assert.equal(first, 'console.log("cached");');

			// Stored record must now carry cached text and alias must resolve to the same record.
			const rec = frame.getPreloadedEdgeResource(
				'https://example.com/alias.js',
			);
			assert.ok(rec);
			assert.equal(rec.text, 'console.log("cached");');
			assert.equal(
				rec.headers.some(([k]) => k.toLowerCase() === 'x-stomp-request-url'),
				false,
			);

			// Mutating body away proves second read returns cached text without re-reading bytes.
			rec.body = null;
			const second = await loader('https://example.com/alias.js');
			assert.equal(second, 'console.log("cached");');
		} finally {
			frame.dispose();
		}
	});

	test('readPreloadedEdgeBody coalesces concurrent blobUrl fetches into one request', async () => {
		const frame = createMinimalShadowFrame();
		const origFetch = globalThis.fetch;
		let fetchCalls = 0;
		try {
			let release;
			const gate = new Promise((r) => {
				release = r;
			});
			globalThis.fetch = async () => {
				fetchCalls += 1;
				await gate;
				return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
			};
			const rec = {
				status: 200,
				url: 'https://example.com/big.bin',
				contentType: 'application/octet-stream',
				headers: [],
				body: null,
				blobUrl: 'blob:https://example.com/mock-uuid',
				entryType: EdgeBundle.PB_ENTRY_TYPE.JS,
			};
			const p1 = frame.readPreloadedEdgeBody(rec);
			const p2 = frame.readPreloadedEdgeBody(rec);
			release();
			const [b1, b2] = await Promise.all([p1, p2]);
			assert.equal(fetchCalls, 1);
			assert.deepEqual(Array.from(b1), [1, 2, 3, 4]);
			assert.deepEqual(Array.from(b2), [1, 2, 3, 4]);
		} finally {
			globalThis.fetch = origFetch;
			frame.dispose();
		}
	});

	test('post-HTML EdgeBundle subresource hydrates before awaiting async onSetCookies', async () => {
		let releaseCookie;
		const cookieGate = new Promise((r) => {
			releaseCookie = r;
		});
		let cookieCalled = false;
		const enc = new TextEncoder();

		const client = new EdgeBundle.EdgeBundleClient({
			brotli: false,
			gzip: false,
			fetchImpl: async (_url, init) => {
				const reqDecoded = EdgeBundle.decodePageBundleRequest(
					new Uint8Array(init.body),
				);
				const key = reqDecoded.responseKey;
				const htmlFrame = EdgeBundle.encodePageBundleFrame(
					{
						entryType: EdgeBundle.PB_ENTRY_TYPE.HTML,
						status: 200,
						finalUrl: 'https://example.com/',
						contentType: 'text/html; charset=utf-8',
						headers: [],
						payload: enc.encode('<!doctype html><html><body>hi</body></html>'),
					},
					key,
				);
				const jsFrame = EdgeBundle.encodePageBundleFrame(
					{
						entryType: EdgeBundle.PB_ENTRY_TYPE.JS,
						status: 200,
						finalUrl: 'https://example.com/early.js',
						contentType: 'application/javascript',
						headers: [['Set-Cookie', 'a=1; Path=/']],
						payload: enc.encode('window.__early = true;'),
					},
					key,
				);
				const trailerFrame = EdgeBundle.encodePageBundleFrame(
					{
						entryType: EdgeBundle.PB_ENTRY_TYPE.TRAILER,
						status: 200,
						payload: EdgeBundle.encodeTrailerPayload({
							entries: 2,
							totalBytes: 0,
							elapsedMs: 1,
						}),
					},
					key,
				);
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(htmlFrame);
						controller.enqueue(jsFrame);
						controller.enqueue(trailerFrame);
						controller.close();
					},
				});
				return new Response(stream, { status: 200 });
			},
		});

		const frame = createMinimalShadowFrame({
			edgeBundle: client,
			onSetCookies: async (_url, cookies) => {
				if (cookies.some((c) => c.startsWith('a=1'))) {
					cookieCalled = true;
					await cookieGate;
				}
			},
		});

		try {
			const navPromise = frame.navigate('https://example.com/');
			// Wait until onSetCookies starts blocking for early.js.
			for (let i = 0; i < 50 && !cookieCalled; i++) {
				await new Promise((r) => setTimeout(r, 5));
			}
			assert.equal(cookieCalled, true);

			// early.js must ALREADY be hydrated even though onSetCookies has not resolved yet!
			const hydrated = frame.getPreloadedEdgeResource(
				'https://example.com/early.js',
			);
			assert.ok(hydrated);
			assert.equal(hydrated.status, 200);

			releaseCookie();
			await navPromise;
		} finally {
			releaseCookie?.();
			frame.dispose();
		}
	});
});
