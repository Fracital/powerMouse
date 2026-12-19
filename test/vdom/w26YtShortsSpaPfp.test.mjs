import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w26-yt-shorts-spa-pfp-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
			export { ViewportHost } from './src/vdom/ViewportHost.ts';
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

const { VirtualDocument, installWorkerDomGlobals, ViewportHost } = await import(
	pathToFileURL(bundlePath).href
);

function makeDoc() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return doc;
}

function createMockHostNode(tagName, nodeType = 1) {
	const attrs = new Map();
	const listeners = new Map();
	const styleMap = new Map();
	let rect = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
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
		paused: true,
		ended: false,
		muted: false,
		volume: 1,
		readyState: 4,
		networkState: 2,
		videoWidth: 360,
		videoHeight: 640,
		currentTime: 0,
		duration: 30,
		playbackRate: 1,
		_setRect(next) {
			rect = {
				x: next.x ?? next.left ?? 0,
				y: next.y ?? next.top ?? 0,
				left: next.left ?? next.x ?? 0,
				top: next.top ?? next.y ?? 0,
				width: next.width ?? 0,
				height: next.height ?? 0,
			};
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
			if (child.parentNode && child.parentNode !== node) {
				const idx = child.parentNode.childNodes.indexOf(child);
				if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
				const cidx = child.parentNode.children.indexOf(child);
				if (cidx >= 0) child.parentNode.children.splice(cidx, 1);
			}
			child.parentNode = node;
			node.childNodes.push(child);
			if (child.nodeType === 1) node.children.push(child);
			return child;
		},
		insertBefore(child, ref) {
			if (!ref) return node.appendChild(child);
			child.parentNode = node;
			const idx = node.childNodes.indexOf(ref);
			if (idx >= 0) node.childNodes.splice(idx, 0, child);
			else node.childNodes.push(child);
			if (child.nodeType === 1) {
				const cidx = node.children.indexOf(ref);
				if (cidx >= 0) node.children.splice(cidx, 0, child);
				else node.children.push(child);
			}
			return child;
		},
		removeChild(child) {
			const idx = node.childNodes.indexOf(child);
			if (idx >= 0) node.childNodes.splice(idx, 1);
			const cidx = node.children.indexOf(child);
			if (cidx >= 0) node.children.splice(cidx, 1);
			child.parentNode = null;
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
		addEventListener(type, fn) {
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		_dispatch(type) {
			const set = listeners.get(type);
			if (!set) return;
			for (const fn of set) fn({ type, target: node });
		},
		getBoundingClientRect() {
			return { ...rect };
		},
		attachShadow() {
			return createMockHostNode('#shadow-root', 11);
		},
		play() {
			node.paused = false;
			return Promise.resolve();
		},
		pause() {
			node.paused = true;
		},
	};
	return node;
}

describe('Wave 26 YouTube Shorts PFP IntersectionObserver timing', () => {
	test('waits past 120ms for LAYOUT_SYNC before delivering initial entry for unmeasured PFP img', async () => {
		const doc = makeDoc();
		const geomMap = new Map();
		doc._readGeometry = (id) => geomMap.get(id) ?? null;

		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/shorts/bYFgZtlK3DY',
			origin: 'https://www.youtube.com',
			onObserveLayout: () => {},
		});

		try {
			const img = doc.createElement('img');
			img.className = 'ytCoreImageHost ytSpecAvatarShapeImage';
			doc.body.appendChild(img);

			const calls = [];
			const io = new target.IntersectionObserver((entries) => {
				for (const e of entries) {
					calls.push({
						w: e.boundingClientRect.width,
						h: e.boundingClientRect.height,
						isIntersecting: e.isIntersecting,
					});
				}
			});
			io.observe(img);

			// Past the old 120ms fallback, still waiting for real LAYOUT_SYNC.
			await new Promise((r) => setTimeout(r, 180));
			assert.equal(calls.length, 0);

			geomMap.set(img.nodeId, {
				x: 446,
				y: 680,
				left: 446,
				top: 680,
				right: 478,
				bottom: 712,
				width: 32,
				height: 32,
			});
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(calls.length, 1);
			assert.equal(calls[0].w, 32);
			assert.equal(calls[0].h, 32);
			assert.equal(calls[0].isIntersecting, true);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('waits for element root geometry before delivering initial entry when target is already measured', async () => {
		const doc = makeDoc();
		const geomMap = new Map();
		doc._readGeometry = (id) => geomMap.get(id) ?? null;

		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/shorts/bYFgZtlK3DY',
			origin: 'https://www.youtube.com',
			onObserveLayout: () => {},
		});

		try {
			const rootEl = doc.createElement('div');
			const img = doc.createElement('img');
			img.className = 'ytCoreImageHost ytwPivotButtonViewModelHostImage';
			rootEl.appendChild(img);
			doc.body.appendChild(rootEl);

			// Target measured first, element root still unmeasured.
			geomMap.set(img.nodeId, {
				x: 842,
				y: 712,
				left: 842,
				top: 712,
				right: 882,
				bottom: 752,
				width: 40,
				height: 40,
			});

			const calls = [];
			const io = new target.IntersectionObserver(
				(entries) => {
					for (const e of entries) {
						calls.push({
							w: e.boundingClientRect.width,
							h: e.boundingClientRect.height,
							rw: e.rootBounds.width,
							rh: e.rootBounds.height,
							isIntersecting: e.isIntersecting,
						});
					}
				},
				{ root: rootEl },
			);
			io.observe(img);

			// Unrelated layout sync while root is still unmeasured must NOT emit false entry.
			await new Promise((r) => setTimeout(r, 20));
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(calls.length, 0);

			// Now root geometry arrives.
			geomMap.set(rootEl.nodeId, {
				x: 0,
				y: 0,
				left: 0,
				top: 0,
				right: 1280,
				bottom: 800,
				width: 1280,
				height: 800,
			});
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(calls.length, 1);
			assert.equal(calls[0].w, 40);
			assert.equal(calls[0].h, 40);
			assert.equal(calls[0].rw, 1280);
			assert.equal(calls[0].rh, 800);
			assert.equal(calls[0].isIntersecting, true);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});
});

describe('Wave 26 YouTube Shorts SPA video layout sync', () => {
	test('syncs #shorts-player ancestor geometry on canplay and media_play for SPA-reused video', async () => {
		const hostRoot = createMockHostNode('div');
		hostRoot._setRect({ x: 0, y: 0, width: 1280, height: 800 });

		const created = new Map();
		const hostDoc = {
			createElement(tag) {
				const el = createMockHostNode(tag);
				created.set(tag + ':' + created.size, el);
				return el;
			},
			createTextNode(text) {
				return { nodeType: 3, textContent: text, parentNode: null };
			},
			createDocumentFragment() {
				return createMockHostNode('#fragment', 11);
			},
		};

		const synced = [];
		const vp = new ViewportHost(hostRoot, {
			hostDocument: hostDoc,
			instanceId: 'w26-spa-video',
			baseUrl: 'https://www.youtube.com/shorts/bYFgZtlK3DY',
			onLayoutSync(entries) {
				for (const entry of entries) synced.push(entry);
			},
		});

		try {
			const playerHost = createMockHostNode('div');
			playerHost.setAttribute('id', 'shorts-player');
			const videoHost = createMockHostNode('video');
			playerHost.appendChild(videoHost);
			vp.rootEl.appendChild(playerHost);
			vp.nodes.set(10, playerHost);
			vp.nodes.set(11, videoHost);
			vp.nodeIds.set(playerHost, 10);
			vp.nodeIds.set(videoHost, 11);

			// Initial media_play binds listeners and registers mediaNodeIds.
			vp.handleMediaCommand({ type: 'media_play', nodeId: 11 });

			// Simulate SPA transition sizing #shorts-player after initial attach.
			synced.length = 0;
			playerHost._setRect({ x: 469, y: 56, width: 341, height: 606 });
			videoHost._setRect({ x: 469, y: 56, width: 341, height: 606 });

			// canplay on readyState 4 SPA-reused video must sync ancestor layout immediately.
			videoHost._dispatch('canplay');
			const playerEntry = synced.find((e) => e.nodeId === 10);
			assert.ok(playerEntry);
			assert.equal(playerEntry.width, 341);
			assert.equal(playerEntry.height, 606);

			// media_play after another resize must also sync ancestor layout immediately.
			synced.length = 0;
			playerHost._setRect({ x: 460, y: 56, width: 360, height: 640 });
			videoHost._setRect({ x: 460, y: 56, width: 360, height: 640 });
			vp.handleMediaCommand({ type: 'media_play', nodeId: 11 });

			const playerEntry2 = synced.find((e) => e.nodeId === 10);
			assert.ok(playerEntry2);
			assert.equal(playerEntry2.width, 360);
			assert.equal(playerEntry2.height, 640);
		} finally {
			vp.dispose();
		}
	});
});
