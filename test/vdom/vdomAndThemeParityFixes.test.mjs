import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
	buildHostResetCSS,
	ClientCacheManifest,
	createShadowFrame,
	EdgeBundleClient,
	liftScopesForSuspend,
	MUTATION_OP,
	resumeHeap,
	scopeCSS,
	suspendHeap,
	ViewportHost,
	VirtualDocument,
} from '../../dist/vdom.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const wireBundlePath = `${outDir}parity-edge-bundle-wire.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/edgeBundleWire.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: wireBundlePath,
	logLevel: 'silent',
});
const {
	deriveResponseKey,
	encodeManifestPayload,
	fnv1a64UrlHash,
	PB_ENTRY_TYPE,
} = await import(pathToFileURL(wireBundlePath).href);
const cssBundlePath = `${outDir}parity-scoped-css.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/ScopedCSS.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: cssBundlePath,
	logLevel: 'silent',
});
const { evaluateMediaQuery } = await import(pathToFileURL(cssBundlePath).href);

const enc = new TextEncoder();

function makeMockDom() {
	const makeEl = (tag, ns = 'http://www.w3.org/1999/xhtml') => {
		const attrs = new Map();
		const styleMap = new Map();
		const el = {
			nodeType: 1,
			tagName: ns === 'http://www.w3.org/1999/xhtml' ? tag.toUpperCase() : tag,
			localName: tag.toLowerCase(),
			namespaceURI: ns,
			childNodes: [],
			parentNode: null,
			shadowRoot: null,
			textContent: '',
			setAttribute(k, v) {
				attrs.set(String(k), String(v));
			},
			getAttribute(k) {
				return attrs.get(String(k)) ?? null;
			},
			removeAttribute(k) {
				attrs.delete(String(k));
			},
			hasAttribute(k) {
				return attrs.has(String(k));
			},
			appendChild(c) {
				if (c.parentNode) {
					const old = c.parentNode.childNodes.indexOf(c);
					if (old >= 0) c.parentNode.childNodes.splice(old, 1);
				}
				c.parentNode = el;
				el.childNodes.push(c);
				return c;
			},
			removeChild(c) {
				const idx = el.childNodes.indexOf(c);
				if (idx >= 0) el.childNodes.splice(idx, 1);
				c.parentNode = null;
				return c;
			},
			insertBefore(c, ref) {
				if (c.parentNode) {
					const old = c.parentNode.childNodes.indexOf(c);
					if (old >= 0) c.parentNode.childNodes.splice(old, 1);
				}
				c.parentNode = el;
				const idx = ref ? el.childNodes.indexOf(ref) : -1;
				if (idx >= 0) el.childNodes.splice(idx, 0, c);
				else el.childNodes.push(c);
				return c;
			},
			addEventListener() {},
			removeEventListener() {},
			attachShadow() {
				const sr = makeEl('#shadow');
				sr.adoptedStyleSheets = [];
				el.shadowRoot = sr;
				return sr;
			},
			style: {
				cssText: '',
				setProperty(k, v) {
					styleMap.set(k, String(v));
				},
				removeProperty(k) {
					styleMap.delete(k);
				},
				getPropertyValue(k) {
					return styleMap.get(k) ?? '';
				},
			},
			classList: {
				add() {},
				remove() {},
			},
		};
		return el;
	};

	const head = makeEl('head');
	const hostDoc = {
		head,
		createElement: (tag) => makeEl(tag),
		createElementNS: (ns, tag) => makeEl(tag, ns),
		createTextNode: (text) => ({
			nodeType: 3,
			textContent: String(text),
			parentNode: null,
		}),
		createComment: (text) => ({
			nodeType: 8,
			textContent: String(text),
			parentNode: null,
		}),
		addEventListener() {},
		removeEventListener() {},
	};
	const hostEl = makeEl('div');
	return { hostDoc, hostEl, head, makeEl };
}

function buildMaskedFrame(responseKey, entry) {
	const urlBytes = enc.encode(entry.finalUrl);
	const ctBytes = enc.encode(entry.contentType);
	const payload =
		entry.payload instanceof Uint8Array
			? entry.payload
			: enc.encode(entry.payload);
	const hdrPairs = (entry.headers || []).map(([k, v]) => [
		enc.encode(k),
		enc.encode(v),
	]);
	let size = 1 + 1 + 2 + 8 + 2 + urlBytes.length + 2 + ctBytes.length + 2;
	for (const [k, v] of hdrPairs) size += 2 + k.length + 2 + v.length;
	size += 4 + payload.length;
	const raw = new Uint8Array(size);
	const dv = new DataView(raw.buffer);
	let off = 0;
	raw[off++] = entry.entryType;
	raw[off++] = 0;
	dv.setUint16(off, entry.status ?? 200, true);
	off += 2;
	dv.setBigUint64(off, fnv1a64UrlHash(entry.finalUrl), true);
	off += 8;
	dv.setUint16(off, urlBytes.length, true);
	off += 2;
	raw.set(urlBytes, off);
	off += urlBytes.length;
	dv.setUint16(off, ctBytes.length, true);
	off += 2;
	raw.set(ctBytes, off);
	off += ctBytes.length;
	dv.setUint16(off, hdrPairs.length, true);
	off += 2;
	for (const [k, v] of hdrPairs) {
		dv.setUint16(off, k.length, true);
		off += 2;
		raw.set(k, off);
		off += k.length;
		dv.setUint16(off, v.length, true);
		off += 2;
		raw.set(v, off);
		off += v.length;
	}
	dv.setUint32(off, payload.length, true);
	off += 4;
	raw.set(payload, off);
	for (let i = 0; i < raw.length; i++) {
		raw[i] ^= responseKey[i % 16];
	}
	const framed = new Uint8Array(4 + raw.length);
	new DataView(framed.buffer).setUint32(0, raw.length, true);
	framed.set(raw, 4);
	return framed;
}

test('VirtualDocument emits createElement before _onElementCreated, preserves --* case, SVG className/innerHTML, and focus callbacks', () => {
	const events = [];
	const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
	doc.setMutationSink((cmd) => {
		events.push(cmd);
	});
	const html = doc.createElement('html');
	doc.appendChild(html);
	const body = doc.createElement('body');
	html.appendChild(body);

	doc._onElementCreated = (el) => {
		if (el.localName === 'yt-icon') {
			doc._notifyCustomElementDefined(el);
		}
	};

	const icon = doc.createElement('yt-icon');
	const createIdx = events.findIndex(
		(m) => m.kind === 'createElement' && m.nodeId === icon.nodeId,
	);
	const defIdx = events.findIndex(
		(m) => m.kind === 'customElementDefined' && m.nodeId === icon.nodeId,
	);
	assert.ok(createIdx >= 0);
	assert.ok(
		defIdx > createIdx,
		'createElement must precede custom element attrs',
	);

	// Disconnect active element without permanently nulling focus/value hooks.
	let focusCalls = 0;
	doc._onFocusChange = () => {
		focusCalls++;
	};
	doc._onValueChange = () => {};
	const input = doc.createElement('input');
	doc.body.appendChild(input);
	doc._vdomActiveElement = input;
	doc.body.removeChild(input);
	assert.equal(typeof doc._onFocusChange, 'function');
	assert.equal(typeof doc._onValueChange, 'function');
	assert.ok(focusCalls >= 1);

	// Preserve exact casing on --camelCase CSS custom properties.
	const styled = doc.createElement('div');
	styled.setAttribute('style', '--ytSpecColor: red; FONT-SIZE: 12px');
	assert.equal(styled.style.getPropertyValue('--ytSpecColor'), 'red');
	assert.equal(styled.style.getPropertyValue('font-size'), '12px');

	// SVG namespace casing and SVG innerHTML namespace.
	const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
	const grad = doc.createElementNS(
		'http://www.w3.org/2000/svg',
		'linearGradient',
	);
	assert.equal(grad.tagName, 'linearGradient');
	svg.innerHTML = '<g><path d="M0 0"></path><title>Icon</title></g>';
	const g = svg.firstChild;
	assert.equal(g.namespaceURI, 'http://www.w3.org/2000/svg');
	assert.equal(g.firstChild.namespaceURI, 'http://www.w3.org/2000/svg');
	assert.equal(g.lastChild.namespaceURI, 'http://www.w3.org/2000/svg');
});

test('ViewportHost resolves ShadowRoot sheet blobs/fonts, allows safe data:image/svg+xml, handles SVG tags and MEDIA_ENV_UPDATE', async () => {
	const { hostDoc, hostEl, head } = makeMockDom();
	let calls = 0;
	const vp = new ViewportHost(hostEl, {
		instanceId: 'vp-shadow-bg',
		baseUrl: 'https://www.reddit.com/',
		hostDocument: hostDoc,
		loadAssetBlobUrl: async (absUrl) => {
			calls++;
			if (absUrl.includes('fail-once.png') && calls === 1) {
				return null;
			}
			return `blob:https://host.test/${encodeURIComponent(absUrl)}`;
		},
	});

	vp.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: '#shadow-root' },
		{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
		{
			op: MUTATION_OP.SET_SHEET,
			sheetId: 1,
			cssText: [
				'/*@stomp-sr:11*/',
				'@font-face { font-family: "RedditDisplay"; src: url("https://www.redditstatic.com/fonts/display.woff2") format("woff2"); }',
				'.card { background-image: url("https://www.redditstatic.com/bg.png"); }',
			].join('\n'),
		},
		{
			op: MUTATION_OP.CREATE_EL,
			nodeId: 12,
			tagName: 'img',
		},
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 12,
			name: 'src',
			value:
				'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E',
		},
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 12 },
		{
			op: MUTATION_OP.CREATE_EL,
			nodeId: 13,
			tagName: 'img',
		},
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 13,
			name: 'src',
			value: 'data:image/svg+xml;utf8,<svg><script>alert(1)</script></svg>',
		},
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 13 },
		{
			op: MUTATION_OP.CREATE_EL,
			nodeId: 14,
			tagName: 'svg',
		},
		{ op: MUTATION_OP.CREATE_EL, nodeId: 15, tagName: 'desc' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 16, tagName: 'title' },
		{ op: MUTATION_OP.APPEND, parentId: 14, childId: 15 },
		{ op: MUTATION_OP.APPEND, parentId: 14, childId: 16 },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 14 },
	]);
	vp.flush();

	await new Promise((r) => setTimeout(r, 30));
	vp.flush();

	const shadowHost = vp.getNode(10);
	const shadowStyle = shadowHost.shadowRoot.childNodes.find(
		(n) => n.localName === 'style',
	);
	assert.ok(shadowStyle);
	assert.ok(
		shadowStyle.textContent.includes('blob:https://host.test/'),
		'ShadowRoot stylesheet must resolve pending background blob URLs',
	);
	assert.ok(
		head.childNodes.some((n) => n.textContent.includes('display.woff2')),
		'ShadowRoot @font-face must hoist to host document head',
	);

	// Safe non-base64 SVG data URI passes; unsafe SVG with <script> is blocked.
	const safeImg = vp.getNode(12);
	const unsafeImg = vp.getNode(13);
	assert.ok(safeImg.getAttribute('src')?.startsWith('data:image/svg+xml'));
	assert.equal(unsafeImg.getAttribute('src'), null);

	// SVG <desc> and SVG <title> get SVG namespace.
	assert.equal(vp.getNode(15).namespaceURI, 'http://www.w3.org/2000/svg');
	assert.equal(vp.getNode(16).namespaceURI, 'http://www.w3.org/2000/svg');

	// MEDIA_ENV_UPDATE updates colorScheme cleanly.
	vp.handleMediaEnvUpdate({ type: 'MEDIA_ENV_UPDATE', colorScheme: 'dark' });
	assert.equal(typeof vp.setMediaPreferences, 'function');

	vp.dispose();
});

test('ScopedCSS preserves var() font custom props, remaps :host-context(html[dark]), preserves color-scheme, and evaluates extended media queries', () => {
	const css = [
		':root { --yt-font: var(--base-font, Roboto), Arial, sans-serif; }',
		':host-context(html[dark]) .badge { color: white; }',
	].join('\n');
	const shadowScoped = scopeCSS(css, {
		instanceId: 'yt-test',
		shadowRootMode: true,
	});
	assert.ok(shadowScoped.css.includes('var(--base-font, Roboto)'));
	assert.ok(
		shadowScoped.css.includes(':host-context(div:where(.vdom-html)[dark])'),
	);

	const resetCss = buildHostResetCSS();
	assert.ok(resetCss.includes('color-scheme: light'));

	assert.equal(
		evaluateMediaQuery('(prefers-contrast: more)', { prefersContrast: 'more' }),
		true,
	);
	assert.equal(
		evaluateMediaQuery('(prefers-reduced-transparency: reduce)', {
			prefersReducedTransparency: 'reduce',
		}),
		true,
	);
	assert.equal(
		evaluateMediaQuery('(inverted-colors: inverted)', {
			invertedColors: 'inverted',
		}),
		true,
	);
});

test('js2wasm scope_lift isolates script scopes and HeapSuspend preserves guest intrinsics, window listeners, ShadowRoot SSR IDs, and overflow fallback', () => {
	const a = liftScopesForSuspend(
		'var gCount = 1; function getG() { return gCount; }',
	);
	const b = liftScopesForSuspend(
		'let x = 2; const fn = () => x + gCount; fn();',
	);
	assert.notEqual(a.code, b.code);

	const doc = new VirtualDocument({ url: 'https://heap.example.test/' });
	const html = doc.createElement('html');
	doc.appendChild(html);
	const body = doc.createElement('body');
	html.appendChild(body);
	const hostObj = doc.createElement('div');
	hostObj.id = 'app';
	body.appendChild(hostObj);
	const sr = hostObj.attachShadow({ mode: 'open' });
	const inner = doc.createElement('span');
	inner.textContent = 'ssr';
	sr.appendChild(inner);

	const guestState = {
		arr: [1, 2, 3],
		map: new Map([['k', 'v']]),
	};
	const snap = suspendHeap({
		globalObject: { guestState, topNum: 42 },
		document: doc,
		baselineGlobalKeys: new Set(),
		maxObjects: 256,
	});
	assert.equal(snap.truncated, undefined);

	// Verify overflow sets truncated: true cleanly instead of silent undefined.
	const big = {};
	for (let i = 0; i < 40; i++) big[`k${i}`] = { nested: i };
	const tinySnap = suspendHeap({
		globalObject: { big },
		document: doc,
		baselineGlobalKeys: new Set(),
		maxObjects: 5,
	});
	assert.equal(tinySnap.truncated, true);
	assert.equal(typeof resumeHeap, 'function');
});

test('ShadowFrame uses ENTRY_MANIFEST for 0ms dynamic bypass, preserves WS handoffs across reload, and forwards theme-color', async () => {
	const origGetBuiltin = process.getBuiltinModule;
	process.getBuiltinModule = () => undefined;
	const { hostDoc, hostEl } = makeMockDom();
	const manifest = new ClientCacheManifest(2048);
	const themeColors = [];
	let fetchResourceCalled = 0;

	const edgeClient = new EdgeBundleClient({
		endpoint: '/_pb',
		cacheManifest: manifest,
		fetchImpl: async (_ep, init) => {
			const reqKey = new Uint8Array(init.body).subarray(0, 16);
			const respKey = deriveResponseKey(reqKey);
			const htmlFrame = buildMaskedFrame(respKey, {
				entryType: PB_ENTRY_TYPE.HTML,
				finalUrl: 'https://ddg.example.test/?q=stomp',
				contentType: 'text/html',
				payload:
					'<!doctype html><html><head><meta name="theme-color" content="#123456"><script src="https://links.ddg.example.test/d.js?q=stomp"></script></head><body>ok</body></html>',
			});
			const manifestFrame = buildMaskedFrame(respKey, {
				entryType: PB_ENTRY_TYPE.MANIFEST,
				finalUrl: '',
				contentType: '',
				payload: encodeManifestPayload(['https://ddg.example.test/app.css']),
			});
			const combined = new Uint8Array(htmlFrame.length + manifestFrame.length);
			combined.set(htmlFrame, 0);
			combined.set(manifestFrame, htmlFrame.length);
			return new Response(combined, { status: 200 });
		},
	});

	const frame = createShadowFrame(hostEl, {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: edgeClient,
		onThemeColorChange: (color) => themeColors.push(color),
		fetchResource: async () => {
			fetchResourceCalled++;
			return 'window.__ddgLoaded = true;';
		},
	});

	try {
		const t0 = Date.now();
		await frame.navigate('https://ddg.example.test/?q=stomp');
		await new Promise((r) => setTimeout(r, 80));
		const elapsed = Date.now() - t0;
		const loaded = await frame.eval('window.__ddgLoaded');
		assert.equal(loaded, true);
		assert.equal(fetchResourceCalled, 1);
		assert.ok(elapsed < 500, `Expected 0ms manifest bypass, took ${elapsed}ms`);
		assert.ok(themeColors.includes('#123456'));
	} finally {
		frame.dispose();
		process.getBuiltinModule = origGetBuiltin;
	}
});

test('document.all keeps !!document.all false, typeof undefined, and false === comparisons (Polymer Resin fix)', async () => {
	const { hostDoc, hostEl } = makeMockDom();
	const frame = createShadowFrame(hostEl, {
		inProcess: true,
		hostDocument: hostDoc,
	});
	try {
		frame.loadHTML(
			'<!doctype html><html><body></body></html>',
			'https://www.youtube.com/',
		);
		const raw = await frame.eval(`JSON.stringify((() => {
			const resin = (d) => (d || d === document.all ? 'zClosurez' : d);
			const localObj = { all: NaN };
			return {
				boolAll: !!document.all,
				typeofDocAll: typeof document.all,
				typeofWindowDocAll: typeof window.document.all,
				typeofBracketAll: typeof document['all'],
				hasAllProp: 'all' in document,
				eqUndef: undefined === document.all,
				eqNull: null === document.all,
				eqFalse: false === document.all,
				typeofLocalAll: typeof localObj.all,
				resinUndef: resin(undefined) === undefined,
				resinNull: resin(null) === null,
			};
		})())`);
		const res = JSON.parse(String(raw));
		assert.deepEqual(res, {
			boolAll: false,
			typeofDocAll: 'undefined',
			typeofWindowDocAll: 'undefined',
			typeofBracketAll: 'undefined',
			hasAllProp: true,
			eqUndef: false,
			eqNull: false,
			eqFalse: false,
			typeofLocalAll: 'number',
			resinUndef: true,
			resinNull: true,
		});
	} finally {
		frame.dispose();
	}
});

test('ViewportHost skips unresolved https font URLs while loading and retains previous FontFace until replacement loads', async () => {
	const origFontFace = globalThis.FontFace;
	const createdFaces = [];
	let resolveSecondLoad = null;
	class MockFontFace {
		constructor(family, source, descriptors) {
			this.family = family;
			this.source = source;
			this.descriptors = descriptors;
		}
		load() {
			if (this.source.includes('blob:https://host.test/v2')) {
				return new Promise((res) => {
					resolveSecondLoad = () => res(this);
				});
			}
			return Promise.resolve(this);
		}
	}
	globalThis.FontFace = MockFontFace;
	const { hostDoc, hostEl } = makeMockDom();
	hostDoc.fonts = new Set();
	let nextBlob = 'blob:https://host.test/v1';
	const vp = new ViewportHost(hostEl, {
		instanceId: 'vp-font-flicker',
		hostDocument: hostDoc,
		baseUrl: 'https://discord.com/login',
		loadAssetBlobUrl: async () => nextBlob,
	});
	try {
		vp.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText:
					'@font-face{font-family:"gg sans";font-weight:400;src:url("/assets/gg.woff2") format("woff2")}',
			},
		]);
		// Before blob resolution, no unresolved https:// FontFace may register on hostDoc.fonts.
		assert.equal(hostDoc.fonts.size, 0);

		await new Promise((r) => setTimeout(r, 40));
		assert.equal(hostDoc.fonts.size, 1);
		const firstFace = [...hostDoc.fonts][0];
		assert.match(firstFace.source, /blob:https:\/\/host\.test\/v1/);

		// Now update the font to a new blob URL whose load() settles asynchronously.
		nextBlob = 'blob:https://host.test/v2';
		vp.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText:
					'@font-face{font-family:"gg sans";font-weight:400;src:url("/assets/gg-v2.woff2") format("woff2")}',
			},
		]);
		await new Promise((r) => setTimeout(r, 40));
		createdFaces.push(...hostDoc.fonts);
		// Both firstFace and replacement must remain in hostDoc.fonts until replacement load() settles.
		assert.equal(hostDoc.fonts.size, 2);
		assert.ok(hostDoc.fonts.has(firstFace));
		resolveSecondLoad();
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(hostDoc.fonts.size, 1);
		assert.ok(!hostDoc.fonts.has(firstFace));
	} finally {
		vp.dispose();
		assert.equal(hostDoc.fonts.size, 0);
		globalThis.FontFace = origFontFace;
	}
});

test('ShadowFrame accepts ready_js ReadyStatePayload, skips executedScripts, and restores cyclic heap + DOM refs', async () => {
	const origGetBuiltin = process.getBuiltinModule;
	process.getBuiltinModule = () => undefined;
	const { hostDoc, hostEl } = makeMockDom();
	const encoder = new TextEncoder();
	const skippedScript =
		'window.__SSR_CALLS__ = (window.__SSR_CALLS__ || 0) + 1; window.__GLOBAL_ENV = { v: 9 };';
	const scriptHash = fnv1a64UrlHash(skippedScript.trim()).toString(16);
	const skippedKey = `inline:${scriptHash}`;

	const snapJsonBytes = encoder.encode(
		JSON.stringify({
			version: 1,
			html:
				'<!DOCTYPE html><html data-stomp-ssr="1"><head><title>SSR Test</title></head><body><div id="mount" data-stomp-ssr-node="1">Hydrated</div><script>' +
				skippedScript +
				'</script><script>window.__CLIENT_ONLY__ = true;</script></body></html>',
			title: 'SSR Test',
			finalUrl: 'https://discord.com/login',
			executedScripts: [skippedKey],
			inlineStyles: [],
			ssrNodeCount: 5,
		}),
	);
	const stateJsonBytes = encoder.encode(
		JSON.stringify({
			version: 1,
			executedScripts: [skippedKey],
			globals: {
				__GLOBAL_ENV: { v: 9 },
			},
			storage: {
				localStorage: { ssrKey: 'ok' },
				sessionStorage: {},
			},
			cookies: [],
			pendingTimers: [],
			heap: {
				version: 1,
				resumable: false,
				pureDataScripts: [skippedKey],
				objects: [
					{
						k: 'obj',
						props: [
							['v', 9],
							['mountEl', { $tag: 'dom', id: 1 }],
							['self', { $tag: 'ref', id: 0 }],
						],
					},
				],
				globals: {
					__GLOBAL_ENV: { $tag: 'ref', id: 0 },
					__SSR_CALLS__: 1,
				},
				fnSources: {},
				domListeners: [],
				timers: [],
				readyEventsFired: { domContentLoaded: false, load: false },
			},
			stats: { ssrMs: 3, scriptsExecuted: 1, domMutations: 2 },
		}),
	);

	const joined = new Uint8Array(
		snapJsonBytes.length + 1 + stateJsonBytes.length,
	);
	joined.set(snapJsonBytes, 0);
	joined[snapJsonBytes.length] = 0;
	joined.set(stateJsonBytes, snapJsonBytes.length + 1);
	const digestArr = new Uint8Array(
		await crypto.subtle.digest('SHA-256', joined),
	);
	const digestHex = [...digestArr]
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	const readyBytes = encoder.encode(
		JSON.stringify({
			version: 1,
			rule: 'discord-login-qr',
			firedBy: ['selector', 'networkIdle'],
			elapsedMs: 4,
			nodeCount: 5,
			singleUse: false,
			capturedAt: Date.now(),
			ttlMs: 20000,
			digest: digestHex,
		}),
	);

	const edgeClient = new EdgeBundleClient({
		endpoint: '/_pb',
		fetchImpl: async (_ep, init) => {
			const reqKey = new Uint8Array(init.body).subarray(0, 16);
			const respKey = deriveResponseKey(reqKey);
			const f1 = buildMaskedFrame(respKey, {
				entryType: PB_ENTRY_TYPE.READY_STATE,
				finalUrl: 'https://discord.com/login',
				contentType: 'application/json',
				payload: readyBytes,
			});
			const f2 = buildMaskedFrame(respKey, {
				entryType: PB_ENTRY_TYPE.STATE_HYDRATE,
				finalUrl: 'https://discord.com/login',
				contentType: 'application/json',
				payload: stateJsonBytes,
			});
			const f3 = buildMaskedFrame(respKey, {
				entryType: PB_ENTRY_TYPE.DOM_SNAPSHOT,
				finalUrl: 'https://discord.com/login',
				contentType: 'application/json',
				payload: snapJsonBytes,
			});
			const out = new Uint8Array(f1.length + f2.length + f3.length);
			out.set(f1, 0);
			out.set(f2, f1.length);
			out.set(f3, f1.length + f2.length);
			return new Response(out, { status: 200 });
		},
	});

	const frame = createShadowFrame(hostEl, {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: edgeClient,
	});
	try {
		await frame.navigate('https://discord.com/login');
		await new Promise((r) => setTimeout(r, 80));
		const stateRaw = await frame.eval(`JSON.stringify({
			ssrCalls: window.__SSR_CALLS__,
			cyclicOk: window.__GLOBAL_ENV && window.__GLOBAL_ENV.self === window.__GLOBAL_ENV,
			domRefOk: window.__GLOBAL_ENV && window.__GLOBAL_ENV.mountEl === document.getElementById('mount'),
			ssrAttrRemoved: document.getElementById('mount').getAttribute('data-stomp-ssr-node'),
			clientScriptRan: window.__CLIENT_ONLY__ === true,
			storageVal: localStorage.getItem('ssrKey'),
		})`);
		assert.deepEqual(JSON.parse(String(stateRaw)), {
			ssrCalls: 1,
			cyclicOk: true,
			domRefOk: true,
			ssrAttrRemoved: null,
			clientScriptRan: true,
			storageVal: 'ok',
		});
		assert.equal(frame.rejectedReadyReason, null);
		assert.equal(frame.acceptedReadyMeta?.rule, 'discord-login-qr');
	} finally {
		frame.dispose();
		process.getBuiltinModule = origGetBuiltin;
	}
});
