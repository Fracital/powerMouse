import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wave15-host-perf-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: [
			`export { ViewportHost } from './src/vdom/ViewportHost.ts';`,
			`export { MUTATION_OP } from './src/vdom/index.ts';`,
		].join('\n'),
		resolveDir: root,
		sourcefile: 'wave15-host-perf-entry.ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { ViewportHost, MUTATION_OP } = await import(
	pathToFileURL(bundlePath).href
);

function createMockHostEnvironment(opts = {}) {
	const opLog = [];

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
				right: 0,
				bottom: 0,
				width: 10,
				height: 10,
			};
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		get children() {
			return this.childNodes.filter((n) => n.nodeType === 1);
		}
		get className() {
			return this.attrs.get('class') ?? '';
		}
		set className(v) {
			this.attrs.set('class', String(v));
		}
		get classList() {
			return {
				add: (...names) => {
					const cur = new Set(
						(this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean),
					);
					for (const n of names) cur.add(n);
					this.attrs.set('class', Array.from(cur).join(' '));
				},
				remove: (...names) => {
					const cur = new Set(
						(this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean),
					);
					for (const n of names) cur.delete(n);
					this.attrs.set('class', Array.from(cur).join(' '));
				},
				contains: (name) => {
					return (this.attrs.get('class') ?? '')
						.split(/\s+/)
						.filter(Boolean)
						.includes(name);
				},
			};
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
			if (idx !== -1) this.childNodes.splice(idx, 1);
			child.parentNode = null;
			return child;
		}
		replaceChildren(...nodes) {
			this.childNodes.length = 0;
			for (const n of nodes) this.appendChild(n);
		}
		setAttribute(k, v) {
			this.attrs.set(k, String(v));
			opLog.push({ type: 'setAttr', tag: this.localName, attr: k });
		}
		getAttribute(k) {
			return this.attrs.has(k) ? this.attrs.get(k) : null;
		}
		hasAttribute(k) {
			return this.attrs.has(k);
		}
		removeAttribute(k) {
			this.attrs.delete(k);
			opLog.push({ type: 'removeAttr', tag: this.localName, attr: k });
		}
		addEventListener() {}
		removeEventListener() {}
		getBoundingClientRect() {
			return { ...this._rect };
		}
		attachShadow() {
			const sr = new MockNode(11, '#shadow-root');
			sr.adoptedStyleSheets = [];
			this.shadowRoot = sr;
			return sr;
		}
	}

	const hostDoc = {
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
			const n = new MockNode(3);
			n.textContent = String(text);
			n.ownerDocument = hostDoc;
			return n;
		},
		createComment(text) {
			const n = new MockNode(8);
			n.textContent = String(text);
			n.ownerDocument = hostDoc;
			return n;
		},
		createDocumentFragment() {
			const n = new MockNode(11);
			n.ownerDocument = hostDoc;
			return n;
		},
	};

	const hostEl = hostDoc.createElement('div');
	if (opts.width) hostEl._rect.width = opts.width;
	if (opts.height) hostEl._rect.height = opts.height;

	return { hostEl, hostDoc, opLog };
}

describe('Wave 15 ViewportHost perf & timer leak fixes', () => {
	test('syncRootStyles samples getComputedStyle at most once per html/body per flush and batches attr writes', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-sync-root-styles',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		const origGcs = globalThis.getComputedStyle;
		const gcsCalls = [];
		globalThis.getComputedStyle = (el) => {
			gcsCalls.push(el);
			env.opLog.push({ type: 'gcs', el });
			return {
				overflowX: el.style.getPropertyValue('overflow-x'),
				overflowY: el.style.getPropertyValue('overflow-y'),
				backgroundColor: el.style.getPropertyValue('background-color'),
				backgroundImage: el.style.getPropertyValue('background-image'),
				backgroundPosition: el.style.getPropertyValue('background-position'),
				backgroundSize: el.style.getPropertyValue('background-size'),
				backgroundRepeat: el.style.getPropertyValue('background-repeat'),
				backgroundAttachment: el.style.getPropertyValue(
					'background-attachment',
				),
			};
		};

		try {
			const rootEl = env.hostEl.shadowRoot.children[0].children[0];
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'overflow-y',
					value: 'hidden',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-color',
					value: 'rgb(18, 18, 18)',
				},
			]);
			gcsCalls.length = 0;
			env.opLog.length = 0;
			host.flush();

			const htmlEl = host.getNode(1);
			const bodyEl = host.getNode(2);
			assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'hidden');
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(18, 18, 18)',
			);
			// Each element sampled at most once per flush (not twice back-to-back).
			assert.equal(gcsCalls.filter((el) => el === htmlEl).length, 1);
			assert.equal(gcsCalls.filter((el) => el === bodyEl).length, 1);

			// Second flush with both flags dirty: removals batched before reads,
			// sets batched after reads, and still at most 1 getComputedStyle per el.
			gcsCalls.length = 0;
			env.opLog.length = 0;
			host.enqueue([
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'overflow-x',
					value: 'hidden',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'background-color',
					value: 'rgb(10, 20, 30)',
				},
			]);
			host.flush();

			assert.equal(gcsCalls.filter((el) => el === htmlEl).length, 1);
			// html won both overflow and background so body did not need sampling.
			assert.equal(gcsCalls.filter((el) => el === bodyEl).length, 0);
			assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(10, 20, 30)',
			);
			const gcsIndices = env.opLog
				.map((e, i) => (e.type === 'gcs' ? i : -1))
				.filter((i) => i !== -1);
			const firstGcs = gcsIndices[0];
			const lastGcs = gcsIndices[gcsIndices.length - 1];
			// No attribute write interleaved between the first and last getComputedStyle.
			const interleaved = env.opLog
				.slice(firstGcs, lastGcs + 1)
				.filter((e) => e.type === 'setAttr' || e.type === 'removeAttr');
			assert.equal(interleaved.length, 0);
		} finally {
			globalThis.getComputedStyle = origGcs;
			host.dispose();
		}
	});

	test('observedLayoutIdsArray is cached across frames and invalidated on add/delete/clear', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-obs-cache',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
			onLayoutSync: () => {},
		});

		try {
			const cmds = [];
			for (let i = 1; i <= 300; i++) {
				cmds.push({ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'div' });
				cmds.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: i });
			}
			host.enqueue(cmds);
			host.flush();

			for (let i = 1; i <= 300; i++) {
				host.observeLayout(i);
			}
			host.syncDirtyLayouts(true);
			const cachedFirst = host.observedLayoutIdsArray;
			assert.ok(Array.isArray(cachedFirst));
			assert.equal(cachedFirst.length, 300);

			// Calling syncDirtyLayouts again without mutations reuses the exact same array.
			host.syncDirtyLayouts(true);
			assert.equal(host.observedLayoutIdsArray, cachedFirst);

			// Re-adding an already observed ID must not invalidate the cache.
			host.observeLayout(5);
			assert.equal(host.observedLayoutIdsArray, cachedFirst);

			// Adding a new ID invalidates the cache.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 301, tagName: 'div' },
			]);
			host.flush();
			host.observeLayout(301);
			assert.equal(host.observedLayoutIdsArray, null);
			host.syncDirtyLayouts(true);
			assert.equal(host.observedLayoutIdsArray.length, 301);

			// Unobserving an existing ID invalidates the cache.
			host.unobserveLayout(301);
			assert.equal(host.observedLayoutIdsArray, null);
			host.syncDirtyLayouts(true);
			assert.equal(host.observedLayoutIdsArray.length, 300);

			// resetForNavigation clears set and invalidates cache.
			host.resetForNavigation();
			assert.equal(host.observedLayoutNodeIds.size, 0);
			assert.equal(host.observedLayoutIdsArray, null);
		} finally {
			host.dispose();
		}
	});

	test('image retry setTimeout IDs are tracked and cleared on resetForNavigation and dispose', async () => {
		const env = createMockHostEnvironment();
		let fetchCalls = 0;
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-img-retry',
			hostDocument: env.hostDoc,
			baseUrl: 'https://example.com/',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
			loadAssetBlobUrl: async () => {
				fetchCalls++;
				return null;
			},
		});

		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const created = [];
		const cleared = new Set();
		let nextId = 1000;
		globalThis.setTimeout = (fn, ms, ...args) => {
			const id = nextId++;
			created.push({ id, fn, ms, args });
			return id;
		};
		globalThis.clearTimeout = (id) => {
			cleared.add(id);
		};

		try {
			// Trigger image retry timer, then resetForNavigation().
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 1,
					name: 'src',
					value: 'https://example.com/a.png',
				},
			]);
			host.flush();
			await new Promise((resolve) => origSetTimeout(resolve, 0));

			assert.equal(fetchCalls, 1);
			assert.ok(created.length >= 1, 'expected image retry timer');
			const retryId1 = created[created.length - 1].id;
			assert.ok(host.imageRetryTimers.has(retryId1));

			host.resetForNavigation();
			assert.ok(cleared.has(retryId1));
			assert.equal(host.imageRetryTimers.size, 0);

			// Trigger another image retry timer, then dispose().
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'src',
					value: 'https://example.com/b.png',
				},
			]);
			host.flush();
			await new Promise((resolve) => origSetTimeout(resolve, 0));

			assert.equal(fetchCalls, 2);
			const retryId2 = created[created.length - 1].id;
			assert.notEqual(retryId2, retryId1);
			assert.ok(host.imageRetryTimers.has(retryId2));

			host.dispose();
			assert.ok(cleared.has(retryId2));
			assert.equal(host.imageRetryTimers.size, 0);
		} finally {
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		}
	});
});
