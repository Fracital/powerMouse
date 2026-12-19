import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w19-nav-edge-hedge-'));
	const outFile = join(tempDir, 'bundle.mjs');
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	await esbuild.build({
		stdin: {
			contents: `
				export {
					createShadowFrame,
					EDGE_BUNDLE_HTML_HEDGE_MS,
					EDGE_BUNDLE_MANIFEST_WAIT_MS,
					EDGE_BUNDLE_RESOURCE_WAIT_CAP_MS,
					ShadowFrame,
				} from './src/vdom/ShadowFrame.ts';
				export {
					EdgeBundleClient,
					encodePageBundleFrame,
					encodeTrailerPayload,
					decodePageBundleRequest,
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
			replaceChildren(...nodes) {
				children.length = 0;
				for (const n of nodes) el.appendChild(n);
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, []);
				listeners.get(type).push(fn);
			},
			removeEventListener(type, fn) {
				const list = listeners.get(type);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx !== -1) list.splice(idx, 1);
			},
			attachShadow() {
				const sr = makeEl('#shadow-root');
				sr.nodeType = 11;
				sr.host = el;
				el.shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					left: 0,
					top: 0,
					right: 1280,
					bottom: 720,
					width: 1280,
					height: 720,
				};
			},
			querySelector() {
				return null;
			},
			querySelectorAll() {
				return [];
			},
		};
		return el;
	}
	return {
		nodeType: 9,
		body: makeEl('body'),
		head: makeEl('head'),
		documentElement: makeEl('html'),
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
		createComment: (text) => ({ nodeType: 8, textContent: String(text) }),
		createDocumentFragment: () => makeEl('#fragment'),
	};
}

function buildHtmlBundleBytes(reqBody, url, html) {
	const req = mod.decodePageBundleRequest(new Uint8Array(reqBody));
	const encoder = new TextEncoder();
	const htmlFrame = mod.encodePageBundleFrame(
		{
			entryType: mod.PB_ENTRY_TYPE.HTML,
			encoding: mod.PB_ENCODING_RAW,
			status: 200,
			urlHash: mod.fnv1a64UrlHash(url),
			finalUrl: url,
			contentType: 'text/html; charset=utf-8',
			headers: [['content-type', 'text/html; charset=utf-8']],
			payload: encoder.encode(html),
		},
		req.responseKey,
	);
	const trailerFrame = mod.encodePageBundleFrame(
		{
			entryType: mod.PB_ENTRY_TYPE.TRAILER,
			status: 200,
			urlHash: 0n,
			payload: mod.encodeTrailerPayload({
				totalEntries: 1,
				edgeElapsedMs: 1,
				skippedCached: 0,
			}),
		},
		req.responseKey,
	);
	return concatBytes([htmlFrame, trailerFrame]);
}

test('w19: tightened EdgeBundle wait and hedge constants are exported', () => {
	assert.equal(mod.EDGE_BUNDLE_MANIFEST_WAIT_MS, 60);
	assert.ok(mod.EDGE_BUNDLE_MANIFEST_WAIT_MS < 150);
	assert.equal(mod.EDGE_BUNDLE_RESOURCE_WAIT_CAP_MS, 350);
	assert.ok(mod.EDGE_BUNDLE_RESOURCE_WAIT_CAP_MS < 600);
	assert.equal(mod.EDGE_BUNDLE_HTML_HEDGE_MS, 1200);
});

test('w19: waitForEdgeBundleResource short-circuits immediately when manifest received without URL', async () => {
	const hostDoc = makeMockHostDocument();
	const frame = mod.createShadowFrame(hostDoc.createElement('div'), {
		inProcess: true,
		hostDocument: hostDoc,
		fetchHtml: async () => '<html><body>ok</body></html>',
	});
	try {
		frame.urlValue = 'https://example.test/';
		frame.activeEdgeBundleNavGen = frame.navGeneration;
		frame.activeBundleManifestReceived = true;
		frame.activeBundleManifest.clear();

		const t0 = Date.now();
		const res = await frame.waitForEdgeBundleResource(
			'https://example.test/missing.css',
		);
		const elapsed = Date.now() - t0;

		assert.equal(res, null);
		assert.ok(
			elapsed < 20,
			`expected immediate short-circuit, got ${elapsed}ms`,
		);
	} finally {
		frame.dispose();
	}
});

test('w19: hedged fetchHtml wins when /_pb stalls past hedge threshold and aborts bundle', async () => {
	let bundleAborted = false;
	let fetchHtmlCalls = 0;
	let fetchHtmlCalledAt = 0;
	const loadedHtmls = [];
	let lateDeliver;

	const edgeBundleClient = new mod.EdgeBundleClient({
		fetchImpl: async (_endpoint, init) => {
			const signal = init.signal;
			const reqBody = init.body;
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					bundleAborted = true;
					reject(new DOMException('Aborted', 'AbortError'));
					return;
				}
				signal?.addEventListener(
					'abort',
					() => {
						bundleAborted = true;
						reject(new DOMException('Aborted', 'AbortError'));
					},
					{ once: true },
				);
				lateDeliver = () => {
					const bytes = buildHtmlBundleBytes(
						reqBody,
						'https://hedge.test/',
						'<html><body>LATE_BUNDLE</body></html>',
					);
					resolve(new Response(bytes, { status: 200 }));
				};
			});
		},
	});

	const navStart = Date.now();
	const hostDoc = makeMockHostDocument();
	const frame = mod.createShadowFrame(hostDoc.createElement('div'), {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: edgeBundleClient,
		fetchHtml: async () => {
			fetchHtmlCalls += 1;
			fetchHtmlCalledAt = Date.now();
			return '<html><body>HEDGE_WINNER</body></html>';
		},
	});

	const origLoad = frame.loadHTMLInternal.bind(frame);
	frame.loadHTMLInternal = (html, url, ...rest) => {
		loadedHtmls.push({ html, url });
		return origLoad(html, url, ...rest);
	};

	try {
		await frame.navigate('https://hedge.test/');
		const hedgeDelay = fetchHtmlCalledAt - navStart;

		assert.equal(fetchHtmlCalls, 1);
		assert.ok(
			hedgeDelay >= mod.EDGE_BUNDLE_HTML_HEDGE_MS - 50,
			`expected hedge after ~${mod.EDGE_BUNDLE_HTML_HEDGE_MS}ms, got ${hedgeDelay}ms`,
		);
		assert.equal(bundleAborted, true, 'expected stalled /_pb to be aborted');
		assert.equal(
			edgeBundleClient.isBackedOff(),
			false,
			'abort from hedge win must not trigger negative backoff',
		);
		assert.equal(loadedHtmls.length, 1);
		assert.ok(loadedHtmls[0].html.includes('HEDGE_WINNER'));

		// Attempt late delivery after hedge won; must not overwrite.
		if (lateDeliver) lateDeliver();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(loadedHtmls.length, 1);
		assert.ok(loadedHtmls[0].html.includes('HEDGE_WINNER'));
	} finally {
		frame.dispose();
	}
});

test('w19: /_pb wins cleanly when fast and never invokes hedged fetchHtml', async () => {
	let fetchHtmlCalls = 0;
	const loadedHtmls = [];

	const edgeBundleClient = new mod.EdgeBundleClient({
		fetchImpl: async (_endpoint, init) => {
			const bytes = buildHtmlBundleBytes(
				init.body,
				'https://fast.test/',
				'<html><body>FAST_BUNDLE</body></html>',
			);
			return new Response(bytes, { status: 200 });
		},
	});

	const hostDoc = makeMockHostDocument();
	const frame = mod.createShadowFrame(hostDoc.createElement('div'), {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: edgeBundleClient,
		fetchHtml: async () => {
			fetchHtmlCalls += 1;
			return '<html><body>SHOULD_NOT_RUN</body></html>';
		},
	});

	const origLoad = frame.loadHTMLInternal.bind(frame);
	frame.loadHTMLInternal = (html, url, ...rest) => {
		loadedHtmls.push({ html, url });
		return origLoad(html, url, ...rest);
	};

	try {
		const t0 = Date.now();
		await frame.navigate('https://fast.test/');
		const elapsed = Date.now() - t0;

		assert.equal(fetchHtmlCalls, 0);
		assert.ok(
			elapsed < mod.EDGE_BUNDLE_HTML_HEDGE_MS,
			`expected fast completion, got ${elapsed}ms`,
		);
		assert.equal(loadedHtmls.length, 1);
		assert.ok(loadedHtmls[0].html.includes('FAST_BUNDLE'));
	} finally {
		frame.dispose();
	}
});

test('w19: EdgeBundleClient fast-path mergedHashes forwards manifest hashes and respects bypassCacheManifest', async () => {
	const seenHashCounts = [];
	const client = new mod.EdgeBundleClient({
		fetchImpl: async (_endpoint, init) => {
			const req = mod.decodePageBundleRequest(new Uint8Array(init.body));
			seenHashCounts.push(req.cacheHashes.length);
			const bytes = buildHtmlBundleBytes(
				init.body,
				req.url,
				'<html><body>ok</body></html>',
			);
			return new Response(bytes, { status: 200 });
		},
	});
	client.cacheManifest.add('https://cache.test/a.js');
	client.cacheManifest.add('https://cache.test/b.css');

	await client.fetchBundle({ url: 'https://cache.test/', method: 'GET' });
	await client.fetchBundle({
		url: 'https://cache.test/',
		method: 'GET',
		bypassCacheManifest: true,
	});

	assert.deepEqual(seenHashCounts, [2, 0]);
});
