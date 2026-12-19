import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let vdomMod;
let edgeWireMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w31-discord-speed-'));
	await esbuild.build({
		entryPoints: {
			vdom: resolve('src/vdom/index.ts'),
			edgeWire: resolve('src/edgeBundleWire.ts'),
		},
		outdir: tempDir,
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outExtension: { '.js': '.mjs' },
	});
	vdomMod = await import(pathToFileURL(join(tempDir, 'vdom.mjs')).href);
	edgeWireMod = await import(pathToFileURL(join(tempDir, 'edgeWire.mjs')).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('Wave 31 Discord /login QR boot speed optimizations', () => {
	test('Discord-scale 311 reverse-order preload hints + 275 stylesheets + 311 defer scripts incur 0 duplicate fetches and execute in strict order', async () => {
		const { VdomWorkerRuntime } = vdomMod;
		const fetchCounts = new Map();
		const scriptFetchOrder = [];

		const SCRIPT_COUNT = 311;
		const CSS_COUNT = 275;

		// Build HTML matching Discord /login structure:
		// 311 <link rel="preload" as="script"> in REVERSE order,
		// 275 <link rel="stylesheet">,
		// 311 <script defer> in FORWARD execution order.
		const preloadLinks = [];
		for (let i = SCRIPT_COUNT - 1; i >= 0; i--) {
			preloadLinks.push(
				`<link rel="preload" as="script" href="https://discord.com/assets/chunk-${i}.js">`,
			);
		}
		const cssLinks = [];
		for (let i = 0; i < CSS_COUNT; i++) {
			cssLinks.push(
				`<link rel="stylesheet" href="https://discord.com/assets/style-${i}.css">`,
			);
		}
		const deferScripts = [];
		for (let i = 0; i < SCRIPT_COUNT; i++) {
			deferScripts.push(
				`<script defer src="https://discord.com/assets/chunk-${i}.js"></script>`,
			);
		}
		const html = `<!doctype html><html><head>${preloadLinks.join('')}${cssLinks.join('')}</head><body><div id="app-mount"></div>${deferScripts.join('')}</body></html>`;

		const posted = [];
		let loadDoneResolve;
		const loadDone = new Promise((r) => {
			loadDoneResolve = r;
		});

		const runtime = new VdomWorkerRuntime(
			(msg) => {
				posted.push(msg);
				if (
					msg &&
					(msg.type === 'STOMP_LOAD_STATE' ||
						msg.type === 'LOAD_STATE' ||
						msg.kind === 'LOAD_STATE') &&
					msg.loading === false
				) {
					loadDoneResolve();
				}
			},
			{
				useWireProtocol: false,
				fetchResource: async (url, init) => {
					fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
					if (init?.kind === 'script') {
						scriptFetchOrder.push(url);
						const m = url.match(/chunk-(\d+)\.js$/);
						const idx = m ? Number(m[1]) : -1;
						// Make chunk-310 (like Discord's web.*.js) > 256 KB to test post-exec release
						const pad =
							idx === SCRIPT_COUNT - 1 ? `/*${'x'.repeat(200_000)}*/` : '';
						return `${pad}(window.__order = window.__order || []).push(${idx});`;
					}
					return `.s${url.length} { color: #fff; }`;
				},
			},
		);

		runtime.handleMessage({
			type: 'INIT',
			tabId: 'discord-scale',
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			hardwareConcurrency: 4,
		});
		runtime.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://discord.com/login',
			html,
		});

		await Promise.race([
			loadDone,
			new Promise((_, rej) =>
				setTimeout(
					() => rej(new Error('Timed out waiting for LOAD_STATE')),
					10000,
				),
			),
		]);

		// 1. Zero duplicate fetches across all 311 scripts + 275 stylesheets!
		const dupUrls = [...fetchCounts.entries()].filter(([, c]) => c > 1);
		assert.equal(
			dupUrls.length,
			0,
			`Expected 0 duplicate resource fetches, got ${dupUrls.length}: ${JSON.stringify(dupUrls.slice(0, 5))}`,
		);
		assert.equal(
			fetchCounts.size,
			SCRIPT_COUNT + CSS_COUNT,
			`Expected ${SCRIPT_COUNT + CSS_COUNT} unique fetches`,
		);

		// 2. Scripts started fetching in FORWARD execution order (chunk-0 first, NOT chunk-310 first)
		assert.equal(
			scriptFetchOrder[0],
			'https://discord.com/assets/chunk-0.js',
			'First script fetched should be chunk-0 (forward execution order), not reverse preload order',
		);

		// 3. All 311 deferred scripts executed in exact document order 0..310
		const evalResult = await new Promise((resolveEval, rejectEval) => {
			const onEvalMsg = (msg) => {
				if (
					msg &&
					(msg.type === 'STOMP_EVAL_RESULT' || msg.type === 'EVAL_RESULT') &&
					(msg.requestId === 1 || msg.id === 1)
				) {
					if (msg.ok) resolveEval(msg.value);
					else rejectEval(new Error(msg.error));
				}
			};
			// Wrap postFn isn't needed; inspect via runtime.eval directly via message
			const prevPostedLen = posted.length;
			runtime.handleMessage({
				type: 'EVAL',
				requestId: 1,
				code: 'JSON.stringify({ len: window.__order.length, first: window.__order[0], last: window.__order[window.__order.length - 1], sorted: window.__order.every((v, i) => v === i) })',
			});
			for (let i = prevPostedLen; i < posted.length; i++) {
				onEvalMsg(posted[i]);
			}
		});
		const parsed = JSON.parse(String(evalResult));
		assert.deepEqual(parsed, {
			len: SCRIPT_COUNT,
			first: 0,
			last: SCRIPT_COUNT - 1,
			sorted: true,
		});

		// 4. Large consumed script (> 256 KB UTF-16) was released from preloadedResources after execution
		assert.equal(
			runtime.preloadedResources.has(
				`script\0https://discord.com/assets/chunk-${SCRIPT_COUNT - 1}.js`,
			),
			false,
			'Large consumed script should be released from preloadedResources after execution',
		);

		// 5. Coalesced mutation flushes: 275 stylesheets + 311 deferred scripts should NOT emit 586 MUTATIONS frames
		const mutFrames = posted.filter((m) => m && m.type === 'STOMP_MUTATIONS');
		assert.ok(
			mutFrames.length < 40,
			`Expected coalesced MUTATIONS frames (<40) for 275 stylesheets + 311 defer scripts, got ${mutFrames.length}`,
		);

		runtime.dispose();
	});

	test('VdomWorkerRuntime decodes zero-copy ArrayBuffer FETCH_RESOURCE_RESULT payloads (including multi-byte UTF-8)', async () => {
		const { VdomWorkerRuntime } = vdomMod;
		const sentReqs = [];
		let loadDoneResolve;
		const loadDone = new Promise((r) => {
			loadDoneResolve = r;
		});

		let evalVal = null;
		const runtime = new VdomWorkerRuntime(
			(msg) => {
				if (
					msg &&
					(msg.type === 'STOMP_EVAL_RESULT' || msg.type === 'EVAL_RESULT') &&
					(msg.requestId === 42 || msg.id === 42)
				) {
					evalVal = msg.value;
				}
				if (
					msg &&
					(msg.type === 'STOMP_FETCH_RESOURCE' || msg.kind === 'FETCH_RESOURCE')
				) {
					sentReqs.push(msg);
					const jsBytes = new TextEncoder().encode(
						'window.__utf8Check = "QR✓🚀ログイン";',
					);
					// Deliver raw ArrayBuffer zero-copy instead of string
					queueMicrotask(() => {
						runtime.handleMessage({
							type: 'FETCH_RESOURCE_RESULT',
							kind: 'FETCH_RESOURCE_RESULT',
							requestId: msg.requestId,
							ok: true,
							bytes: jsBytes.buffer,
						});
					});
				}
				if (
					msg &&
					(msg.type === 'STOMP_LOAD_STATE' ||
						msg.type === 'LOAD_STATE' ||
						msg.kind === 'LOAD_STATE') &&
					msg.loading === false
				) {
					loadDoneResolve();
				}
			},
			{
				useWireProtocol: false,
				useWireFetch: true,
			},
		);

		runtime.handleMessage({
			type: 'INIT',
			tabId: 'raw-bytes-test',
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
		});
		runtime.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://discord.com/login',
			html: '<!doctype html><html><head></head><body><script defer src="https://discord.com/assets/utf8.js"></script></body></html>',
		});

		await loadDone;
		assert.equal(sentReqs.length, 1);

		runtime.handleMessage({
			type: 'EVAL',
			requestId: 42,
			code: 'window.__utf8Check',
		});
		assert.equal(evalVal, 'QR✓🚀ログイン');
		runtime.dispose();
	});

	test('ShadowFrame serves preloaded EdgeBundle CSS from cached text without blob fetch and retains >512 entries', async () => {
		const { ShadowFrame } = vdomMod;
		const { PB_ENTRY_TYPE } = edgeWireMod;

		const makeMockEl = (tag) => ({
			nodeType: 1,
			tagName: String(tag).toUpperCase(),
			localName: String(tag).toLowerCase(),
			style: { cssText: '', setProperty() {}, removeProperty() {} },
			childNodes: [],
			children: [],
			setAttribute() {},
			removeAttribute() {},
			getAttribute() {
				return null;
			},
			appendChild(child) {
				this.childNodes.push(child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				return child;
			},
			addEventListener() {},
			removeEventListener() {},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					width: 1280,
					height: 800,
					top: 0,
					left: 0,
					right: 1280,
					bottom: 800,
				};
			},
		});
		const hostDocument = {
			createElement: (tag) => makeMockEl(tag),
			createElementNS: (_ns, tag) => makeMockEl(tag),
			createTextNode: (t) => ({ nodeType: 3, nodeValue: String(t) }),
			createComment: (t) => ({ nodeType: 8, nodeValue: String(t) }),
			addEventListener() {},
			removeEventListener() {},
		};
		const container = {
			...makeMockEl('div'),
			attachShadow() {
				return {
					...makeMockEl('#shadow-root'),
					adoptedStyleSheets: [],
					querySelectorAll() {
						return [];
					},
				};
			},
		};

		const frame = new ShadowFrame(container, {
			url: 'https://discord.com/login',
			inProcess: true,
			hostDocument,
		});

		// Hydrate 600 entries (exceeding old 512 cap) including CSS with cached text & null body
		const cssCount = 280;
		const jsCount = 320;
		for (let i = 0; i < cssCount; i++) {
			frame.hydrateEdgeBundleEntry({
				entryType: PB_ENTRY_TYPE.CSS,
				status: 200,
				finalUrl: `https://discord.com/assets/s-${i}.css`,
				contentType: 'text/css',
				headers: [],
				payload: new TextEncoder().encode(`.c${i}{color:red}`),
			});
		}
		for (let i = 0; i < jsCount; i++) {
			frame.hydrateEdgeBundleEntry({
				entryType: PB_ENTRY_TYPE.JS,
				status: 200,
				finalUrl: `https://discord.com/assets/j-${i}.js`,
				contentType: 'application/javascript',
				headers: [],
				payload: new TextEncoder().encode(`/*js-${i}*/`),
			});
		}

		// Verify all 600 entries are retained (no eviction of early entries at 512!)
		assert.ok(
			frame.getPreloadedEdgeResource('https://discord.com/assets/s-0.css'),
			'First CSS entry should still be cached when 600 entries are hydrated',
		);
		assert.ok(
			frame.getPreloadedEdgeResource('https://discord.com/assets/j-0.js'),
			'First JS entry should still be cached when 600 entries are hydrated',
		);

		// Simulate CSS record with cached .text and .body = null (as produced when Blob URL is seeded)
		const cssRec = frame.getPreloadedEdgeResource(
			'https://discord.com/assets/s-0.css',
		);
		cssRec.text = '.c0{color:red}';
		cssRec.body = null;

		let blobReadCalled = false;
		frame.readPreloadedEdgeBody = async () => {
			blobReadCalled = true;
			return null;
		};

		const replies = [];
		frame.handleFetchResourceRequest(
			{
				requestId: 7,
				url: 'https://discord.com/assets/s-0.css',
				resourceKind: 'stylesheet',
				method: 'GET',
			},
			(reply) => replies.push(reply),
		);

		assert.equal(
			blobReadCalled,
			false,
			'Should use cached preloaded.text synchronously without readPreloadedEdgeBody',
		);
		assert.equal(replies.length, 1);
		assert.equal(replies[0].ok, true);
		assert.equal(replies[0].text, '.c0{color:red}');

		// Verify sendRawBytes fast path is invoked for preloaded JS Uint8Array body
		const rawCalls = [];
		const jsReplies = [];
		frame.handleFetchResourceRequest(
			{
				requestId: 8,
				url: 'https://discord.com/assets/j-0.js',
				resourceKind: 'script',
				method: 'GET',
			},
			(reply) => jsReplies.push(reply),
			(reqId, bytes) => {
				rawCalls.push({ reqId, text: new TextDecoder().decode(bytes) });
				return true;
			},
		);
		assert.equal(
			rawCalls.length,
			1,
			'Should use sendRawBytes zero-copy path for preloaded JS',
		);
		assert.deepEqual(rawCalls[0], { reqId: 8, text: '/*js-0*/' });
		assert.equal(
			jsReplies.length,
			0,
			'Should not fall back to sendReply when sendRawBytes succeeds',
		);

		frame.dispose();
	});
});
