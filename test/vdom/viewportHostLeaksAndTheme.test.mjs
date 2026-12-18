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
			assert.equal(reset3.includes('display: none'), false);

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
					'@layer stomp-reset {\n:host { color-scheme: light dark; }',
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
			const rootEl = env.hostEl.shadowRoot.childNodes[0];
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
						'/*@stomp-sr:2*/\n@font-face { font-family: "SrFont"; src: url("data:font/woff2;base64,AA=="); }\n.inner { color: green; }',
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

			// 32 MB total byte cap on preloadedEdgeResources
			const chunk = new Uint8Array(12 * 1024 * 1024);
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
				body: new Uint8Array(12 * 1024 * 1024),
				entryType: 0,
			});
			frame.storePreloadedEdgeResource('https://example.com/3.bin', {
				status: 200,
				url: 'https://example.com/3.bin',
				contentType: 'application/octet-stream',
				headers: [],
				body: new Uint8Array(12 * 1024 * 1024),
				entryType: 0,
			});
			assert.equal(
				frame.preloadedEdgeResources.has('https://example.com/1.bin'),
				false,
			);
			assert.ok(frame.preloadedEdgeBytes <= 32 * 1024 * 1024);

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
});
