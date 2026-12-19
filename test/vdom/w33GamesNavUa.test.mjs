import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w33-games-nav-ua-'));
	const outFile = join(tempDir, 'bundle.mjs');
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	await esbuild.build({
		stdin: {
			contents: `
				export { createShadowFrame, ShadowFrame } from './src/vdom/ShadowFrame.ts';
				export { VdomWorkerRuntime } from './src/vdom/vdomWorker.ts';
				export { decodeWireFrame, encodeWireFrame, WIRE_OP } from './src/vdom/WireProtocol.ts';
				export {
					EdgeBundleClient,
					decodePageBundleRequest,
					deriveResponseKey,
					encodePageBundleFrame,
					encodeTrailerPayload,
					fnv1a64UrlHash,
					PB_ENCODING_RAW,
					PB_ENTRY_TYPE,
				} from './src/vdom/EdgeBundleClient.ts';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outFile,
		logLevel: 'silent',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function concatBytes(parts) {
	let total = 0;
	for (const p of parts) total += p.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.byteLength;
	}
	return out;
}

function makeMockHostDocument() {
	function makeEl(tag) {
		const attrs = new Map();
		const styleProps = new Map();
		const style = {
			setProperty(k, v) {
				styleProps.set(k, String(v));
			},
			getPropertyValue(k) {
				return styleProps.get(k) ?? '';
			},
			removeProperty(k) {
				const prev = styleProps.get(k) ?? '';
				styleProps.delete(k);
				return prev;
			},
		};
		const children = [];
		const listeners = new Map();
		let textContent = '';
		const el = {
			nodeType: 1,
			tagName: String(tag).toUpperCase(),
			children,
			childNodes: children,
			style,
			parentNode: null,
			shadowRoot: null,
			get textContent() {
				return textContent;
			},
			set textContent(v) {
				textContent = String(v ?? '');
			},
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
				child.parentNode = el;
				children.push(child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx !== -1) children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			insertBefore(child, ref) {
				child.parentNode = el;
				const idx = ref ? children.indexOf(ref) : -1;
				if (idx === -1) children.push(child);
				else children.splice(idx, 0, child);
				return child;
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			attachShadow() {
				const sr = makeEl('#shadow-root');
				sr.mode = 'closed';
				sr.host = el;
				el.shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					right: 1280,
					bottom: 720,
					width: 1280,
					height: 720,
				};
			},
		};
		return el;
	}

	return {
		createElement(tag) {
			return makeEl(tag);
		},
		createElementNS(_ns, tag) {
			return makeEl(tag);
		},
		createTextNode(text) {
			return {
				nodeType: 3,
				data: String(text ?? ''),
				textContent: String(text ?? ''),
				parentNode: null,
			};
		},
		createComment(text) {
			return { nodeType: 8, data: String(text ?? ''), parentNode: null };
		},
		createDocumentFragment() {
			return makeEl('#fragment');
		},
	};
}

function buildBundleBytes(responseKey, entries) {
	const frames = entries.map((e) =>
		mod.encodePageBundleFrame(
			{
				entryType: e.entryType,
				encoding: mod.PB_ENCODING_RAW,
				status: e.status ?? 200,
				urlHash: mod.fnv1a64UrlHash(e.finalUrl || ''),
				finalUrl: e.finalUrl || '',
				contentType: e.contentType || 'text/html; charset=utf-8',
				headers: e.headers || [],
				payload:
					typeof e.payload === 'string'
						? new TextEncoder().encode(e.payload)
						: e.payload,
			},
			responseKey,
		),
	);
	frames.push(
		mod.encodePageBundleFrame(
			{
				entryType: mod.PB_ENTRY_TYPE.TRAILER,
				encoding: mod.PB_ENCODING_RAW,
				status: 200,
				urlHash: 0n,
				finalUrl: '',
				contentType: 'application/octet-stream',
				headers: [],
				payload: mod.encodeTrailerPayload({
					totalEntries: entries.length,
					cacheHits: 0,
					cacheMisses: entries.length,
					serverTimeMs: 5,
				}),
			},
			responseKey,
		),
	);
	return concatBytes(frames);
}

describe('Wave 33: diep.io javascript: navigation guard', () => {
	test('VdomWorkerRuntime evaluates javascript: location navigation in-realm without emitting NAVIGATE or URL_CHANGE', async () => {
		const emitted = [];
		const runtime = new mod.VdomWorkerRuntime(
			(msg) => {
				if (msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
					const decoded = mod.decodeWireFrame(msg);
					emitted.push(decoded);
				} else {
					emitted.push(msg);
				}
			},
			{ useWireProtocol: true, useWireFetch: false },
		);

		try {
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'diep-tab',
				url: 'https://diep.io/',
				origin: 'https://diep.io',
			});
			runtime.handleMessage({
				type: 'LOAD_HTML',
				url: 'https://diep.io/',
				html: `<!doctype html><html><head><title>diep.io</title></head><body>
					<script>
						window.__ran = 0;
						location.href = 'javascript:void function(){ window.__ran += 1; }()';
						location.assign('javascript:void(window.__ran += 10)');
						location.replace('javascript:void(window.__ran += 100)');
						window.open('javascript:void(0)', '_blank');
					</script>
				</body></html>`,
			});

			const navFrames = emitted.filter(
				(f) => f && f.opcode === mod.WIRE_OP.NAVIGATE,
			);
			const urlChangeJs = emitted.filter(
				(f) =>
					f &&
					f.opcode === mod.WIRE_OP.CUSTOM &&
					f.payload?.kind === 'URL_CHANGE' &&
					/^javascript:/i.test(String(f.payload.url || '')),
			);
			const openJs = emitted.filter(
				(f) =>
					f &&
					f.opcode === mod.WIRE_OP.CUSTOM &&
					f.payload?.kind === 'WINDOW_OPEN' &&
					/^javascript:/i.test(String(f.payload.url || '')),
			);

			assert.equal(navFrames.length, 0, 'must never emit WIRE_OP.NAVIGATE');
			assert.equal(
				urlChangeJs.length,
				0,
				'must never emit javascript: URL_CHANGE',
			);
			assert.equal(openJs.length, 0, 'must never emit javascript: WINDOW_OPEN');

			const ran = runtime.realm.evaluate('window.__ran');
			assert.equal(
				ran,
				111,
				'all three javascript: navigations must run in-realm',
			);
			assert.equal(
				runtime.doc.URL,
				'https://diep.io/',
				'document.URL must remain on https://diep.io/',
			);
		} finally {
			runtime.dispose();
		}
	});

	test('ShadowFrame blocks javascript: URLs in navigate() and inbound WIRE_OP.NAVIGATE / WINDOW_OPEN / URL_CHANGE', async () => {
		const hostDoc = makeMockHostDocument();
		const container = hostDoc.createElement('div');
		const navCalls = [];
		const openCalls = [];
		const urlChanges = [];
		let fetchCount = 0;

		const frame = mod.createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://diep.io/',
			fetchHtml: async (u) => {
				fetchCount += 1;
				return { html: '<!doctype html><html><body>ok</body></html>', url: u };
			},
			onNavigate: (u) => navCalls.push(u),
			onOpen: (req) => openCalls.push(req.url),
			onUrlChange: (u) => urlChanges.push(u),
		});

		try {
			await frame.navigate('https://diep.io/');
			assert.equal(fetchCount, 1);

			await frame.navigate('javascript:void%20function(){}()');
			assert.equal(
				fetchCount,
				1,
				'navigate(javascript:) must not call fetchHtml',
			);
			assert.equal(frame.url, 'https://diep.io/');

			// Inject raw wire frames directly as if from a worker.
			const jsNavBuf = mod.encodeWireFrame(mod.WIRE_OP.NAVIGATE, {
				tabId: frame.tabId,
				url: 'javascript:void%20function(){}()',
				method: 'GET',
			});
			frame.handleWorkerInbound(jsNavBuf);

			const jsOpenBuf = mod.encodeWireFrame(mod.WIRE_OP.CUSTOM, {
				kind: 'WINDOW_OPEN',
				tabId: frame.tabId,
				url: 'javascript:alert(1)',
				target: '_blank',
			});
			frame.handleWorkerInbound(jsOpenBuf);

			const jsUrlBuf = mod.encodeWireFrame(mod.WIRE_OP.CUSTOM, {
				kind: 'URL_CHANGE',
				tabId: frame.tabId,
				url: 'javascript:void(0)',
			});
			frame.handleWorkerInbound(jsUrlBuf);

			assert.deepEqual(navCalls, []);
			assert.deepEqual(openCalls, []);
			assert.equal(
				urlChanges.some((u) => /^javascript:/i.test(u)),
				false,
				'onUrlChange must never receive javascript: URL',
			);
			assert.equal(frame.url, 'https://diep.io/');
		} finally {
			frame.dispose();
		}
	});
});

describe('Wave 33: slither.io 302 redirect handling in EdgeBundleClient / ShadowFrame', () => {
	test('ShadowFrame follows 302 cross-origin redirect from EdgeBundle HTML entry and applies hop Set-Cookie', async () => {
		const hostDoc = makeMockHostDocument();
		const container = hostDoc.createElement('div');
		const requestedUrls = [];
		const setCookieCalls = [];
		const urlChanges = [];

		const edgeBundle = new mod.EdgeBundleClient({
			endpoint: '/_pb',
			backoffMs: 0,
			fetchImpl: async (_endpoint, init) => {
				const decodedReq = mod.decodePageBundleRequest(
					new Uint8Array(init.body),
				);
				requestedUrls.push(decodedReq.url);
				const responseKey = mod.deriveResponseKey(decodedReq.key);

				if (decodedReq.url === 'https://slither.io/') {
					const bytes = buildBundleBytes(responseKey, [
						{
							entryType: mod.PB_ENTRY_TYPE.HTML,
							status: 302,
							finalUrl: 'https://slither.io/',
							contentType: 'text/html; charset=UTF-8',
							headers: [
								['location', 'http://slither.io/?a'],
								['set-cookie', 'cf_hop=1; Path=/'],
								['server', 'cloudflare'],
							],
							payload:
								'<html><head><title>302 Found</title></head><body><center><h1>302 Found</h1></center><hr><center>cloudflare</center></body></html>',
						},
					]);
					return new Response(bytes, { status: 200 });
				}

				if (decodedReq.url === 'http://slither.io/?a') {
					const bytes = buildBundleBytes(responseKey, [
						{
							entryType: mod.PB_ENTRY_TYPE.HTML,
							status: 200,
							finalUrl: 'http://slither.io/?a',
							contentType: 'text/html; charset=UTF-8',
							headers: [['content-type', 'text/html; charset=UTF-8']],
							payload:
								'<!doctype html><html><head><title>slither.io</title></head><body><canvas id="game"></canvas><div>Play slither</div></body></html>',
						},
					]);
					return new Response(bytes, { status: 200 });
				}

				return new Response('not found', { status: 404 });
			},
		});

		const frame = mod.createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			edgeBundle,
			onSetCookies: (entryUrl, cookies) => {
				setCookieCalls.push({ entryUrl, cookies });
			},
			onUrlChange: (u, meta) => {
				urlChanges.push({ url: u, replace: Boolean(meta?.replace) });
			},
		});

		try {
			await frame.navigate('https://slither.io/');

			assert.deepEqual(requestedUrls, [
				'https://slither.io/',
				'http://slither.io/?a',
			]);
			assert.equal(frame.url, 'http://slither.io/?a');
			assert.deepEqual(frame.historyStack.entries, ['http://slither.io/?a']);
			assert.equal(setCookieCalls.length, 1);
			assert.equal(setCookieCalls[0].entryUrl, 'https://slither.io/');
			assert.deepEqual(setCookieCalls[0].cookies, ['cf_hop=1; Path=/']);
			assert.equal(
				urlChanges[urlChanges.length - 1].url,
				'http://slither.io/?a',
			);
			assert.equal(urlChanges[urlChanges.length - 1].replace, true);

			const title = await frame.eval('document.title');
			assert.equal(title, 'slither.io');
			const bodyText = await frame.eval('document.body.textContent');
			assert.match(bodyText, /Play slither/);
			assert.doesNotMatch(bodyText, /302 Found/);
		} finally {
			frame.dispose();
		}
	});

	test('ShadowFrame rejects infinite 302 redirect loops after max hops', async () => {
		const hostDoc = makeMockHostDocument();
		const container = hostDoc.createElement('div');
		let hops = 0;

		const edgeBundle = new mod.EdgeBundleClient({
			endpoint: '/_pb',
			backoffMs: 0,
			fetchImpl: async (_endpoint, init) => {
				hops += 1;
				const decodedReq = mod.decodePageBundleRequest(
					new Uint8Array(init.body),
				);
				const responseKey = mod.deriveResponseKey(decodedReq.key);
				const bytes = buildBundleBytes(responseKey, [
					{
						entryType: mod.PB_ENTRY_TYPE.HTML,
						status: 302,
						finalUrl: decodedReq.url,
						headers: [['location', `https://loop.example/hop-${hops}`]],
						payload: '<html><body>302 Found</body></html>',
					},
				]);
				return new Response(bytes, { status: 200 });
			},
		});

		const frame = mod.createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			edgeBundle,
		});

		try {
			await assert.rejects(
				() => frame.navigate('https://loop.example/start'),
				/Too many redirects/,
			);
			assert.equal(hops, 11, 'should stop after 10 redirect hops');
		} finally {
			frame.dispose();
		}
	});
});

describe('Wave 33: tetr.io HeadlessChrome User-Agent / Sec-CH-UA sanitization', () => {
	test('ShadowFrame normalizes HeadlessChrome in User-Agent and Sec-CH-UA sent to EdgeBundleClient', async () => {
		const hostDoc = makeMockHostDocument();
		const container = hostDoc.createElement('div');
		let capturedHeaders = [];

		const edgeBundle = new mod.EdgeBundleClient({
			endpoint: '/_pb',
			backoffMs: 0,
			fetchImpl: async (_endpoint, init) => {
				const decodedReq = mod.decodePageBundleRequest(
					new Uint8Array(init.body),
				);
				capturedHeaders = decodedReq.headers;
				const responseKey = mod.deriveResponseKey(decodedReq.key);
				const bytes = buildBundleBytes(responseKey, [
					{
						entryType: mod.PB_ENTRY_TYPE.HTML,
						status: 200,
						finalUrl: 'https://tetr.io/',
						payload:
							'<!doctype html><html><head><title>TETR.IO</title></head><body>ok</body></html>',
					},
				]);
				return new Response(bytes, { status: 200 });
			},
		});

		const frame = mod.createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			edgeBundle,
			hostEnv: {
				userAgent:
					'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.0.0 Safari/537.36',
				userAgentData: {
					brands: [
						{ brand: 'HeadlessChrome', version: '134' },
						{ brand: 'Chromium', version: '134' },
						{ brand: 'Not:A-Brand', version: '24' },
					],
					mobile: false,
					platform: 'Linux',
				},
			},
		});

		try {
			await frame.navigate('https://tetr.io/');
			const ua = capturedHeaders.find(
				([k]) => k.toLowerCase() === 'user-agent',
			)?.[1];
			const secChUa = capturedHeaders.find(
				([k]) => k.toLowerCase() === 'sec-ch-ua',
			)?.[1];

			assert.ok(ua, 'User-Agent header must be present');
			assert.doesNotMatch(ua, /HeadlessChrome/i);
			assert.match(ua, /Chrome\/134\.0\.0\.0/);
			assert.ok(secChUa, 'Sec-CH-UA header must be present');
			assert.doesNotMatch(secChUa, /HeadlessChrome/i);
			assert.match(secChUa, /"Google Chrome";v="134"/);
		} finally {
			frame.dispose();
		}
	});

	test('EdgeBundleClient.fetchBundle normalizes HeadlessChrome from navigator.userAgent', async () => {
		const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: {
				userAgent:
					'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.0.0 Safari/537.36',
				language: 'en-US',
				languages: ['en-US', 'en'],
				userAgentData: {
					brands: [
						{ brand: 'HeadlessChrome', version: '134' },
						{ brand: 'Chromium', version: '134' },
					],
					mobile: false,
					platform: 'Linux',
				},
			},
		});

		let capturedHeaders = [];
		try {
			const client = new mod.EdgeBundleClient({
				endpoint: '/_pb',
				backoffMs: 0,
				fetchImpl: async (_endpoint, init) => {
					const decodedReq = mod.decodePageBundleRequest(
						new Uint8Array(init.body),
					);
					capturedHeaders = decodedReq.headers;
					const responseKey = mod.deriveResponseKey(decodedReq.key);
					const bytes = buildBundleBytes(responseKey, [
						{
							entryType: mod.PB_ENTRY_TYPE.HTML,
							status: 200,
							finalUrl: 'https://tetr.io/',
							payload: '<!doctype html><html><body>ok</body></html>',
						},
					]);
					return new Response(bytes, { status: 200 });
				},
			});

			await client.fetchBundle({ url: 'https://tetr.io/', method: 'GET' });
			const ua = capturedHeaders.find(
				([k]) => k.toLowerCase() === 'user-agent',
			)?.[1];
			const secChUa = capturedHeaders.find(
				([k]) => k.toLowerCase() === 'sec-ch-ua',
			)?.[1];

			assert.ok(ua, 'User-Agent header must be present');
			assert.doesNotMatch(ua, /HeadlessChrome/i);
			assert.match(ua, /Chrome\/134\.0\.0\.0/);
			assert.ok(secChUa, 'Sec-CH-UA header must be present');
			assert.doesNotMatch(secChUa, /HeadlessChrome/i);
			assert.match(secChUa, /"Google Chrome";v="134"/);
		} finally {
			if (origNav) {
				Object.defineProperty(globalThis, 'navigator', origNav);
			} else {
				delete globalThis.navigator;
			}
		}
	});
});
