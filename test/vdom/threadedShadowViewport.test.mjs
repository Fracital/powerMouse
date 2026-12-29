import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDirectLoader } from '../../dist/direct.mjs';
import {
	createShadowFrame,
	createVirtualWindowHierarchy,
	decodeWireFrame,
	DEFAULT_AD_RENDER_MODE,
	DEFAULT_RENDER_MODE,
	encodeWireFrame,
	FrameMessageRouter,
	installWorkerGraphicsMediaApis,
	isWireFrame,
	MUTATION_OP,
	scopeCSS,
	VdomWorkerRuntime,
	ViewportHost,
	WIRE_OP,
	WorkerPool,
} from '../../dist/vdom.mjs';

function createFakeHostDocument() {
	let idCounter = 0;

	function makeStyle() {
		const map = new Map();
		const style = {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				map.set(name, String(value));
			},
			removeProperty(name) {
				map.delete(name);
			},
			getPropertyValue(name) {
				return map.get(name) ?? '';
			},
		};
		return style;
	}

	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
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
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v ?? ''));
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
				if (child.parentNode) {
					child.parentNode.removeChild(child);
				}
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
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				if (!listeners.has(key)) listeners.set(key, []);
				listeners.get(key).push(fn);
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				const arr = listeners.get(key);
				if (!arr) return;
				const idx = arr.indexOf(fn);
				if (idx !== -1) arr.splice(idx, 1);
			},
			_dispatch(type, event, capture = false) {
				const key = `${type}:${capture ? 'c' : 'b'}`;
				for (const fn of listeners.get(key) ?? []) {
					fn(event);
				}
			},
		};
		return node;
	}

	const createdTags = [];
	const doc = {
		createdTags,
		createElement(tag) {
			createdTags.push(String(tag).toLowerCase());
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createComment(text) {
			const n = makeNode(8);
			n.textContent = text;
			return n;
		},
	};
	return doc;
}

test('ShadowFrame: browsing defaults to iframe while ad replacement defaults to shadow, zero real <iframe> elements inside ShadowFrame', async () => {
	assert.equal(DEFAULT_RENDER_MODE, 'iframe');
	assert.equal(DEFAULT_AD_RENDER_MODE, 'shadow');

	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const childFramesMounted = [];

	const frame = createShadowFrame(container, {
		tabId: 'tab-main',
		url: 'https://app.example/home',
		hostDocument: hostDoc,
		inProcess: true,
		onChildFrame: (child) => childFramesMounted.push(child),
	});

	assert.equal(frame.renderMode, 'shadow');
	// Closed ShadowRoot: host.shadowRoot remains null.
	assert.equal(container.shadowRoot, null);
	assert.ok(container._closedShadow);
	assert.equal(container._closedShadow.mode, 'closed');

	frame.loadHTML(
		'<html><body><h1>Hello Shadow</h1><iframe srcdoc="<p>Nested Child</p>"></iframe></body></html>',
		'https://app.example/home',
	);

	// Verify zero real <iframe> elements were ever created in host DOM!
	assert.equal(
		hostDoc.createdTags.includes('iframe'),
		false,
		`expected zero real <iframe> elements, saw: ${hostDoc.createdTags.join(',')}`,
	);

	// Verify virtualized child frame mounted as nested closed ShadowRoot!
	assert.equal(childFramesMounted.length, 1);
	const child = childFramesMounted[0];
	assert.equal(frame.getChildFrame(child.nodeId), child);
	assert.ok(frame.viewport.getChildViewport(child.nodeId));
	assert.ok(frame.wireStats.framesSent > 0);
	assert.ok(frame.wireStats.framesReceived > 0);
	assert.ok(frame.wireStats.wireBytesSent > 0);

	// Verify eval runs in isolated StompRealm over binary WireProtocol.
	const sum = await frame.eval('20 + 22');
	assert.equal(sum, 42);

	frame.dispose();
	assert.equal(frame.childFrames.size, 0);
});

test('WorkerPool + FrameBridge: direct worker-to-worker MessageChannel over binary WireProtocol with origin enforcement', async () => {
	const pool = new WorkerPool({ maxWorkers: 8 });
	const tabA = pool.acquire('tab-a', 'https://a.example');
	const tabB = pool.acquire('tab-b', 'https://b.example');

	const receivedByA = [];
	const receivedByB = [];

	const routerA = new FrameMessageRouter({
		selfId: 'tab-a',
		selfOrigin: 'https://a.example',
	});
	const routerB = new FrameMessageRouter({
		selfId: 'tab-b',
		selfOrigin: 'https://b.example',
	});

	routerA.onMessage((ev) => receivedByA.push(ev));
	routerB.onMessage((ev) => receivedByB.push(ev));

	const workerA = pool.getWorker('tab-a');
	const workerB = pool.getWorker('tab-b');

	const wireFramesSeen = [];
	workerA.addEventListener('message', (ev) => {
		if (isWireFrame(ev.data)) {
			wireFramesSeen.push(decodeWireFrame(ev.data).opcode);
		}
		routerA.handleWorkerMessage(ev.data, ev.ports);
	});
	workerB.addEventListener('message', (ev) => {
		if (isWireFrame(ev.data)) {
			wireFramesSeen.push(decodeWireFrame(ev.data).opcode);
		}
		routerB.handleWorkerMessage(ev.data, ev.ports);
	});

	try {
		const link = pool.connectTabs('tab-a', 'tab-b');
		assert.ok(link.channelId);
		assert.equal(wireFramesSeen.includes(WIRE_OP.PORT_CONNECT), true);

		const peerBFromA = routerA.getPeer('tab-b');
		assert.ok(peerBFromA);

		// Matching origin delivers.
		peerBFromA.postMessage(
			{ greeting: 'hello-b', nums: [1, 2, 3] },
			'https://b.example',
		);
		// Mismatched origin is silently dropped.
		peerBFromA.postMessage({ secret: 'should-drop' }, 'https://evil.example');
		// Invalid targetOrigin throws SyntaxError.
		assert.throws(
			() => peerBFromA.postMessage('bad', 'not-a-valid-origin'),
			SyntaxError,
		);
		// Wildcard delivers.
		peerBFromA.postMessage('wildcard-ok', '*');

		const bDeadline = Date.now() + 2000;
		while (receivedByB.length < 2 && Date.now() < bDeadline) {
			await new Promise((r) => setTimeout(r, 15));
		}

		assert.equal(receivedByB.length, 2);
		assert.deepEqual(receivedByB[0].data, {
			greeting: 'hello-b',
			nums: [1, 2, 3],
		});
		assert.equal(receivedByB[0].origin, 'https://a.example');
		assert.equal(receivedByB[1].data, 'wildcard-ok');

		// Reply back from B to A via event.source!
		receivedByB[0].source.postMessage({ reply: 'pong-a' }, 'https://a.example');
		const aDeadline = Date.now() + 2000;
		while (receivedByA.length < 1 && Date.now() < aDeadline) {
			await new Promise((r) => setTimeout(r, 15));
		}

		assert.equal(receivedByA.length, 1);
		assert.deepEqual(receivedByA[0].data, { reply: 'pong-a' });
		assert.equal(receivedByA[0].origin, 'https://b.example');
	} finally {
		routerA.dispose();
		routerB.dispose();
		tabA.dispose();
		tabB.dispose();
		pool.dispose();
	}
});

test('WorkerPool: threaded child frames (same-origin share vs cross-origin isolate) and origin-scoped broadcast', () => {
	const pool = new WorkerPool({ maxWorkers: 8 });
	const parent = pool.acquire('parent-1', 'https://site.example');
	const sameOriginChild = pool.spawnChildFrame(
		'parent-1',
		'child-same',
		'https://site.example',
	);
	const crossOriginChild = pool.spawnChildFrame(
		'parent-1',
		'child-cross',
		'https://embed.other',
	);

	assert.equal(sameOriginChild.sameOrigin, true);
	assert.equal(sameOriginChild.sharedWorker, true);
	assert.equal(crossOriginChild.sameOrigin, false);
	assert.equal(crossOriginChild.sharedWorker, false);
	assert.equal(pool.getChildFrames('parent-1').length, 2);

	const otherTab = pool.acquire('tab-same-origin', 'https://site.example');
	const receivedBroadcasts = [];
	pool.getWorker('tab-same-origin').addEventListener('message', (ev) => {
		if (isWireFrame(ev.data)) {
			const frame = decodeWireFrame(ev.data);
			if (frame.opcode === WIRE_OP.BROADCAST) {
				receivedBroadcasts.push(frame.payload);
			}
		}
	});

	const delivered = pool.broadcastToOrigin(
		'https://site.example',
		'auth-channel',
		{ loggedIn: true },
		'parent-1',
	);
	// Delivered to both non-excluded same-origin tabs (child-same + tab-same-origin),
	// skipping excluded parent-1 and cross-origin child-cross.
	assert.equal(delivered, 2);
	assert.equal(receivedBroadcasts.length, 2);
	assert.equal(receivedBroadcasts[0].channelName, 'auth-channel');
	assert.deepEqual(receivedBroadcasts[0].data, { loggedIn: true });

	// Recursive teardown when parent is disposed.
	parent.dispose();
	assert.equal(sameOriginChild.state, 'DISPOSED');
	assert.equal(crossOriginChild.state, 'DISPOSED');

	otherTab.dispose();
	pool.dispose();
});

test('ScopedCSS & ViewportHost: custom property namespacing, vw/vh -> cqw/cqh scoping, container-type: size, event stopPropagation', () => {
	const scoped = scopeCSS(
		':root { --brand: #ff00aa; } .hero { color: var(--brand, #fff); width: 100vw; height: 50vh; }',
		{
			instanceId: 'tab-99',
			namespaceCustomProps: true,
			scopeViewportUnits: true,
		},
	);
	assert.match(scoped.css, /--vdom-tab-99-brand/);
	assert.match(scoped.css, /100cqw/);
	assert.match(scoped.css, /50cqh/);

	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const hostCustomEvents = [];
	container.dispatchEvent = (ev) => {
		hostCustomEvents.push(ev);
		return true;
	};
	const forwarded = [];
	const hostInteractions = [];
	const host = new ViewportHost(container, {
		instanceId: 'tab-ev',
		hostDocument: hostDoc,
		onEvent: (ev) => forwarded.push(ev),
		onHostInteract: (ev) => hostInteractions.push(ev),
	});

	// ShadowRoot mounts a non-scrolling container-query wrapper (.stomp-root-container)
	// with container-type: size + overflow: clip around the scrolling .stomp-root
	// (explicit 100% sizing + overflow: auto) so cqw/cqh units work without trapping
	// position: fixed descendants inside the scroll container.
	const shadowRoot = container._closedShadow;
	const containerDiv = shadowRoot.childNodes.find((n) => n.tagName === 'DIV');
	assert.ok(containerDiv);
	assert.equal(containerDiv.style.getPropertyValue('container-type'), 'size');
	assert.equal(containerDiv.style.getPropertyValue('width'), '100%');
	assert.equal(containerDiv.style.getPropertyValue('height'), '100%');
	assert.equal(containerDiv.style.getPropertyValue('overflow'), 'clip');
	assert.equal(containerDiv.style.getPropertyValue('box-sizing'), 'border-box');

	const rootDiv = containerDiv.childNodes[0];
	assert.ok(rootDiv);
	assert.equal(rootDiv.style.getPropertyValue('width'), '100%');
	assert.equal(rootDiv.style.getPropertyValue('height'), '100%');
	assert.equal(rootDiv.style.getPropertyValue('overflow'), 'auto');
	assert.equal(rootDiv.style.getPropertyValue('box-sizing'), 'border-box');

	// Reset stylesheet must size :host, .stomp-root-container, and .stomp-root to 100% width/height too.
	const resetSheet = host.appliedStyleSheetTexts[0] ?? '';
	assert.match(resetSheet, /:host\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/);
	assert.match(
		resetSheet,
		/\.stomp-root-container\s*\{[^}]*width:\s*100%[^}]*height:\s*100%[^}]*overflow:\s*clip[^}]*container-type:\s*size/,
	);
	assert.match(
		resetSheet,
		/\.stomp-root\s*\{[^}]*width:\s*100%[^}]*height:\s*100%[^}]*overflow:\s*auto/,
	);

	// Composed click event must call stopPropagation() at ShadowRoot boundary
	// AND notify onHostInteract + dispatch non-leaking stomp-viewport-interact CustomEvent.
	let stopped = false;
	const targetNode = hostDoc.createElement('button');
	targetNode.setAttribute('data-stomp-nid', '7');
	shadowRoot._dispatch(
		'click',
		{
			type: 'click',
			target: targetNode,
			composedPath: () => [targetNode, rootDiv, shadowRoot],
			stopPropagation() {
				stopped = true;
			},
		},
		false,
	);
	assert.equal(stopped, true);
	assert.equal(forwarded.length, 1);
	assert.equal(forwarded[0].type, 'click');
	assert.equal(hostInteractions.length, 1);
	assert.equal(hostInteractions[0].type, 'click');
	assert.equal(hostInteractions[0].instanceId, 'tab-ev');
	assert.equal(hostCustomEvents.length, 1);
	assert.equal(hostCustomEvents[0].type, 'stomp-viewport-interact');
	assert.equal(hostCustomEvents[0].detail.type, 'click');
	assert.equal(hostCustomEvents[0].detail.instanceId, 'tab-ev');

	// Trusted ShadowRoot host-overlay slot API for in-page ad replacement (zero <iframe> elements!).
	const overlay = host.mountHostOverlay('ad-slot-1', {
		rect: { left: 10, top: 20, width: 300, height: 250 },
		createViewport: true,
	});
	assert.ok(overlay);
	assert.equal(host.getHostOverlay('ad-slot-1'), overlay);
	assert.ok(overlay.viewport);
	assert.equal(overlay.element.style.getPropertyValue('width'), '300px');
	assert.equal(overlay.element.style.getPropertyValue('height'), '250px');
	assert.equal(
		hostDoc.createdTags.includes('iframe'),
		false,
		`expected zero <iframe> elements in host overlay, saw: ${hostDoc.createdTags.join(',')}`,
	);
	overlay.updateRect({ width: 728, height: 90 });
	assert.equal(overlay.element.style.getPropertyValue('width'), '728px');
	assert.equal(overlay.element.style.getPropertyValue('height'), '90px');
	assert.equal(host.unmountHostOverlay('ad-slot-1'), true);
	assert.equal(host.getHostOverlay('ad-slot-1'), null);

	// Virtual window hierarchy sanity check.
	const hierarchy = createVirtualWindowHierarchy({
		frameId: 'root',
		origin: 'https://top.example',
	});
	const childProxy = hierarchy.addChild('root', {
		frameId: 'sub',
		origin: 'https://sub.example',
	});
	assert.equal(childProxy.top, hierarchy.top);
	assert.equal(childProxy.parent, hierarchy.top);
	assert.equal(hierarchy.top.length, 1);

	hierarchy.dispose();
	host.dispose();
});

test('DirectLoader.mountShadow: renders ads directly into closed ShadowRoot host & ViewportHost overlay with zero <iframe> elements', async () => {
	const hostDoc = createFakeHostDocument();
	const pageContainer = hostDoc.createElement('div');
	const viewport = new ViewportHost(pageContainer, {
		instanceId: 'page-vp',
		hostDocument: hostDoc,
	});

	// Mount a ShadowRoot-ready ad slot overlay inside <stomp-viewport> (zero <iframe>!).
	const slot = viewport.mountHostOverlay('rev-sidebar-1', {
		rect: { left: 0, top: 0, width: 300, height: 250 },
	});
	assert.ok(slot);

	const mockTransport = {
		ready: true,
		async init() {},
		async meta() {},
		async request() {
			return {
				status: 200,
				statusText: 'OK',
				headers: [['content-type', 'text/html']],
				body: new TextEncoder().encode(
					'<!doctype html><html><head><style>.ad{color:red;width:100vw;}</style></head><body><div class="ad">Shadow Ad</div></body></html>',
				),
			};
		},
		connect() {
			throw new Error('unused');
		},
	};

	const loader = await createDirectLoader({ transport: mockTransport });
	const adFrame = await loader.mountShadow(
		slot.element,
		'https://fracit.al/_/v?slot=sidebar',
		{
			html: '<!doctype html><html><head><style>:root{--ad-bg:#111}.banner{background:var(--ad-bg);width:100vw;height:100vh}</style></head><body><div class="banner">Seamless Shadow Ad</div></body></html>',
			hostDocument: hostDoc,
		},
	);

	assert.equal(adFrame.url, 'https://fracit.al/_/v?slot=sidebar');
	assert.ok(adFrame.shadowFrame);
	assert.equal(adFrame.shadowFrame.renderMode, 'shadow');
	// Verify ZERO <iframe> elements were created across both <stomp-viewport> and DirectLoader.mountShadow!
	assert.equal(
		hostDoc.createdTags.includes('iframe'),
		false,
		`expected zero <iframe> elements across viewport + ad mount, saw: ${hostDoc.createdTags.join(',')}`,
	);

	// Navigate works over the mock Wisp transport too.
	await adFrame.navigate('https://fracit.al/_/v?slot=fallback');
	assert.equal(adFrame.url, 'https://fracit.al/_/v?slot=fallback');
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	adFrame.destroy();
	loader.dispose();
	viewport.dispose();
});

test('Wave 12C: VdomWorkerRuntime + ShadowFrame canvas transfer, binary fetch, WebSocket wire bridge, and pointerLock/fullscreen/movementX-Y forwarding', async () => {
	const hostDoc = createFakeHostDocument();
	const rawCreateElement = hostDoc.createElement.bind(hostDoc);
	const transferredFakeOffscreens = new Map();
	hostDoc.createElement = (tag) => {
		const el = rawCreateElement(tag);
		if (String(tag).toLowerCase() === 'canvas') {
			el.transferControlToOffscreen = () => {
				const offscreen = {
					width: 300,
					height: 150,
					getContext(type) {
						return {
							_type: type,
							canvas: offscreen,
						};
					},
				};
				transferredFakeOffscreens.set(el._id, offscreen);
				return offscreen;
			};
		}
		return el;
	};

	const container = hostDoc.createElement('div');
	const wasmBytes = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe,
	]);
	const wsSent = [];
	const wsClosed = [];
	let wsCallbacks = null;

	const frame = createShadowFrame(container, {
		tabId: 'wave12c-tab',
		url: 'https://game.example/play',
		hostDocument: hostDoc,
		inProcess: true,
		fetchBinaryResource: async (url) => {
			if (url === 'https://game.example/pkg/loader.wasm') {
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'application/wasm' },
					body: wasmBytes,
				};
			}
			throw new Error(`Unexpected binary fetch: ${url}`);
		},
		connectWebSocket: (
			url,
			protocols,
			reqHeaders,
			onopen,
			onmessage,
			onclose,
		) => {
			wsCallbacks = { url, protocols, reqHeaders, onopen, onmessage, onclose };
			queueMicrotask(() => onopen('msgpack-v1', ''));
			return [
				(data) => {
					wsSent.push(data);
					if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
						const view =
							data instanceof Uint8Array ? data : new Uint8Array(data);
						onmessage(new Uint8Array([view[0] ^ 0xff, ...view.slice(1)]));
					} else {
						onmessage(`echo:${data}`);
					}
				},
				(code, reason) => {
					wsClosed.push({ code, reason });
					onclose(code ?? 1000, reason ?? '');
				},
			];
		},
	});

	frame.loadHTML(
		'<!doctype html><html><body><canvas id="gl"></canvas><div id="stage"></div></body></html>',
		'https://game.example/play',
	);

	// 1. Canvas OffscreenCanvas transfer reached worker and getContext() returns a WebGL2 context.
	assert.equal(transferredFakeOffscreens.size, 1);
	const canvasCtxResult = await frame.eval(`(() => {
		const c = document.getElementById('gl');
		const ctx = c.getContext('webgl2');
		return JSON.stringify({ hasCtx: Boolean(ctx) });
	})()`);
	assert.deepEqual(JSON.parse(canvasCtxResult), { hasCtx: true });

	// Also verify real-Worker mode transfers OffscreenCanvas zero-copy via handle.postMessage.
	const postedToWorker = [];
	const mockWorker = {
		listeners: [],
		addEventListener(type, fn) {
			if (type === 'message') this.listeners.push(fn);
		},
		removeEventListener() {},
		postMessage(message, transfer) {
			postedToWorker.push({ message, transfer });
		},
		terminate() {},
	};
	const prevWorker = globalThis.Worker;
	globalThis.Worker = function MockWorker() {
		return mockWorker;
	};
	const workerPool = new WorkerPool({
		workerFactory: () => mockWorker,
	});
	const workerContainer = hostDoc.createElement('div');
	let workerFrame = null;
	try {
		workerFrame = createShadowFrame(workerContainer, {
			tabId: 'wave12c-worker',
			url: 'https://game.example/play',
			hostDocument: hostDoc,
			pool: workerPool,
			workerUrl: 'https://game.example/vdomWorker.js',
		});
		workerFrame.viewport.enqueue([
			{ op: 1, nodeId: 77, tagName: 'canvas' },
			{ op: 5, parentId: 0, childId: 77 },
		]);
		workerFrame.viewport.flush();
		const canvasTransferMsg = postedToWorker.find(
			(item) =>
				item.message &&
				typeof item.message === 'object' &&
				item.message.opcode === WIRE_OP.CANVAS_TRANSFER,
		);
		assert.ok(canvasTransferMsg);
		assert.equal(canvasTransferMsg.message.nodeId, 77);
		assert.ok(canvasTransferMsg.message.offscreen);
		assert.deepEqual(canvasTransferMsg.transfer, [
			canvasTransferMsg.message.offscreen,
		]);
	} finally {
		workerFrame?.destroy();
		workerPool.dispose();
		globalThis.Worker = prevWorker;
	}

	// 2. Binary fetch preserves exact non-UTF8 bytes and headers.
	await frame.eval(`(() => {
		window.__wasmRes = null;
		fetch('/pkg/loader.wasm').then(async (res) => {
			const buf = new Uint8Array(await res.arrayBuffer());
			window.__wasmRes = {
				status: res.status,
				ct: res.headers.get('content-type'),
				bytes: Array.from(buf),
			};
		});
		return true;
	})()`);
	for (let i = 0; i < 20; i++) {
		const ready = await frame.eval('Boolean(window.__wasmRes)');
		if (ready) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	const binaryResult = JSON.parse(
		await frame.eval('JSON.stringify(window.__wasmRes)'),
	);
	assert.deepEqual(binaryResult, {
		status: 200,
		ct: 'application/wasm',
		bytes: Array.from(wasmBytes),
	});

	// 3. WebSocket bridge transmits string + binary frames and closes on destroy().
	await frame.eval(`(() => {
		window.__wsLog = [];
		const ws = new WebSocket('wss://game.example/knet/', 'msgpack-v1');
		ws.binaryType = 'arraybuffer';
		ws.onopen = () => {
			window.__wsLog.push('open:' + ws.protocol);
			ws.send('ping');
			ws.send(new Uint8Array([0x01, 0x02, 0x03]));
		};
		ws.onmessage = (ev) => {
			if (typeof ev.data === 'string') {
				window.__wsLog.push('text:' + ev.data);
			} else {
				window.__wsLog.push('bin:' + Array.from(new Uint8Array(ev.data)).join(','));
			}
		};
		window.__ws = ws;
		return true;
	})()`);
	for (let i = 0; i < 20; i++) {
		const len = await frame.eval('window.__wsLog.length');
		if (len >= 3) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	const wsLog = JSON.parse(await frame.eval('JSON.stringify(window.__wsLog)'));
	assert.deepEqual(wsLog, ['open:msgpack-v1', 'text:echo:ping', 'bin:254,2,3']);
	assert.equal(wsCallbacks.url, 'wss://game.example/knet/');
	assert.deepEqual(wsCallbacks.protocols, ['msgpack-v1']);
	assert.deepEqual(wsCallbacks.reqHeaders, [
		['origin', 'https://game.example'],
	]);
	assert.equal(wsSent.length, 2);

	// 4. Forwarded pointerLock, fullscreen, and movementX/Y events via VdomWorkerRuntime WIRE_OP.EVENT.
	const inbound = [];
	const rt = new VdomWorkerRuntime((msg) => inbound.push(msg), {
		useWireFetch: true,
	});
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId: 'evt-tab',
			url: 'https://game.example/',
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.LOAD_HTML, {
			html: '<div id="arena"></div>',
			url: 'https://game.example/',
		}),
	);
	const arenaId = decodeWireFrame(inbound[inbound.length - 1]);
	void arenaId;
	const evalArenaId = async () => {
		rt.handleMessage(
			encodeWireFrame(
				WIRE_OP.EVAL,
				{ id: 99, code: 'document.getElementById("arena").nodeId' },
				{ seq: 99 },
			),
		);
		const last = decodeWireFrame(inbound[inbound.length - 1]);
		return last.payload.value;
	};
	const targetNodeId = await evalArenaId();
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 100,
			code: `
				window.__evtLog = [];
				document.addEventListener('pointerlockchange', () => window.__evtLog.push('pl:' + (document.pointerLockElement && document.pointerLockElement.id)));
				document.addEventListener('fullscreenchange', () => window.__evtLog.push('fs:' + (document.fullscreenElement && document.fullscreenElement.id)));
				document.getElementById('arena').addEventListener('mousemove', (e) => window.__evtLog.push('mm:' + e.movementX + ',' + e.movementY));
			`,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVENT, {
			type: 'pointerlockchange',
			nodeId: targetNodeId,
			pointerLockNodeId: targetNodeId,
			bubbles: false,
			cancelable: false,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVENT, {
			type: 'fullscreenchange',
			nodeId: targetNodeId,
			fullscreenNodeId: targetNodeId,
			bubbles: true,
			cancelable: false,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVENT, {
			type: 'mousemove',
			nodeId: targetNodeId,
			movementX: 14,
			movementY: -7,
			bubbles: true,
			cancelable: true,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 101,
			code: 'JSON.stringify(window.__evtLog)',
		}),
	);
	const evtRes = decodeWireFrame(inbound[inbound.length - 1]);
	assert.deepEqual(JSON.parse(evtRes.payload.value), [
		'pl:arena',
		'fs:arena',
		'mm:14,-7',
	]);

	// Verify VdomWorkerRuntime WIRE_OP.CUSTOM FETCH_BINARY_RESOURCE round-trip.
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 102,
			code: 'window.__wireBin = null; fetch("/pkg/bin.wasm").then(async r => { window.__wireBin = Array.from(new Uint8Array(await r.arrayBuffer())); }); true',
		}),
	);
	const fetchReqFrame = inbound
		.map((m) => (isWireFrame(m) ? decodeWireFrame(m) : null))
		.find(
			(f) =>
				f &&
				f.opcode === WIRE_OP.CUSTOM &&
				f.payload?.kind === 'FETCH_BINARY_RESOURCE',
		);
	assert.ok(fetchReqFrame);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.CUSTOM, {
			type: 'FETCH_BINARY_RESOURCE_RESULT',
			requestId: fetchReqFrame.payload.requestId,
			result: {
				status: 200,
				statusText: 'OK',
				url: 'https://game.example/pkg/bin.wasm',
				headers: { 'content-type': 'application/wasm' },
				body: new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
			},
		}),
	);
	await new Promise((r) => setTimeout(r, 15));
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 103,
			code: 'JSON.stringify(window.__wireBin)',
		}),
	);
	const binWireRes = decodeWireFrame(inbound[inbound.length - 1]);
	assert.deepEqual(JSON.parse(binWireRes.payload.value), [0, 97, 115, 109]);

	rt.dispose();
	frame.destroy();
	assert.equal(wsClosed.length, 1);
	assert.equal(wsClosed[0].code, 1001);
});

test('AdSessionTracker & compileDomainMatcher: sticky 0xE5 forwarding across ad redirects until user navigates away', async () => {
	const { AdSessionTracker, compileDomainMatcher } =
		await import('../../dist/controller.mjs');

	const wildcardMatch = compileDomainMatcher(['*']);
	assert.equal(wildcardMatch('googleadservices.com'), true);
	assert.equal(wildcardMatch('shop.advertiser.example'), true);
	assert.equal(wildcardMatch(''), false);

	const tracker = new AdSessionTracker(
		'https://googleads.g.doubleclick.net/aclk?sa=l&adurl=https://tracker.adnet.example/click',
	);
	assert.equal(tracker.active, true);
	tracker.recordRedirect('https://tracker.adnet.example/hop');
	tracker.recordRedirect('https://www.shop-brand.co.uk/landing?ref=ad');
	assert.equal(tracker.active, true);

	// Navigating within the redirected advertiser site stays transparently forwarded.
	assert.equal(
		tracker.recordPageNavigation('https://checkout.shop-brand.co.uk/cart'),
		true,
	);
	assert.equal(
		tracker.checkUserNavigation('https://www.shop-brand.co.uk/products'),
		true,
	);
	assert.equal(tracker.active, true);

	// Manually navigating to an unrelated domain exits transparent mode cleanly.
	assert.equal(
		tracker.checkUserNavigation('https://en.wikipedia.org/wiki/Main_Page'),
		false,
	);
	assert.equal(tracker.active, false);
});

test('WorkerPool & ShadowFrame: Schemeful Site (eTLD+1) sharing, multi-part ccTLD isolation, and dedicated isolation: "ad" workers', async () => {
	assert.equal(
		WorkerPool.extractSchemefulSite('https://www.krunk.io/play'),
		'https://krunk.io',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://play.krunk.io/'),
		'https://krunk.io',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://assets.krunk.io/v1/main.js'),
		'https://krunk.io',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('http://www.krunk.io/'),
		'http://krunk.io',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://accounts.google.com/Login'),
		'https://google.com',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://sub.foo.co.uk/page'),
		'https://foo.co.uk',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://bar.co.uk/page'),
		'https://bar.co.uk',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://cdn.shop.com.au/item'),
		'https://shop.com.au',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://app.example.co.jp/'),
		'https://example.co.jp',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://portal.gov.uk/'),
		'https://portal.gov.uk',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://dept.edu.au/'),
		'https://dept.edu.au',
	);
	assert.equal(
		WorkerPool.extractSchemefulSite('https://isp.net.uk/'),
		'https://isp.net.uk',
	);

	const spawned = [];
	const pool = new WorkerPool({
		maxActiveWorkers: 8,
		workerFactory: (siteKey, opts) => {
			const w = {
				siteKey,
				opts,
				postMessage() {},
				terminate() {},
				addEventListener() {},
				removeEventListener() {},
			};
			spawned.push(w);
			return w;
		},
	});
	assert.equal(pool.activeWorkerCount, 0);

	// Same schemeful site frames share 1 worker thread.
	const k1 = pool.acquire('krunk-www', 'https://www.krunk.io');
	const k2 = pool.acquire('krunk-play', 'https://play.krunk.io');
	const k3 = pool.acquire('krunk-assets', 'https://assets.krunk.io');
	assert.equal(k1.workerId, k2.workerId);
	assert.equal(k1.workerId, k3.workerId);
	assert.equal(pool.activeWorkerCount, 1);

	// Multi-part public suffixes isolate distinct registrable domains.
	const uk1 = pool.acquire('uk-foo', 'https://a.foo.co.uk');
	const uk2 = pool.acquire('uk-bar', 'https://b.bar.co.uk');
	assert.notEqual(uk1.workerId, uk2.workerId);
	assert.notEqual(uk1.workerId, k1.workerId);
	assert.equal(pool.activeWorkerCount, 3);

	// Ad isolation ALWAYS spawns dedicated ad workers isolated from browsing threads.
	const ad1 = pool.acquire('ad-1', 'https://www.krunk.io', {
		isolation: 'ad',
	});
	const ad2 = pool.acquire('ad-2', 'https://www.krunk.io', {
		isolation: 'ad',
	});
	assert.notEqual(ad1.workerId, k1.workerId);
	assert.notEqual(ad2.workerId, k1.workerId);
	assert.notEqual(ad1.workerId, ad2.workerId);
	assert.equal(ad1.isolation, 'ad');
	assert.equal(pool.activeWorkerCount, 5);

	// ShadowFrame wiring with shared WorkerPool keeps isolated VirtualDocument + StompRealm per frame.
	const hostDoc = createFakeHostDocument();
	const sf1 = createShadowFrame(hostDoc.createElement('div'), {
		tabId: 'sf-www',
		url: 'https://www.krunk.io/',
		pool,
		hostDocument: hostDoc,
		inProcess: true,
	});
	const sf2 = createShadowFrame(hostDoc.createElement('div'), {
		tabId: 'sf-play',
		url: 'https://play.krunk.io/',
		pool,
		hostDocument: hostDoc,
		inProcess: true,
	});
	const sfAd = createShadowFrame(hostDoc.createElement('div'), {
		tabId: 'sf-ad',
		url: 'https://www.krunk.io/banner',
		pool,
		isolation: 'ad',
		hostDocument: hostDoc,
		inProcess: true,
	});
	assert.equal(sf1.siteKey, 'https://krunk.io');
	assert.equal(sf2.siteKey, 'https://krunk.io');
	assert.equal(sf1.workerId, sf2.workerId);
	assert.equal(sf1.workerId, k1.workerId);
	assert.notEqual(sfAd.workerId, sf1.workerId);
	assert.equal(sfAd.isolation, 'ad');

	sf1.loadHTML(
		'<html><body><div id="app">one</div></body></html>',
		'https://www.krunk.io/',
	);
	sf2.loadHTML(
		'<html><body><div id="app">two</div></body></html>',
		'https://play.krunk.io/',
	);
	await sf1.eval('window.__tag = "www";');
	await sf2.eval('window.__tag = "play";');
	assert.equal(
		await sf1.eval(
			'window.__tag + ":" + document.getElementById("app").textContent',
		),
		'www:one',
	);
	assert.equal(
		await sf2.eval(
			'window.__tag + ":" + document.getElementById("app").textContent',
		),
		'play:two',
	);

	sf1.dispose();
	sf2.dispose();
	sfAd.dispose();
	pool.dispose();
});

test('VdomWorkerRuntime: parallel HTML preload starts all external scripts & stylesheets concurrently while preserving strict document execution order + el.attributes.getNamedItem', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const fetchEvents = [];

	const frame = createShadowFrame(container, {
		tabId: 'preload-order-tab',
		url: 'https://preload.example/index.html',
		hostDocument: hostDoc,
		inProcess: true,
		fetchResource: async (url, init) => {
			fetchEvents.push({ type: 'start', url, kind: init?.kind });
			if (url.endsWith('/s1.js')) {
				await new Promise((r) => setTimeout(r, 40));
				fetchEvents.push({ type: 'end', url });
				return 'window.__execOrder.push("s1");';
			}
			if (url.endsWith('/s2.js')) {
				await new Promise((r) => setTimeout(r, 5));
				fetchEvents.push({ type: 'end', url });
				return 'window.__execOrder.push("s2");';
			}
			if (url.endsWith('/s3.js')) {
				await new Promise((r) => setTimeout(r, 5));
				fetchEvents.push({ type: 'end', url });
				return 'window.__execOrder.push("s3");';
			}
			if (url.endsWith('/d4.js')) {
				await new Promise((r) => setTimeout(r, 5));
				fetchEvents.push({ type: 'end', url });
				return 'window.__execOrder.push("d4");';
			}
			if (url.endsWith('/app.css')) {
				await new Promise((r) => setTimeout(r, 5));
				fetchEvents.push({ type: 'end', url });
				return 'body { color: navy; }';
			}
			return '';
		},
	});

	try {
		frame.loadHTML(
			`<!doctype html>
			<html>
				<head>
					<link rel="stylesheet" href="/app.css">
					<script>window.__execOrder = [];</script>
					<script src="/s1.js"></script>
					<script src="/s2.js"></script>
					<script>window.__execOrder.push("inline");</script>
					<script src="/s3.js"></script>
					<script defer src="/d4.js"></script>
				</head>
				<body>
					<div id="probe" data-role="hero" aria-label="Krunker">ok</div>
				</body>
			</html>`,
			'https://preload.example/index.html',
		);

		for (let i = 0; i < 40; i++) {
			const done = await frame.eval(
				'Array.isArray(window.__execOrder) && window.__execOrder.length === 5',
			);
			if (done) break;
			await new Promise((r) => setTimeout(r, 10));
		}

		// Strict document execution order preserved even though s2/s3 resolved before s1!
		const execOrder = JSON.parse(
			await frame.eval('JSON.stringify(window.__execOrder)'),
		);
		assert.deepEqual(execOrder, ['s1', 's2', 'inline', 's3', 'd4']);

		// All external fetches started concurrently BEFORE s1.js finished!
		const s1EndIdx = fetchEvents.findIndex(
			(e) => e.type === 'end' && e.url.endsWith('/s1.js'),
		);
		assert.ok(s1EndIdx > 0);
		for (const suffix of ['/app.css', '/s1.js', '/s2.js', '/s3.js', '/d4.js']) {
			const startIdx = fetchEvents.findIndex(
				(e) => e.type === 'start' && e.url.endsWith(suffix),
			);
			assert.ok(
				startIdx !== -1 && startIdx < s1EndIdx,
				`expected ${suffix} fetch to start concurrently before s1.js ended (startIdx=${startIdx}, s1EndIdx=${s1EndIdx})`,
			);
		}

		// Verify el.attributes.getNamedItem(...) works on parsed & created elements + cloneNode.
		const attrResult = JSON.parse(
			await frame.eval(`JSON.stringify((() => {
				const el = document.getElementById('probe');
				const cloned = el.cloneNode(true);
				const created = document.createElement('span');
				created.setAttribute('data-custom', 'xyz');
				return {
					role: el.attributes.getNamedItem('data-role')?.value ?? null,
					label: el.attributes.getNamedItem('aria-label')?.value ?? null,
					missing: el.attributes.getNamedItem('data-missing'),
					len: el.attributes.length,
					clonedRole: cloned.attributes.getNamedItem('data-role')?.value ?? null,
					createdVal: created.attributes.getNamedItem('data-custom')?.value ?? null,
				};
			})())`),
		);
		assert.deepEqual(attrResult, {
			role: 'hero',
			label: 'Krunker',
			missing: null,
			len: 3,
			clonedRole: 'hero',
			createdVal: 'xyz',
		});
	} finally {
		frame.dispose();
	}
});

test('ShadowFrame: cross-site navigation migrates WorkerPool SiteInstance, terminates old idle site worker, and resets VirtualDocument + ViewportHost cleanly', async () => {
	const spawnedSites = [];
	const terminatedSites = [];
	const pool = new WorkerPool({
		maxActiveWorkers: 8,
		workerFactory: (siteKey) => {
			spawnedSites.push(siteKey);
			return {
				postMessage() {},
				terminate() {
					terminatedSites.push(siteKey);
				},
				addEventListener() {},
				removeEventListener() {},
			};
		},
	});
	const hostDoc = createFakeHostDocument();
	const frame = createShadowFrame(hostDoc.createElement('div'), {
		tabId: 'cross-site-nav',
		url: 'https://www.youtube.com/',
		pool,
		hostDocument: hostDoc,
		inProcess: true,
		fetchHtml: async (u) => {
			if (u.includes('youtube.com')) {
				return '<html><body><div id="yt">YouTube</div></body></html>';
			}
			return '<html><body><main id="ddg">DuckDuckGo</main></body></html>';
		},
	});

	try {
		const ytWorkerId = frame.workerId;
		assert.deepEqual(spawnedSites, ['https://youtube.com']);

		await frame.navigate('https://www.youtube.com/watch?v=1');
		assert.equal(frame.workerId, ytWorkerId);
		assert.equal(terminatedSites.length, 0);
		assert.equal(
			await frame.eval('Boolean(document.getElementById("yt"))'),
			true,
		);

		// Navigating to a different schemeful site migrates to a new SiteInstance worker and terminates the old one.
		await frame.navigate('https://duckduckgo.com/');
		assert.equal(frame.siteKey, 'https://duckduckgo.com');
		assert.notEqual(frame.workerId, ytWorkerId);
		assert.deepEqual(terminatedSites, ['https://youtube.com']);
		assert.equal(
			await frame.eval('Boolean(document.getElementById("yt"))'),
			false,
		);
		assert.equal(
			await frame.eval('document.getElementById("ddg")?.textContent'),
			'DuckDuckGo',
		);
		// Host ViewportHost root must not accumulate stale nodes from the previous page (0:root, html, head, body, main, text = 6).
		assert.equal(frame.viewport.mountedNodeCount, 6);
	} finally {
		frame.dispose();
		pool.dispose();
	}
});

function findByShadowNid(root, nid) {
	if (!root) return null;
	if (
		typeof root.getAttribute === 'function' &&
		root.getAttribute('data-stomp-nid') === String(nid)
	) {
		return root;
	}
	for (const child of root.childNodes ?? []) {
		const hit = findByShadowNid(child, nid);
		if (hit) return hit;
	}
	return null;
}

test('COEP subresource safety: ViewportHost never leaks raw http(s) URLs into ShadowRoot host DOM', async () => {
	const hostDocNoBlob = createFakeHostDocument();
	const hostElNoBlob = hostDocNoBlob.createElement('div');
	const vhNoBlob = new ViewportHost(hostElNoBlob, {
		instanceId: 'coep-no-blob',
		baseUrl: 'https://github.com/octocat',
		hostDocument: hostDocNoBlob,
		nodeIdAttr: 'data-stomp-nid',
		scheduleFrame: (cb) => setTimeout(cb, 0),
		cancelFrame: (id) => clearTimeout(id),
	});

	vhNoBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
	]);
	vhNoBlob.flush();
	vhNoBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'img' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 2,
			name: 'src',
			value: 'https://avatars.githubusercontent.com/u/1?v=4',
		},
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 2,
			name: 'srcset',
			value:
				'https://github.githubassets.com/a.png 1x, https://github.githubassets.com/b.png 2x',
		},
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
	]);
	vhNoBlob.flush();
	vhNoBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'link' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 3,
			name: 'imagesrcset',
			value: 'https://github.githubassets.com/preload.png 1x',
		},
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 3,
			name: 'href',
			value: 'https://github.githubassets.com/icon.svg',
		},
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 3 },
	]);
	vhNoBlob.flush();
	vhNoBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'video' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 4,
			name: 'poster',
			value: 'https://user-images.githubusercontent.com/poster.jpg',
		},
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 4 },
	]);
	vhNoBlob.flush();
	vhNoBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'svg' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 6, tagName: 'image' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 6,
			name: 'href',
			value: 'https://avatars.githubusercontent.com/u/2',
		},
		{ op: MUTATION_OP.APPEND, parentId: 5, childId: 6 },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 5 },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 1,
			name: 'style',
			value: 'background-image: url(https://github.githubassets.com/bg.png)',
		},
	]);
	vhNoBlob.flush();
	vhNoBlob.handleMediaCommand({
		type: 'media_set_prop',
		nodeId: 4,
		prop: 'src',
		value: 'https://user-images.githubusercontent.com/clip.mp4',
	});

	const divNoBlob = findByShadowNid(hostElNoBlob._closedShadow, 1);
	const imgNoBlob = findByShadowNid(hostElNoBlob._closedShadow, 2);
	const linkNoBlob = findByShadowNid(hostElNoBlob._closedShadow, 3);
	const videoNoBlob = findByShadowNid(hostElNoBlob._closedShadow, 4);
	const svgImgNoBlob = findByShadowNid(hostElNoBlob._closedShadow, 6);

	assert.equal(imgNoBlob.getAttribute('src'), null);
	assert.equal(imgNoBlob.getAttribute('srcset'), null);
	assert.equal(linkNoBlob.getAttribute('imagesrcset'), null);
	assert.equal(linkNoBlob.getAttribute('href'), null);
	assert.equal(videoNoBlob.getAttribute('poster'), null);
	assert.equal(videoNoBlob.src, undefined);
	assert.equal(svgImgNoBlob.getAttribute('href'), null);
	assert.equal(divNoBlob.getAttribute('style').includes('https://'), false);
	assert.equal(divNoBlob.getAttribute('style').includes('data:,'), true);
	vhNoBlob.dispose();

	// With loadAssetBlobUrl: style attr, srcset, svg <image>, and media_set_prop resolve exclusively to blob: URLs.
	const hostDocBlob = createFakeHostDocument();
	const hostElBlob = hostDocBlob.createElement('div');
	let blobSeq = 0;
	const vhBlob = new ViewportHost(hostElBlob, {
		instanceId: 'coep-with-blob',
		baseUrl: 'https://github.com/octocat',
		hostDocument: hostDocBlob,
		nodeIdAttr: 'data-stomp-nid',
		loadAssetBlobUrl: async (absUrl) =>
			`blob:https://proxy.local/${++blobSeq}?orig=${encodeURIComponent(absUrl)}`,
		scheduleFrame: (cb) => setTimeout(cb, 0),
		cancelFrame: (id) => clearTimeout(id),
	});

	vhBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 10,
			name: 'style',
			value: 'background-image: url(https://github.githubassets.com/bg.png)',
		},
	]);
	vhBlob.flush();
	vhBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'svg' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'image' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 12,
			name: 'href',
			value: 'https://avatars.githubusercontent.com/u/9',
		},
		{ op: MUTATION_OP.APPEND, parentId: 11, childId: 12 },
		{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
	]);
	vhBlob.flush();
	vhBlob.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 13, tagName: 'video' },
		{ op: MUTATION_OP.APPEND, parentId: 10, childId: 13 },
	]);
	vhBlob.flush();
	vhBlob.handleMediaCommand({
		type: 'media_set_prop',
		nodeId: 13,
		prop: 'src',
		value: 'https://user-images.githubusercontent.com/video.mp4',
	});

	await new Promise((resolve) => setTimeout(resolve, 25));

	const divBlob = findByShadowNid(hostElBlob._closedShadow, 10);
	const svgImgBlob = findByShadowNid(hostElBlob._closedShadow, 12);
	const videoBlob = findByShadowNid(hostElBlob._closedShadow, 13);

	assert.equal(
		divBlob.getAttribute('style').includes('blob:https://proxy.local/'),
		true,
	);
	assert.equal(
		divBlob.getAttribute('style').includes('url(https://github'),
		false,
	);
	assert.equal(
		String(svgImgBlob.getAttribute('href') || '').startsWith(
			'blob:https://proxy.local/',
		),
		true,
	);
	assert.equal(
		String(videoBlob.src || '').startsWith('blob:https://proxy.local/'),
		true,
	);
	vhBlob.dispose();
});

test('AI-agent synthetic DOM events (isTrusted: false, composedPath fallback, NaN coords, keyboard/wheel) forward cleanly', async () => {
	const hostDoc = createFakeHostDocument();
	const hostEl = hostDoc.createElement('div');
	const forwarded = [];
	const scheduled = [];
	const vh = new ViewportHost(hostEl, {
		instanceId: 'ai-synth-events',
		baseUrl: 'https://agent.example/form',
		hostDocument: hostDoc,
		nodeIdAttr: 'data-stomp-nid',
		onEvent: (ev) => forwarded.push(ev),
		scheduleFrame: (cb) => {
			scheduled.push(cb);
			return scheduled.length;
		},
		cancelFrame: () => {},
	});

	vh.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 20, tagName: 'input' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 20 },
	]);
	vh.flush();

	const inputEl = findByShadowNid(hostEl._closedShadow, 20);
	assert.ok(inputEl);
	const shadow = hostEl._closedShadow;

	// Programmatic click with composedPath() fallback and null target + isTrusted: false.
	shadow._dispatch(
		'click',
		{
			target: null,
			composedPath: () => [inputEl],
			isTrusted: false,
			bubbles: true,
			cancelable: true,
			clientX: Number.NaN,
			clientY: 42,
		},
		false,
	);
	// Synthetic input + focus + keydown with modifiers + wheel.
	inputEl.value = 'search query';
	shadow._dispatch('input', { target: inputEl, isTrusted: false }, false);
	shadow._dispatch(
		'focus',
		{ target: inputEl, isTrusted: false, bubbles: false },
		true,
	);
	shadow._dispatch(
		'keydown',
		{
			target: inputEl,
			isTrusted: false,
			key: 'Enter',
			code: 'Enter',
			ctrlKey: true,
		},
		false,
	);
	shadow._dispatch(
		'wheel',
		{
			target: inputEl,
			isTrusted: false,
			deltaY: 120,
			deltaMode: 0,
		},
		true,
	);

	assert.equal(forwarded.length, 5);
	assert.equal(forwarded[0].type, 'click');
	assert.equal(forwarded[0].nodeId, 20);
	assert.equal(forwarded[0].clientX, undefined);
	assert.equal(forwarded[0].clientY, 42);
	assert.equal(forwarded[1].type, 'input');
	assert.equal(forwarded[1].value, 'search query');
	assert.equal(forwarded[2].type, 'focus');
	assert.equal(forwarded[3].type, 'keydown');
	assert.equal(forwarded[3].key, 'Enter');
	assert.equal(forwarded[3].code, 'Enter');
	assert.equal(forwarded[3].ctrlKey, true);
	assert.equal(forwarded[4].type, 'wheel');
	assert.equal(forwarded[4].deltaY, 120);
	vh.dispose();
});

test('ViewportHost INSERT_BEFORE with detached/stale refNode falls back cleanly without NotFoundError', () => {
	const baseDoc = createFakeHostDocument();
	const hostDoc = {
		...baseDoc,
		createElement(tag) {
			const el = baseDoc.createElement(tag);
			const origInsertBefore = el.insertBefore.bind(el);
			el.insertBefore = (child, ref) => {
				if (ref !== null && ref.parentNode !== el) {
					const err = new Error(
						"Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
					);
					err.name = 'NotFoundError';
					throw err;
				}
				return origInsertBefore(child, ref);
			};
			return el;
		},
	};
	const hostEl = hostDoc.createElement('div');
	const vh = new ViewportHost(hostEl, {
		instanceId: 'insert-before-detached',
		baseUrl: 'https://www.youtube.com/',
		hostDocument: hostDoc,
		nodeIdAttr: 'data-stomp-nid',
		scheduleFrame: (cb) => setTimeout(cb, 0),
		cancelFrame: (id) => clearTimeout(id),
	});

	vh.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'span' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'span' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		// Append node 2 into parent 1, then remove it so refNode (2) is detached (parentNode === null).
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
		{ op: MUTATION_OP.REMOVE, parentId: 1, childId: 2 },
		// Detached refId=2 must fall back to appendChild without throwing NotFoundError.
		{ op: MUTATION_OP.INSERT_BEFORE, parentId: 1, childId: 3, refId: 2 },
	]);
	vh.flush();

	const el1 = findByShadowNid(hostEl._closedShadow, 1);
	const el3 = findByShadowNid(hostEl._closedShadow, 3);
	assert.ok(el1);
	assert.ok(el3);
	assert.equal(el3.parentNode, el1);
	vh.dispose();
});

test('ShadowFrame and VdomWorkerRuntime never pass non-http(s) URLs to transport loaders and decode data: URLs inline', async () => {
	const hostDoc = createFakeHostDocument();
	const hostEl = hostDoc.createElement('div');
	const seenResourceUrls = [];
	const seenBinaryUrls = [];
	const frame = createShadowFrame(hostEl, {
		tabId: 'scheme-guard',
		url: 'https://www.youtube.com/',
		hostDocument: hostDoc,
		inProcess: true,
		fetchResource: async (url) => {
			seenResourceUrls.push(url);
			return '/* ok */';
		},
		fetchBinaryResource: async (url) => {
			seenBinaryUrls.push(url);
			return {
				status: 200,
				statusText: 'OK',
				url,
				headers: { 'content-type': 'text/plain' },
				body: new TextEncoder().encode('ok'),
			};
		},
	});

	try {
		frame.loadHTML(
			'<html><body><div id="ok">ready</div></body></html>',
			'https://www.youtube.com/',
		);
		await frame.eval(`
			void (async () => {
				const dataRes = await fetch('data:text/plain;base64,SGVsbG8=');
				const dataText = await dataRes.text();
				let aboutErr = '';
				try {
					await fetch('about:blank');
				} catch (err) {
					aboutErr = String((err && err.message) || err);
				}
				let jsErr = '';
				try {
					await fetch('javascript:void(0)');
				} catch (err) {
					jsErr = String((err && err.message) || err);
				}
				window.__schemeResult = JSON.stringify({ dataText, aboutErr, jsErr });
			})()
		`);
		let raw = null;
		for (let i = 0; i < 40; i++) {
			raw = await frame.eval('window.__schemeResult || null');
			if (raw) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(raw);
		const result = JSON.parse(raw);
		assert.equal(result.dataText, 'Hello');
		assert.match(result.aboutErr, /Unsupported URL scheme/i);
		assert.match(result.jsErr, /Unsupported URL scheme/i);
		assert.deepEqual(seenResourceUrls, []);
		assert.deepEqual(seenBinaryUrls, []);
	} finally {
		frame.dispose();
	}
});

test('ShadowFrame mounts <iframe src="about:blank"> locally without invoking fetchHtml', async () => {
	const hostDoc = createFakeHostDocument();
	const hostEl = hostDoc.createElement('div');
	const fetchedUrls = [];
	const childFrames = [];
	const frame = createShadowFrame(hostEl, {
		tabId: 'about-blank-child',
		url: 'https://www.youtube.com/',
		hostDocument: hostDoc,
		inProcess: true,
		fetchHtml: async (url) => {
			fetchedUrls.push(url);
			throw new Error(`Unexpected fetchHtml for ${url}`);
		},
		onChildFrame: (child) => childFrames.push(child),
	});

	try {
		frame.loadHTML(
			'<html><body><iframe id="yt-blank" src="about:blank"></iframe><iframe id="yt-empty"></iframe></body></html>',
			'https://www.youtube.com/',
		);
		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(fetchedUrls, []);
		assert.equal(childFrames.length, 2);
		assert.equal(childFrames[0].src, 'about:blank');
		assert.equal(childFrames[1].src, 'about:blank');
	} finally {
		frame.dispose();
	}
});

test('ShadowFrame.navigate short-circuits about:blank, about:srcdoc, about:*, and empty URLs locally without fetchHtml', async () => {
	const hostDoc = createFakeHostDocument();
	const hostEl = hostDoc.createElement('div');
	const fetchedUrls = [];
	const loadStates = [];
	const frame = createShadowFrame(hostEl, {
		tabId: 'about-blank-nav',
		url: 'https://krunk.io/',
		hostDocument: hostDoc,
		inProcess: true,
		fetchHtml: async (url) => {
			fetchedUrls.push(url);
			throw new Error(`Unexpected fetchHtml for ${url}`);
		},
		onLoadStateChange: (loading) => loadStates.push(loading),
	});

	const noFetcherEl = hostDoc.createElement('div');
	const noFetcherFrame = createShadowFrame(noFetcherEl, {
		tabId: 'about-blank-no-fetcher',
		url: 'https://krunk.io/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	try {
		frame.loadHTML(
			'<!doctype html><html><body><p id="before">Krunk</p></body></html>',
			'https://krunk.io/',
		);
		assert.equal(await frame.eval('location.href'), 'https://krunk.io/');

		await frame.navigate('about:blank');
		assert.deepEqual(fetchedUrls, []);
		assert.equal(frame.url, 'about:blank');
		assert.equal(frame.loading, false);
		assert.equal(await frame.eval('location.href'), 'about:blank');
		assert.equal(await frame.eval('document.getElementById("before")'), null);

		await frame.navigate('about:srcdoc');
		assert.equal(frame.url, 'about:srcdoc');
		assert.equal(frame.loading, false);

		await frame.navigate('about:blank#hash');
		assert.equal(frame.url, 'about:blank#hash');
		assert.equal(frame.loading, false);

		await frame.navigate('');
		assert.equal(frame.url, 'about:blank');
		assert.equal(frame.loading, false);
		assert.deepEqual(fetchedUrls, []);
		assert.equal(loadStates.at(-1), false);

		await noFetcherFrame.navigate('about:blank');
		assert.equal(noFetcherFrame.url, 'about:blank');
		assert.equal(noFetcherFrame.loading, false);
	} finally {
		frame.dispose();
		noFetcherFrame.dispose();
	}
});

test('ShadowFrame: bidirectional OAuth popup bridge (window.open <-> attachOpener <-> postMessage/close)', async () => {
	const hostDoc = createFakeHostDocument();
	const openerHost = hostDoc.createElement('div');
	const openRequests = [];
	const opener = createShadowFrame(openerHost, {
		tabId: 'threaded-oauth-opener',
		url: 'https://app.example/auth',
		hostDocument: hostDoc,
		inProcess: true,
		onOpen: (req) => openRequests.push(req),
	});

	try {
		opener.loadHTML(
			'<!doctype html><html><body><button id="go">Go</button></body></html>',
			'https://app.example/auth',
		);
		await opener.eval(`(() => {
			window.__msgs = [];
			window.addEventListener('message', (e) => {
				window.__msgs.push({
					data: e.data,
					origin: e.origin,
					sameSource: e.source === window.__popup,
				});
			});
			window.__popup = window.open('https://idp.example/login', 'idp');
			return Boolean(window.__popup);
		})()`);

		assert.equal(openRequests.length, 1);
		assert.ok(openRequests[0].popupId);

		const popupHost = hostDoc.createElement('div');
		let closedHook = false;
		const popup = createShadowFrame(popupHost, {
			tabId: 'threaded-oauth-popup',
			url: openRequests[0].url,
			hostDocument: hostDoc,
			inProcess: true,
		});
		popup.attachOpener(opener, openRequests[0].popupId, {
			onClose: () => {
				closedHook = true;
			},
		});
		popup.loadHTML(
			'<!doctype html><html><body>Login</body></html>',
			openRequests[0].url,
		);

		const sent = await popup.eval(`(() => {
			window.__fromOpener = [];
			window.addEventListener('message', (e) => {
				window.__fromOpener.push({ data: e.data, origin: e.origin });
			});
			window.opener.postMessage({ token: 'tok-9' }, 'https://app.example');
			return Boolean(window.opener);
		})()`);
		assert.equal(sent, true);

		await new Promise((r) => setTimeout(r, 20));
		const msgs = JSON.parse(await opener.eval('JSON.stringify(window.__msgs)'));
		assert.deepEqual(msgs, [
			{
				data: { token: 'tok-9' },
				origin: 'https://idp.example',
				sameSource: true,
			},
		]);

		await opener.eval(
			"window.__popup.postMessage({ ok: true }, 'https://idp.example'); true;",
		);
		await new Promise((r) => setTimeout(r, 20));
		const fromOpener = JSON.parse(
			await popup.eval('JSON.stringify(window.__fromOpener)'),
		);
		assert.deepEqual(fromOpener, [
			{ data: { ok: true }, origin: 'https://app.example' },
		]);

		await popup.eval('window.close()');
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(closedHook, true);
		assert.equal(await opener.eval('window.__popup.closed'), true);
		popup.dispose();
	} finally {
		opener.dispose();
	}
});

test('ShadowFrame: same-tick inline style geometry, hostEnv WIRE_OP.INIT forwarding, and ImageBitmap CANVAS_FRAME handling', async () => {
	const hostDoc = createFakeHostDocument();
	const hostEl = hostDoc.createElement('div');
	const frame = createShadowFrame(hostEl, {
		tabId: 'threaded-fidelity',
		url: 'https://check.example/',
		hostDocument: hostDoc,
		inProcess: true,
		hostEnv: {
			userAgent: 'Mozilla/5.0 TestHost/1.0',
			languages: ['fr-FR', 'en'],
			platform: 'MacIntel',
			hardwareConcurrency: 8,
			deviceMemory: 8,
			maxTouchPoints: 0,
			devicePixelRatio: 2,
			screen: {
				width: 1440,
				height: 900,
				availWidth: 1440,
				availHeight: 875,
				colorDepth: 24,
				pixelDepth: 24,
			},
		},
	});

	try {
		frame.loadHTML(
			'<!doctype html><html><body><div id="el"></div></body></html>',
			'https://check.example/',
		);
		const snap = JSON.parse(
			await frame.eval(`(() => {
				const el = document.getElementById('el');
				el.style.width = '180px';
				el.style.height = '90px';
				const r = el.getBoundingClientRect();
				const ow = el.offsetWidth;
				const ch = el.clientHeight;
				el.style.display = 'none';
				const hiddenW = el.offsetWidth;
				return JSON.stringify({
					w: r.width,
					h: r.height,
					ow,
					ch,
					hiddenW,
					ua: navigator.userAgent,
					dm: navigator.deviceMemory,
					hc: navigator.hardwareConcurrency,
					webdriver: navigator.webdriver,
					vis: document.visibilityState,
					focus: document.hasFocus(),
					sw: window.screen.width,
					dpr: window.devicePixelRatio,
				});
			})()`),
		);
		assert.equal(snap.w, 180);
		assert.equal(snap.h, 90);
		assert.equal(snap.ow, 180);
		assert.equal(snap.ch, 90);
		assert.equal(snap.hiddenW, 0);
		assert.equal(snap.ua, 'Mozilla/5.0 TestHost/1.0');
		assert.equal(snap.dm, 8);
		assert.equal(snap.hc, 8);
		assert.equal(snap.webdriver, false);
		assert.equal(snap.vis, 'visible');
		assert.equal(snap.focus, true);
		assert.equal(snap.sw, 1440);
		assert.equal(snap.dpr, 2);

		let gotBitmap = null;
		frame.viewport.applyCanvasBitmap = (nodeId, bmp) => {
			gotBitmap = { nodeId, bmp };
		};
		const bmp = { close() {} };
		frame.handleWorkerInbound({
			opcode: WIRE_OP.CANVAS_FRAME,
			tabId: 'threaded-fidelity',
			nodeId: 9,
			bitmap: bmp,
		});
		assert.deepEqual(gotBitmap, { nodeId: 9, bmp });
	} finally {
		frame.dispose();
	}
});

test('ShadowFrame: POST form navigation passthrough, target=_blank forwarding, and redirect finalUrl propagation', async () => {
	const hostDoc = createFakeHostDocument();
	const hostEl = hostDoc.createElement('div');
	const observedNavs = [];
	const fetchedCalls = [];
	const urlChanges = [];

	let frame = null;
	frame = createShadowFrame(hostEl, {
		tabId: 'form-nav-tab',
		url: 'https://search.example/',
		hostDocument: hostDoc,
		inProcess: true,
		onUrlChange: (u) => urlChanges.push(u),
		onNavigate: (navUrl, navInit) => {
			observedNavs.push({ navUrl, navInit });
			if (navInit?.target === '_blank') return;
			const reqInit = {};
			if (navInit?.method) reqInit.method = navInit.method;
			if (navInit?.body !== undefined && navInit?.body !== null) {
				reqInit.body = navInit.body;
			}
			if (navInit?.contentType) {
				reqInit.headers = { 'content-type': navInit.contentType };
			}
			void frame.navigate(navUrl, reqInit);
		},
		fetchHtml: async (targetUrl, init) => {
			fetchedCalls.push({ targetUrl, init });
			// Simulate a 302 redirect from /submit -> /results?q=krunker
			const finalUrl = targetUrl.includes('/submit')
				? 'https://search.example/results?q=krunker'
				: targetUrl;
			if (finalUrl !== targetUrl) {
				urlChanges.push(finalUrl);
			}
			return '<!doctype html><html><head><title>Results</title></head><body><h1>Done</h1></body></html>';
		},
	});

	try {
		frame.loadHTML(
			'<!doctype html><html><body><form id="f"></form></body></html>',
			'https://search.example/',
		);

		// 1. POST form submission forwards method, body, and content-type header.
		frame.handleWorkerInbound(
			encodeWireFrame(WIRE_OP.NAVIGATE, {
				url: 'https://search.example/submit',
				method: 'POST',
				body: 'q=krunker&lang=en',
				contentType: 'application/x-www-form-urlencoded',
				target: '_self',
			}),
		);
		await new Promise((r) => setTimeout(r, 20));

		assert.equal(observedNavs.length, 1);
		assert.equal(observedNavs[0].navUrl, 'https://search.example/submit');
		assert.equal(observedNavs[0].navInit.method, 'POST');
		assert.equal(observedNavs[0].navInit.body, 'q=krunker&lang=en');
		assert.equal(
			observedNavs[0].navInit.contentType,
			'application/x-www-form-urlencoded',
		);

		assert.equal(fetchedCalls.length, 1);
		assert.equal(fetchedCalls[0].targetUrl, 'https://search.example/submit');
		assert.equal(fetchedCalls[0].init.method, 'POST');
		assert.equal(fetchedCalls[0].init.body, 'q=krunker&lang=en');
		assert.deepEqual(fetchedCalls[0].init.headers, {
			'content-type': 'application/x-www-form-urlencoded',
		});
		assert.equal(
			urlChanges.includes('https://search.example/results?q=krunker'),
			true,
		);

		// 2. target=_blank form/link navigation passes target through onNavigate.
		frame.handleWorkerInbound(
			encodeWireFrame(WIRE_OP.NAVIGATE, {
				url: 'https://search.example/external',
				method: 'GET',
				target: '_blank',
			}),
		);
		assert.equal(observedNavs.length, 2);
		assert.equal(observedNavs[1].navUrl, 'https://search.example/external');
		assert.equal(observedNavs[1].navInit.target, '_blank');

		// 3. Verify demo/public/pm/main.js and src/controller/index.ts wire navInit, content-type, and finalUrl.
		const mainJs = readFileSync(
			new URL('../../demo/public/pm/main.js', import.meta.url),
			'utf8',
		);
		assert.match(mainJs, /onNavigate:\s*\(navUrl,\s*navInit\)/);
		assert.match(mainJs, /navInit\?\.target === '_blank'/);
		assert.match(mainJs, /'content-type':\s*navInit\.contentType/);

		const controllerTs = readFileSync(
			new URL('../../src/controller/index.ts', import.meta.url),
			'utf8',
		);
		assert.match(controllerTs, /preservedContentType/);
		assert.match(
			controllerTs,
			/options\.onUrlChange\?\.\(res\.finalUrl(?:,\s*\{\s*replace:\s*true\s*\})?\)/,
		);
	} finally {
		frame.dispose();
	}
});

test('WorkerHTMLCanvasElement: WebGL2 draw-dirty same-frame microtask ImageBitmap presentation and drawImage compatibility', async () => {
	const origOffscreen = globalThis.OffscreenCanvas;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;

	const rafQueue = new Map();
	let rafSeq = 1;
	globalThis.requestAnimationFrame = (cb) => {
		const id = rafSeq++;
		rafQueue.set(id, cb);
		return id;
	};
	globalThis.cancelAnimationFrame = (id) => {
		rafQueue.delete(id);
	};

	let backbufferClearedBetweenFrames = false;
	const createdOffscreens = [];
	const nativeDrawImageCalls = [];

	class MockWebGL2OffscreenCanvas {
		constructor(width, height) {
			this.width = width;
			this.height = height;
			this.hasFramePixels = false;
			this._glCtx = {
				canvas: this,
				clear: () => {
					this.hasFramePixels = true;
				},
				drawArrays: () => {
					this.hasFramePixels = true;
				},
				drawElements: () => {
					this.hasFramePixels = true;
				},
				drawArraysInstanced: () => {
					this.hasFramePixels = true;
				},
				drawElementsInstanced: () => {
					this.hasFramePixels = true;
				},
				blitFramebuffer: () => {
					this.hasFramePixels = true;
				},
			};
			this._2dCtx = {
				canvas: this,
				drawImage: (...args) => {
					if (
						args[0] &&
						!(args[0] instanceof MockWebGL2OffscreenCanvas) &&
						!args[0].__isBitmap
					) {
						throw new TypeError('Native drawImage requires native source');
					}
					nativeDrawImageCalls.push(args);
				},
			};
			createdOffscreens.push(this);
		}

		getContext(id) {
			if (id === 'webgl2' || id === 'webgl' || id === 'experimental-webgl') {
				return this._glCtx;
			}
			if (id === '2d') return this._2dCtx;
			return null;
		}

		transferToImageBitmap() {
			const nonBlank = this.hasFramePixels && !backbufferClearedBetweenFrames;
			return {
				__isBitmap: true,
				width: this.width,
				height: this.height,
				nonBlank,
				close() {},
			};
		}
	}

	globalThis.OffscreenCanvas = MockWebGL2OffscreenCanvas;
	const presented = [];
	const target = { URL: globalThis.URL };
	const handle = installWorkerGraphicsMediaApis(target, {
		url: 'https://krunk.io/',
		origin: 'https://krunk.io',
		mediaBridge: {
			sendMediaCommand() {},
			onMediaEvent() {
				return () => {};
			},
			presentBitmap(nodeId, bitmap) {
				presented.push({ nodeId, bitmap });
			},
		},
	});

	try {
		// 1. WebGL2 draw/clear calls present in a same-frame microtask BEFORE RAF / preserveDrawingBuffer clear.
		const canvas = new target.HTMLCanvasElement(640, 360);
		canvas.nodeId = 42;
		const gl = canvas.getContext('webgl2');
		assert.ok(gl);

		gl.clear(0x4000);
		gl.drawArrays(4, 0, 3);
		gl.drawElements(4, 36, 0x1403, 0);
		gl.drawArraysInstanced(4, 0, 3, 8);
		gl.drawElementsInstanced(4, 36, 0x1403, 0, 8);
		gl.blitFramebuffer(0, 0, 640, 360, 0, 0, 640, 360, 0x4000, 0x2600);

		// Flush microtask checkpoint (same frame, before RAF / backbuffer clear).
		await Promise.resolve();
		backbufferClearedBetweenFrames = true;

		assert.equal(presented.length, 1);
		assert.equal(presented[0].nodeId, 42);
		assert.equal(presented[0].bitmap.nonBlank, true);
		assert.equal(presented[0].bitmap.width, 640);
		assert.equal(presented[0].bitmap.height, 360);
		// Fallback RAF was cancelled once microtask presented.
		assert.equal(rafQueue.size, 0);

		// 2. Native 2D drawImage accepts WorkerHTMLCanvasElement, WorkerOffscreenCanvas, and VirtualHTMLImageElement without throwing.
		const hudCanvas = new target.HTMLCanvasElement(128, 128);
		hudCanvas.nodeId = 43;
		const hud2d = hudCanvas.getContext('2d');
		const offscreenSrc = new target.OffscreenCanvas(64, 64);
		const imgEl = new target.Image(32, 32);

		assert.doesNotThrow(() => hud2d.drawImage(canvas, 0, 0));
		assert.doesNotThrow(() => hud2d.drawImage(offscreenSrc, 0, 0));
		assert.doesNotThrow(() => hud2d.drawImage(imgEl, 0, 0));
		assert.equal(nativeDrawImageCalls.length, 2);
		assert.ok(nativeDrawImageCalls[0][0] instanceof MockWebGL2OffscreenCanvas);
		assert.ok(nativeDrawImageCalls[1][0] instanceof MockWebGL2OffscreenCanvas);

		// 3. Virtual CanvasRenderingContext2D.prototype.drawImage also accepts all three without throwing.
		globalThis.OffscreenCanvas = undefined;
		const vCanvas = new target.HTMLCanvasElement(64, 64);
		const vCtx = vCanvas.getContext('2d');
		assert.doesNotThrow(() => vCtx.drawImage(canvas, 0, 0));
		assert.doesNotThrow(() => vCtx.drawImage(offscreenSrc, 0, 0));
		assert.doesNotThrow(() => vCtx.drawImage(imgEl, 0, 0));
	} finally {
		handle.dispose();
		globalThis.OffscreenCanvas = origOffscreen;
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
	}
});
