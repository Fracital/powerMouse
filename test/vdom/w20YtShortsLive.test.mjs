import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w20-yt-shorts-live-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { ViewportHost } from './src/vdom/ViewportHost.ts';
			export { VdomWorkerRuntime } from './src/vdom/vdomWorker.ts';
			export { MUTATION_OP, MutationRing, decodeMutationBatch } from './src/vdom/MutationRing.ts';
			export { WIRE_OP, decodeWireFrame, isWireFrame } from './src/vdom/WireProtocol.ts';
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
	VdomWorkerRuntime,
	MUTATION_OP,
	MutationRing,
	decodeMutationBatch,
	WIRE_OP,
	decodeWireFrame,
	isWireFrame,
} = await import(pathToFileURL(bundlePath).href);

function createMockHostNode(tagName, nodeType = 1) {
	const attrs = new Map();
	const listeners = new Map();
	const styleMap = new Map();
	let rect = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
	const node = {
		nodeType,
		tagName: nodeType === 1 ? tagName.toUpperCase() : '',
		localName: nodeType === 1 ? tagName.toLowerCase() : '',
		nodeName: nodeType === 1 ? tagName.toUpperCase() : '#fragment',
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
			if (child.nodeType === 11) {
				const moved = [...child.childNodes];
				child.childNodes.length = 0;
				child.children.length = 0;
				for (const item of moved) {
					node.appendChild(item);
				}
				return child;
			}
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
			let list = listeners.get(type);
			if (!list) {
				list = [];
				listeners.set(type, list);
			}
			list.push(fn);
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		},
		dispatchEvent(ev) {
			const list = listeners.get(ev.type) ?? [];
			for (const fn of [...list]) fn(ev);
			return true;
		},
		getBoundingClientRect() {
			return { ...rect };
		},
		__setRect(next) {
			rect = {
				x: next.x ?? next.left ?? 0,
				y: next.y ?? next.top ?? 0,
				left: next.left ?? next.x ?? 0,
				top: next.top ?? next.y ?? 0,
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

function createMockViewportEnv(extraOptions = {}) {
	const rootEl = createMockHostNode('div');
	rootEl.__setRect({ x: 0, y: 0, width: 1280, height: 720 });
	const hostDoc = {
		createElement: (tag) => createMockHostNode(tag, 1),
		createElementNS: (_ns, tag) => createMockHostNode(tag, 1),
		createTextNode: (data) => ({
			nodeType: 3,
			textContent: data,
			parentNode: null,
			appendChild(c) {
				return c;
			},
			insertBefore(c) {
				return c;
			},
			removeChild(c) {
				return c;
			},
		}),
		createDocumentFragment: () => createMockHostNode('#fragment', 11),
		addEventListener() {},
		removeEventListener() {},
	};
	const shadowRoot = {
		mode: 'closed',
		adoptedStyleSheets: [],
		firstChild: null,
		childNodes: [],
		appendChild(child) {
			shadowRoot.childNodes.push(child);
			shadowRoot.firstChild = shadowRoot.childNodes[0] ?? null;
			return child;
		},
		removeChild(child) {
			const idx = shadowRoot.childNodes.indexOf(child);
			if (idx >= 0) shadowRoot.childNodes.splice(idx, 1);
			shadowRoot.firstChild = shadowRoot.childNodes[0] ?? null;
			return child;
		},
		addEventListener() {},
		removeEventListener() {},
	};
	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};
	const host = new ViewportHost(hostEl, {
		instanceId: 'w20-yt-shorts',
		rootElement: rootEl,
		...extraOptions,
	});
	return { host, rootEl };
}

describe('w20 YouTube Shorts SPA live diagnosis & fixes', () => {
	test('VdomWorkerRuntime.flushMutationsOrSheets flushes deferredMutationCmd when pendingMutationCount is 0', () => {
		const posted = [];
		const ring = new MutationRing({
			mode: 'transfer',
			capacityBytes: 64 * 1024,
		});
		const runtime = new VdomWorkerRuntime(
			{ postMessage: (msg) => posted.push(msg) },
			{ useWireProtocol: true },
		);
		runtime.tabId = 'w20-tab-1';
		runtime.mutationRing = ring;

		runtime.pushMutation({
			op: MUTATION_OP.SET_ATTR,
			nodeId: 12,
			name: 'style',
			value: 'width: 341px; height: 607px;',
		});
		assert.equal(runtime.pendingMutationCount, 0);
		assert.ok(runtime.deferredMutationCmd !== null);

		runtime.flushMutationsOrSheets();

		assert.equal(runtime.pendingMutationCount, 0);
		assert.equal(runtime.deferredMutationCmd, null);

		const frames = posted
			.filter((m) => isWireFrame(m))
			.map((m) => decodeWireFrame(m));
		const mutFrame = frames.find((f) => f.opcode === WIRE_OP.MUTATIONS);
		assert.ok(mutFrame, 'expected deferred SET_ATTR to be flushed');
		const rawBytes = mutFrame.payload;
		const buf = rawBytes.buffer.slice(
			rawBytes.byteOffset,
			rawBytes.byteOffset + rawBytes.byteLength,
		);
		const batch = decodeMutationBatch(buf);
		assert.equal(batch.length, 1);
		assert.equal(batch[0].op, MUTATION_OP.SET_ATTR);
		assert.equal(batch[0].nodeId, 12);
		assert.equal(batch[0].name, 'style');
		assert.equal(batch[0].value, 'width: 341px; height: 607px;');

		runtime.dispose();
	});

	test('VdomWorkerRuntime emits WIRE_OP.CUSTOM URL_CHANGE when history.pushState / replaceState runs', async () => {
		const posted = [];
		const runtime = new VdomWorkerRuntime(
			{ postMessage: (msg) => posted.push(msg) },
			{ useWireProtocol: true },
		);

		runtime.handleInit({
			type: 'INIT',
			tabId: 'w20-tab-url',
			url: 'https://www.youtube.com/',
			origin: 'https://www.youtube.com',
			isolation: 'vm',
		});

		await runtime.handleLoadHtml({
			type: 'LOAD_HTML',
			url: 'https://www.youtube.com/',
			html: '<!doctype html><html><head><title>YouTube</title></head><body><a href="/shorts/">Shorts</a></body></html>',
		});

		const win = runtime.windowObject;
		assert.ok(win && win.history);
		win.history.pushState({ page: 'shorts' }, '', '/shorts/abc123');
		win.history.replaceState({ page: 'shorts' }, '', '/shorts/def456');

		const urlFrames = posted
			.filter((m) => isWireFrame(m))
			.map((m) => decodeWireFrame(m))
			.filter(
				(f) => f.opcode === WIRE_OP.CUSTOM && f.payload?.kind === 'URL_CHANGE',
			);

		assert.equal(urlFrames.length, 2);
		assert.equal(urlFrames[0].payload.type, 'URL_CHANGE');
		assert.equal(
			urlFrames[0].payload.url,
			'https://www.youtube.com/shorts/abc123',
		);
		assert.equal(urlFrames[0].payload.replace, undefined);
		assert.equal(
			urlFrames[1].payload.url,
			'https://www.youtube.com/shorts/def456',
		);
		assert.equal(urlFrames[1].payload.replace, true);

		runtime.dispose();
	});

	test('ViewportHost.flushPendingParent resumes playing media and queues priorityLayoutNodeIds for moved containers', () => {
		const synced = [];
		const { host, rootEl } = createMockViewportEnv({
			onLayoutSync: (entries) => synced.push(...entries),
		});

		const renderer = createMockHostNode('ytd-reel-video-renderer');
		renderer.__setRect({ x: 0, y: 0, width: 341.44, height: 607 });
		const player = createMockHostNode('div');
		player.setAttribute('id', 'shorts-player');
		player.__setRect({ x: 0, y: 0, width: 341.44, height: 607 });
		const videoContainer = createMockHostNode('div');
		videoContainer.setAttribute('class', 'html5-video-container');
		videoContainer.__setRect({ x: 0, y: 0, width: 341.44, height: 0 });
		const video = createMockHostNode('video');
		video.__setRect({ x: 0, y: 0, width: 341.44, height: 607 });
		video.paused = false;
		let resumeCalls = 0;
		video.play = () => {
			resumeCalls += 1;
			return Promise.resolve();
		};
		const sibling = createMockHostNode('div');

		// Old parent holds player subtree while it is playing.
		const oldParent = createMockHostNode('div');
		videoContainer.appendChild(video);
		player.appendChild(videoContainer);
		oldParent.appendChild(player);

		rootEl.appendChild(oldParent);
		rootEl.appendChild(renderer);

		host.setNode(1, renderer, true);
		host.setNode(2, player, true);
		host.setNode(3, videoContainer, true);
		host.setNode(4, video, true);
		host.setNode(5, sibling, true);
		host.mediaNodeIds.add(4);

		// Batch both player (containing <video>) and sibling via DocumentFragment path.
		host.applyBatchWithFragments([
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 5 },
		]);
		host.flushAllPendingAppends();

		assert.equal(
			resumeCalls,
			1,
			'expected playing <video> to resume after fragment reparent',
		);
		assert.ok(
			host.priorityLayoutNodeIds.has(4),
			'expected video in priorityLayoutNodeIds',
		);
		assert.ok(
			host.priorityLayoutNodeIds.has(3),
			'expected .html5-video-container in priorityLayoutNodeIds',
		);
		assert.ok(
			host.priorityLayoutNodeIds.has(2),
			'expected #shorts-player in priorityLayoutNodeIds',
		);
		assert.ok(
			host.priorityLayoutNodeIds.has(1),
			'expected renderer in priorityLayoutNodeIds',
		);

		host.syncDirtyLayouts(true);
		const playerEntry = synced.find((e) => e.nodeId === 2);
		assert.ok(playerEntry);
		assert.equal(playerEntry.width, 341.44);
		assert.equal(playerEntry.height, 607);

		host.dispose();
	});

	test('ViewportHost queues priorityLayoutNodeIds on video loadedmetadata and resize events', () => {
		const mediaEvents = [];
		const { host, rootEl } = createMockViewportEnv({
			onMediaEvent: (ev) => mediaEvents.push(ev),
		});

		const player = createMockHostNode('div');
		player.__setRect({ x: 0, y: 0, width: 341.44, height: 607 });
		const container = createMockHostNode('div');
		container.__setRect({ x: 0, y: 0, width: 341.44, height: 0 });
		const video = createMockHostNode('video');
		video.__setRect({ x: 0, y: 0, width: 341.44, height: 0 });
		video.videoWidth = 360;
		video.videoHeight = 640;
		video.readyState = 4;

		container.appendChild(video);
		player.appendChild(container);
		rootEl.appendChild(player);

		host.setNode(10, player, true);
		host.setNode(11, container, true);
		host.setNode(12, video, true);
		host.mediaNodeIds.add(12);
		host.bindMediaElementListeners(12, video);

		video.dispatchEvent({ type: 'loadedmetadata' });

		assert.equal(mediaEvents.length, 1);
		assert.equal(mediaEvents[0].type, 'loadedmetadata');
		assert.ok(host.priorityLayoutNodeIds.has(12));
		assert.ok(host.priorityLayoutNodeIds.has(11));
		assert.ok(host.priorityLayoutNodeIds.has(10));

		host.priorityLayoutNodeIds.clear();
		video.dispatchEvent({ type: 'resize' });
		assert.equal(mediaEvents.length, 2);
		assert.equal(mediaEvents[1].type, 'resize');
		assert.ok(host.priorityLayoutNodeIds.has(12));
		assert.ok(host.priorityLayoutNodeIds.has(10));

		host.dispose();
	});
});
