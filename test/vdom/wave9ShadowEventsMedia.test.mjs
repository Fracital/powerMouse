import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave9-shadow-events-media-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { BridgeAnimationEvent, BridgeTransitionEvent } from './src/vdom/WorkerDomBridge.ts';
			export { VirtualToggleEvent } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const vdom = await import(pathToFileURL(bundlePath).href);
const {
	BridgeAnimationEvent,
	BridgeTransitionEvent,
	ViewportHost,
	VirtualDocument,
	VirtualToggleEvent,
	installWorkerDomGlobals,
	MUTATION_OP,
} = vdom;

function createMockHostNode(tagName, nodeType = 1) {
	const attrs = new Map();
	const listeners = new Map();
	const styleMap = new Map();
	const node = {
		nodeType,
		tagName: tagName.toUpperCase(),
		localName: tagName.toLowerCase(),
		nodeName: tagName.toUpperCase(),
		namespaceURI: 'http://www.w3.org/1999/xhtml',
		parentNode: null,
		childNodes: [],
		children: [],
		isConnected: true,
		scrollLeft: 0,
		scrollTop: 0,
		offsetLeft: 0,
		offsetTop: 0,
		offsetParent: null,
		_src: '',
		srcSetCount: 0,
		get src() {
			return node._src;
		},
		set src(value) {
			node._src = String(value);
			node.srcSetCount += 1;
		},
		style: {
			setProperty(k, v) {
				styleMap.set(k, v);
			},
			getPropertyValue(k) {
				return styleMap.get(k) ?? '';
			},
			removeProperty(k) {
				styleMap.delete(k);
			},
		},
		setAttribute(k, v) {
			attrs.set(String(k), String(v));
		},
		getAttribute(k) {
			return attrs.get(String(k)) ?? null;
		},
		hasAttribute(k) {
			return attrs.has(String(k));
		},
		removeAttribute(k) {
			attrs.delete(String(k));
		},
		appendChild(child) {
			child.parentNode = node;
			node.childNodes.push(child);
			if (child.nodeType === 1) node.children.push(child);
			return child;
		},
		removeChild(child) {
			node.childNodes = node.childNodes.filter((c) => c !== child);
			node.children = node.children.filter((c) => c !== child);
			child.parentNode = null;
			return child;
		},
		insertBefore(child, ref) {
			if (!ref) return node.appendChild(child);
			const idx = node.childNodes.indexOf(ref);
			child.parentNode = node;
			if (idx >= 0) {
				node.childNodes.splice(idx, 0, child);
			} else {
				node.childNodes.push(child);
			}
			if (child.nodeType === 1 && !node.children.includes(child)) {
				node.children.push(child);
			}
			return child;
		},
		getBoundingClientRect() {
			return {
				x: 10,
				y: 20,
				left: 10,
				top: 20,
				width: 120,
				height: 40,
				right: 130,
				bottom: 60,
			};
		},
		addEventListener(type, fn, opts) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push({ fn, capture: Boolean(opts?.capture ?? opts) });
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			listeners.set(
				type,
				list.filter((entry) => entry.fn !== fn),
			);
		},
		dispatch(type, ev) {
			const list = listeners.get(type) ?? [];
			for (const entry of list) {
				entry.fn(ev);
			}
		},
		hasListener(type) {
			return (listeners.get(type)?.length ?? 0) > 0;
		},
	};
	return node;
}

function createHostEnv() {
	const hostDoc = createMockHostNode('document', 9);
	hostDoc.createElement = (tag) => createMockHostNode(tag, 1);
	hostDoc.createElementNS = (_ns, tag) => createMockHostNode(tag, 1);
	hostDoc.createTextNode = (text) => {
		const t = createMockHostNode('#text', 3);
		t.nodeValue = String(text);
		t.textContent = String(text);
		return t;
	};
	hostDoc.createComment = (text) => {
		const c = createMockHostNode('#comment', 8);
		c.nodeValue = String(text);
		return c;
	};
	hostDoc.createDocumentFragment = () => createMockHostNode('#fragment', 11);

	const shadowRoot = createMockHostNode('#shadow-root', 11);
	const hostEl = createMockHostNode('div', 1);
	hostEl.ownerDocument = hostDoc;
	hostEl.attachShadow = () => shadowRoot;
	hostDoc.appendChild(hostEl);

	const dispatched = [];
	const layoutSyncCalls = [];
	const host = new ViewportHost(hostEl, {
		instanceId: 'wave9-test',
		hostDoc,
		baseUrl: 'https://www.google.com/search?q=test',
		onEvent: (ev) => dispatched.push(ev),
		onLayoutSync: (entries) => layoutSyncCalls.push(entries),
		scheduleFrame: () => 1,
		cancelFrame: () => {},
	});
	host.applyMutations = (cmds) => {
		for (const cmd of cmds) host.applyCommand(cmd);
	};

	return { host, hostDoc, hostEl, shadowRoot, dispatched, layoutSyncCalls };
}

describe('Wave 9: Closed-shadow eventOriginatedInShadow', () => {
	test('recognizes retargeted closed-shadow composedPath and target === hostEl', () => {
		const { host, hostDoc, hostEl, shadowRoot, dispatched } = createHostEnv();
		try {
			host.applyMutations([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'button' },
				{ op: MUTATION_OP.APPEND_CHILD, parentId: 0, childId: 10 },
			]);
			const button = host.nodes.get(10);

			// Simulate active drag started on the button inside closed shadowRoot.
			host.activeMouseDrag = true;
			host.activeDragNodeId = 10;

			// In a real browser, hostDoc sees a closed-shadow event retargeted to hostEl
			// with shadowRoot and descendants stripped from composedPath().
			const rawEvent = {
				type: 'mouseup',
				target: hostEl,
				clientX: 30,
				clientY: 40,
				button: 0,
				buttons: 0,
				composedPath: () => [hostEl, hostDoc],
			};

			assert.equal(host.eventOriginatedInShadow(rawEvent), true);

			hostDoc.dispatch('mouseup', rawEvent);
			assert.equal(
				dispatched.length,
				0,
				'hostDoc must NOT intercept closed-shadow event retargeted to hostEl',
			);

			// When the shadowRoot listener runs with the real internal target, it forwards normally.
			shadowRoot.dispatch('mouseup', {
				type: 'mouseup',
				target: button,
				clientX: 30,
				clientY: 40,
				button: 0,
				buttons: 0,
				composedPath: () => [button, shadowRoot, hostEl, hostDoc],
			});
			assert.equal(dispatched.length, 1);
			assert.equal(dispatched[0].type, 'mouseup');
			assert.equal(dispatched[0].nodeId, 10);
		} finally {
			host.dispose();
		}
	});
});

describe('Wave 9: transition*, animation*, beforetoggle, toggle forwarding', () => {
	test('ViewportHost forwards transition/animation/toggle events with metadata', () => {
		const { host, shadowRoot, dispatched } = createHostEnv();
		try {
			host.applyMutations([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 20, tagName: 'div' },
				{ op: MUTATION_OP.APPEND_CHILD, parentId: 0, childId: 20 },
			]);
			const el = host.nodes.get(20);

			shadowRoot.dispatch('transitionend', {
				target: el,
				bubbles: true,
				cancelable: false,
				propertyName: 'opacity',
				elapsedTime: 0.25,
				pseudoElement: '::before',
			});
			shadowRoot.dispatch('animationend', {
				target: el,
				bubbles: true,
				cancelable: false,
				animationName: 'fadeIn',
				elapsedTime: 0.5,
				pseudoElement: '',
			});
			shadowRoot.dispatch('beforetoggle', {
				target: el,
				bubbles: false,
				cancelable: true,
				oldState: 'closed',
				newState: 'open',
			});
			shadowRoot.dispatch('toggle', {
				target: el,
				bubbles: false,
				cancelable: false,
				oldState: 'closed',
				newState: 'open',
			});

			assert.equal(dispatched.length, 4);
			assert.equal(dispatched[0].type, 'transitionend');
			assert.equal(dispatched[0].propertyName, 'opacity');
			assert.equal(dispatched[0].elapsedTime, 0.25);
			assert.equal(dispatched[0].pseudoElement, '::before');

			assert.equal(dispatched[1].type, 'animationend');
			assert.equal(dispatched[1].animationName, 'fadeIn');
			assert.equal(dispatched[1].elapsedTime, 0.5);

			assert.equal(dispatched[2].type, 'beforetoggle');
			assert.equal(dispatched[2].oldState, 'closed');
			assert.equal(dispatched[2].newState, 'open');

			assert.equal(dispatched[3].type, 'toggle');
			assert.equal(dispatched[3].oldState, 'closed');
			assert.equal(dispatched[3].newState, 'open');
		} finally {
			host.dispose();
		}
	});

	test('WorkerDomBridge constructs BridgeTransitionEvent, BridgeAnimationEvent, VirtualToggleEvent', () => {
		const doc = new VirtualDocument({ url: 'https://www.google.com/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const popup = doc.createElement('g-popup');
		body.appendChild(popup);
		html.appendChild(body);
		doc.appendChild(html);

		const target = {};
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.google.com/',
		});
		try {
			const seen = [];
			for (const name of [
				'transitionend',
				'animationend',
				'beforetoggle',
				'toggle',
			]) {
				popup.addEventListener(name, (ev) => seen.push(ev));
			}

			bridge.handleForwardedEvent({
				type: 'transitionend',
				nodeId: popup.nodeId,
				bubbles: true,
				cancelable: false,
				propertyName: 'transform',
				elapsedTime: 0.3,
				pseudoElement: '',
			});
			bridge.handleForwardedEvent({
				type: 'animationend',
				nodeId: popup.nodeId,
				bubbles: true,
				cancelable: false,
				animationName: 'slide',
				elapsedTime: 0.4,
				pseudoElement: '::after',
			});
			bridge.handleForwardedEvent({
				type: 'beforetoggle',
				nodeId: popup.nodeId,
				bubbles: false,
				cancelable: true,
				oldState: 'closed',
				newState: 'open',
			});
			bridge.handleForwardedEvent({
				type: 'toggle',
				nodeId: popup.nodeId,
				bubbles: false,
				cancelable: false,
				oldState: 'closed',
				newState: 'open',
			});

			assert.equal(seen.length, 4);
			assert.ok(seen[0] instanceof BridgeTransitionEvent);
			assert.equal(seen[0].propertyName, 'transform');
			assert.equal(seen[0].elapsedTime, 0.3);

			assert.ok(seen[1] instanceof BridgeAnimationEvent);
			assert.equal(seen[1].animationName, 'slide');
			assert.equal(seen[1].elapsedTime, 0.4);
			assert.equal(seen[1].pseudoElement, '::after');

			assert.ok(seen[2] instanceof VirtualToggleEvent);
			assert.equal(seen[2].oldState, 'closed');
			assert.equal(seen[2].newState, 'open');

			assert.ok(seen[3] instanceof VirtualToggleEvent);
			assert.equal(seen[3].oldState, 'closed');
			assert.equal(seen[3].newState, 'open');
		} finally {
			bridge.dispose();
		}
	});

	test('vdomWorker buildTrustedDomEvent handles transition, animation, and toggle events', () => {
		const workerSrc = readFileSync(`${root}src/vdom/vdomWorker.ts`, 'utf8');
		assert.match(workerSrc, /TRANSITION_EVENT_TYPES\.has\(type\)/);
		assert.match(workerSrc, /new BridgeTransitionEvent\(/);
		assert.match(workerSrc, /ANIMATION_EVENT_TYPES\.has\(type\)/);
		assert.match(workerSrc, /new BridgeAnimationEvent\(/);
		assert.match(workerSrc, /TOGGLE_EVENT_TYPES\.has\(type\)/);
		assert.match(workerSrc, /new VirtualToggleEvent\(/);
	});
});

describe('Wave 9: g-popup / g-menu layout flush', () => {
	test('forces layout sync when hidden/aria-expanded/class/style changes on popup/menu elements', () => {
		const { host } = createHostEnv();
		try {
			host.applyMutations([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 30, tagName: 'g-popup' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 31, tagName: 'g-menu' },
				{ op: MUTATION_OP.APPEND_CHILD, parentId: 30, childId: 31 },
				{ op: MUTATION_OP.APPEND_CHILD, parentId: 0, childId: 30 },
			]);

			// Simulate a layout sync having already run this frame so non-forced sync would defer.
			const syncArgs = [];
			const origSync = host.syncDirtyLayouts.bind(host);
			host.syncDirtyLayouts = (force = false) => {
				syncArgs.push(force);
				return origSync(force);
			};
			host.layoutSyncRanThisFrame = true;

			host.applyMutations([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 30,
					name: 'aria-expanded',
					value: 'true',
				},
			]);
			assert.deepEqual(
				syncArgs,
				[true],
				'aria-expanded on g-popup must force layout sync',
			);

			host.layoutSyncRanThisFrame = true;
			syncArgs.length = 0;
			host.applyMutations([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 31,
					name: 'class',
					value: 'open',
				},
			]);
			assert.deepEqual(
				syncArgs,
				[true],
				'class change on g-menu must force layout sync',
			);

			host.layoutSyncRanThisFrame = true;
			syncArgs.length = 0;
			host.applyMutations([
				{
					op: MUTATION_OP.REMOVE_ATTR,
					nodeId: 30,
					name: 'hidden',
				},
			]);
			assert.deepEqual(
				syncArgs,
				[true],
				'removing hidden on g-popup must force layout sync',
			);

			host.layoutSyncRanThisFrame = true;
			syncArgs.length = 0;
			host.applyMutations([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 31,
					name: 'style',
					value: 'display: block',
				},
			]);
			assert.deepEqual(
				syncArgs,
				[true],
				'style change on g-menu must force layout sync',
			);
		} finally {
			host.dispose();
		}
	});
});

describe('Wave 9: safeClone cycle/error guard & history URL updates', () => {
	test('history.pushState/replaceState always update URL even with cyclic/throwing state', () => {
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const urlChanges = [];
		const target = {};
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/',
			onUrlChange: (nextUrl, meta) => urlChanges.push({ nextUrl, meta }),
		});

		try {
			const cyclic = { label: 'short-1', fn: () => {} };
			cyclic.self = cyclic;
			Object.defineProperty(cyclic, 'boom', {
				enumerable: true,
				get() {
					throw new Error('getter exploded');
				},
			});

			target.history.pushState(cyclic, '', '/shorts/abc123');
			assert.equal(
				target.location.href,
				'https://www.youtube.com/shorts/abc123',
			);
			assert.equal(urlChanges.length, 1);
			assert.equal(
				urlChanges[0].nextUrl,
				'https://www.youtube.com/shorts/abc123',
			);
			assert.equal(target.history.state.label, 'short-1');
			assert.equal(target.history.state.self, target.history.state);

			target.history.replaceState(cyclic, '', '/shorts/def456');
			assert.equal(
				target.location.href,
				'https://www.youtube.com/shorts/def456',
			);
			assert.equal(urlChanges.length, 2);
			assert.equal(
				urlChanges[1].nextUrl,
				'https://www.youtube.com/shorts/def456',
			);
			assert.equal(urlChanges[1].meta?.replace, true);
		} finally {
			bridge.dispose();
		}
	});
});

describe('Wave 9: Cross-batch MSE reparent el.src reset guard', () => {
	test('skips reassigning el.src when host video already has the same MediaSource blobUrl', () => {
		const { host } = createHostEnv();
		try {
			host.applyMutations([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 40, tagName: 'video' },
				{ op: MUTATION_OP.APPEND_CHILD, parentId: 0, childId: 40 },
			]);
			const videoEl = host.nodes.get(40);
			const blobUrl = 'blob:https://www.youtube.com/ms-1234';

			// Seed host MediaSource blob URL map so media_attach_ms can resolve msId.
			host.mediaSourceBlobUrls.set(77, blobUrl);

			host.handleMediaCommand({
				type: 'media_attach_ms',
				nodeId: 40,
				msId: 77,
			});
			assert.equal(videoEl.src, blobUrl);
			assert.equal(videoEl.srcSetCount, 1);
			assert.equal(host.nodeAttachedMs.get(40), 77);

			// Simulate cleanupRemovedNodeId wiping nodeAttachedMs during cross-batch reparent.
			host.nodeAttachedMs.delete(40);

			// Re-emitting media_attach_ms for the same blobUrl must NOT reassign video.src.
			host.handleMediaCommand({
				type: 'media_attach_ms',
				nodeId: 40,
				msId: 77,
			});
			assert.equal(
				videoEl.srcSetCount,
				1,
				'must not reassign video.src when blobUrl matches',
			);
			assert.equal(
				host.nodeAttachedMs.get(40),
				77,
				'must restore nodeAttachedMs mapping',
			);
		} finally {
			host.dispose();
		}
	});
});
