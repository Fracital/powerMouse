import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));

const ALL_ENTRYPOINTS = [
	{ name: 'realm', entry: 'src/realm/index.ts' },
	{ name: 'vdom', entry: 'src/vdom/index.ts' },
	{ name: 'devtools', entry: 'src/devtools/index.ts' },
	{ name: 'kernel', entry: 'src/kernel/index.ts' },
	{ name: 'reactTsxRuntime', entry: 'src/realm/reactTsxRuntime.ts' },
	{ name: 'mdnWebPlatform', entry: 'src/realm/mdnWebPlatform.ts' },
	{ name: 'mdnStreamsCrypto', entry: 'src/realm/mdnStreamsCrypto.ts' },
	{
		name: 'mdnIndexedDbAndWorkers',
		entry: 'src/realm/mdnIndexedDbAndWorkers.ts',
	},
	{ name: 'mdnWebAudioRtc', entry: 'src/realm/mdnWebAudioRtc.ts' },
	{ name: 'mdnDomCore', entry: 'src/vdom/mdnDomCore.ts' },
	{ name: 'mdnEvents', entry: 'src/vdom/mdnEvents.ts' },
	{ name: 'mdnCssomObservers', entry: 'src/vdom/mdnCssomObservers.ts' },
	{ name: 'mdnHtmlElements', entry: 'src/vdom/mdnHtmlElements.ts' },
	{ name: 'mdnCanvasGraphics', entry: 'src/vdom/mdnCanvasGraphics.ts' },
	{ name: 'mdnWebGlSvg', entry: 'src/vdom/mdnWebGlSvg.ts' },
];

let tempDir;
const bundledPaths = new Map();
const loadedModules = new Map();

function createMockHostEnvironment() {
	const makeStyle = () => {
		const props = new Map();
		return {
			props,
			setProperty(k, v) {
				props.set(k, v);
			},
			removeProperty(k) {
				props.delete(k);
			},
		};
	};

	const makeNode = (nodeType, tagName = '') => {
		const attrs = new Map();
		const children = [];
		const node = {
			nodeType,
			tagName: tagName.toUpperCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children,
			style: makeStyle(),
			attrs,
			value: '',
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			appendChild(child) {
				if (child.parentNode) {
					const idx = child.parentNode.children.indexOf(child);
					if (idx >= 0) child.parentNode.children.splice(idx, 1);
				}
				child.parentNode = node;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				const idx = children.indexOf(ref);
				if (idx < 0) return node.appendChild(child);
				child.parentNode = node;
				children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx >= 0) {
					children.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
			get firstChild() {
				return children[0] ?? null;
			},
			getBoundingClientRect() {
				return { x: 8, y: 16, width: 240, height: 64 };
			},
			scrollTop: 0,
			scrollLeft: 0,
		};
		return node;
	};

	const hostDocument = {
		createElement(tag) {
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
	};

	const listeners = new Map();
	let attachedMode = null;
	const shadowChildren = [];
	const shadowRoot = {
		mode: 'closed',
		adoptedStyleSheets: [],
		children: shadowChildren,
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowChildren.push(child);
			return child;
		},
		removeChild(child) {
			const idx = shadowChildren.indexOf(child);
			if (idx >= 0) {
				shadowChildren.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		},
		get firstChild() {
			return shadowChildren[0] ?? null;
		},
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		dispatchMockEvent(type, ev) {
			const set = listeners.get(type);
			if (!set) return;
			for (const fn of set) fn(ev);
		},
		getListenerCount() {
			let total = 0;
			for (const set of listeners.values()) total += set.size;
			return total;
		},
	};

	const hostElement = {
		ownerDocument: hostDocument,
		attachShadow(init) {
			attachedMode = init.mode;
			return shadowRoot;
		},
	};

	return {
		hostDocument,
		hostElement,
		shadowRoot,
		getAttachedMode: () => attachedMode,
	};
}

function collectShadowText(node) {
	if (!node) return '';
	if (node.nodeType === 3) return node.textContent ?? '';
	return (node.children ?? []).map(collectShadowText).join('');
}

function findShadowNodeByTag(node, tagUpper) {
	if (!node) return null;
	if (node.tagName === tagUpper) return node;
	for (const child of node.children ?? []) {
		const hit = findShadowNodeByTag(child, tagUpper);
		if (hit) return hit;
	}
	return null;
}

function reqToPromise(req) {
	return new Promise((resolveReq, rejectReq) => {
		req.onsuccess = () => resolveReq(req.result);
		req.onerror = () => rejectReq(req.error);
	});
}

function txToPromise(tx) {
	return new Promise((resolveTx, rejectTx) => {
		tx.oncomplete = () => resolveTx();
		tx.onabort = () => rejectTx(tx.error ?? new Error('Transaction aborted'));
		tx.onerror = () => rejectTx(tx.error ?? new Error('Transaction error'));
	});
}

function createDocumentCdpAdapter(vdoc, styleEngine, sheets) {
	return {
		documentURL: vdoc.URL,
		baseURL: vdoc.URL,
		root: vdoc,
		querySelector(selector, rootNode) {
			const target = rootNode ?? vdoc;
			if (typeof target.querySelector === 'function') {
				return target.querySelector(selector);
			}
			return vdoc.querySelector(selector);
		},
		querySelectorAll(selector, rootNode) {
			const target = rootNode ?? vdoc;
			if (typeof target.querySelectorAll === 'function') {
				return target.querySelectorAll(selector);
			}
			return vdoc.querySelectorAll(selector);
		},
		getOuterHTML(node) {
			return node.outerHTML ?? '';
		},
		getComputedStyle(node) {
			if (node.nodeType !== 1) return {};
			return styleEngine.getComputedStyle(node).toObject();
		},
		getStyleSheets() {
			return sheets;
		},
		setStyleSheetText(styleSheetId, text) {
			const found = sheets.find((s) => s.styleSheetId === styleSheetId);
			if (found) found.text = text;
		},
	};
}

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-sanity-audit-'));
	await Promise.all(
		ALL_ENTRYPOINTS.map(async (ep) => {
			const outFile = join(tempDir, `${ep.name}.mjs`);
			await esbuild.build({
				entryPoints: [resolve(root, ep.entry)],
				outfile: outFile,
				bundle: true,
				format: 'esm',
				platform: 'neutral',
				mainFields: ['module', 'main'],
				target: 'es2022',
				logLevel: 'silent',
			});
			bundledPaths.set(ep.name, outFile);
		}),
	);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('1. Zero-overhead & zero-leak invariant across ALL 15 entrypoints', () => {
	test('dynamically importing all 15 bundles adds zero host globals, zero prototype mutations, and zero stray timers', async () => {
		const origSetTimeout = globalThis.setTimeout;
		const origSetInterval = globalThis.setInterval;
		const origSetImmediate = globalThis.setImmediate;

		const timerCalls = [];
		globalThis.setTimeout = (...args) => {
			timerCalls.push({ kind: 'setTimeout', delay: args[1] });
			return origSetTimeout(...args);
		};
		globalThis.setInterval = (...args) => {
			timerCalls.push({ kind: 'setInterval', delay: args[1] });
			return origSetInterval(...args);
		};
		globalThis.setImmediate = (...args) => {
			timerCalls.push({ kind: 'setImmediate' });
			return origSetImmediate(...args);
		};

		const baselineGlobalKeys = new Set(Reflect.ownKeys(globalThis));
		const baselineObjProtoKeys = new Set(Reflect.ownKeys(Object.prototype));
		const baselineArrProtoKeys = new Set(Reflect.ownKeys(Array.prototype));
		const baselineFnProtoKeys = new Set(Reflect.ownKeys(Function.prototype));

		try {
			for (const ep of ALL_ENTRYPOINTS) {
				const beforeTimers = timerCalls.length;
				const mod = await import(pathToFileURL(bundledPaths.get(ep.name)).href);
				loadedModules.set(ep.name, mod);

				assert.ok(
					Object.keys(mod).length > 0,
					`${ep.entry} must export at least one symbol`,
				);

				const addedGlobals = Reflect.ownKeys(globalThis).filter(
					(k) => !baselineGlobalKeys.has(k),
				);
				assert.deepEqual(
					addedGlobals,
					[],
					`${ep.entry} leaked globalThis keys: ${addedGlobals.map(String).join(', ')}`,
				);

				const addedObjProto = Reflect.ownKeys(Object.prototype).filter(
					(k) => !baselineObjProtoKeys.has(k),
				);
				assert.deepEqual(
					addedObjProto,
					[],
					`${ep.entry} mutated Object.prototype: ${addedObjProto.map(String).join(', ')}`,
				);

				const addedArrProto = Reflect.ownKeys(Array.prototype).filter(
					(k) => !baselineArrProtoKeys.has(k),
				);
				assert.deepEqual(
					addedArrProto,
					[],
					`${ep.entry} mutated Array.prototype: ${addedArrProto.map(String).join(', ')}`,
				);

				const addedFnProto = Reflect.ownKeys(Function.prototype).filter(
					(k) => !baselineFnProtoKeys.has(k),
				);
				assert.deepEqual(
					addedFnProto,
					[],
					`${ep.entry} mutated Function.prototype: ${addedFnProto.map(String).join(', ')}`,
				);

				assert.equal(
					timerCalls.length,
					beforeTimers,
					`${ep.entry} scheduled ${timerCalls.length - beforeTimers} stray timer(s) on import`,
				);
			}
		} finally {
			globalThis.setTimeout = origSetTimeout;
			globalThis.setInterval = origSetInterval;
			globalThis.setImmediate = origSetImmediate;
		}

		assert.equal(loadedModules.size, ALL_ENTRYPOINTS.length);
	});
});

describe('2. Full End-to-End Pipeline: Kernel + React 19 TSX + ESTG JIT + VDOM/ScopedCSS/ViewportHost + CDP + Fast Refresh HMR', () => {
	test('runs complete lifecycle end-to-end and disposes every counter cleanly to zero', async () => {
		const realmMod = loadedModules.get('realm');
		const vdomMod = loadedModules.get('vdom');
		const devtoolsMod = loadedModules.get('devtools');
		const kernelMod = loadedModules.get('kernel');
		const reactMod = loadedModules.get('reactTsxRuntime');

		assert.ok(realmMod && vdomMod && devtoolsMod && kernelMod && reactMod);

		// -----------------------------------------------------------------------
		// 2a. Boot StompKernel (mode: 'web', AOT/JIT enabled by default)
		// -----------------------------------------------------------------------
		const kernelEvents = [];
		const kernel = kernelMod.createKernel({
			mode: 'web',
			onEvent: (ev) => kernelEvents.push(ev),
		});

		assert.equal(kernel.mode, 'web');
		assert.equal(kernel.state, 'idle');
		assert.equal(kernel.execution.aot, true);
		assert.equal(kernel.execution.jit, true);
		assert.equal(kernel.execution.executionMode, 'tiered');
		assert.equal(kernel.execution.cachedData, true);
		assert.equal(kernel.renderDelegate.kind, 'web-shadow-dom');

		const subsystemLog = [];
		kernel.registerSubsystem({
			name: 'stomp-realm-runtime',
			init() {
				subsystemLog.push('realm:init');
			},
			start() {
				subsystemLog.push('realm:start');
			},
			stop() {
				subsystemLog.push('realm:stop');
			},
			dispose() {
				subsystemLog.push('realm:dispose');
			},
		});
		kernel.registerSubsystem({
			name: 'stomp-vdom-pipeline',
			dependencies: ['stomp-realm-runtime'],
			init() {
				subsystemLog.push('vdom:init');
			},
			start() {
				subsystemLog.push('vdom:start');
			},
			stop() {
				subsystemLog.push('vdom:stop');
			},
			dispose() {
				subsystemLog.push('vdom:dispose');
			},
		});

		await kernel.boot();
		assert.equal(kernel.state, 'running');
		assert.deepEqual(kernel.stats().activeSubsystems, [
			'stomp-realm-runtime',
			'stomp-vdom-pipeline',
		]);

		// -----------------------------------------------------------------------
		// 2b. StompRealm + StompVM.Script: ESTG v1 cachedData round-trip & Tier 1 -> Tier 2 JIT promotion
		// -----------------------------------------------------------------------
		const realm = new realmMod.StompRealm({
			id: 'e2e-main-realm',
			origin: 'https://e2e.stomp.test',
			isolationMode: 'vm',
		});

		// Verify StompRealm evaluation + environment isolation
		assert.equal(realm.evaluate('21 * 2'), 42);
		realm.evaluate('globalThis.__appTag = "stomp-e2e"');
		assert.equal(realm.evaluate('globalThis.__appTag'), 'stomp-e2e');
		assert.equal('__appTag' in globalThis, false);

		// Tier 1 -> Tier 2 JIT promotion + ESTG v1 cachedData round-trip via StompVM.Script
		const computeSource = `
			function computeScore(n) {
				var sum = 0;
				for (var i = 1; i <= n; i++) {
					sum += i;
				}
				return sum;
			}
			var total = 0;
			for (var k = 0; k < 25; k++) {
				total += computeScore(10);
			}
			total;
		`;

		const scriptCold = new realmMod.Script(computeSource, {
			filename: 'score.js',
			produceCachedData: true,
			executionMode: kernel.execution.executionMode,
			hotThreshold: 8,
		});
		assert.equal(scriptCold.cachedDataProduced, true);
		assert.equal(scriptCold.cachedDataRejected, false);

		const estgBytes = scriptCold.createCachedData();
		assert.ok(estgBytes instanceof Uint8Array);
		assert.equal(estgBytes[0], realmMod.ESTG_MAGIC[0]);
		assert.equal(estgBytes[1], realmMod.ESTG_MAGIC[1]);
		assert.equal(estgBytes[2], realmMod.ESTG_MAGIC[2]);
		assert.equal(estgBytes[3], realmMod.ESTG_MAGIC[3]);
		const estgView = new DataView(
			estgBytes.buffer,
			estgBytes.byteOffset,
			estgBytes.byteLength,
		);
		assert.equal(estgView.getUint32(4, true), realmMod.ESTG_VERSION);

		const scriptWarm = new realmMod.Script(computeSource, {
			filename: 'score.js',
			cachedData: estgBytes,
			executionMode: kernel.execution.executionMode,
			hotThreshold: 8,
		});
		assert.equal(scriptWarm.cachedDataRejected, false);
		assert.equal(scriptWarm.stats().cachedDataHits, 1);

		const vmCtx = realmMod.createContext({});
		const scoreResult = scriptWarm.runInContext(vmCtx);
		assert.equal(scoreResult, 55 * 25);
		const warmStats = scriptWarm.stats();
		assert.ok(
			warmStats.jitPromotions >= 1,
			`expected Tier 2 JIT promotion >= 1, got ${warmStats.jitPromotions}`,
		);
		assert.equal(warmStats.tier, 'jit');
		realmMod.disposeContext(vmCtx);

		// -----------------------------------------------------------------------
		// 2c. Compile React 19 TSX app (useState, generics, <svg>, Fragment)
		//     via transformReactTsx and execute inside StompVM.Script
		// -----------------------------------------------------------------------
		const tsxSource = `
			interface BadgeProps<T extends string> {
				label: T;
				value: number;
			}
			function Badge<T extends string>({ label, value }: BadgeProps<T>) {
				return (
					<span id="count-badge" className="badge" data-label={label}>
						{label}:{value}
					</span>
				);
			}
			function App() {
				const [count, setCount] = useState<number>(0);
				return (
					<>
						<section id="app-card" className="app-card" style={{ borderWidth: '2px' }}>
							<Badge<string> label="clicks" value={count} />
							<svg id="status-icon" width="24" height="24" viewBox="0 0 24 24">
								<circle cx="12" cy="12" r="10" fill="rebeccapurple" />
							</svg>
							<button id="inc-btn" onClick={() => setCount((c: number) => c + 1)}>
								Increment
							</button>
						</section>
					</>
				);
			}
			App;
		`;

		const transformed = reactMod.transformReactTsx(tsxSource, {
			filename: 'App.tsx',
			runtime: 'automatic',
			injectImports: false,
		});
		assert.equal(transformed.usedJsx, true);
		assert.equal(transformed.usedJsxs, true);
		assert.equal(transformed.usedFragment, true);
		assert.equal(transformed.code.includes('interface BadgeProps'), false);
		assert.equal(transformed.code.includes('<T extends string>'), false);

		const refresh = reactMod.createFastRefreshRuntime();
		const reactRt = reactMod.createReactRuntime(refresh);

		const appScript = new realmMod.Script(transformed.code, {
			filename: 'App.tsx',
			executionMode: 'native',
		});
		const appCtx = realmMod.createContext(reactRt.getRealmGlobals());
		const AppComponent = appScript.runInContext(appCtx);
		assert.equal(typeof AppComponent, 'function');

		// -----------------------------------------------------------------------
		// 2d. Render into VirtualDocument + ScopedStyleEngine + MutationRing -> ViewportHost (closed ShadowRoot)
		// -----------------------------------------------------------------------
		const env = createMockHostEnvironment();
		const doc = new vdomMod.VirtualDocument({ url: 'https://e2e.stomp.test/' });
		const ring = new vdomMod.MutationRing({ useSharedArrayBuffer: false });
		const geomCache = new vdomMod.LayoutGeometryCache({
			maxNodes: 128,
			useSharedArrayBuffer: false,
		});
		doc.setGeometryReader((id) => geomCache.readGeometry(id));
		const unbridge = vdomMod.bridgeDocumentToRing(doc, ring);

		const scheduledFrames = new Map();
		let nextFrameId = 1;
		const flushViewport = () => {
			viewportHost.enqueueFromRing(ring);
			for (const cb of Array.from(scheduledFrames.values())) {
				cb();
			}
			scheduledFrames.clear();
		};

		const viewportHost = new vdomMod.ViewportHost(env.hostElement, {
			instanceId: 'vp-e2e',
			baseUrl: 'https://e2e.stomp.test/',
			hostDocument: env.hostDocument,
			virtualDocument: doc,
			geometryCache: geomCache,
			scheduleFrame: (cb) => {
				const id = nextFrameId++;
				scheduledFrames.set(id, cb);
				return id;
			},
			cancelFrame: (id) => scheduledFrames.delete(id),
		});
		assert.equal(env.getAttachedMode(), 'closed');

		// Attach ScopedStyleEngine + push sheet to ViewportHost
		const styleEngine = new vdomMod.ScopedStyleEngine('vp-e2e');
		const appCssText =
			'.app-card { color: rgb(10, 20, 30); padding: 12px; }\n#count-badge { font-weight: 700; }';
		styleEngine.addStylesheet(appCssText);
		ring.push({
			op: vdomMod.MUTATION_OP.SET_SHEET,
			sheetId: 1,
			cssText: appCssText,
		});

		const htmlEl = doc.createElement('html');
		const bodyEl = doc.createElement('body');
		htmlEl.appendChild(bodyEl);
		doc.appendChild(htmlEl);

		const mountContainer = doc.createElement('div');
		mountContainer.id = 'react-root';
		doc.body.appendChild(mountContainer);

		const reactRoot = reactRt.createRoot(mountContainer, doc);
		reactRoot.render(reactRt.jsx(AppComponent, {}));
		flushViewport();

		// Verify live React DOM in VirtualDocument
		assert.equal(doc.querySelector('#count-badge')?.textContent, 'clicks:0');
		assert.equal(doc.querySelector('#status-icon')?.localName, 'svg');
		assert.equal(
			doc.querySelector('#status-icon circle')?.getAttribute('fill'),
			'rebeccapurple',
		);

		// Verify ScopedCSS + closed ShadowRoot mirror
		const shadowText = collectShadowText(env.shadowRoot);
		assert.match(shadowText, /clicks:0/);
		assert.match(shadowText, /Increment/);
		assert.ok(findShadowNodeByTag(env.shadowRoot, 'SVG'));
		assert.ok(
			viewportHost.appliedStyleSheetTexts.some((css) =>
				css.includes('rgb(10, 20, 30)'),
			),
		);

		// Click button in VirtualDocument and flush to closed ShadowRoot
		const incBtn = doc.querySelector('#inc-btn');
		assert.ok(incBtn);
		incBtn.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		flushViewport();
		assert.equal(doc.querySelector('#count-badge')?.textContent, 'clicks:1');
		assert.match(collectShadowText(env.shadowRoot), /clicks:1/);

		// -----------------------------------------------------------------------
		// 2e. Attach CDPBridge and inspect live rendered React DOM, CSS, and Realm
		// -----------------------------------------------------------------------
		const sheets = [
			{
				styleSheetId: 'app-sheet-1',
				sourceURL: 'https://e2e.stomp.test/app.css',
				origin: 'regular',
				text: appCssText,
			},
		];
		const cdpBundle = devtoolsMod.createStompCDPBridge({
			document: createDocumentCdpAdapter(doc, styleEngine, sheets),
			realm: {
				evaluate(expression) {
					return realm.evaluate(expression);
				},
			},
		});

		const { bridge } = cdpBundle;
		await bridge.dispatch({ id: 1, method: 'DOM.enable' });
		await bridge.dispatch({ id: 2, method: 'CSS.enable' });
		await bridge.dispatch({ id: 3, method: 'Runtime.enable' });

		const docRes = await bridge.dispatch({
			id: 4,
			method: 'DOM.getDocument',
			params: { depth: -1 },
		});
		assert.ok(docRes.result?.root);
		const rootNodeId = docRes.result.root.nodeId;

		const badgeQuery = await bridge.dispatch({
			id: 5,
			method: 'DOM.querySelector',
			params: { nodeId: rootNodeId, selector: '#count-badge' },
		});
		assert.ok(badgeQuery.result.nodeId > 0);

		const cardQuery = await bridge.dispatch({
			id: 6,
			method: 'DOM.querySelector',
			params: { nodeId: rootNodeId, selector: '#app-card' },
		});
		assert.ok(cardQuery.result.nodeId > 0);

		const svgQuery = await bridge.dispatch({
			id: 7,
			method: 'DOM.querySelector',
			params: { nodeId: rootNodeId, selector: '#status-icon' },
		});
		assert.ok(svgQuery.result.nodeId > 0);

		const computedCard = await bridge.dispatch({
			id: 8,
			method: 'CSS.getComputedStyleForNode',
			params: { nodeId: cardQuery.result.nodeId },
		});
		const computedCardMap = new Map(
			computedCard.result.computedStyle.map((p) => [p.name, p.value]),
		);
		assert.equal(computedCardMap.get('color'), 'rgb(10, 20, 30)');
		assert.equal(computedCardMap.get('padding'), '12px');

		const computedBadge = await bridge.dispatch({
			id: 9,
			method: 'CSS.getComputedStyleForNode',
			params: { nodeId: badgeQuery.result.nodeId },
		});
		const computedBadgeMap = new Map(
			computedBadge.result.computedStyle.map((p) => [p.name, p.value]),
		);
		assert.equal(computedBadgeMap.get('font-weight'), '700');

		const evalRes = await bridge.dispatch({
			id: 10,
			method: 'Runtime.evaluate',
			params: { expression: 'globalThis.__appTag + ":" + (6 * 7)' },
		});
		assert.equal(evalRes.result.result.value, 'stomp-e2e:42');

		// Unmount initial standalone React root before HMR-managed mount
		reactRoot.unmount();
		realmMod.disposeContext(appCtx);

		// -----------------------------------------------------------------------
		// 2f. Hot-reload React TSX component via HmrEngine + createFastRefreshRuntime()
		//     Verify state preservation on valid swap and clean rollback on broken edit
		// -----------------------------------------------------------------------
		const hmr = new kernelMod.HmrEngine({
			executionMode: kernel.execution.executionMode,
		});
		const hmrBridge = reactMod.createFastRefreshHmrBridge(hmr, refresh, {
			globals: reactRt.getRealmGlobals(),
		});

		const hmrV1 = `
			function CounterPanel() {
				const [count, setCount] = useState<number>(0);
				return (
					<>
						<div id="hmr-panel" className="app-card">
							<span id="hmr-count">v1:{count}</span>
							<svg width="16" height="16"><circle cx="8" cy="8" r="6" fill="blue" /></svg>
							<button id="hmr-inc" onClick={() => setCount((c: number) => c + 1)}>+</button>
						</div>
					</>
				);
			}
			exports.CounterPanel = CounterPanel;
		`;

		const load1 = hmrBridge.loadTsxModule('CounterPanel.tsx', hmrV1);
		assert.equal(load1.hmr.ok, true);

		const hmrRoot = reactRt.createRoot(mountContainer, doc);
		hmrRoot.render(reactRt.jsx(load1.hmr.exports.CounterPanel, {}));
		flushViewport();
		assert.equal(doc.querySelector('#hmr-count')?.textContent, 'v1:0');

		// Click 3 times -> count becomes 3
		for (let i = 0; i < 3; i++) {
			doc
				.querySelector('#hmr-inc')
				.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		}
		flushViewport();
		assert.equal(doc.querySelector('#hmr-count')?.textContent, 'v1:3');

		// Hot-swap to v2 with same hook signature -> MUST preserve count=3
		const hmrV2 = `
			function CounterPanel() {
				const [count, setCount] = useState<number>(0);
				return (
					<>
						<div id="hmr-panel" className="app-card hot">
							<span id="hmr-count">v2-hot:{count}</span>
							<svg width="16" height="16"><circle cx="8" cy="8" r="6" fill="green" /></svg>
							<button id="hmr-inc" onClick={() => setCount((c: number) => c + 1)}>+</button>
						</div>
					</>
				);
			}
			exports.CounterPanel = CounterPanel;
		`;
		const load2 = hmrBridge.updateTsxModule('CounterPanel.tsx', hmrV2);
		assert.equal(load2.hmr.ok, true);
		assert.equal(load2.refresh.preservedFamilies.length, 1);
		assert.equal(load2.refresh.remountedFamilies.length, 0);
		flushViewport();
		assert.equal(doc.querySelector('#hmr-count')?.textContent, 'v2-hot:3');
		assert.match(collectShadowText(env.shadowRoot), /v2-hot:3/);

		// Verify CDP sees the hot-swapped live DOM too
		await bridge.dispatch({
			id: 12,
			method: 'DOM.getDocument',
			params: { depth: -1 },
		});
		const hotCountQuery = await bridge.dispatch({
			id: 13,
			method: 'DOM.querySelector',
			params: { nodeId: rootNodeId, selector: '#hmr-count' },
		});
		assert.ok(hotCountQuery.result.nodeId > 0);
		const hotOuter = await bridge.dispatch({
			id: 14,
			method: 'DOM.getOuterHTML',
			params: { nodeId: hotCountQuery.result.nodeId },
		});
		assert.match(hotOuter.result.outerHTML, /v2-hot:3/);

		// Broken edit -> MUST roll back cleanly and keep working with count=3
		const rollbackEvents = [];
		const unsubRollback = hmr.onRollback((ev) => rollbackEvents.push(ev));
		const badUpdate = hmrBridge.updateTsxModule(
			'CounterPanel.tsx',
			`throw new Error('intentional-broken-hmr-edit');`,
		);
		assert.equal(badUpdate.hmr.ok, false);
		assert.equal(badUpdate.hmr.rolledBack, true);
		assert.equal(rollbackEvents.length, 1);
		unsubRollback();

		// Component still works after rollback: clicking increments 3 -> 4
		doc
			.querySelector('#hmr-inc')
			.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		flushViewport();
		assert.equal(doc.querySelector('#hmr-count')?.textContent, 'v2-hot:4');

		// -----------------------------------------------------------------------
		// 2g. Dispose EVERYTHING and verify all counters return to 0
		// -----------------------------------------------------------------------
		hmrRoot.unmount();
		hmrBridge.dispose();
		hmr.dispose();
		cdpBundle.dispose();
		viewportHost.dispose();
		unbridge();
		doc.dispose();
		realm.dispose();
		await kernel.shutdown();

		assert.equal(kernel.state, 'stopped');
		assert.equal(kernel.stats().activeSubsystems.length, 0);
		assert.equal(realm.stats().disposed, true);
		assert.equal(realm.stats().environment.activeTimers, 0);
		assert.equal(realm.stats().cacheSize, 0);
		assert.equal(doc.disposed, true);
		assert.equal(doc.childNodes.length, 0);
		assert.equal(viewportHost.isDisposed, true);
		assert.equal(viewportHost.mountedNodeCount, 0);
		assert.equal(env.shadowRoot.getListenerCount(), 0);
		assert.equal(env.shadowRoot.children.length, 0);
		assert.equal(bridge.listTargets().length, 0);
		assert.equal(hmr.isDisposed, true);
		assert.equal(hmr.listModules().length, 0);
		assert.ok(subsystemLog.includes('realm:dispose'));
		assert.ok(subsystemLog.includes('vdom:dispose'));
		assert.ok(kernelEvents.some((e) => e.type === 'shutdown'));
	});
});

describe('3. Sibling Isolation Consistency Test (Realm + VDOM + ScopedCSS + IDB + BroadcastChannel + CacheStorage)', () => {
	test('2 sibling instances have 100% zero leakage across storage, DOM, CSS, and messaging channels', async () => {
		const realmMod = loadedModules.get('realm');
		const vdomMod = loadedModules.get('vdom');
		const streamsCryptoMod = loadedModules.get('mdnStreamsCrypto');
		const idbWorkersMod = loadedModules.get('mdnIndexedDbAndWorkers');

		const originA = 'https://alpha.stomp.test';
		const originB = 'https://beta.stomp.test';

		// -----------------------------------------------------------------------
		// 3a. Sibling StompRealms (globals, localStorage, sessionStorage, cookies)
		// -----------------------------------------------------------------------
		const realmA = new realmMod.StompRealm({
			id: 'sibling-a',
			origin: originA,
			isolationMode: 'vm',
		});
		const realmB = new realmMod.StompRealm({
			id: 'sibling-b',
			origin: originB,
			isolationMode: 'vm',
		});

		realmA.evaluate(`
			globalThis.secret = 'ALPHA-ONLY';
			localStorage.setItem('token', 'tok-alpha');
			sessionStorage.setItem('session', 'sess-alpha');
			document.cookie = 'uid=alpha-1';
		`);
		realmB.evaluate(`
			globalThis.secret = 'BETA-ONLY';
			localStorage.setItem('token', 'tok-beta');
			sessionStorage.setItem('session', 'sess-beta');
			document.cookie = 'uid=beta-2';
		`);

		assert.equal(realmA.evaluate('globalThis.secret'), 'ALPHA-ONLY');
		assert.equal(realmB.evaluate('globalThis.secret'), 'BETA-ONLY');
		assert.equal(realmA.evaluate('localStorage.getItem("token")'), 'tok-alpha');
		assert.equal(realmB.evaluate('localStorage.getItem("token")'), 'tok-beta');
		assert.equal(
			realmA.evaluate('sessionStorage.getItem("session")'),
			'sess-alpha',
		);
		assert.equal(
			realmB.evaluate('sessionStorage.getItem("session")'),
			'sess-beta',
		);
		assert.equal(realmA.evaluate('document.cookie'), 'uid=alpha-1');
		assert.equal(realmB.evaluate('document.cookie'), 'uid=beta-2');

		// -----------------------------------------------------------------------
		// 3b. Sibling VirtualDocuments + ScopedStyleEngines
		// -----------------------------------------------------------------------
		const docA = vdomMod.parseHTMLDocument(
			'<!doctype html><html><body><div id="shared-id" class="panel">Alpha Panel</div></body></html>',
			{ url: `${originA}/` },
		);
		const docB = vdomMod.parseHTMLDocument(
			'<!doctype html><html><body><div id="shared-id" class="panel">Beta Panel</div></body></html>',
			{ url: `${originB}/` },
		);

		const cssA = new vdomMod.ScopedStyleEngine('sib-a');
		const cssB = new vdomMod.ScopedStyleEngine('sib-b');

		cssA.addStylesheet(
			'.panel { color: crimson; background-color: rgb(1, 2, 3); }',
		);
		cssB.addStylesheet('.panel { color: navy; }');

		const panelA = docA.getElementById('shared-id');
		const panelB = docB.getElementById('shared-id');
		assert.equal(panelA.textContent, 'Alpha Panel');
		assert.equal(panelB.textContent, 'Beta Panel');

		// Events dispatched on A never fire on B
		let clicksA = 0;
		let clicksB = 0;
		panelA.addEventListener('click', () => clicksA++);
		panelB.addEventListener('click', () => clicksB++);
		panelA.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		assert.equal(clicksA, 1);
		assert.equal(clicksB, 0);

		// CSS cascade has zero bleed between siblings
		const styleA = cssA.getComputedStyle(panelA);
		const styleB = cssB.getComputedStyle(panelB);
		assert.equal(styleA.getPropertyValue('color'), 'crimson');
		assert.equal(styleA.getPropertyValue('background-color'), 'rgb(1, 2, 3)');
		assert.equal(styleB.getPropertyValue('color'), 'navy');
		assert.equal(styleB.getPropertyValue('background-color'), '');

		// -----------------------------------------------------------------------
		// 3c. Sibling VirtualIDBFactory sharing one IDBOriginRegistry
		// -----------------------------------------------------------------------
		const idbRegistry = new idbWorkersMod.IDBOriginRegistry();
		const idbA = new idbWorkersMod.VirtualIDBFactory(originA, idbRegistry);
		const idbB = new idbWorkersMod.VirtualIDBFactory(originB, idbRegistry);

		const openDb = async (factory, value) => {
			const req = factory.open('shared-db', 1);
			req.onupgradeneeded = () => {
				req.result.createObjectStore('kv');
			};
			const db = await reqToPromise(req);
			const tx = db.transaction('kv', 'readwrite');
			tx.objectStore('kv').put(value, 'secretKey');
			await txToPromise(tx);
			return db;
		};

		const dbA = await openDb(idbA, 'idb-alpha-val');
		const dbB = await openDb(idbB, 'idb-beta-val');

		const readVal = async (db) => {
			const tx = db.transaction('kv', 'readonly');
			const val = await reqToPromise(tx.objectStore('kv').get('secretKey'));
			await txToPromise(tx);
			return val;
		};

		assert.equal(await readVal(dbA), 'idb-alpha-val');
		assert.equal(await readVal(dbB), 'idb-beta-val');

		// Deleting A's database must not affect B's database
		dbA.close();
		await reqToPromise(idbA.deleteDatabase('shared-db'));
		assert.deepEqual(await idbA.databases(), []);
		assert.equal((await idbB.databases()).length, 1);
		assert.equal(await readVal(dbB), 'idb-beta-val');
		dbB.close();

		// -----------------------------------------------------------------------
		// 3d. Sibling VirtualBroadcastChannel sharing one VirtualBroadcastChannelHub
		// -----------------------------------------------------------------------
		const hub = new streamsCryptoMod.VirtualBroadcastChannelHub();
		const BroadcastChannelA =
			streamsCryptoMod.createBroadcastChannelConstructor(originA, hub);
		const BroadcastChannelB =
			streamsCryptoMod.createBroadcastChannelConstructor(originB, hub);

		const chanA1 = new BroadcastChannelA('sync');
		const chanA2 = new BroadcastChannelA('sync');
		const chanB1 = new BroadcastChannelB('sync');
		const chanB2 = new BroadcastChannelB('sync');

		const receivedA2 = [];
		const receivedB1 = [];
		const receivedB2 = [];
		chanA2.onmessage = (ev) => receivedA2.push(ev.data);
		chanB1.onmessage = (ev) => receivedB1.push(ev.data);
		chanB2.onmessage = (ev) => receivedB2.push(ev.data);

		chanA1.postMessage({ from: 'alpha', seq: 1 });
		chanB1.postMessage({ from: 'beta', seq: 2 });
		await new Promise((r) => setTimeout(r, 5));

		assert.deepEqual(receivedA2, [{ from: 'alpha', seq: 1 }]);
		assert.deepEqual(receivedB1, []);
		assert.deepEqual(receivedB2, [{ from: 'beta', seq: 2 }]);

		chanA1.close();
		chanA2.close();
		chanB1.close();
		chanB2.close();
		assert.equal(hub.getChannelCount(originA), 0);
		assert.equal(hub.getChannelCount(originB), 0);

		// -----------------------------------------------------------------------
		// 3e. Sibling VirtualCacheStorage sharing one CacheOriginRegistry
		// -----------------------------------------------------------------------
		const cacheRegistry = new idbWorkersMod.CacheOriginRegistry();
		const cachesA = new idbWorkersMod.VirtualCacheStorage(originA, {
			registry: cacheRegistry,
		});
		const cachesB = new idbWorkersMod.VirtualCacheStorage(originB, {
			registry: cacheRegistry,
		});

		const cacheA = await cachesA.open('v1');
		const cacheB = await cachesB.open('v1');
		await cacheA.put('/api/data', new Response('payload-alpha'));
		await cacheB.put('/api/data', new Response('payload-beta'));

		const hitA = await cachesA.match('/api/data');
		const hitB = await cachesB.match('/api/data');
		assert.equal(await hitA.text(), 'payload-alpha');
		assert.equal(await hitB.text(), 'payload-beta');

		// Deleting A's cache does not touch B's cache
		assert.equal(await cachesA.delete('v1'), true);
		assert.equal(await cachesA.has('v1'), false);
		assert.equal(await cachesB.has('v1'), true);
		assert.equal(
			await (await cachesB.match('/api/data')).text(),
			'payload-beta',
		);

		// Dispose both siblings
		realmA.dispose();
		realmB.dispose();
		docA.dispose();
		docB.dispose();

		assert.equal(realmA.stats().disposed, true);
		assert.equal(realmB.stats().disposed, true);
		assert.equal(docA.disposed, true);
		assert.equal(docB.disposed, true);
	});
});
