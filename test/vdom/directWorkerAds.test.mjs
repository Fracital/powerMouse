import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let direct;
let shadowMod;
const frames = [];

// Replaces ShadowFrame with a recorder so mountShadow's wiring is observable.
const stubShadowFrame = {
	name: 'stub-shadow-frame',
	setup(build) {
		build.onResolve({ filter: /vdom\/ShadowFrame$/ }, () => ({
			path: 'stub-shadow-frame',
			namespace: 'stub',
		}));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			loader: 'js',
			contents: `
				export function createShadowFrame(container, options) {
					const frame = {
						container, options, loaded: [], posted: [], disposed: false,
						loadHTML(html, url) { frame.loaded.push({ html, url }); },
						postMessage(d, o) { frame.posted.push([d, o]); },
						dispose() { frame.disposed = true; },
					};
					(globalThis.__directAdsFrames ||= []).push(frame);
					return frame;
				}
			`,
		}));
	},
};

function makeTransport(log, responses = {}) {
	return {
		ready: true,
		async init() {},
		async request(url, method, body, headers) {
			log.push({ url: url.href, method, headers });
			const r = responses[url.href] ?? {
				status: 200,
				headers: [['content-type', 'text/html']],
				body: '<html></html>',
			};
			return {
				status: r.status,
				statusText: 'OK',
				headers: r.headers,
				body:
					typeof r.body === 'string'
						? new TextEncoder().encode(r.body)
						: r.body,
			};
		},
	};
}

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'direct-ads-'));
	const out = join(tempDir, 'direct.mjs');
	const shadowOut = join(tempDir, 'shadowFrame.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [resolve(process.cwd(), 'src/direct/index.ts')],
			outfile: out,
			bundle: true,
			format: 'esm',
			platform: 'node',
			logLevel: 'silent',
			external: ['node:*'],
			plugins: [stubShadowFrame],
		}),
		esbuild.build({
			entryPoints: [resolve(process.cwd(), 'src/vdom/ShadowFrame.ts')],
			outfile: shadowOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			logLevel: 'silent',
			external: ['node:*'],
		}),
	]);
	globalThis.__directAdsFrames = frames;
	direct = await import(pathToFileURL(out).href);
	shadowMod = await import(pathToFileURL(shadowOut).href);
});

after(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

const container = { nodeType: 1 };
const AD = 'https://fracit.al/_/v?slot=x';

async function mount(loaderOpts = {}, mountOpts = {}, responses = {}) {
	const log = [];
	const loader = await direct.createDirectLoader({
		transport: makeTransport(log, responses),
		workerRewriter: false,
		defaultHeaders: { 'X-Real-IP': '203.0.113.7' },
		...loaderOpts,
	});
	frames.length = 0;
	const df = await loader.mountShadow(container, AD, mountOpts);
	return { loader, df, log, frame: frames[0] };
}

describe('DirectLoader.mountShadow worker-ad fixes', () => {
	test('1. fetchBinaryResource rides the transport with status, headers, bytes, X-Real-IP and cache', async () => {
		const png = new Uint8Array([137, 80, 78, 71]);
		const img = 'https://tpc.googlesyndication.com/ad.png';
		const { frame, log } = await mount(
			{},
			{},
			{
				[img]: {
					status: 206,
					headers: [
						['content-type', 'image/png'],
						['cache-control', 'max-age=60'],
					],
					body: png,
				},
			},
		);
		assert.equal(typeof frame.options.fetchBinaryResource, 'function');
		const res = await frame.options.fetchBinaryResource(img);
		assert.equal(res.status, 206);
		assert.equal(res.headers['content-type'], 'image/png');
		assert.deepEqual([...res.body], [...png]);
		const hit = log.find((l) => l.url === img);
		assert.ok(
			hit.headers.some(([k, v]) => k === 'X-Real-IP' && v === '203.0.113.7'),
		);
		// second GET is served from DirectCache (no new transport request)
		await frame.options.fetchBinaryResource(img);
		assert.equal(log.filter((l) => l.url === img).length, 1);
		// returned body is a copy so transferring it cannot corrupt the cache
		res.body.fill(0);
		const again = await frame.options.fetchBinaryResource(img);
		assert.deepEqual([...again.body], [...png]);
	});

	test('2. frameBridge and onFrameMessage are forwarded to ShadowFrame', async () => {
		const got = [];
		const { frame, df } = await mount({
			frameBridge: '__frAdBridge',
			onFrameMessage: (data, f) => got.push([data, f]),
		});
		assert.equal(frame.options.frameBridge, '__frAdBridge');
		frame.options.onFrameMessage({ __frAd: true, state: 'playing' });
		assert.equal(got.length, 1);
		assert.equal(got[0][0].state, 'playing');
		assert.equal(got[0][1], df);
	});

	test('2b. per-mount frameBridge/onFrameMessage override the loader defaults', async () => {
		const got = [];
		const { frame, df } = await mount(
			{ frameBridge: 'a', onFrameMessage: () => assert.fail('loader cb') },
			{ frameBridge: 'b', onFrameMessage: (d, f) => got.push([d, f]) },
		);
		assert.equal(frame.options.frameBridge, 'b');
		frame.options.onFrameMessage({ state: 'empty' });
		assert.equal(got[0][1], df);
	});

	test('2c. no bridge handler configured leaves onFrameMessage unset', async () => {
		const { frame } = await mount();
		assert.equal(frame.options.onFrameMessage, undefined);
	});

	test('3. onOpen forwards window.open ad clicks with resolved url, target, features', async () => {
		const opened = [];
		const { frame } = await mount({
			onOpen: (u, t, f) => opened.push([u, t, f]),
		});
		assert.equal(typeof frame.options.onOpen, 'function');
		frame.options.onOpen({
			url: '/click?x=1',
			target: '_blank',
			features: 'noopener',
			noopener: true,
			noreferrer: false,
		});
		assert.deepEqual(opened, [
			['https://fracit.al/click?x=1', '_blank', 'noopener'],
		]);
	});

	test('3b. onOpen is undefined when nobody listens', async () => {
		const { frame } = await mount();
		assert.equal(frame.options.onOpen, undefined);
	});

	test('4. isolation defaults to ad and can be overridden', async () => {
		const a = await mount();
		assert.equal(a.frame.options.isolation, 'ad');
		const b = await mount({}, { isolation: 'site' });
		assert.equal(b.frame.options.isolation, 'site');
	});

	test('4b. cookies persist across slots through DirectCookieJar', async () => {
		const { loader, frame } = await mount(
			{},
			{},
			{
				[AD]: {
					status: 200,
					headers: [
						['content-type', 'text/html'],
						['set-cookie', '__gpi=UID=abc; Path=/'],
						['set-cookie', 'httpOnlyThing=1; Path=/; HttpOnly'],
					],
					body: '<html></html>',
				},
			},
		);
		// HTTP cookies from the page response are seeded (httpOnly hidden from script)
		assert.equal(frame.options.initialCookies, '__gpi=UID=abc');
		// document.cookie writes inside the worker sync back to the jar
		frame.options.onCookieChange('__gads=ID=1', '__gads=ID=1; Path=/');
		frames.length = 0;
		const df2 = await loader.mountShadow(container, AD);
		const second = frames[0];
		assert.match(second.options.initialCookies, /__gads=ID=1/);
		assert.match(second.options.initialCookies, /__gpi=UID=abc/);
		assert.doesNotMatch(second.options.initialCookies, /httpOnlyThing/);
		assert.ok(df2);
	});

	test('4c. cookie string without raw attributes is ingested pair by pair', async () => {
		const { loader, frame } = await mount();
		frame.options.onCookieChange('a=1; b=2');
		frames.length = 0;
		await loader.mountShadow(container, AD);
		assert.match(frames[0].options.initialCookies, /a=1/);
		assert.match(frames[0].options.initialCookies, /b=2/);
	});

	test('mountShadow still loads html and destroy disposes the frame', async () => {
		const { df, frame } = await mount();
		assert.equal(frame.loaded.length, 1);
		assert.equal(frame.loaded[0].url, AD);
		df.postMessage({ x: 1 });
		assert.deepEqual(frame.posted[0], [{ x: 1 }, '*']);
		df.destroy();
		assert.equal(frame.disposed, true);
	});
});

describe('createWorkerGtag', () => {
	function fakeWorker() {
		const w = {
			msgs: [],
			terminated: false,
			postMessage(m) {
				w.msgs.push(m);
			},
			terminate() {
				w.terminated = true;
			},
		};
		return w;
	}

	test('installs dataLayer + gtag and forwards events to the worker', () => {
		const target = { location: { href: 'https://example.com/p' } };
		const worker = fakeWorker();
		const g = direct.createWorkerGtag({
			measurementId: 'G-TEST',
			target,
			worker,
		});
		assert.ok(Array.isArray(target.dataLayer));
		assert.equal(typeof target.gtag, 'function');
		// page_view sent automatically
		assert.equal(worker.msgs.length, 1);
		assert.equal(worker.msgs[0].event.name, 'page_view');
		assert.equal(worker.msgs[0].cfg.docLocation, 'https://example.com/p');
		target.gtag('event', 'ad_click', { slot: 'top' });
		assert.equal(worker.msgs[1].event.name, 'ad_click');
		assert.deepEqual(worker.msgs[1].event.params, { slot: 'top' });
		assert.equal(g.sent, 2);
		// config/js calls are queued to dataLayer but are not events
		target.gtag('js', new Date());
		target.gtag('config', 'G-TEST');
		assert.equal(worker.msgs.length, 2);
		assert.equal(target.dataLayer.length, 4);
		g.dispose();
		assert.equal(worker.terminated, true);
		assert.equal(target.gtag, undefined);
	});

	test('keeps an existing dataLayer and can skip page_view', () => {
		const existing = [['js', 1]];
		const target = { dataLayer: existing };
		const worker = fakeWorker();
		direct.createWorkerGtag({
			measurementId: 'G-T',
			target,
			worker,
			pageView: false,
		});
		assert.equal(target.dataLayer, existing);
		assert.equal(worker.msgs.length, 0);
	});

	test('falls back to a DirectLoader request when no Worker exists', async () => {
		const log = [];
		const loader = await direct.createDirectLoader({
			transport: makeTransport(log),
			workerRewriter: false,
		});
		const hadWorker = globalThis.Worker;
		globalThis.Worker = undefined;
		try {
			const target = {};
			const g = direct.createWorkerGtag({
				measurementId: 'G-FB',
				target,
				loader,
				pageView: false,
			});
			target.gtag('event', 'hit', { a: 1 });
			await new Promise((r) => setTimeout(r, 20));
			const req = log.find((l) =>
				l.url.includes('google-analytics.com/g/collect'),
			);
			assert.ok(req, 'collect request rides the loader transport');
			assert.match(req.url, /tid=G-FB/);
			assert.match(req.url, /en=hit/);
			assert.match(req.url, /ep\.a=1/);
			g.dispose();
		} finally {
			globalThis.Worker = hadWorker;
		}
	});
});

function createMinimalHostDocument() {
	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const styleMap = new Map();
		let textVal = '';
		const node = {
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: {
				get cssText() {
					return Array.from(styleMap.entries())
						.map(([k, v]) => `${k}: ${v}`)
						.join('; ');
				},
				set cssText(val) {
					styleMap.clear();
					for (const part of String(val).split(';')) {
						const idx = part.indexOf(':');
						if (idx === -1) continue;
						const k = part.slice(0, idx).trim();
						const v = part.slice(idx + 1).trim();
						if (k) styleMap.set(k, v);
					}
				},
				setProperty(name, value) {
					styleMap.set(name, String(value));
				},
				removeProperty(name) {
					styleMap.delete(name);
				},
				getPropertyValue(name) {
					return styleMap.get(name) ?? '';
				},
			},
			shadowRoot: null,
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				if (node.childNodes.length === 0) return textVal;
				return node.childNodes.map((c) => c.textContent ?? '').join('');
			},
			set textContent(v) {
				textVal = String(v ?? '');
				node.childNodes = [];
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			getAttribute(name) {
				return attrs.has(name) ? attrs.get(name) : null;
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				if (child.parentNode) child.parentNode.removeChild(child);
				const idx = node.childNodes.indexOf(ref);
				child.parentNode = node;
				if (idx === -1) node.childNodes.push(child);
				else node.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = node.childNodes.indexOf(child);
				if (idx !== -1) node.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			replaceChild(next, old) {
				const idx = node.childNodes.indexOf(old);
				if (idx !== -1) {
					if (next.parentNode) next.parentNode.removeChild(next);
					next.parentNode = node;
					old.parentNode = null;
					node.childNodes[idx] = next;
				}
				return old;
			},
			attachShadow({ mode }) {
				const sr = makeNode(11, '#shadow-root');
				sr.mode = mode;
				sr.host = node;
				return sr;
			},
			addEventListener() {},
			removeEventListener() {},
		};
		return node;
	}
	return {
		createElement: (tag) => makeNode(1, tag),
		createElementNS: (_ns, tag) => makeNode(1, tag),
		createTextNode: (text) => {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createComment: (text) => {
			const n = makeNode(8);
			n.textContent = text;
			return n;
		},
	};
}

describe('ShadowFrame frameBridge and top/parent postMessage', () => {
	test('delivers window[frameBridge](payload) and window.top/parent.postMessage to onFrameMessage', async () => {
		const hostDocument = createMinimalHostDocument();
		const hostEl = hostDocument.createElement('div');
		const received = [];
		const frame = shadowMod.createShadowFrame(hostEl, {
			url: 'https://fracit.al/_/v?slot=top',
			inProcess: true,
			isolation: 'ad',
			hostDocument,
			frameBridge: '__frAdBridge',
			onFrameMessage: (data, targetOrigin) => {
				received.push({ data, targetOrigin });
			},
		});
		try {
			await frame.loadHTML(
				`<!doctype html><html><body><script>
					window.__frAdBridge({ __frAd: true, via: 'bridge', state: 'playing' });
					window.top.postMessage({ __frAd: true, via: 'top', state: 'ended' }, '*');
					window.parent.postMessage({ __frAd: true, via: 'parent', state: 'click' }, 'https://host.example');
				</script></body></html>`,
				'https://fracit.al/_/v?slot=top',
			);
			assert.equal(received.length, 3);
			assert.deepEqual(received[0], {
				data: { __frAd: true, via: 'bridge', state: 'playing' },
				targetOrigin: undefined,
			});
			assert.deepEqual(received[1], {
				data: { __frAd: true, via: 'top', state: 'ended' },
				targetOrigin: '*',
			});
			assert.deepEqual(received[2], {
				data: { __frAd: true, via: 'parent', state: 'click' },
				targetOrigin: 'https://host.example',
			});
		} finally {
			frame.dispose();
		}
	});
});
