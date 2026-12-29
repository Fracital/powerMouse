import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wave13-gimages-host-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: [
			`export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			`export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';`,
			`export { ViewportHost, resolveMaxHighPriorityImageFetches } from './src/vdom/ViewportHost.ts';`,
			`export { MUTATION_OP } from './src/vdom/index.ts';`,
		].join('\n'),
		resolveDir: root,
		sourcefile: 'wave13-gimages-host-entry.ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	VirtualDocument,
	ScopedStyleEngine,
	ViewportHost,
	resolveMaxHighPriorityImageFetches,
	MUTATION_OP,
} = await import(pathToFileURL(bundlePath).href);

function createMockHostEnvironment(opts = {}) {
	const width = opts.width ?? 800;
	const height = opts.height ?? 600;
	const listeners = new Map();

	class MockStyle {
		constructor() {
			this.map = new Map();
		}
		setProperty(k, v) {
			this.map.set(k.toLowerCase(), String(v));
		}
		getPropertyValue(k) {
			return this.map.get(k.toLowerCase()) ?? '';
		}
		removeProperty(k) {
			this.map.delete(k.toLowerCase());
		}
		get cssText() {
			return Array.from(this.map.entries())
				.map(([k, v]) => `${k}: ${v}`)
				.join('; ');
		}
	}

	class MockNode {
		constructor(nodeType, tagName = '') {
			this.nodeType = nodeType;
			this.tagName = tagName ? tagName.toUpperCase() : '';
			this.localName = tagName ? tagName.toLowerCase() : '';
			this.parentNode = null;
			this.childNodes = [];
			this.attrs = new Map();
			this.style = new MockStyle();
			this.textContent = '';
			this.ownerDocument = null;
			this.shadowRoot = null;
			this.isConnected = true;
			this._rect = {
				x: 0,
				y: 0,
				left: 0,
				top: 0,
				bottom: 0,
				width: 0,
				height: 0,
			};
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		get children() {
			return this.childNodes.filter((n) => n.nodeType === 1);
		}
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		}
		insertBefore(child, ref) {
			if (!ref) return this.appendChild(child);
			if (child.parentNode) child.parentNode.removeChild(child);
			const idx = this.childNodes.indexOf(ref);
			child.parentNode = this;
			if (idx === -1) this.childNodes.push(child);
			else this.childNodes.splice(idx, 0, child);
			return child;
		}
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx !== -1) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		}
		setAttribute(name, value) {
			this.attrs.set(String(name).toLowerCase(), String(value));
		}
		getAttribute(name) {
			return this.attrs.get(String(name).toLowerCase()) ?? null;
		}
		hasAttribute(name) {
			return this.attrs.has(String(name).toLowerCase());
		}
		removeAttribute(name) {
			this.attrs.delete(String(name).toLowerCase());
		}
		addEventListener(type, fn) {
			let list = listeners.get(type);
			if (!list) {
				list = [];
				listeners.set(type, list);
			}
			list.push({ target: this, fn });
		}
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			const idx = list.findIndex((e) => e.target === this && e.fn === fn);
			if (idx !== -1) list.splice(idx, 1);
		}
		attachShadow() {
			const sr = new MockNode(11, '#shadow-root');
			sr.host = this;
			sr.ownerDocument = this.ownerDocument;
			this.shadowRoot = sr;
			return sr;
		}
		getBoundingClientRect() {
			return this._rect;
		}
	}

	const hostDoc = {
		nodeType: 9,
		createElement(tag) {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createElementNS(_ns, tag) {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(text) {
			const t = new MockNode(3);
			t.textContent = String(text);
			t.ownerDocument = hostDoc;
			return t;
		},
		createComment(text) {
			const c = new MockNode(8);
			c.textContent = String(text);
			c.ownerDocument = hostDoc;
			return c;
		},
		createDocumentFragment() {
			const f = new MockNode(11);
			f.ownerDocument = hostDoc;
			return f;
		},
		addEventListener(type, fn) {
			let list = listeners.get(type);
			if (!list) {
				list = [];
				listeners.set(type, list);
			}
			list.push({ target: hostDoc, fn });
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			const idx = list.findIndex((e) => e.target === hostDoc && e.fn === fn);
			if (idx !== -1) list.splice(idx, 1);
		},
		head: new MockNode(1, 'head'),
		body: new MockNode(1, 'body'),
		documentElement: new MockNode(1, 'html'),
	};

	const hostEl = hostDoc.createElement('div');
	hostEl._rect = { x: 0, y: 0, left: 0, top: 0, bottom: height, width, height };

	return {
		hostDoc,
		hostEl,
		listeners,
	};
}

describe('Wave 13: Google Images host/CSS fixes', () => {
	test('getComputedStyle default display for <img> is inline (CSS UA default)', () => {
		const doc = new VirtualDocument('https://example.com');
		const img = doc.createElement('img');
		doc.appendChild(img);

		const engine = new ScopedStyleEngine('w13-img-display');
		assert.equal(
			engine.getComputedStyle(img).getPropertyValue('display'),
			'inline',
		);

		img.setAttribute('style', 'display: block');
		assert.equal(
			engine.getComputedStyle(img).getPropertyValue('display'),
			'block',
		);
	});

	test('loading="lazy" images that are detached or unmeasured (0x0 at 0,0) are deferred until observed', async () => {
		const env = createMockHostEnvironment({ width: 800, height: 600 });
		const fetched = [];
		const observed = [];
		let observerCallback = null;
		const prevIO = globalThis.IntersectionObserver;
		globalThis.IntersectionObserver = class MockIntersectionObserver {
			constructor(cb) {
				observerCallback = cb;
			}
			observe(el) {
				observed.push(el);
			}
			unobserve() {}
			disconnect() {}
		};

		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-w13-lazy',
			baseUrl: 'https://example.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (url) => {
				fetched.push(url);
				return `blob:https://host.test/${encodeURIComponent(url)}`;
			},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		host.applyViewportDimensions(800, 600, 1, false);

		try {
			host.enqueue([
				// Node 1: detached lazy image (never APPENDed)
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'img' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'loading', value: 'lazy' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 1,
					name: 'src',
					value: 'https://example.com/detached-lazy.jpg',
				},
				// Node 2: connected unmeasured lazy image (0x0 at 0,0)
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'loading', value: 'lazy' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'src',
					value: 'https://example.com/unmeasured-lazy.jpg',
				},
				// Node 3: connected visible lazy image (measured inside viewport)
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 3 },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'loading', value: 'lazy' },
				// Node 4: non-lazy detached image (should still fetch eagerly)
				{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'img' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 4,
					name: 'src',
					value: 'https://example.com/eager.jpg',
				},
			]);
			host.flush();
			host.getNode(3)._rect = {
				x: 10,
				y: 50,
				left: 10,
				top: 50,
				bottom: 150,
				width: 100,
				height: 100,
			};
			host.enqueue([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'src',
					value: 'https://example.com/visible-lazy.jpg',
				},
			]);
			host.flush();
			await new Promise((r) => setTimeout(r, 10));

			// With IntersectionObserver present, ViewportHost defers all loading="lazy"
			// images to lazyImgObserver (avoiding synchronous reflows during mutations).
			assert.deepEqual(fetched.sort(), ['https://example.com/eager.jpg']);
			assert.equal(observed.length, 3);
			assert.equal(typeof observerCallback, 'function');

			// Simulate IntersectionObserver firing for the visible + unmeasured images.
			observerCallback([
				{ isIntersecting: true, target: host.getNode(3) },
				{ isIntersecting: true, target: host.getNode(2) },
			]);
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(
				fetched.includes('https://example.com/visible-lazy.jpg'),
				true,
			);
			assert.equal(
				fetched.includes('https://example.com/unmeasured-lazy.jpg'),
				true,
			);
			assert.equal(
				fetched.includes('https://example.com/detached-lazy.jpg'),
				false,
			);
		} finally {
			host.dispose();
			if (prevIO === undefined) delete globalThis.IntersectionObserver;
			else globalThis.IntersectionObserver = prevIO;
		}
	});

	test('recent pointerdown/click interaction promotes non-lazy img fetches to highPriority even when >=12 fetches are inflight', async () => {
		const env = createMockHostEnvironment({ width: 800, height: 600 });
		const calls = [];
		const resolvers = [];
		let nowMs = 10_000;
		const prevNow = Date.now;
		Date.now = () => nowMs;

		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-w13-prio',
			baseUrl: 'https://example.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: (url, highPriority) => {
				calls.push({ url, highPriority });
				return new Promise((resolve) => {
					resolvers.push(resolve);
				});
			},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		host.applyViewportDimensions(800, 600, 1, false);

		const maxHiPrio = resolveMaxHighPriorityImageFetches();
		try {
			// Fill the high-priority inflight image lane.
			const batch = [];
			for (let i = 1; i <= maxHiPrio; i++) {
				batch.push({ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'img' });
				batch.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: i });
				batch.push({
					op: MUTATION_OP.SET_ATTR,
					nodeId: i,
					name: 'src',
					value: `https://example.com/thumb-${i}.jpg`,
				});
			}
			host.enqueue(batch);
			host.flush();

			assert.equal(calls.length, maxHiPrio);
			assert.equal(
				calls.every((c) => c.highPriority === true),
				true,
			);

			// Next fetch with no recent interaction -> highPriority should be false.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: maxHiPrio + 1, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: maxHiPrio + 1 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: maxHiPrio + 1,
					name: 'src',
					value: `https://example.com/thumb-${maxHiPrio + 1}.jpg`,
				},
			]);
			host.flush();
			assert.equal(calls[maxHiPrio].highPriority, false);

			// Trigger pointerdown inside the shadow viewport.
			const targetEl = host.getNode(1);
			const pdListeners = env.listeners.get('pointerdown') ?? [];
			assert.equal(pdListeners.length > 0, true);
			pdListeners[0].fn({
				type: 'pointerdown',
				target: targetEl,
				composedPath: () => [targetEl],
				button: 0,
				clientX: 10,
				clientY: 10,
			});

			// Next fetch (src) within 2000ms of pointerdown -> highPriority should be true.
			nowMs += 500;
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: maxHiPrio + 2, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: maxHiPrio + 2 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: maxHiPrio + 2,
					name: 'src',
					value: 'https://example.com/preview-hi.jpg',
				},
			]);
			host.flush();
			assert.equal(calls[maxHiPrio + 1].highPriority, true);

			// Next fetch (srcset) still within 2000ms -> highPriority should be true.
			nowMs += 500;
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: maxHiPrio + 3, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: maxHiPrio + 3 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: maxHiPrio + 3,
					name: 'srcset',
					value: 'https://example.com/preview-srcset.jpg 1x',
				},
			]);
			host.flush();
			assert.equal(calls[maxHiPrio + 2].highPriority, true);

			// After 2000ms window expires -> highPriority should drop back to false.
			nowMs += 1500;
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: maxHiPrio + 4, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: maxHiPrio + 4 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: maxHiPrio + 4,
					name: 'src',
					value: 'https://example.com/after-window.jpg',
				},
			]);
			host.flush();
			assert.equal(calls[maxHiPrio + 3].highPriority, false);

			// Trigger click -> promotes again.
			const clickListeners = env.listeners.get('click') ?? [];
			assert.equal(clickListeners.length > 0, true);
			clickListeners[0].fn({
				type: 'click',
				target: targetEl,
				composedPath: () => [targetEl],
				button: 0,
				clientX: 10,
				clientY: 10,
			});
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: maxHiPrio + 5, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: maxHiPrio + 5 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: maxHiPrio + 5,
					name: 'src',
					value: 'https://example.com/preview-click.jpg',
				},
			]);
			host.flush();
			assert.equal(calls[maxHiPrio + 4].highPriority, true);
		} finally {
			for (const r of resolvers) r(null);
			host.dispose();
			Date.now = prevNow;
		}
	});
});
