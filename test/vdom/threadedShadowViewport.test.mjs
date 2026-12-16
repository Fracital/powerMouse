import assert from 'node:assert/strict';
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
	isWireFrame,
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

test('ShadowFrame: shadow is default page mode and ad replacement defaults to shadow, zero real <iframe> elements, nested closed ShadowRoot child viewports', async () => {
	assert.equal(DEFAULT_RENDER_MODE, 'shadow');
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

	await new Promise((r) => setTimeout(r, 25));

	assert.equal(receivedByB.length, 2);
	assert.deepEqual(receivedByB[0].data, {
		greeting: 'hello-b',
		nums: [1, 2, 3],
	});
	assert.equal(receivedByB[0].origin, 'https://a.example');
	assert.equal(receivedByB[1].data, 'wildcard-ok');

	// Reply back from B to A via event.source!
	receivedByB[0].source.postMessage({ reply: 'pong-a' }, 'https://a.example');
	await new Promise((r) => setTimeout(r, 25));

	assert.equal(receivedByA.length, 1);
	assert.deepEqual(receivedByA[0].data, { reply: 'pong-a' });
	assert.equal(receivedByA[0].origin, 'https://b.example');

	routerA.dispose();
	routerB.dispose();
	tabA.dispose();
	tabB.dispose();
	pool.dispose();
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
	assert.match(scoped.css, /--stomp-tab-99-brand/);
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

	// ShadowRoot inner root must set explicit 100% sizing + overflow: auto + container-type: size
	// so it never collapses to 0px height under contain: layout style paint.
	const shadowRoot = container._closedShadow;
	const rootDiv = shadowRoot.childNodes.find((n) => n.tagName === 'DIV');
	assert.ok(rootDiv);
	assert.equal(rootDiv.style.getPropertyValue('container-type'), 'size');
	assert.equal(rootDiv.style.getPropertyValue('width'), '100%');
	assert.equal(rootDiv.style.getPropertyValue('height'), '100%');
	assert.equal(rootDiv.style.getPropertyValue('overflow'), 'auto');
	assert.equal(rootDiv.style.getPropertyValue('box-sizing'), 'border-box');

	// Reset stylesheet must size :host and .stomp-root to 100% width/height too.
	const resetSheet = host.appliedStyleSheetTexts[0] ?? '';
	assert.match(resetSheet, /:host\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/);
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
