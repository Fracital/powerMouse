import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let ScopedCSS;
let VirtualDOM;
let ShadowFrameMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w28-perf-sweep-'));
	const outScoped = path.join(tmpDir, 'scoped.mjs');
	const outVdom = path.join(tmpDir, 'vdom.mjs');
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
			entryPoints: ['src/vdom/VirtualDOM.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outVdom,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/ShadowFrame.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outShadow,
		}),
	]);

	[ScopedCSS, VirtualDOM, ShadowFrameMod] = await Promise.all([
		import(pathToFileURL(outScoped).href),
		import(pathToFileURL(outVdom).href),
		import(pathToFileURL(outShadow).href),
	]);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('W28 ScopedCSS bug and perf fixes', () => {
	test('emits --vdom-rem for root font shorthand with vw/vh when scopeViewportUnits is true', () => {
		ScopedCSS.setScopedCssWasmEnabled(false);
		ScopedCSS.clearScopedCSSCache();
		const res = ScopedCSS.scopeCSS(
			'html { font: 400 2vw/1.5 sans-serif; } .box { padding: 1.5rem; }',
			{
				instanceId: 'w28-rem-vw',
				scopeViewportUnits: true,
				scopeRemUnits: true,
			},
		);
		assert.match(res.css, /font:\s*400 2cqw\/1\.5 sans-serif;/);
		assert.match(res.css, /--vdom-rem:\s*2cqw;/);
		assert.match(res.css, /calc\(1\.5 \* var\(--vdom-rem, 16px\)\)/);
	});

	test('null-prototype lookup tables do not leak Object.prototype properties', () => {
		assert.equal(ScopedCSS.resolveRootFontSizeForRem('toString'), 'toString');
		assert.equal(
			ScopedCSS.resolveRootFontSizeForRem('constructor'),
			'constructor',
		);
		assert.equal(ScopedCSS.resolveRootFontSizeForRem('medium'), '16px');

		const doc = new VirtualDOM.VirtualDocument('https://example.test/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const el1 = doc.createElement('constructor');
		const el2 = doc.createElement('toString');
		body.appendChild(el1);
		body.appendChild(el2);

		const engine = new ScopedCSS.ScopedStyleEngine('w28-proto');
		assert.equal(
			engine.getComputedStyle(el1).getPropertyValue('display'),
			'inline',
		);
		assert.equal(
			engine.getComputedStyle(el2).getPropertyValue('display'),
			'inline',
		);
	});

	test('evaluateMediaQuery handles classic and MQ Level 4 range queries accurately', () => {
		const env = {
			width: 1024,
			height: 768,
			colorScheme: 'dark',
			mediaType: 'screen',
		};
		assert.equal(
			ScopedCSS.evaluateMediaQuery(
				'(min-width: 768px) and (max-width: 1200px)',
				env,
			),
			true,
		);
		assert.equal(
			ScopedCSS.evaluateMediaQuery('(prefers-color-scheme: dark)', env),
			true,
		);
		assert.equal(
			ScopedCSS.evaluateMediaQuery('(prefers-color-scheme: light)', env),
			false,
		);
		assert.equal(
			ScopedCSS.evaluateMediaQuery('(600px <= width <= 1200px)', env),
			true,
		);
		assert.equal(ScopedCSS.evaluateMediaQuery('(width >= 1200px)', env), false);
		assert.equal(ScopedCSS.evaluateMediaQuery('(800px <= width)', env), true);
	});

	test('hasMediaRules detects light-dark() and skips redundant checks safely', () => {
		ScopedCSS.setScopedCssWasmEnabled(false);
		ScopedCSS.clearScopedCSSCache();
		const r1 = ScopedCSS.scopeCSS(
			'.a { color: #111; background: light-dark(#fff, #000); margin: 2REM; }',
			{ instanceId: 'w28-ld' },
		);
		assert.equal(r1.hasMediaRules, true);
		assert.match(r1.css, /calc\(2 \* var\(--vdom-rem, 16px\)\)/);

		const r2 = ScopedCSS.scopeCSS('.b { display: block; color: red; }', {
			instanceId: 'w28-nold',
		});
		assert.equal(r2.hasMediaRules, false);
	});

	test('ScopedStyleEngine tracks uncompiled sheets across nested reads, additions, and clear()', () => {
		const doc = new VirtualDOM.VirtualDocument('https://example.test/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const outer = doc.createElement('div');
		const inner = doc.createElement('span');
		inner.setAttribute('class', 'target');
		outer.appendChild(inner);
		body.appendChild(outer);

		const engine = new ScopedCSS.ScopedStyleEngine('w28-engine');
		engine.addStylesheet('.target { color: rgb(1, 2, 3); }');
		assert.equal(
			engine.getComputedStyle(inner).getPropertyValue('color'),
			'rgb(1, 2, 3)',
		);
		// Second read should hit compiled fast path and return identical style.
		assert.equal(
			engine.getComputedStyle(inner).getPropertyValue('color'),
			'rgb(1, 2, 3)',
		);
		// Adding a later stylesheet must mark uncompiled and override.
		engine.addStylesheet('.target { color: rgb(4, 5, 6); }');
		assert.equal(
			engine.getComputedStyle(inner).getPropertyValue('color'),
			'rgb(4, 5, 6)',
		);
		engine.clear();
		assert.equal(engine.getComputedStyle(inner).getPropertyValue('color'), '');
	});
});

function createMinimalHostContainer() {
	const makeEl = (tag) => {
		const attrs = new Map();
		const children = [];
		const el = {
			nodeType: 1,
			tagName: String(tag).toUpperCase(),
			localName: String(tag).toLowerCase(),
			className: '',
			style: {
				setProperty() {},
				removeProperty() {},
				getPropertyValue() {
					return '';
				},
			},
			textContent: '',
			parentNode: null,
			isConnected: true,
			childNodes: children,
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(k) {
				return attrs.has(k);
			},
			appendChild(c) {
				c.parentNode = el;
				children.push(c);
				return c;
			},
			insertBefore(c) {
				c.parentNode = el;
				children.push(c);
				return c;
			},
			removeChild(c) {
				const idx = children.indexOf(c);
				if (idx !== -1) children.splice(idx, 1);
				c.parentNode = null;
				return c;
			},
			addEventListener() {},
			removeEventListener() {},
			getBoundingClientRect() {
				return { x: 0, y: 0, left: 0, top: 0, width: 800, height: 600 };
			},
		};
		return el;
	};
	const hostDocument = {
		createElement: makeEl,
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
		createComment: (t) => ({ nodeType: 8, textContent: String(t) }),
		head: makeEl('head'),
		body: makeEl('body'),
		documentElement: makeEl('html'),
	};
	const container = makeEl('div');
	container.attachShadow = () => {
		const sr = makeEl('shadow-root');
		sr.adoptedStyleSheets = [];
		return sr;
	};
	return { container, hostDocument };
}

describe('W28 ShadowFrame asset queue and event forwarding', () => {
	test('drains 100+ queued asset fetches in priority order with O(1) cursor and compacts queues', async () => {
		const { container, hostDocument } = createMinimalHostContainer();
		const startedOrder = [];
		const resolvers = [];
		const frame = new ShadowFrameMod.ShadowFrame(container, {
			inProcess: true,
			hostDocument,
			url: 'https://assets.test/',
			fetchBinaryResource: async (url) => {
				startedOrder.push(url);
				return new Promise((resolve) => {
					resolvers.push(() =>
						resolve({
							status: 200,
							headers: { 'content-type': 'image/png' },
							body: new Uint8Array([1, 2, 3]),
						}),
					);
				});
			},
		});

		try {
			const maxConcurrent = ShadowFrameMod.resolveMaxConcurrentAssetFetches();
			const total = maxConcurrent + 60;
			const promises = [];
			// Fill all concurrent slots first, then queue normal + high priority tasks.
			for (let i = 0; i < total; i++) {
				const isHigh = i >= maxConcurrent + 40;
				const url = isHigh
					? `https://assets.test/font-${i}.woff2`
					: `https://assets.test/img-${i}.png`;
				promises.push(frame.enqueueBinaryFetch(url));
			}
			// Exactly maxConcurrent should be active right now.
			assert.equal(startedOrder.length, maxConcurrent);

			// Release first wave; high-priority .woff2 items should start before queued .png items.
			let released = 0;
			while (released < total) {
				while (resolvers.length > 0) {
					const fn = resolvers.shift();
					fn();
					released++;
				}
				await new Promise((r) => setTimeout(r, 0));
			}
			await Promise.all(promises);

			assert.equal(startedOrder.length, total);
			// Immediately after the initial wave, high-priority woff2 URLs must precede queued normal pngs.
			const firstDequeued = startedOrder[maxConcurrent];
			assert.ok(
				firstDequeued.endsWith('.woff2'),
				`Expected high-priority .woff2 first after initial wave, got ${firstDequeued}`,
			);
			// Internal queues and head cursors should be compacted to 0.
			assert.equal(frame.highPriorityAssetQueue.length, 0);
			assert.equal(frame.highPriorityAssetQueueHead, 0);
			assert.equal(frame.normalAssetQueue.length, 0);
			assert.equal(frame.normalAssetQueueHead, 0);
		} finally {
			frame.dispose();
		}
	});

	test('cancelStaleAssetFetches cancels all queued tasks cleanly on dispose()', async () => {
		const { container, hostDocument } = createMinimalHostContainer();
		const frame = new ShadowFrameMod.ShadowFrame(container, {
			inProcess: true,
			hostDocument,
			url: 'https://cancel.test/',
			fetchBinaryResource: () => new Promise(() => {}),
		});

		const maxConcurrent = ShadowFrameMod.resolveMaxConcurrentAssetFetches();
		const promises = [];
		for (let i = 0; i < maxConcurrent + 10; i++) {
			promises.push(
				frame
					.enqueueBinaryFetch(`https://cancel.test/item-${i}.png`)
					.catch((e) => e),
			);
		}
		frame.dispose();
		const settled = await Promise.all(promises);
		// Every queued/inflight promise must settle (no hanging promises) and queues reset.
		assert.equal(settled.length, maxConcurrent + 10);
		assert.equal(frame.highPriorityAssetQueue.length, 0);
		assert.equal(frame.highPriorityAssetQueueHead, 0);
		assert.equal(frame.normalAssetQueue.length, 0);
		assert.equal(frame.normalAssetQueueHead, 0);
	});
});
