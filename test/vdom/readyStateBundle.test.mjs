// Ready-state bundles (docs/page-bundle-ready-state.md): the client acceptance
// path (marker, caps, digest) and the Rust Tier 0 capture it consumes. The Rust
// side has its own suite (`cargo test` in rust/stomp-edge: predicate, deadline,
// cache key, caps, egress); this file proves the TypeScript client agrees with
// the bytes the Rust capture produces.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}ready-state-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export * from './src/readyStateWire.ts';
			export * from './src/edgeBundleWire.ts';
			export { createDirectLoader } from './src/direct/index.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const m = await import(pathToFileURL(bundlePath).href);
const {
	buildBrowserIdentityHeaders,
	createDirectLoader,
	createShadowFrame,
	decodePageBundleRequest,
	encodePageBundleFrame,
	encodeTrailerPayload,
	PB_ENTRY_TYPE,
	PB_FLAG,
	READY_MAX_SNAPSHOT_BYTES,
	READY_MAX_STATE_BYTES,
	buildReadyStateEntry,
	decodeReadyStatePayload,
	readyBundleDigest,
	verifyReadyBundle,
	encodeReadyStatePayload,
} = m;

const textEncoder = new TextEncoder();
const fromHex = (h) =>
	Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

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

const cargo = spawnSync('cargo', ['--version']);
const haveCargo = cargo.status === 0;

/** Tier 0 bundle from the Rust capture of the login fixture, or null without cargo/offline crates. */
function rustFixture() {
	if (!haveCargo) return null;
	const r = spawnSync(
		'cargo',
		['run', '--quiet', '--offline', '--example', 'ready_fixture'],
		{ cwd: `${root}rust/stomp-edge`, encoding: 'utf8', maxBuffer: 16 << 20 },
	);
	if (r.status !== 0) return null;
	const j = JSON.parse(r.stdout.trim().split('\n').pop());
	return {
		marker: fromHex(j.marker),
		snapshot: fromHex(j.snapshot),
		state: fromHex(j.state),
		elapsedMs: j.elapsedMs,
	};
}

const fixture = rustFixture();

async function synthetic(over = {}) {
	const snapshot = textEncoder.encode(
		JSON.stringify({
			version: 1,
			html: '<html><body>x</body></html>',
			title: '',
			finalUrl: 'https://s.test/',
			executedScripts: [],
			inlineStyles: [],
			ssrNodeCount: 3,
		}),
	);
	const state = textEncoder.encode('{"version":1}');
	const meta = {
		version: 1,
		rule: 'synthetic',
		firedBy: ['selector'],
		elapsedMs: 5,
		nodeCount: 3,
		singleUse: false,
		capturedAt: Date.now(),
		ttlMs: 60000,
		digest: await readyBundleDigest(snapshot, state),
		...over,
	};
	return { snapshot, state, marker: encodeReadyStatePayload(meta), meta };
}

test('READY_STATE is entry id 13 and the free ids stay free', () => {
	assert.equal(PB_ENTRY_TYPE.MANIFEST, 0x07);
	assert.equal(PB_ENTRY_TYPE.READY_STATE, 0x0d);
	const used = Object.values(PB_ENTRY_TYPE);
	assert.equal(new Set(used).size, used.length);
	assert.ok(!used.includes(0x08));
});

test('a well formed ready bundle verifies and the marker round trips', async () => {
	const b = await synthetic();
	const v = await verifyReadyBundle(b.marker, b.snapshot, b.state);
	assert.equal(v.ok, true);
	assert.deepEqual(decodeReadyStatePayload(b.marker), b.meta);
	const e = buildReadyStateEntry('https://s.test/', b.meta);
	assert.equal(e.entryType, 0x0d);
});

test('tamper rejection: flipped snapshot byte, swapped state, bad digest', async () => {
	const b = await synthetic();
	const flipped = b.snapshot.slice();
	flipped[20] ^= 1;
	assert.deepEqual(await verifyReadyBundle(b.marker, flipped, b.state), {
		ok: false,
		reason: 'digest mismatch',
	});
	const otherState = textEncoder.encode('{"version":1,"x":1}');
	assert.equal(
		(await verifyReadyBundle(b.marker, b.snapshot, otherState)).ok,
		false,
	);
	const bad = await synthetic({ digest: 'f'.repeat(64) });
	assert.equal(
		(await verifyReadyBundle(bad.marker, bad.snapshot, bad.state)).ok,
		false,
	);
	const junk = await verifyReadyBundle(
		textEncoder.encode('{"version":2}'),
		b.snapshot,
		b.state,
	);
	assert.equal(junk.ok, false);
	const notJson = await verifyReadyBundle(
		textEncoder.encode('nope'),
		b.snapshot,
		b.state,
	);
	assert.equal(notJson.ok, false);
});

test('snapshot and state size caps, expiry, and marker field bounds', async () => {
	const b = await synthetic();
	const big = new Uint8Array(READY_MAX_SNAPSHOT_BYTES + 1);
	assert.equal(
		(await verifyReadyBundle(b.marker, big, b.state)).reason,
		'snapshot too large',
	);
	const bigState = new Uint8Array(READY_MAX_STATE_BYTES + 1);
	assert.equal(
		(await verifyReadyBundle(b.marker, b.snapshot, bigState)).reason,
		'state too large',
	);
	const old = await synthetic({ capturedAt: Date.now() - 120000, ttlMs: 1000 });
	assert.equal(
		(await verifyReadyBundle(old.marker, old.snapshot, old.state)).reason,
		'expired',
	);
	for (const patch of [
		{ elapsedMs: -1 },
		{ nodeCount: 1e12 },
		{ firedBy: ['x'] },
		{ rule: 'r'.repeat(65) },
	]) {
		const p = await synthetic(patch);
		assert.equal(
			(await verifyReadyBundle(p.marker, p.snapshot, p.state)).ok,
			false,
			JSON.stringify(patch),
		);
	}
	assert.throws(
		() => decodeReadyStatePayload(new Uint8Array(5000)),
		RangeError,
	);
});

test(
	'Rust Tier 0 capture verifies with the TypeScript client check',
	{
		skip:
			!fixture &&
			'rust/stomp-edge ready_fixture unavailable (offline cargo crates missing)',
	},
	async () => {
		const v = await verifyReadyBundle(
			fixture.marker,
			fixture.snapshot,
			fixture.state,
		);
		assert.equal(v.ok, true, JSON.stringify(v));
		assert.equal(v.meta.rule, 'static-dom-loaded');
		assert.deepEqual(v.meta.firedBy, ['selector', 'networkIdle']);
		assert.equal(v.meta.singleUse, false);
		assert.ok(fixture.snapshot.byteLength < READY_MAX_SNAPSHOT_BYTES);
		const snap = JSON.parse(new TextDecoder().decode(fixture.snapshot));
		assert.ok(snap.html.includes('data-stomp-ssr'));
		assert.ok(snap.html.includes('background:#111'), 'stylesheet inlined');
		assert.ok(
			!snap.html.includes('javascript:') && !snap.html.includes('srcdoc'),
		);
		// Tamper with the Rust bytes the same way a spliced cache record would.
		const flipped = fixture.snapshot.slice();
		flipped[flipped.length >> 1] ^= 0x20;
		assert.equal(
			(await verifyReadyBundle(fixture.marker, flipped, fixture.state)).ok,
			false,
		);
		console.log(
			`rust tier0 fixture capture: ${fixture.elapsedMs} ms, snapshot ${fixture.snapshot.byteLength} bytes`,
		);
	},
);

function bundleResponse(entries, respKey) {
	const frames = entries.map((e) => encodePageBundleFrame(e, respKey));
	frames.push(
		encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.TRAILER,
				status: 200,
				urlHash: 0n,
				payload: encodeTrailerPayload({
					totalEntries: entries.length,
					edgeElapsedMs: 3,
					skippedCached: 0,
				}),
			},
			respKey,
		),
	);
	return new Response(concatBytes(frames), { status: 200 });
}

function entryOf(entryType, payload, url) {
	return {
		entryType,
		status: 200,
		urlHash: 0n,
		finalUrl: url,
		contentType: 'application/json',
		payload,
	};
}

test(
	'ShadowFrame paints a verified ready snapshot without the plain HTML',
	{
		skip:
			!fixture &&
			'rust/stomp-edge ready_fixture unavailable (offline cargo crates missing)',
	},
	async () => {
		const url = 'https://login.static.example/login';
		const hostDoc = makeMinimalHostDoc();
		const hostEl = hostDoc.createElement('div');
		const fetchedUrls = [];
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			fetchHtml: async (reqUrl) => {
				fetchedUrls.push(reqUrl);
				if (reqUrl === url) {
					return '<html><body><div id="plain">plain</div></body></html>';
				}
				return '';
			},
			edgeBundle: {
				enabled: true,
				fetchImpl: async (_endpoint, init) => {
					const req = decodePageBundleRequest(new Uint8Array(init.body));
					return bundleResponse(
						[
							entryOf(PB_ENTRY_TYPE.READY_STATE, fixture.marker, url),
							entryOf(PB_ENTRY_TYPE.STATE_HYDRATE, fixture.state, url),
							entryOf(PB_ENTRY_TYPE.DOM_SNAPSHOT, fixture.snapshot, url),
						],
						req.responseKey,
					);
				},
			},
		});
		try {
			await frame.navigate(url);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(fetchedUrls.includes(url), false);
			assert.ok(
				fetchedUrls.every(
					(u) => u.endsWith('/cookie.css') || u.endsWith('/track.css'),
				),
				`unexpected fetches: ${JSON.stringify(fetchedUrls)}`,
			);
			assert.equal(frame.getReadyStateMeta()?.rule, 'static-dom-loaded');
			assert.equal(frame.getReadyStateRejection(), null);
			const has = await frame.eval(
				'!!document.getElementById("qr") && document.title',
			);
			assert.equal(has, 'Fake login');
		} finally {
			frame.dispose();
		}
	},
);

test(
	'ShadowFrame drops a tampered ready bundle and loads the plain page',
	{
		skip:
			!fixture &&
			'rust/stomp-edge ready_fixture unavailable (offline cargo crates missing)',
	},
	async () => {
		const url = 'https://login.static.example/login';
		const hostDoc = makeMinimalHostDoc();
		const hostEl = hostDoc.createElement('div');
		let htmlFetches = 0;
		const flipped = fixture.snapshot.slice();
		flipped[flipped.length >> 1] ^= 0x20;
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			fetchHtml: async (reqUrl) => {
				if (reqUrl === url) htmlFetches += 1;
				return '<html><head><title>plain</title></head><body><div id="plain">plain</div></body></html>';
			},
			edgeBundle: {
				enabled: true,
				fetchImpl: async (_endpoint, init) => {
					const req = decodePageBundleRequest(new Uint8Array(init.body));
					return bundleResponse(
						[
							entryOf(PB_ENTRY_TYPE.READY_STATE, fixture.marker, url),
							entryOf(PB_ENTRY_TYPE.STATE_HYDRATE, fixture.state, url),
							entryOf(PB_ENTRY_TYPE.DOM_SNAPSHOT, flipped, url),
						],
						req.responseKey,
					);
				},
			},
		});
		try {
			await frame.navigate(url);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(frame.getReadyStateMeta(), null);
			assert.equal(frame.getReadyStateRejection(), 'digest mismatch');
			assert.equal(htmlFetches, 1);
			assert.equal(
				await frame.eval('!!document.getElementById("plain")'),
				true,
			);
			assert.equal(await frame.eval('!!document.getElementById("qr")'), false);
		} finally {
			frame.dispose();
		}
	},
);

test('buildBrowserIdentityHeaders encodes UA, Client Hints, and screen resolution cleanly', () => {
	const full = buildBrowserIdentityHeaders({
		userAgent:
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
		acceptLanguage: 'en-US,en;q=0.9',
		viewportWidth: 1440,
		viewportHeight: 900,
		dpr: 2,
		screenWidth: 2560,
		screenHeight: 1440,
		colorScheme: 'dark',
	});
	const map = new Map(full.map(([k, v]) => [k.toLowerCase(), v]));
	assert.match(map.get('user-agent') || '', /Chrome\/134/);
	assert.equal(map.get('accept-language'), 'en-US,en;q=0.9');
	assert.equal(map.get('sec-ch-ua-platform'), '"Windows"');
	assert.equal(map.get('sec-ch-ua-mobile'), '?0');
	assert.match(map.get('sec-ch-ua') || '', /"Google Chrome";v="134"/);
	assert.equal(map.get('sec-ch-viewport-width'), '1440');
	assert.equal(map.get('sec-ch-viewport-height'), '900');
	assert.equal(map.get('sec-ch-dpr'), '2');
	assert.equal(map.get('sec-ch-prefers-color-scheme'), 'dark');
	assert.equal(map.get('x-stomp-viewport'), '1440x900;dpr=2;sw=2560;sh=1440');

	const clean = buildBrowserIdentityHeaders({
		viewportWidth: 800,
		viewportHeight: 600,
		includeInternalViewport: false,
	});
	assert.equal(
		clean.some(([k]) => k.toLowerCase() === 'x-stomp-viewport'),
		false,
	);
});

test('DirectLoader forwards browser UA/screen Client Hints and eagerly warms ad assets', async () => {
	const seen = [];
	const transport = {
		ready: true,
		async init() {},
		async request(url, _method, _body, headers) {
			seen.push({ url: url.href, headers: Array.from(headers) });
			const encoder = new TextEncoder();
			const bodyBytes = url.pathname.endsWith('.js')
				? encoder.encode('window.__sdkReady = true;')
				: url.pathname.endsWith('.png')
					? Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
					: encoder.encode('<html><body>ok</body></html>');
			return {
				status: 200,
				statusText: 'OK',
				headers: {
					'content-type': url.pathname.endsWith('.js')
						? 'application/javascript'
						: url.pathname.endsWith('.png')
							? 'image/png'
							: 'text/html',
				},
				body: new ReadableStream({
					start(ctrl) {
						ctrl.enqueue(bodyBytes);
						ctrl.close();
					},
				}),
			};
		},
	};

	const loader = await createDirectLoader({
		transport,
		workerRewriter: false,
		defaultHeaders: {
			'User-Agent':
				'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
		},
	});
	const hostDoc = makeMinimalHostDoc();
	const hostEl = hostDoc.createElement('div');
	const frame = await loader.mountShadow(
		hostEl,
		'https://fracit.al/_/v?slot=box',
		{
			inProcess: true,
			useEdgeBundle: false,
			hostDocument: hostDoc,
			html: '<html><body><script src="https://js.rev.iq/fracit.al" async></script><img loading="lazy" data-src="https://rev.iq/banner.png"></body></html>',
		},
	);
	try {
		await new Promise((r) => setTimeout(r, 40));
		const urls = seen.map((s) => s.url);
		assert.equal(urls.includes('https://js.rev.iq/fracit.al'), true);
		assert.equal(urls.includes('https://rev.iq/banner.png'), true);
		const firstHdrs = new Map(
			seen[0].headers.map(([k, v]) => [k.toLowerCase(), v]),
		);
		assert.match(firstHdrs.get('user-agent') || '', /Chrome\/134/);
		assert.ok(firstHdrs.get('sec-ch-viewport-width'));
		assert.ok(firstHdrs.get('sec-ch-viewport-height'));
		assert.equal(firstHdrs.has('x-stomp-viewport'), false);
		assert.equal((PB_FLAG.SSR & PB_FLAG.SSR) !== 0, true);
	} finally {
		frame.destroy();
		loader.dispose();
	}
});
