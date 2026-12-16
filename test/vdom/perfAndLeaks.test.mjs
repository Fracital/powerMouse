import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}perf-and-leaks-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const vdom = await import(pathToFileURL(bundlePath).href);
const {
	MUTATION_OP,
	MutationRing,
	ShadowFrame,
	ViewportHost,
	VirtualDocument,
	bridgeDocumentToRing,
	installWorkerDomGlobals,
} = vdom;

function createMockHostDOM() {
	let rectWidth = 120;
	let rectHeight = 40;

	class MockStyle {
		constructor() {
			this.props = new Map();
		}
		setProperty(name, value) {
			this.props.set(name, String(value));
		}
		removeProperty(name) {
			this.props.delete(name);
		}
	}

	class MockNode {
		constructor(nodeType, tagName = '') {
			this.nodeType = nodeType;
			this.tagName = tagName;
			this.parentNode = null;
			this.childNodes = [];
			this._text = '';
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		get textContent() {
			if (this.nodeType === 3) return this._text;
			if (this.childNodes.length === 0) return this._text;
			return this.childNodes.map((c) => c.textContent).join('');
		}
		set textContent(val) {
			this._text = String(val ?? '');
			this.childNodes.length = 0;
		}
		appendChild(child) {
			if (child.nodeType === 11) {
				const moved = child.childNodes.slice();
				child.childNodes.length = 0;
				for (const m of moved) {
					m.parentNode = null;
					this.appendChild(m);
				}
				return child;
			}
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		}
		insertBefore(child, ref) {
			if (!ref) return this.appendChild(child);
			if (child.parentNode) child.parentNode.removeChild(child);
			const idx = this.childNodes.indexOf(ref);
			if (idx === -1) return this.appendChild(child);
			child.parentNode = this;
			this.childNodes.splice(idx, 0, child);
			return child;
		}
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		}
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === this) return true;
				cur = cur.parentNode;
			}
			return false;
		}
	}

	class MockElement extends MockNode {
		constructor(tagName) {
			super(1, tagName.toUpperCase());
			this.className = '';
			this.style = new MockStyle();
			this.attrs = new Map();
			this.scrollTop = 0;
			this.scrollLeft = 0;
		}
		setAttribute(name, value) {
			this.attrs.set(name, String(value));
		}
		removeAttribute(name) {
			this.attrs.delete(name);
		}
		getAttribute(name) {
			return this.attrs.has(name) ? this.attrs.get(name) : null;
		}
		hasAttribute(name) {
			return this.attrs.has(name);
		}
		getBoundingClientRect() {
			return { x: 10, y: 20, width: rectWidth, height: rectHeight };
		}
		attachShadow({ mode }) {
			return new MockShadowRoot(mode);
		}
	}

	class MockShadowRoot extends MockNode {
		constructor(mode) {
			super(11, '#shadow-root');
			this.mode = mode;
			this.listeners = new Map();
			this._adoptedSheets = [];
			this.adoptedSheetWrites = 0;
		}
		get adoptedStyleSheets() {
			return this._adoptedSheets;
		}
		set adoptedStyleSheets(val) {
			this.adoptedSheetWrites += 1;
			this._adoptedSheets = val;
		}
		addEventListener(type, fn) {
			const list = this.listeners.get(type) ?? [];
			list.push(fn);
			this.listeners.set(type, list);
		}
		removeEventListener(type, fn) {
			const list = this.listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		}
	}

	const head = new MockElement('head');
	const hostDoc = {
		head,
		createElement(tag) {
			return new MockElement(tag);
		},
		createTextNode(data) {
			const node = new MockNode(3);
			node.textContent = data;
			return node;
		},
		createDocumentFragment() {
			return new MockNode(11);
		},
	};
	const hostEl = new MockElement('div');
	hostEl.ownerDocument = hostDoc;

	return {
		hostDoc,
		hostEl,
		setRectSize(w, h) {
			rectWidth = w;
			rectHeight = h;
		},
	};
}

describe('VDOM memory leaks and hot-path performance', () => {
	test('ViewportHost cleans up pendingRemovedNodes and keeps nodes/nodeArray flat across 1,000 add/remove cycles', () => {
		const { hostDoc, hostEl } = createMockHostDOM();
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const ring = new MutationRing({ useSharedArrayBuffer: false });
		const unbridge = bridgeDocumentToRing(doc, ring);

		const host = new ViewportHost(hostEl, {
			instanceId: 'leak-cycles',
			baseUrl: 'https://example.com/',
			hostDocument: hostDoc,
			virtualDocument: doc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		const container = doc.createElement('div');
		doc.appendChild(container);
		host.enqueue(ring.drain());
		host.flush();
		const baselineNodeCount = host.nodes.size;

		for (let i = 0; i < 1000; i++) {
			const el = doc.createElement('div');
			el.setAttribute('id', `row-${i}`);
			const text = doc.createTextNode(`item-${i}`);
			el.appendChild(text);
			container.appendChild(el);
			host.enqueue(ring.drain());
			host.flush();

			container.removeChild(el);
			host.enqueue(ring.drain());
			host.flush();
		}

		assert.equal(
			host.pendingRemovedNodes.size,
			0,
			'pendingRemovedNodes should be empty after flush',
		);
		assert.equal(
			host.nodes.size,
			baselineNodeCount,
			'ViewportHost.nodes.size should remain flat after 1,000 add/remove cycles',
		);
		assert.ok(
			host.nodeArray.length <= baselineNodeCount + 2,
			`nodeArray should shrink tail holes (got length ${host.nodeArray.length})`,
		);
		assert.equal(host.nodeAttrKeys.size, 0);
		assert.equal(host.attrResolveGen.size, 0);

		// Re-appending a removed node within the same flush batch must preserve it.
		const moved = doc.createElement('span');
		container.appendChild(moved);
		host.enqueue(ring.drain());
		host.flush();

		container.removeChild(moved);
		container.appendChild(moved);
		host.enqueue(ring.drain());
		host.flush();
		assert.equal(host.nodes.has(moved.nodeId), true);
		assert.equal(host.pendingRemovedNodes.size, 0);

		// resetForNavigation and dispose must clear all internal collections.
		host.resetForNavigation('https://example.org/');
		assert.equal(host.nodes.size, 1);
		assert.equal(host.nodeArray.length, 1);
		assert.equal(host.rawSheets.size, 0);
		assert.equal(host.resolvedBlobUrls.size, 0);

		host.dispose();
		unbridge();
		doc.dispose();
		assert.equal(host.nodes.size, 0);
		assert.equal(host.nodeArray.length, 0);
		assert.equal(host.sheets.size, 0);
		assert.equal(host.constructedSheets.size, 0);
	});

	test('ViewportHost skips redundant syncStyleSheets and syncDirtyLayouts when nothing changed', () => {
		const { hostDoc, hostEl, setRectSize } = createMockHostDOM();
		const layoutSyncCalls = [];

		const host = new ViewportHost(hostEl, {
			instanceId: 'hot-path-opt',
			baseUrl: 'https://example.com/',
			hostDocument: hostDoc,
			onLayoutSync: (entries) => layoutSyncCalls.push(entries),
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		]);
		host.flush();
		assert.equal(layoutSyncCalls.length, 1);

		// Observe node 1 and flush an unrelated command with unchanged geometry.
		host.observeLayout(1);
		host.enqueue([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'data-tick', value: '1' },
		]);
		host.flush();
		assert.equal(
			layoutSyncCalls.length,
			1,
			'unchanged rect should not emit redundant onLayoutSync',
		);

		// Change rect geometry: next flush must emit onLayoutSync.
		setRectSize(240, 80);
		host.enqueue([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'data-tick', value: '2' },
		]);
		host.flush();
		assert.equal(layoutSyncCalls.length, 2);
		assert.equal(layoutSyncCalls[1][0].width, 240);

		// setRenderBlocked(false) with no dirty sheets must not rewrite fallback style nodes.
		const styleNode = host.fallbackStyleNodes.get(0);
		let styleWrites = 0;
		if (styleNode) {
			let cur = styleNode.textContent;
			Object.defineProperty(styleNode, 'textContent', {
				get: () => cur,
				set: (v) => {
					styleWrites += 1;
					cur = v;
				},
			});
		}
		host.setRenderBlocked(false);
		assert.equal(
			styleWrites,
			0,
			'setRenderBlocked(false) with no dirty sheets should not touch style DOM',
		);

		host.dispose();
	});

	test('ViewportHost cleans up AudioBufferSourceNode and OscillatorNode on onended and failed start', () => {
		const { hostDoc, hostEl } = createMockHostDOM();
		const createdSources = [];
		const createdOscs = [];
		let failNextStart = false;

		class MockAudioContext {
			constructor() {
				this.state = 'running';
				this.destination = { kind: 'dest' };
			}
			createBufferSource() {
				const node = {
					buffer: null,
					loop: false,
					onended: null,
					disconnected: false,
					connect() {},
					disconnect() {
						this.disconnected = true;
					},
					start() {
						if (failNextStart) throw new Error('start failed');
					},
					stop() {},
				};
				createdSources.push(node);
				return node;
			}
			createOscillator() {
				const node = {
					type: 'sine',
					frequency: { value: 440 },
					detune: { value: 0 },
					onended: null,
					disconnected: false,
					connect() {},
					disconnect() {
						this.disconnected = true;
					},
					start() {
						if (failNextStart) throw new Error('osc start failed');
					},
					stop() {},
				};
				createdOscs.push(node);
				return node;
			}
			close() {
				this.state = 'closed';
				return Promise.resolve();
			}
		}

		const prevAudioContext = globalThis.AudioContext;
		globalThis.AudioContext = MockAudioContext;
		try {
			const host = new ViewportHost(hostEl, {
				instanceId: 'audio-leak-test',
				hostDocument: hostDoc,
				scheduleFrame: () => 1,
				cancelFrame: () => {},
			});

			host.handleMediaCommand({ action: 'audio_ctx_create', ctxId: 1 });
			const entry = host.audioContexts.get(1);
			assert.ok(entry, 'audio context entry should be created');
			entry.buffers.set(10, {});

			for (let i = 1; i <= 50; i++) {
				host.handleMediaCommand({
					action: 'audio_play_buffer',
					ctxId: 1,
					nodeId: i,
					bufferId: 10,
				});
			}
			assert.equal(entry.sources.size, 50);

			for (const src of createdSources) {
				src.onended?.();
			}
			assert.equal(
				entry.sources.size,
				0,
				'all AudioBufferSourceNode entries should be evicted on onended',
			);
			assert.ok(createdSources.every((s) => s.disconnected));

			host.handleMediaCommand({
				action: 'audio_osc_start',
				ctxId: 1,
				nodeId: 200,
			});
			assert.equal(entry.sources.size, 1);
			createdOscs[0].onended?.();
			assert.equal(
				entry.sources.size,
				0,
				'OscillatorNode entry should be evicted on onended',
			);

			failNextStart = true;
			host.handleMediaCommand({
				action: 'audio_play_buffer',
				ctxId: 1,
				nodeId: 201,
				bufferId: 10,
			});
			host.handleMediaCommand({
				action: 'audio_osc_start',
				ctxId: 1,
				nodeId: 202,
			});
			assert.equal(
				entry.sources.size,
				0,
				'sources whose start() throws must be evicted immediately',
			);

			host.dispose();
		} finally {
			globalThis.AudioContext = prevAudioContext;
		}
	});

	test('VirtualDocument keeps nodesById and idIndex flat across 1,000 add/remove cycles and clears on dispose', () => {
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const rootEl = doc.createElement('div');
		doc.appendChild(rootEl);

		const baselineConnected = doc.nodesById.size;
		for (let i = 0; i < 1000; i++) {
			const el = doc.createElement('div');
			el.setAttribute('id', `node-${i}`);
			el.appendChild(doc.createTextNode(`text-${i}`));
			rootEl.appendChild(el);
			assert.equal(doc.getElementById(`node-${i}`), el);
			rootEl.removeChild(el);
			assert.equal(doc.getElementById(`node-${i}`), null);
		}

		assert.equal(
			doc.nodesById.size,
			baselineConnected,
			'connected nodesById map should not retain removed nodes',
		);
		assert.equal(
			doc.idIndex.size,
			0,
			'idIndex should have zero stale entries after removals',
		);

		// A live detached node held by script remains resolvable and re-indexable.
		const held = doc.createElement('section');
		held.setAttribute('id', 'reusable');
		assert.equal(doc.getNodeById(held.nodeId), held);
		rootEl.appendChild(held);
		assert.equal(doc.getElementById('reusable'), held);

		doc.dispose();
		assert.equal(doc.nodesById.size, 0);
		assert.equal(doc.detachedNodesById.size, 0);
		assert.equal(doc.idIndex.size, 0);
		assert.equal(doc.adoptedStyleSheets.length, 0);
	});

	test('WorkerDomBridge caps performanceEntries at 500, closes replaced ImageBitmaps, and cleans observers on dispose', async () => {
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const target = {};
		const closedBitmaps = [];
		let bitmapSeq = 0;

		const prevCreateImageBitmap = globalThis.createImageBitmap;
		globalThis.createImageBitmap = async () => {
			bitmapSeq += 1;
			const id = bitmapSeq;
			return {
				width: 16,
				height: 16,
				close() {
					closedBitmaps.push(id);
				},
			};
		};

		try {
			const bridge = installWorkerDomGlobals(target, {
				doc,
				url: 'https://example.com/',
			});

			for (let i = 0; i < 650; i++) {
				target.performance.mark(`m-${i}`);
			}
			const allEntries = target.performance.getEntries();
			assert.equal(
				allEntries.length,
				500,
				'performanceEntries should be FIFO-capped at 500 entries',
			);
			assert.equal(allEntries[0].entryType, 'navigation');
			assert.equal(allEntries[allEntries.length - 1].name, 'm-649');

			// ImageBitmap cleanup on src replacement and dispose.
			const tinyPng =
				'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
			const img = new target.Image();
			img.src = tinyPng;
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(closedBitmaps.length, 0);

			// Replacing src immediately closes the previous ImageBitmap.
			const tinyGif =
				'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
			img.src = tinyGif;
			assert.deepEqual(closedBitmaps, [1]);
			await new Promise((r) => setTimeout(r, 20));

			// Observers registered before dispose must not fire or retain targets after dispose.
			let resizeCalls = 0;
			let interCalls = 0;
			const ro = new target.ResizeObserver(() => {
				resizeCalls += 1;
			});
			const io = new target.IntersectionObserver(() => {
				interCalls += 1;
			});
			const box = doc.createElement('div');
			doc.appendChild(box);
			ro.observe(box);
			io.observe(box);

			bridge.dispose();
			await Promise.resolve();
			assert.deepEqual(
				closedBitmaps,
				[1, 2],
				'dispose() should close all remaining owned ImageBitmaps',
			);
			assert.equal(resizeCalls, 0);
			assert.equal(interCalls, 0);
			assert.equal(target.performance.getEntries().length, 0);
		} finally {
			globalThis.createImageBitmap = prevCreateImageBitmap;
			doc.dispose();
		}
	});

	test('ShadowFrame dispose cleans up pending state and mutation batch throughput is fast', () => {
		const { hostDoc, hostEl } = createMockHostDOM();
		const frame = new ShadowFrame(hostEl, {
			url: 'https://example.com/',
			inProcess: true,
			hostDocument: hostDoc,
		});
		frame.loadHTML('<html><body><div id="app">hello</div></body></html>');
		frame.dispose();
		assert.equal(frame.viewport.isDisposed, true);
		assert.equal(frame.childFrames.size, 0);

		// Mutation batch throughput: 2,000 create+append commands flushed quickly.
		const { hostDoc: perfDoc, hostEl: perfEl } = createMockHostDOM();
		const host = new ViewportHost(perfEl, {
			instanceId: 'batch-throughput',
			hostDocument: perfDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		const commands = [];
		for (let i = 1; i <= 1000; i++) {
			commands.push({ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'div' });
			commands.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: i });
		}
		const t0 = performance.now();
		host.enqueue(commands);
		const applied = host.flush();
		const elapsedMs = performance.now() - t0;
		assert.equal(applied, 2000);
		assert.ok(
			elapsedMs < 500,
			`2,000 mutation commands should flush rapidly (took ${elapsedMs.toFixed(1)}ms)`,
		);
		host.dispose();
	});
});
