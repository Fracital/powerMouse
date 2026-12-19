import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave10-popup-media-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { ViewportHost, MUTATION_OP } from './src/vdom/index.ts';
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

const { ViewportHost, MUTATION_OP } = await import(
	pathToFileURL(bundlePath).href
);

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
		removeListenerCount: 0,
		get src() {
			return node._src;
		},
		set src(v) {
			node._src = String(v);
			node.srcSetCount++;
		},
		textContent: '',
		get className() {
			return attrs.get('class') ?? '';
		},
		set className(v) {
			attrs.set('class', String(v));
		},
		style: {
			setProperty(k, v) {
				styleMap.set(k.toLowerCase(), String(v));
			},
			removeProperty(k) {
				styleMap.delete(k.toLowerCase());
			},
			getPropertyValue(k) {
				return styleMap.get(k.toLowerCase()) ?? '';
			},
			get cssText() {
				return Array.from(styleMap.entries())
					.map(([k, v]) => `${k}: ${v};`)
					.join(' ');
			},
			set cssText(val) {
				styleMap.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx > 0) {
						styleMap.set(
							part.slice(0, idx).trim().toLowerCase(),
							part.slice(idx + 1).trim(),
						);
					}
				}
			},
		},
		setAttribute(name, value) {
			attrs.set(name.toLowerCase(), String(value));
		},
		getAttribute(name) {
			return attrs.has(name.toLowerCase())
				? attrs.get(name.toLowerCase())
				: null;
		},
		hasAttribute(name) {
			return attrs.has(name.toLowerCase());
		},
		removeAttribute(name) {
			attrs.delete(name.toLowerCase());
		},
		appendChild(child) {
			if (child && child.nodeType === 11) {
				const moved = child.childNodes.slice();
				child.childNodes.length = 0;
				if (child.children) child.children.length = 0;
				for (const c of moved) node.appendChild(c);
				return child;
			}
			if (child.parentNode && child.parentNode !== node) {
				child.parentNode.removeChild(child);
			} else if (child.parentNode === node) {
				node.removeChild(child);
			}
			child.parentNode = node;
			node.childNodes.push(child);
			if (child.nodeType === 1) node.children.push(child);
			return child;
		},
		insertBefore(child, ref) {
			if (!ref) return node.appendChild(child);
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = node;
			const idx = node.childNodes.indexOf(ref);
			if (idx >= 0) node.childNodes.splice(idx, 0, child);
			else node.childNodes.push(child);
			if (child.nodeType === 1) {
				const eIdx = node.children.indexOf(ref);
				if (eIdx >= 0) node.children.splice(eIdx, 0, child);
				else node.children.push(child);
			}
			return child;
		},
		removeChild(child) {
			const idx = node.childNodes.indexOf(child);
			if (idx >= 0) node.childNodes.splice(idx, 1);
			if (child.nodeType === 1) {
				const eIdx = node.children.indexOf(child);
				if (eIdx >= 0) node.children.splice(eIdx, 1);
			}
			if (child.parentNode === node) child.parentNode = null;
			return child;
		},
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === node) return true;
				cur = cur.parentNode;
			}
			return false;
		},
		getBoundingClientRect() {
			return {
				x: 10,
				y: 20,
				width: 120,
				height: 80,
				top: 20,
				left: 10,
				right: 130,
				bottom: 100,
			};
		},
		addEventListener(type, fn) {
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(fn);
		},
		removeEventListener(type, fn) {
			node.removeListenerCount++;
			listeners.get(type)?.delete(fn);
		},
		dispatchEvent() {
			return true;
		},
		attachShadow() {
			const sr = createMockHostNode('#shadow-root', 11);
			sr.host = node;
			sr.adoptedStyleSheets = [];
			node.shadowRoot = sr;
			return sr;
		},
		querySelector() {
			return null;
		},
		querySelectorAll() {
			return [];
		},
	};
	return node;
}

function createHostEnv() {
	const hostEl = createMockHostNode('div');
	const shadowRoot = hostEl.attachShadow();
	const doc = {
		createElement(tag) {
			return createMockHostNode(tag);
		},
		createElementNS(_ns, tag) {
			return createMockHostNode(tag);
		},
		createTextNode(text) {
			const n = createMockHostNode('#text', 3);
			n.textContent = text;
			return n;
		},
		createDocumentFragment() {
			return createMockHostNode('#fragment', 11);
		},
		addEventListener() {},
		removeEventListener() {},
		defaultView: null,
	};
	hostEl.ownerDocument = doc;
	return { hostEl, shadowRoot, doc };
}

function installFakeMediaSource() {
	const createdUrls = [];
	const origMS = globalThis.MediaSource;
	const origCreateObj = URL.createObjectURL;
	const origRevokeObj = URL.revokeObjectURL;
	let seq = 0;

	class FakeMediaSource {
		constructor() {
			this.readyState = 'open';
			this._listeners = new Map();
		}
		addEventListener(type, fn) {
			let list = this._listeners.get(type);
			if (!list) {
				list = [];
				this._listeners.set(type, list);
			}
			list.push(fn);
		}
		removeEventListener(type, fn) {
			const list = this._listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		}
	}

	globalThis.MediaSource = FakeMediaSource;
	URL.createObjectURL = () => {
		const url = `blob:https://example.test/ms-${++seq}`;
		createdUrls.push(url);
		return url;
	};
	URL.revokeObjectURL = () => {};

	return {
		createdUrls,
		restore() {
			globalThis.MediaSource = origMS;
			URL.createObjectURL = origCreateObj;
			URL.revokeObjectURL = origRevokeObj;
		},
	};
}

describe('Wave 10: ViewportHost popup layout flush & detachedMediaNodes', () => {
	test('SET_STYLE flushes popup layout for display, visibility, hidden (case-insensitive) and ignores unrelated props', () => {
		const { hostEl, doc } = createHostEnv();
		let flushCalls = 0;
		const vh = new ViewportHost(hostEl, {
			instanceId: 'wave10-popup-style',
			hostDoc: doc,
			baseUrl: 'https://www.google.com/',
			onLayoutSync() {},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		const origFlushSubtree = vh.flushSubtreeLayout.bind(vh);
		vh.flushSubtreeLayout = (nodeId, node) => {
			flushCalls++;
			return origFlushSubtree(nodeId, node);
		};

		vh.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'role', value: 'menu' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		]);
		vh.flush();
		flushCalls = 0;

		// Unrelated property: must not trigger immediate popup flush.
		vh.applyCommand({
			op: MUTATION_OP.SET_STYLE,
			nodeId: 1,
			name: 'color',
			value: 'red',
		});
		assert.equal(flushCalls, 0);

		// display, visibility, hidden (including mixed case) must flush immediately.
		vh.applyCommand({
			op: MUTATION_OP.SET_STYLE,
			nodeId: 1,
			name: 'display',
			value: 'block',
		});
		assert.equal(flushCalls, 1);

		vh.applyCommand({
			op: MUTATION_OP.SET_STYLE,
			nodeId: 1,
			name: 'VISIBILITY',
			value: 'visible',
		});
		assert.equal(flushCalls, 2);

		vh.applyCommand({
			op: MUTATION_OP.SET_STYLE,
			nodeId: 1,
			name: 'hidden',
			value: '',
		});
		assert.equal(flushCalls, 3);

		vh.dispose();
	});

	test('APPEND into portal and SET_ATTR(style) / SET_STYLE in the same batch flush pendingAppends before layout sync', () => {
		const { hostEl, doc } = createHostEnv();
		let menuParentAtFlush = null;
		const vh = new ViewportHost(hostEl, {
			instanceId: 'wave10-popup-portal',
			hostDoc: doc,
			baseUrl: 'https://www.google.com/',
			onLayoutSync() {},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		const origSyncDirty = vh.syncDirtyLayouts.bind(vh);
		vh.syncDirtyLayouts = (force) => {
			const menu = vh.nodes.get(3);
			if (menuParentAtFlush === null && menu) {
				menuParentAtFlush = menu.parentNode;
			}
			return origSyncDirty(force);
		};

		// Batch 1: create portal container (2) and menu (3).
		vh.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 2,
				name: 'class',
				value: 'Qe0THe OLKT8d',
			},
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'role', value: 'menu' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 3 },
		]);
		vh.flush();

		const portal = vh.nodes.get(2);
		assert.ok(portal, 'portal node should exist');
		menuParentAtFlush = null;

		// Batch 2 (goes through applyBatchWithFragments): APPEND into portal + SET_ATTR('style').
		vh.enqueue([
			{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 3,
				name: 'style',
				value: 'top: 516px; display: block;',
			},
		]);
		vh.flush();

		assert.equal(
			menuParentAtFlush,
			portal,
			'menu must already be reparented inside portal before layout sync measures it',
		);

		vh.dispose();
	});

	test('cross-batch <video> reparent with active MediaSource parks and reuses host element without resetting src', () => {
		const fakeMs = installFakeMediaSource();
		try {
			const { hostEl, doc } = createHostEnv();
			const vh = new ViewportHost(hostEl, {
				instanceId: 'wave10-media-test',
				hostDoc: doc,
				baseUrl: 'https://www.youtube.com/',
				scheduleFrame: () => 1,
				cancelFrame: () => {},
			});

			// Batch 1: create video and attach MediaSource.
			vh.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'video' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
			]);
			vh.flush();

			const videoEl = vh.nodes.get(10);
			assert.ok(videoEl);
			vh.handleMediaCommand({ op: 'ms_create', msId: 1 });
			vh.handleMediaCommand({ op: 'media_attach_ms', nodeId: 10, msId: 1 });
			assert.equal(videoEl.srcSetCount, 1);
			const attachedUrl = videoEl.src;
			assert.ok(attachedUrl.startsWith('blob:'));

			// Batch 2: REMOVE the video (simulating cross-batch SPA reparent).
			vh.enqueue([{ op: MUTATION_OP.REMOVE, parentId: 0, childId: 10 }]);
			vh.flush();

			assert.equal(vh.nodes.has(10), false);
			assert.equal(vh.detachedMediaNodes.size, 1);
			assert.equal(vh.nodeAttachedMs.get(10), 1);

			// Batch 3: CREATE_EL + APPEND same nodeId + re-emit media_attach_ms.
			vh.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'video' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
			]);
			vh.flush();
			vh.handleMediaCommand({ op: 'media_attach_ms', nodeId: 10, msId: 1 });

			const reusedEl = vh.nodes.get(10);
			assert.equal(reusedEl, videoEl, 'must reuse parked host video element');
			assert.equal(
				reusedEl.srcSetCount,
				1,
				'must NOT reassign el.src / reset MediaSource on reparent',
			);
			assert.equal(reusedEl.src, attachedUrl);
			assert.equal(vh.detachedMediaNodes.size, 0);
			assert.equal(vh.nodeAttachedMs.get(10), 1);

			vh.dispose();
		} finally {
			fakeMs.restore();
		}
	});

	test('detachedMediaNodes caps at 16 entries (evicting oldest) and clears on clearDom/dispose', () => {
		const fakeMs = installFakeMediaSource();
		try {
			const { hostEl, doc } = createHostEnv();
			const vh = new ViewportHost(hostEl, {
				instanceId: 'wave10-media-test',
				hostDoc: doc,
				baseUrl: 'https://www.youtube.com/',
				scheduleFrame: () => 1,
				cancelFrame: () => {},
			});

			for (let i = 1; i <= 18; i++) {
				vh.enqueue([
					{ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'video' },
					{ op: MUTATION_OP.APPEND, parentId: 0, childId: i },
				]);
				vh.flush();
				vh.handleMediaCommand({ op: 'ms_create', msId: i });
				vh.handleMediaCommand({ op: 'media_attach_ms', nodeId: i, msId: i });
				vh.enqueue([{ op: MUTATION_OP.REMOVE, parentId: 0, childId: i }]);
				vh.flush();
			}

			assert.equal(vh.detachedMediaNodes.size, 16);
			assert.equal(vh.detachedMediaNodes.has(1), false);
			assert.equal(vh.detachedMediaNodes.has(2), false);
			assert.equal(vh.nodeAttachedMs.has(1), false);
			assert.equal(vh.nodeAttachedMs.has(2), false);
			assert.equal(vh.detachedMediaNodes.has(3), true);
			assert.equal(vh.detachedMediaNodes.has(18), true);

			vh.resetForNavigation();
			assert.equal(vh.detachedMediaNodes.size, 0);

			// Park one more and verify dispose() clears it too.
			vh.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 99, tagName: 'audio' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 99 },
			]);
			vh.flush();
			vh.handleMediaCommand({ op: 'ms_create', msId: 99 });
			vh.handleMediaCommand({ op: 'media_attach_ms', nodeId: 99, msId: 99 });
			vh.enqueue([{ op: MUTATION_OP.REMOVE, parentId: 0, childId: 99 }]);
			vh.flush();
			assert.equal(vh.detachedMediaNodes.size, 1);

			vh.dispose();
			assert.equal(vh.detachedMediaNodes.size, 0);
		} finally {
			fakeMs.restore();
		}
	});
});
