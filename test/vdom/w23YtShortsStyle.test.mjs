import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w23-yt-shorts-style-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { installWorkerGraphicsMediaApis, VirtualHTMLVideoElement } from './src/vdom/WorkerGraphicsMediaApis.ts';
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

const {
	ViewportHost,
	VirtualDocument,
	VirtualHTMLVideoElement,
	installWorkerDomGlobals,
	installWorkerGraphicsMediaApis,
} = await import(pathToFileURL(bundlePath).href);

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
		scrollLeft: 0,
		scrollTop: 0,
		offsetLeft: 0,
		offsetTop: 0,
		offsetParent: null,
		clientWidth: 0,
		clientHeight: 0,
		scrollWidth: 0,
		scrollHeight: 0,
		src: '',
		paused: true,
		ended: false,
		muted: false,
		volume: 1,
		readyState: 0,
		networkState: 0,
		videoWidth: 0,
		videoHeight: 0,
		currentTime: 0,
		duration: Number.NaN,
		playbackRate: 1,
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
		__fireEvent(type) {
			const set = listeners.get(type);
			if (!set) return;
			for (const fn of set) fn({ type });
		},
		getBoundingClientRect() {
			return { ...rect };
		},
		__setRect(next) {
			rect = {
				x: next.x ?? 0,
				y: next.y ?? 0,
				left: next.x ?? 0,
				top: next.y ?? 0,
				width: next.width ?? 0,
				height: next.height ?? 0,
			};
			node.clientWidth = rect.width;
			node.clientHeight = rect.height;
			node.scrollWidth = rect.width;
			node.scrollHeight = rect.height;
		},
	};
	return node;
}

function createMockViewportEnv(options = {}) {
	const shadowRoot = createMockHostNode('#shadow-root', 11);
	const hostEl = createMockHostNode('div', 1);
	hostEl.__setRect({ width: 1280, height: 720 });
	hostEl.attachShadow = () => shadowRoot;
	const hostDoc = createMockHostNode('#document', 9);
	hostDoc.body = createMockHostNode('body', 1);
	hostDoc.documentElement = createMockHostNode('html', 1);
	hostDoc.activeElement = null;
	hostDoc.pointerLockElement = null;
	hostDoc.fullscreenElement = null;
	hostDoc.createElement = (tag) => createMockHostNode(tag, 1);
	hostDoc.createElementNS = (_ns, tag) => createMockHostNode(tag, 1);
	hostDoc.createTextNode = (text) => ({
		...createMockHostNode('#text', 3),
		nodeValue: text,
		textContent: text,
	});
	hostDoc.createComment = (text) => ({
		...createMockHostNode('#comment', 8),
		nodeValue: text,
		textContent: text,
	});
	hostDoc.createDocumentFragment = () => createMockHostNode('#fragment', 11);
	hostDoc.appendChild(hostDoc.documentElement);
	hostDoc.documentElement.appendChild(hostDoc.body);
	hostDoc.body.appendChild(hostEl);
	hostEl.ownerDocument = hostDoc;
	const host = new ViewportHost(hostEl, {
		instanceId: 'test-w23-yt-shorts',
		shadowRoot,
		...options,
	});
	return { host, hostEl, shadowRoot, rootEl: host.rootEl };
}

describe('w23 YouTube Shorts video style and media sync fixes', () => {
	test('ViewportHost flushes LAYOUT_SYNC for #shorts-player and depth>=8 ancestors BEFORE emitting loadedmetadata/resize', () => {
		const order = [];
		const { host, rootEl } = createMockViewportEnv({
			onLayoutSync: (entries) => {
				order.push({
					kind: 'layout',
					ids: entries.map((e) => e.nodeId),
					sp: entries.find((e) => e.nodeId === 20) ?? null,
				});
			},
			onMediaEvent: (ev) => {
				order.push({
					kind: 'media',
					type: ev.type,
					vw: ev.state?.videoWidth,
					vh: ev.state?.videoHeight,
				});
			},
		});

		// Build realistic 10-level YouTube Shorts ancestor chain:
		// 10 (reel-video-in-sequence) -> 11 (reel-overlay) -> 12 (ytd-reel-video-renderer)
		// -> 13 (#short-video-container) -> 14 (.player-wrapper) -> 15 (#player-container)
		// -> 16 (ytd-player) -> 17 (#container) -> 20 (#shorts-player) -> 21 (.html5-video-container)
		// -> 22 (<video>)
		const tags = [
			[10, 'div'],
			[11, 'div'],
			[12, 'ytd-reel-video-renderer'],
			[13, 'div'],
			[14, 'div'],
			[15, 'div'],
			[16, 'ytd-player'],
			[17, 'div'],
			[20, 'div'],
			[21, 'div'],
			[22, 'video'],
		];
		let parent = rootEl;
		const byId = new Map();
		for (const [id, tag] of tags) {
			const el = createMockHostNode(tag);
			el.__setRect({
				width: id === 21 || id === 22 ? 341.44 : 341.44,
				height: id === 21 || id === 22 ? 0 : 607,
			});
			parent.appendChild(el);
			host.setNode(id, el, true);
			byId.set(id, el);
			parent = el;
		}
		const videoEl = byId.get(22);
		videoEl.videoWidth = 360;
		videoEl.videoHeight = 640;
		videoEl.readyState = 1;
		host.mediaNodeIds.add(22);
		host.bindMediaElementListeners(22, videoEl);

		videoEl.__fireEvent('loadedmetadata');

		assert.equal(
			order.length,
			2,
			'expected layout sync followed by media event',
		);
		assert.equal(order[0].kind, 'layout');
		assert.equal(order[1].kind, 'media');
		assert.equal(order[1].type, 'loadedmetadata');
		assert.equal(order[1].vw, 360);
		assert.equal(order[1].vh, 640);
		assert.ok(order[0].sp, 'expected #shorts-player (20) in layout sync');
		assert.equal(order[0].sp.width, 341.44);
		assert.equal(order[0].sp.height, 607);
		assert.ok(
			order[0].ids.includes(12),
			'expected ytd-reel-video-renderer (depth 8) in priority layout sync',
		);
		assert.ok(
			order[0].ids.includes(10),
			'expected reel-video-in-sequence (depth 10) in priority layout sync',
		);

		host.dispose();
	});

	test('onLayoutSyncThrottleFrame runs when only priorityLayoutNodeIds is non-empty', () => {
		const synced = [];
		const { host, rootEl } = createMockViewportEnv({
			onLayoutSync: (entries) => synced.push(...entries),
		});

		const shortsPlayer = createMockHostNode('div');
		shortsPlayer.__setRect({ width: 341.44, height: 607 });
		rootEl.appendChild(shortsPlayer);
		host.setNode(30, shortsPlayer, true);

		host.dirtyLayoutNodeIds.clear();
		host.observedLayoutNodeIds.clear();
		host.layoutSyncDeferred = false;
		host.layoutSyncRanThisFrame = true;
		host.priorityLayoutNodeIds.add(30);

		host.onLayoutSyncThrottleFrame();

		assert.ok(
			synced.some(
				(e) => e.nodeId === 30 && e.width === 341.44 && e.height === 607,
			),
			'expected throttle frame to measure queued priorityLayoutNodeIds',
		);

		host.dispose();
	});

	test('flush() with sheetsDirty=true still flushes queued priorityLayoutNodeIds', () => {
		const synced = [];
		const { host, rootEl } = createMockViewportEnv({
			onLayoutSync: (entries) => synced.push(...entries),
		});

		const shortsPlayer = createMockHostNode('div');
		shortsPlayer.__setRect({ width: 341.44, height: 607 });
		rootEl.appendChild(shortsPlayer);
		host.setNode(40, shortsPlayer, true);

		host.sheetsDirty = true;
		host.priorityLayoutNodeIds.add(40);
		host.flush();

		assert.ok(
			synced.some((e) => e.nodeId === 40 && e.height === 607),
			'expected sheetsDirty flush path to also flush priorityLayoutNodeIds',
		);

		host.dispose();
	});

	test('WorkerGraphicsMediaApis updates videoWidth/videoHeight and invokes onloadedmetadata/onresize once with event.target', () => {
		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/shorts/abc',
		});
		doc.parseHTML('<html><body></body></html>');
		const target = {};
		const domBridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/shorts/abc',
		});

		let mediaListener = null;
		const bridge = {
			sendMediaCommand() {},
			onMediaEvent(cb) {
				mediaListener = cb;
				return () => {
					mediaListener = null;
				};
			},
		};

		const handle = installWorkerGraphicsMediaApis(target, {
			url: 'https://www.youtube.com/shorts/abc',
			origin: 'https://www.youtube.com',
			mediaBridge: bridge,
		});

		try {
			const player = target.document.createElement('div');
			player.id = 'shorts-player';
			target.document.body.appendChild(player);
			const video = target.document.createElement('video');
			player.appendChild(video);
			assert.ok(video instanceof VirtualHTMLVideoElement);
			assert.equal(typeof mediaListener, 'function');
			const onMetaCalls = [];
			const addMetaCalls = [];
			video.onloadedmetadata = (ev) => {
				onMetaCalls.push({
					target: ev.target,
					currentTarget: ev.currentTarget,
					isTrusted: ev.isTrusted,
					vw: video.videoWidth,
					vh: video.videoHeight,
					rs: video.readyState,
				});
			};
			video.addEventListener('loadedmetadata', (ev) => {
				addMetaCalls.push({
					target: ev.target,
					isTrusted: ev.isTrusted,
					vw: video.videoWidth,
					vh: video.videoHeight,
				});
			});

			mediaListener({
				kind: 'media',
				nodeId: video.nodeId,
				type: 'loadedmetadata',
				state: {
					videoWidth: 360,
					videoHeight: 640,
					readyState: 1,
					networkState: 2,
					duration: 42.5,
				},
			});

			assert.equal(video.videoWidth, 360);
			assert.equal(video.videoHeight, 640);
			assert.equal(video.readyState, 1);
			assert.equal(
				onMetaCalls.length,
				1,
				'onloadedmetadata must be invoked exactly once (not pre-called outside dispatchEvent)',
			);
			assert.equal(onMetaCalls[0].target, video);
			assert.equal(onMetaCalls[0].currentTarget, video);
			assert.equal(onMetaCalls[0].isTrusted, true);
			assert.equal(onMetaCalls[0].vw, 360);
			assert.equal(onMetaCalls[0].vh, 640);
			assert.equal(addMetaCalls.length, 1);
			assert.equal(addMetaCalls[0].target, video);
			assert.equal(addMetaCalls[0].isTrusted, true);
		} finally {
			handle.dispose();
			domBridge.dispose();
		}
	});
});
