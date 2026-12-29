import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const vdomBundlePath = `${outDir}vh-leaks-theme-vdom.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: vdomBundlePath,
	logLevel: 'silent',
});

const {
	MUTATION_OP,
	ShadowFrame,
	ViewportHost,
	WIRE_OP,
	encodeMutationBatch,
	encodeWireFrame,
} = await import(vdomBundlePath);

function createMockHostEnvironment(opts = {}) {
	const removedAttrLog = [];
	const styleWrites = [];
	const listeners = [];

	class MockStyle {
		constructor(label) {
			this.label = label;
			this.map = new Map();
		}
		setProperty(k, v) {
			styleWrites.push({ label: this.label, op: 'set', k, v });
			this.map.set(k.toLowerCase(), String(v));
		}
		getPropertyValue(k) {
			return this.map.get(k.toLowerCase()) ?? '';
		}
		removeProperty(k) {
			styleWrites.push({ label: this.label, op: 'remove', k });
			this.map.delete(k.toLowerCase());
		}
		get colorScheme() {
			return this.getPropertyValue('color-scheme');
		}
		set colorScheme(v) {
			this.setProperty('color-scheme', v);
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
			this.style = new MockStyle(this.localName || 'node');
			this.textContent = '';
			this.ownerDocument = null;
			this.shadowRoot = null;
			this.rectReads = 0;
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		get children() {
			return this.childNodes.filter((n) => n.nodeType === 1);
		}
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			if (child.nodeType === 11) {
				const items = Array.from(child.childNodes);
				child.childNodes.length = 0;
				for (const item of items) {
					item.parentNode = this;
					this.childNodes.push(item);
				}
				return child;
			}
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
			if (idx !== -1) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		}
		setAttribute(k, v) {
			this.attrs.set(k.toLowerCase(), String(v));
		}
		getAttribute(k) {
			return this.attrs.get(k.toLowerCase()) ?? null;
		}
		hasAttribute(k) {
			return this.attrs.has(k.toLowerCase());
		}
		removeAttribute(k) {
			removedAttrLog.push({ node: this, attr: k.toLowerCase() });
			this.attrs.delete(k.toLowerCase());
		}
		setAttributeNS(_ns, k, v) {
			this.setAttribute(k, v);
		}
		attachShadow(_init) {
			const sr = new MockNode(11, '#shadow-root');
			sr.adoptedStyleSheets = [];
			sr.addEventListener = (type, fn, o) => {
				listeners.push({ type, fn, o });
			};
			sr.removeEventListener = () => {};
			this.shadowRoot = sr;
			return sr;
		}
		getBoundingClientRect() {
			this.rectReads += 1;
			return {
				x: 0,
				y: 0,
				left: 0,
				top: 0,
				width: opts.width ?? 0,
				height: opts.height ?? 0,
			};
		}
	}

	const head = new MockNode(1, 'head');
	const hostDoc = {
		head,
		defaultView: {
			getComputedStyle: () => ({
				colorScheme: opts.computedHostColorScheme ?? 'normal',
			}),
		},
		createElement: (tag) => {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createElementNS: (_ns, tag) => {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode: (text) => {
			const n = new MockNode(3, '');
			n.textContent = text;
			n.ownerDocument = hostDoc;
			return n;
		},
		createComment: (text) => {
			const n = new MockNode(8, '');
			n.textContent = text;
			n.ownerDocument = hostDoc;
			return n;
		},
		createDocumentFragment: () => new MockNode(11, ''),
		addEventListener: () => {},
		removeEventListener: () => {},
	};

	const hostEl = new MockNode(1, 'div');
	hostEl.style = new MockStyle('hostEl');
	hostEl.ownerDocument = hostDoc;

	return { hostEl, hostDoc, head, removedAttrLog, styleWrites, listeners };
}

describe('ViewportHost & ShadowFrame theme, layout, leak, and transfer fixes', () => {
	test('ViewportHost never writes inline hostEl.style.colorScheme and manages scheme via @layer stomp-reset', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-theme',
			hostDocument: env.hostDoc,
			colorScheme: 'dark',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			assert.equal(env.hostEl.style.getPropertyValue('color-scheme'), '');
			const reset0 = host.appliedStyleSheetTexts[0];
			assert.ok(reset0.includes('color-scheme: revert-layer;'));
			assert.ok(
				reset0.includes('@layer stomp-reset {\n:host { color-scheme: dark; }'),
			);

			host.setMediaPreferences({ colorScheme: 'light' });
			assert.equal(env.hostEl.style.getPropertyValue('color-scheme'), '');
			const reset1 = host.appliedStyleSheetTexts[0];
			assert.ok(
				reset1.includes('@layer stomp-reset {\n:host { color-scheme: light; }'),
			);

			host.setPageColorScheme('only dark');
			const reset2 = host.appliedStyleSheetTexts[0];
			assert.ok(
				reset2.includes(
					'@layer stomp-reset {\n:host { color-scheme: only dark; }',
				),
			);

			// Invalid tokens are rejected and fall back to host scheme.
			host.setPageColorScheme('dark; } body { display: none }');
			const reset3 = host.appliedStyleSheetTexts[0];
			assert.ok(
				reset3.includes('@layer stomp-reset {\n:host { color-scheme: light; }'),
			);
			assert.equal(reset3.includes('body { display: none'), false);

			// resetForNavigation clears pageColorScheme.
			host.setPageColorScheme('dark');
			host.resetForNavigation('https://example.com/');
			assert.ok(
				host.appliedStyleSheetTexts[0].includes(
					'@layer stomp-reset {\n:host { color-scheme: light; }',
				),
			);
		} finally {
			host.dispose();
		}
	});

	test('ViewportHost seeds mediaEnv even when initial viewport is 0x0', () => {
		const env = createMockHostEnvironment({ width: 0, height: 0 });
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-zero-media',
			hostDocument: env.hostDoc,
			colorScheme: 'dark',
			reducedMotion: 'reduce',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			assert.ok(host.mediaEnv !== null);
			assert.equal(host.mediaEnv.colorScheme, 'dark');
			assert.equal(host.mediaEnv.reducedMotion, 'reduce');
			assert.equal(host.mediaEnv.width, 1280);
			assert.equal(host.mediaEnv.height, 720);
		} finally {
			host.dispose();
		}
	});

	test('ShadowFrame reads container computed colorScheme when options.hostEnv.colorScheme is unset', () => {
		const env = createMockHostEnvironment({
			computedHostColorScheme: 'dark',
		});
		const frame = new ShadowFrame(env.hostEl, {
			hostDocument: env.hostDoc,
			inProcess: true,
			url: 'https://example.com/',
		});
		try {
			assert.equal(frame.hostEnv.colorScheme, 'dark');
			assert.equal(env.hostEl.style.getPropertyValue('color-scheme'), '');
			assert.ok(
				frame.viewport.appliedStyleSheetTexts[0].includes(
					'@layer stomp-reset {\n:host { color-scheme: dark; }',
				),
			);

			frame.handleWorkerInbound(
				encodeWireFrame(WIRE_OP.CUSTOM, {
					kind: 'PAGE_META',
					tabId: frame.tabId,
					pageColorScheme: 'light dark',
				}),
			);
			assert.equal(frame.pageColorScheme, 'light dark');
			assert.ok(
				frame.viewport.appliedStyleSheetTexts[0].includes(
					'@layer stomp-reset {\n:host { color-scheme: dark; }',
				),
			);
		} finally {
			frame.dispose();
		}
	});

	test('syncRootBackground propagates html background with body fallback and skips thrash while renderBlocked', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-bg',
			hostDocument: env.hostDoc,
			onLayoutSync: () => {},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const rootEl = env.hostEl.shadowRoot.childNodes[0].childNodes[0];
			host.setRenderBlocked(true, 10000);
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-color',
					value: 'rgb(18, 18, 18)',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'overflow-y',
					value: 'hidden',
				},
			]);
			host.flush();
			// Deferred while renderBlocked === true.
			assert.equal(rootEl.style.getPropertyValue('background-color'), '');
			assert.equal(rootEl.style.getPropertyValue('overflow-y'), '');

			host.setRenderBlocked(false);
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(18, 18, 18)',
			);
			assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'hidden');

			// Non-overflow style write on body must NOT clear propagation attribute.
			env.removedAttrLog.length = 0;
			host.enqueue([
				{ op: MUTATION_OP.SET_STYLE, nodeId: 2, name: 'color', value: 'red' },
			]);
			host.flush();
			assert.equal(
				env.removedAttrLog.filter(
					(e) => e.attr === 'data-vdom-overflow-propagated',
				).length,
				0,
			);

			// html background wins over body background.
			host.enqueue([
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'background-color',
					value: 'rgb(255, 0, 0)',
				},
			]);
			host.flush();
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(255, 0, 0)',
			);

			// Transparent html falls back to body again.
			host.enqueue([
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'background-color',
					value: 'rgba(0, 0, 0, 0)',
				},
			]);
			host.flush();
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(18, 18, 18)',
			);

			// Clearing both clears rootEl background.
			host.enqueue([
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'background-color',
					value: '',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-color',
					value: '',
				},
			]);
			host.flush();
			assert.equal(rootEl.style.getPropertyValue('background-color'), '');
		} finally {
			host.dispose();
		}
	});

	test('syncDirtyLayouts bounds eager reads when syncLayoutActive (SAB) is true', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-sab-bound',
			hostDocument: env.hostDoc,
			syncLayoutActive: true,
			onLayoutSync: () => {},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const cmds = [{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' }];
			cmds.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 });
			for (let id = 2; id <= 150; id++) {
				cmds.push({ op: MUTATION_OP.CREATE_EL, nodeId: id, tagName: 'div' });
				cmds.push({ op: MUTATION_OP.APPEND, parentId: 1, childId: id });
			}
			host.enqueue(cmds);
			host.flush();
			let totalReads = 0;
			for (let id = 2; id <= 150; id++) {
				totalReads += host.getNode(id)?.rectReads ?? 0;
			}
			assert.ok(
				totalReads <= 64,
				`Expected <= 64 eager rect reads with SAB active, got ${totalReads}`,
			);
		} finally {
			host.dispose();
		}
	});

	test('syncHostFontStyles short-circuits before syncHostFontFaces when CSS is unchanged', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-font-sc',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			let fontFaceCalls = 0;
			const orig = host.syncHostFontFaces.bind(host);
			host.syncHostFontFaces = (css) => {
				fontFaceCalls++;
				return orig(css);
			};
			host.enqueue([
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 1,
					cssText:
						'@font-face { font-family: "TestFont"; src: url("data:font/woff2;base64,AA=="); }',
				},
			]);
			host.flush();
			assert.equal(fontFaceCalls, 1);

			host.syncHostFontStyles();
			host.syncHostFontStyles();
			assert.equal(fontFaceCalls, 1);
		} finally {
			host.dispose();
		}
	});

	test('cleanupRemovedSubtree cleans native shadow roots, sheets, and collapsedNodeIds', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-sr-clean',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: '#shadow-root' },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'span' },
				{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 50,
					cssText:
						'/*@vdom-sr:2*/\n@font-face { font-family: "SrFont"; src: url("data:font/woff2;base64,AA=="); }\n.inner { color: green; }',
				},
			]);
			host.flush();

			const sr = host.nativeShadowRoots.get(2);
			assert.ok(sr);
			sr.adoptedStyleSheets = [{}];
			host.collapsedNodeIds.add(1);
			host.collapsedNodeIds.add(3);
			assert.equal(host.shadowRootSheets.has(2), true);
			assert.equal(host.sheetShadowRootIds.get(50), 2);
			assert.equal(host.nodes.has(3), true);

			host.enqueue([{ op: MUTATION_OP.REMOVE, parentId: 0, childId: 1 }]);
			host.flush();

			assert.equal(sr.adoptedStyleSheets.length, 0);
			assert.equal(host.nativeShadowRoots.has(2), false);
			assert.equal(host.shadowRootNodeIds.has(2), false);
			assert.equal(host.shadowRootSheets.has(2), false);
			assert.equal(host.shadowRootStyleEls.has(2), false);
			assert.equal(host.sheetShadowRootIds.has(50), false);
			assert.equal(host.sheetFontFaces.has(50), false);
			assert.equal(host.sheetProperties.has(50), false);
			assert.equal(host.nodes.has(3), false);
			assert.equal(host.collapsedNodeIds.has(1), false);
			assert.equal(host.collapsedNodeIds.has(3), false);
		} finally {
			host.dispose();
		}
	});

	test('dispose cancels pendingRescopeFrameId before microtaskCancels and invokes cancel thunks', () => {
		const env = createMockHostEnvironment();
		const callOrder = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-cancel',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 42,
			cancelFrame: (id) => {
				callOrder.push(`cancelFrame:${id}`);
			},
		});
		host.pendingRescopeFrameId = 42;
		host.microtaskCancels.set(7, () => {
			callOrder.push('microtaskCancel:7');
		});
		host.dispose();
		assert.deepEqual(callOrder, ['cancelFrame:42', 'microtaskCancel:7']);
		assert.equal(host.microtaskCancels.size, 0);
	});

	test('blob URL gen guard revokes stale resolves without revoking borrowed URLs', async () => {
		const env = createMockHostEnvironment();
		const revoked = [];
		const origRevoke = URL.revokeObjectURL;
		URL.revokeObjectURL = (u) => {
			revoked.push(u);
		};
		try {
			let resolvePending;
			const host = new ViewportHost(env.hostEl, {
				instanceId: 'vp-blob-gen',
				hostDocument: env.hostDoc,
				loadAssetBlobUrl: () =>
					new Promise((res) => {
						resolvePending = res;
					}),
				scheduleFrame: () => 1,
				cancelFrame: () => {},
			});

			const pendingFetch = host.fetchAssetBlobUrlDeduped(
				'https://example.com/late.png',
			);
			host.preloadAssetBlobUrl(
				'https://example.com/borrowed.png',
				'blob:borrowed-1',
				false,
			);
			host.clearAssetBlobCache(true);

			// Borrowed URL must not be revoked by ViewportHost.
			assert.equal(revoked.includes('blob:borrowed-1'), false);

			// Stale resolve must be revoked and discarded.
			resolvePending('blob:stale-1');
			const result = await pendingFetch;
			assert.equal(result, null);
			assert.ok(revoked.includes('blob:stale-1'));

			// Evicting borrowed URL under 512-entry LRU must not revoke it.
			host.preloadAssetBlobUrl(
				'https://example.com/borrowed-lru.png',
				'blob:borrowed-lru',
				false,
			);
			for (let i = 0; i < 520; i++) {
				host.preloadAssetBlobUrl(
					`https://example.com/item-${i}.png`,
					`blob:item-${i}`,
				);
			}
			assert.equal(revoked.includes('blob:borrowed-lru'), false);
			host.dispose();
		} finally {
			URL.revokeObjectURL = origRevoke;
		}
	});

	test('SET_SHEET does not run duplicate synchronous and rAF rescopes when assets resolve', async () => {
		const env = createMockHostEnvironment();
		let nextFrameId = 1;
		const scheduled = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-rescope-dedupe',
			baseUrl: 'https://example.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (url) => `blob:https://host.test/${url}`,
			scheduleFrame: (cb) => {
				const id = nextFrameId++;
				scheduled.push({ id, cb });
				return id;
			},
			cancelFrame: (id) => {
				const idx = scheduled.findIndex((s) => s.id === id);
				if (idx !== -1) scheduled.splice(idx, 1);
			},
		});
		try {
			let rescopeCount = 0;
			const origRescope = host.rescopeSheet.bind(host);
			host.rescopeSheet = (...args) => {
				rescopeCount++;
				return origRescope(...args);
			};

			host.enqueue([
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 1,
					cssText:
						'.a { background: url("/a.png"); } .b { background: url("/b.png"); }',
				},
			]);
			host.flush();
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(rescopeCount, 0);
			while (scheduled.length > 0) {
				const next = scheduled.shift();
				next.cb();
			}
			assert.equal(rescopeCount, 1);
		} finally {
			host.dispose();
		}
	});

	test('ViewportHost.enqueueTransferable accepts Uint8Array slice directly without double-coalesce', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-u8',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const ab = encodeMutationBatch([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			const padded = new Uint8Array(ab.byteLength + 8);
			padded.set(new Uint8Array(ab), 4);
			const slice = padded.subarray(4, 4 + ab.byteLength);

			host.enqueueTransferable(slice);
			assert.equal(host.pendingNeedsCoalesce, false);
			host.flush();
			assert.ok(host.getNode(1));
		} finally {
			host.dispose();
		}
	});

	test('ShadowFrame aborts stream fetches, flushes edge waiters, enforces 32MB cap, and enforces 1024 blob LRU', async () => {
		const env = createMockHostEnvironment();
		const revoked = [];
		const origRevoke = URL.revokeObjectURL;
		const origCreate = URL.createObjectURL;
		let seq = 0;
		URL.createObjectURL = () => `blob:edge-${++seq}`;
		URL.revokeObjectURL = (u) => {
			revoked.push(u);
		};
		try {
			const frame = new ShadowFrame(env.hostEl, {
				hostDocument: env.hostDoc,
				inProcess: true,
				url: 'https://example.com/',
			});

			// activeStreamFetchAborts aborted on stop()
			const ac1 = new AbortController();
			frame.activeStreamFetchAborts.set(1, ac1);
			frame.stop();
			assert.equal(ac1.signal.aborted, true);
			assert.equal(frame.activeStreamFetchAborts.size, 0);

			// activeEdgeBundleWaiters flushed on loadHTML()
			let resolvedWaiter = undefined;
			frame.activeEdgeBundleWaiters.set('https://example.com/a.js', [
				(v) => {
					resolvedWaiter = v;
				},
			]);
			frame.loadHTML('<html><body></body></html>', 'https://example.com/');
			assert.equal(resolvedWaiter, null);
			assert.equal(frame.activeEdgeBundleWaiters.size, 0);

			// 64 MB total byte cap on preloadedEdgeResources
			const chunk = new Uint8Array(24 * 1024 * 1024);
			frame.storePreloadedEdgeResource('https://example.com/1.bin', {
				status: 200,
				url: 'https://example.com/1.bin',
				contentType: 'application/octet-stream',
				headers: [],
				body: chunk,
				entryType: 0,
			});
			frame.storePreloadedEdgeResource('https://example.com/2.bin', {
				status: 200,
				url: 'https://example.com/2.bin',
				contentType: 'application/octet-stream',
				headers: [],
				body: new Uint8Array(24 * 1024 * 1024),
				entryType: 0,
			});
			frame.storePreloadedEdgeResource('https://example.com/3.bin', {
				status: 200,
				url: 'https://example.com/3.bin',
				contentType: 'application/octet-stream',
				headers: [],
				body: new Uint8Array(24 * 1024 * 1024),
				entryType: 0,
			});
			assert.equal(
				frame.preloadedEdgeResources.has('https://example.com/1.bin'),
				false,
			);
			assert.ok(frame.preloadedEdgeBytes <= 64 * 1024 * 1024);

			// 1024-entry LRU inside seedEdgeBlobUrl
			for (let i = 0; i < 1030; i++) {
				frame.seedEdgeBlobUrl(`https://example.com/e-${i}.png`, {
					status: 200,
					url: `https://example.com/e-${i}.png`,
					contentType: 'image/png',
					headers: [],
					body: new Uint8Array([1, 2, 3]),
					entryType: 0,
				});
			}
			assert.ok(frame.activeBlobUrls.size <= 1024);
			assert.ok(revoked.length >= 6);

			// dispose calls clearAssetBlobCache before viewport.dispose
			const order = [];
			const origClear = frame.clearAssetBlobCache.bind(frame);
			const origVpDispose = frame.viewport.dispose.bind(frame.viewport);
			frame.clearAssetBlobCache = () => {
				order.push('clearAssetBlobCache');
				return origClear();
			};
			frame.viewport.dispose = () => {
				order.push('viewport.dispose');
				return origVpDispose();
			};
			frame.dispose();
			assert.deepEqual(order, ['clearAssetBlobCache', 'viewport.dispose']);
		} finally {
			URL.revokeObjectURL = origRevoke;
			URL.createObjectURL = origCreate;
		}
	});

	test('ShadowFrame sends STOMP_WASM_MODULES with worker scope before INIT for real workers', async () => {
		const env = createMockHostEnvironment();
		const origWorker = globalThis.Worker;
		const origFetch = globalThis.fetch;
		const fetchedUrls = [];
		const posted = [];
		const dummyWasm = new Uint8Array([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		]);

		globalThis.fetch = async (url) => {
			fetchedUrls.push(String(url));
			return new Response(dummyWasm, {
				status: 200,
				headers: { 'content-type': 'application/wasm' },
			});
		};
		globalThis.Worker = class MockWorker {
			constructor() {}
			addEventListener() {}
			removeEventListener() {}
			postMessage(msg) {
				posted.push(msg);
			}
			terminate() {}
		};

		try {
			const frame = new ShadowFrame(env.hostEl, {
				hostDocument: env.hostDoc,
				workerUrl: 'https://host.test/custom-rt/vdomWorker.js?v=2',
				url: 'https://example.com/',
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(
				fetchedUrls.some((u) => u.startsWith('https://host.test/custom-rt/')),
			);
			const initIdx = posted.findIndex(
				(m) => m instanceof ArrayBuffer || m instanceof Uint8Array,
			);
			assert.ok(initIdx >= 0);
			// Second worker created after modules are cached sends STOMP_WASM_MODULES synchronously before INIT.
			posted.length = 0;
			const frame2 = new ShadowFrame(env.hostEl, {
				hostDocument: env.hostDoc,
				workerUrl: 'https://host.test/custom-rt/vdomWorker.js?v=2',
				url: 'https://example.com/',
			});
			const wasmIdx = posted.findIndex(
				(m) => m && typeof m === 'object' && m.type === 'STOMP_WASM_MODULES',
			);
			const initIdx2 = posted.findIndex(
				(m) => m instanceof ArrayBuffer || m instanceof Uint8Array,
			);
			assert.ok(wasmIdx >= 0, 'Expected STOMP_WASM_MODULES to be sent');
			assert.ok(initIdx2 >= 0, 'Expected INIT frame to be sent');
			assert.ok(
				wasmIdx < initIdx2,
				`Expected STOMP_WASM_MODULES (${wasmIdx}) before INIT (${initIdx2})`,
			);
			frame2.dispose();
			frame.dispose();
		} finally {
			globalThis.Worker = origWorker;
			globalThis.fetch = origFetch;
		}
	});

	test('syncRootBackground sets/clears data-vdom-bg-propagated and propagates image sub-properties', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-bg-prop',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const rootEl = env.hostEl.shadowRoot.childNodes[0].childNodes[0];
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-color',
					value: 'rgb(255, 255, 255)',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-image',
					value: 'url("https://example.com/bg.png")',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-position',
					value: 'center center',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-size',
					value: 'cover',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-repeat',
					value: 'no-repeat',
				},
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-attachment',
					value: 'fixed',
				},
			]);
			host.flush();
			const htmlEl = host.getNode(1);
			const bodyEl = host.getNode(2);
			assert.equal(bodyEl.hasAttribute('data-vdom-bg-propagated'), true);
			assert.equal(htmlEl.hasAttribute('data-vdom-bg-propagated'), false);
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(255, 255, 255)',
			);
			assert.equal(rootEl.style.getPropertyValue('background-size'), 'cover');
			assert.equal(
				rootEl.style.getPropertyValue('background-position'),
				'center center',
			);
			assert.equal(
				rootEl.style.getPropertyValue('background-repeat'),
				'no-repeat',
			);
			assert.equal(
				rootEl.style.getPropertyValue('background-attachment'),
				'fixed',
			);

			// html wins and moves data-vdom-bg-propagated from body to html.
			host.enqueue([
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'background-color',
					value: 'rgb(10, 20, 30)',
				},
			]);
			host.flush();
			assert.equal(htmlEl.hasAttribute('data-vdom-bg-propagated'), true);
			assert.equal(bodyEl.hasAttribute('data-vdom-bg-propagated'), false);
			assert.equal(rootEl.style.getPropertyValue('background-image'), '');
			assert.equal(rootEl.style.getPropertyValue('background-size'), '');

			host.resetForNavigation('https://example.com/');
			assert.equal(host.bgPropagatedNodeId, null);
			assert.equal(rootEl.style.getPropertyValue('background-color'), '');
			assert.equal(rootEl.style.getPropertyValue('background-size'), '');
		} finally {
			host.dispose();
		}
	});

	test('dual color-scheme resolves to hostColorScheme preserving only in reset sheet and inline styles', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-dual-scheme',
			hostDocument: env.hostDoc,
			colorScheme: 'dark',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.setPageColorScheme('only light dark');
			assert.ok(
				host.appliedStyleSheetTexts[0].includes(
					'@layer stomp-reset {\n:host { color-scheme: only dark; }',
				),
			);

			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'color-scheme',
					value: 'light dark',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'style',
					value: 'color-scheme: only light dark;',
				},
			]);
			host.flush();
			assert.equal(
				host.getNode(1).style.getPropertyValue('color-scheme'),
				'dark',
			);
			assert.equal(
				host.getNode(2).getAttribute('style'),
				'color-scheme: only dark;',
			);
		} finally {
			host.dispose();
		}
	});

	test('replaceTransferredCanvas copies all attributes from previous canvas', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-canvas-attrs',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'id', value: 'gl-canvas' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'width', value: '640' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'height', value: '360' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 1,
					name: 'data-testid',
					value: 'hero-canvas',
				},
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'tabindex', value: '0' },
			]);
			host.flush();
			const prev = host.getNode(1);
			// Expose a DOM-like NamedNodeMap array on the mock canvas.
			prev.attributes = Array.from(prev.attrs.entries()).map(
				([name, value]) => ({
					name,
					value,
					namespaceURI: null,
				}),
			);
			const replaced = host.replaceTransferredCanvas(1, prev);
			assert.equal(replaced.getAttribute('id'), 'gl-canvas');
			assert.equal(replaced.getAttribute('width'), '640');
			assert.equal(replaced.getAttribute('height'), '360');
			assert.equal(replaced.getAttribute('data-testid'), 'hero-canvas');
			assert.equal(replaced.getAttribute('tabindex'), '0');
		} finally {
			host.dispose();
		}
	});

	test('source src async blob resolution triggers parent video load() and autoplay play()', async () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-video-source',
			baseUrl: 'https://example.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async () => 'blob:https://host.test/video-1',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'video' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'source' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			]);
			host.flush();
			const videoEl = host.getNode(1);
			let loadCalls = 0;
			let playCalls = 0;
			videoEl.autoplay = true;
			videoEl.load = () => {
				loadCalls += 1;
			};
			videoEl.play = async () => {
				playCalls += 1;
			};

			host.enqueue([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'src',
					value: 'https://example.com/clip.mp4',
				},
			]);
			host.flush();
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(
				host.getNode(2).getAttribute('src'),
				'blob:https://host.test/video-1',
			);
			assert.equal(loadCalls, 1);
			assert.equal(playCalls, 1);
		} finally {
			host.dispose();
		}
	});

	test('srcset fetches only the single best candidate, skips non-matching source media, and defers offscreen lazy images', async () => {
		const env = createMockHostEnvironment({ width: 400, height: 800 });
		const fetched = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-srcset-best',
			baseUrl: 'https://example.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (url) => {
				fetched.push(url);
				return `blob:https://host.test/${encodeURIComponent(url)}`;
			},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		host.applyViewportDimensions(400, 800, 2, false);
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'width', value: '300' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 1,
					name: 'srcset',
					value:
						'https://example.com/a-300.jpg 300w, https://example.com/a-600.jpg 600w, https://example.com/a-1200.jpg 1200w',
				},
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'source' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'media',
					value: '(min-width: 9999px)',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'srcset',
					value:
						'https://example.com/wide-1.jpg 1x, https://example.com/wide-2.jpg 2x',
				},
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'img' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 3 },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'loading', value: 'lazy' },
			]);
			host.flush();
			// Position node 3 well below the fold before assigning srcset.
			host.getNode(3).getBoundingClientRect = () => ({
				x: 0,
				y: 3000,
				left: 0,
				top: 3000,
				bottom: 3200,
				width: 200,
				height: 200,
			});
			host.enqueue([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'srcset',
					value:
						'https://example.com/lazy-1.jpg 1x, https://example.com/lazy-2.jpg 2x',
				},
			]);
			host.flush();
			await new Promise((r) => setTimeout(r, 15));
			assert.deepEqual(fetched, ['https://example.com/a-600.jpg']);
		} finally {
			host.dispose();
		}
	});

	test('ShadowRoot sheet tracking skips redundant textContent writes and rescopes only media-dependent sheets', () => {
		const env = createMockHostEnvironment({ width: 800, height: 600 });
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-sr-media',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: '#shadow-root' },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 10,
					cssText: '/*@vdom-sr:2*/\n.static { color: blue; }',
				},
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 11,
					cssText:
						'/*@vdom-sr:2*/\n@media (min-width: 900px) { .wide { color: red; } }',
				},
			]);
			host.flush();
			assert.equal(host.mediaDependentShadowSheets.has(10), false);
			assert.equal(host.mediaDependentShadowSheets.has(11), true);

			const rescopedIds = [];
			const origApply = host.applyShadowRootSheet.bind(host);
			host.applyShadowRootSheet = (srId, sid, css, passes, defer) => {
				rescopedIds.push({ sid, defer });
				return origApply(srId, sid, css, passes, defer);
			};

			host.applyViewportDimensions(1024, 768, 1, false);
			assert.deepEqual(rescopedIds, [{ sid: 11, defer: true }]);
		} finally {
			host.dispose();
		}
	});

	test('syncDirtyLayouts throttles to once per frame and round-robins observedLayoutNodeIds capped at 64', () => {
		const env = createMockHostEnvironment();
		const scheduled = [];
		let nextFrameId = 1;
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-layout-rr',
			hostDocument: env.hostDoc,
			onLayoutSync: () => {},
			scheduleFrame: (cb) => {
				const id = nextFrameId++;
				scheduled.push({ id, cb });
				return id;
			},
			cancelFrame: (id) => {
				const idx = scheduled.findIndex((s) => s.id === id);
				if (idx !== -1) scheduled.splice(idx, 1);
			},
		});
		try {
			const cmds = [];
			for (let id = 1; id <= 100; id++) {
				cmds.push({ op: MUTATION_OP.CREATE_EL, nodeId: id, tagName: 'div' });
				cmds.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: id });
			}
			host.enqueue(cmds);
			host.flush();
			for (let id = 1; id <= 100; id++) {
				host.observedLayoutNodeIds.add(id);
				host.getNode(id).rectReads = 0;
			}
			// Advance one frame to clear throttle state without looping.
			const resetCb = scheduled.shift();
			if (resetCb) resetCb.cb();
			for (let id = 1; id <= 100; id++) {
				host.getNode(id).rectReads = 0;
			}
			// Clear the throttle scheduled by resetCb and reset cursor to 0.
			const clearCb = scheduled.shift();
			if (clearCb) {
				host.layoutSyncThrottleFrameId = null;
				host.layoutSyncRanThisFrame = false;
			}
			host.observedLayoutCursor = 0;
			for (let id = 1; id <= 100; id++) {
				host.getNode(id).rectReads = 0;
			}

			// First sync in frame reads exactly 64 observed nodes.
			host.syncDirtyLayouts();
			let readsFrame1 = 0;
			for (let id = 1; id <= 100; id++) {
				readsFrame1 += host.getNode(id).rectReads;
			}
			assert.equal(readsFrame1, 64);

			// Second sync in SAME frame is throttled to 0 additional reads.
			host.syncDirtyLayouts();
			let readsSameFrame = 0;
			for (let id = 1; id <= 100; id++) {
				readsSameFrame += host.getNode(id).rectReads;
			}
			assert.equal(readsSameFrame, 64);

			// Next frame advances the round-robin cursor to cover remaining nodes (65..100).
			const nextFrameCb = scheduled.shift();
			assert.ok(nextFrameCb);
			nextFrameCb.cb();
			assert.ok(host.getNode(65).rectReads > 0);
			assert.ok(host.getNode(100).rectReads > 0);
		} finally {
			host.dispose();
		}
	});

	test('ShadowFrame batches WIRE_OP.MUTATIONS via rAF instead of sync flush and resets activeAssetFetches per gen', () => {
		const env = createMockHostEnvironment();
		const frame = new ShadowFrame(env.hostEl, {
			hostDocument: env.hostDoc,
			inProcess: true,
			url: 'https://example.com/',
		});
		try {
			let flushCalls = 0;
			const origFlush = frame.viewport.flush.bind(frame.viewport);
			frame.viewport.flush = () => {
				flushCalls += 1;
				return origFlush();
			};
			const batch = encodeMutationBatch([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			frame.handleWorkerInbound(encodeWireFrame(WIRE_OP.MUTATIONS, batch));
			assert.equal(flushCalls, 0);

			// activeAssetFetches resets on clearAssetBlobCache and ignores stale gen decrements.
			const oldGen = frame.blobCacheGen;
			frame.incrementActiveAssetFetches(oldGen);
			frame.incrementActiveAssetFetches(oldGen);
			assert.equal(frame.activeAssetFetches, 2);
			frame.clearAssetBlobCache();
			assert.equal(frame.activeAssetFetches, 0);
			frame.incrementActiveAssetFetches(frame.blobCacheGen);
			assert.equal(frame.activeAssetFetches, 1);
			frame.decrementActiveAssetFetches(oldGen);
			assert.equal(frame.activeAssetFetches, 1);
		} finally {
			frame.dispose();
		}
	});

	test('flush skips drainPendingSheetRescopes while pendingRescopeFrameId is active', () => {
		const env = createMockHostEnvironment();
		let drainCalls = 0;
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-no-sync-rescope',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 99,
			cancelFrame: () => {},
		});
		try {
			const origDrain = host.drainPendingSheetRescopes.bind(host);
			host.drainPendingSheetRescopes = () => {
				drainCalls += 1;
				return origDrain();
			};
			host.pendingSheetRescopes.add(1);
			host.pendingRescopeFrameId = 99;
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			host.flush();
			assert.equal(drainCalls, 0);
		} finally {
			host.dispose();
		}
	});

	test('resetForNavigation and dispose release pointer captures, close paintDecoder, and reset scroll offset', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-teardown-audit',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			host.flush();

			const el = host.getNode(1);
			const captured = [];
			const released = [];
			el.setPointerCapture = (id) => captured.push(id);
			el.releasePointerCapture = (id) => released.push(id);

			// SET_POINTER_CAPTURE ignores unknown/detached nodeIds.
			host.handleMediaCommand({
				type: 'SET_POINTER_CAPTURE',
				nodeId: 9999,
				pointerId: 77,
			});
			assert.equal(host.activeCapturedPointers.has(77), false);

			host.handleMediaCommand({
				type: 'SET_POINTER_CAPTURE',
				nodeId: 1,
				pointerId: 42,
			});
			assert.deepEqual(captured, [42]);
			host.rootEl.scrollTop = 240;
			host.rootEl.scrollLeft = 80;

			host.resetForNavigation('https://next.example/');
			assert.deepEqual(released, [42]);
			assert.equal(host.activeCapturedPointers.size, 0);
			assert.equal(host.rootEl.scrollTop, 0);
			assert.equal(host.rootEl.scrollLeft, 0);

			// dispose() must close paintDecoder and release any active pointer capture.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
			]);
			host.flush();
			const el2 = host.getNode(2);
			const released2 = [];
			el2.setPointerCapture = () => {};
			el2.releasePointerCapture = (id) => released2.push(id);
			host.handleMediaCommand({
				type: 'SET_POINTER_CAPTURE',
				nodeId: 2,
				pointerId: 7,
			});
			let decoderClosed = 0;
			host.paintDecoder = {
				state: 'configured',
				close() {
					decoderClosed += 1;
					this.state = 'closed';
				},
			};

			host.dispose();
			assert.deepEqual(released2, [7]);
			assert.equal(host.activeCapturedPointers.size, 0);
			assert.equal(decoderClosed, 1);
			assert.equal(host.paintDecoder, null);
		} finally {
			host.dispose();
		}
	});

	test('resetForNavigation and dispose exit owned pointerLock and fullscreen without affecting foreign locks', () => {
		const env = createMockHostEnvironment();
		let exitPointerLockCalls = 0;
		let exitFullscreenCalls = 0;
		env.hostDoc.pointerLockElement = null;
		env.hostDoc.fullscreenElement = null;
		env.hostDoc.exitPointerLock = () => {
			exitPointerLockCalls += 1;
			env.hostDoc.pointerLockElement = null;
		};
		env.hostDoc.exitFullscreen = () => {
			exitFullscreenCalls += 1;
			env.hostDoc.fullscreenElement = null;
			return Promise.reject(new Error('not fullscreen'));
		};

		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-locks-audit',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			host.flush();
			const canvas = host.getNode(1);

			// Foreign locks (belonging to another element outside this viewport) must NOT be exited.
			const foreignEl = env.hostDoc.createElement('div');
			env.hostDoc.pointerLockElement = foreignEl;
			env.hostDoc.fullscreenElement = foreignEl;
			host.resetForNavigation('https://other.example/');
			assert.equal(exitPointerLockCalls, 0);
			assert.equal(exitFullscreenCalls, 0);

			// Locks owned by this viewport MUST be exited on resetForNavigation.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
			]);
			host.flush();
			const canvas2 = host.getNode(2);
			env.hostDoc.pointerLockElement = canvas2;
			env.hostDoc.fullscreenElement = canvas2;
			host.resetForNavigation('https://third.example/');
			assert.equal(exitPointerLockCalls, 1);
			assert.equal(exitFullscreenCalls, 1);
			assert.notEqual(canvas, canvas2);

			// Locks owned by this viewport MUST also be exited on dispose.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'video' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 3 },
			]);
			host.flush();
			const video = host.getNode(3);
			env.hostDoc.pointerLockElement = video;
			env.hostDoc.fullscreenElement = video;
			host.dispose();
			assert.equal(exitPointerLockCalls, 2);
			assert.equal(exitFullscreenCalls, 2);
		} finally {
			host.dispose();
		}
	});

	test('ms_create cleans up stale sourceBuffers and pendingSbCommands for replaced msId', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-ms-replace',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		const prevMediaSource = globalThis.MediaSource;
		const prevCreateObjectURL = URL.createObjectURL;
		const prevRevokeObjectURL = URL.revokeObjectURL;
		let seq = 0;
		globalThis.MediaSource = class MockMediaSource {
			constructor() {
				this.readyState = 'open';
				this.listeners = new Map();
			}
			addEventListener(type, fn) {
				this.listeners.set(type, fn);
			}
			removeEventListener(type, fn) {
				if (this.listeners.get(type) === fn) this.listeners.delete(type);
			}
		};
		URL.createObjectURL = () => `blob:mock-ms/${++seq}`;
		URL.revokeObjectURL = () => {};
		try {
			host.handleMediaCommand({ type: 'ms_create', msId: 10 });
			let cleaned = 0;
			host.sourceBuffers.set(100, {
				sb: {},
				queue: [() => {}],
				msId: 10,
				sbId: 100,
				cleanup: [
					() => {
						cleaned += 1;
					},
				],
			});
			host.pendingSbIds.add(100);
			host.pendingSbCommands.set(100, [{ type: 'ms_append', sbId: 100 }]);
			host.sourceBuffers.set(200, {
				sb: {},
				queue: [() => {}],
				msId: 20,
				sbId: 200,
				cleanup: [],
			});

			host.handleMediaCommand({ type: 'ms_create', msId: 10 });
			assert.equal(cleaned, 1);
			assert.equal(host.sourceBuffers.has(100), false);
			assert.equal(host.pendingSbIds.has(100), false);
			assert.equal(host.pendingSbCommands.has(100), false);
			// Unrelated msId's SourceBuffer stays untouched.
			assert.equal(host.sourceBuffers.has(200), true);
		} finally {
			host.dispose();
			globalThis.MediaSource = prevMediaSource;
			URL.createObjectURL = prevCreateObjectURL;
			URL.revokeObjectURL = prevRevokeObjectURL;
		}
	});
});
