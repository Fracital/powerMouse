import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w16-yt-shorts-spa-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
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

const { ViewportHost, VirtualDocument, installWorkerDomGlobals } = await import(
	pathToFileURL(bundlePath).href
);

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
		instanceId: 'test-w16-yt-shorts',
		shadowRoot,
		...options,
	});
	return { host, hostEl, shadowRoot, rootEl: host.rootEl };
}

describe('w16 YouTube Shorts SPA fixes', () => {
	test('syncDirtyLayouts measures media and ancestor when only priorityLayoutNodeIds contains an ancestor', () => {
		const synced = [];
		const { host, rootEl } = createMockViewportEnv({
			onLayoutSync: (entries) => synced.push(...entries),
		});

		const shortsPlayer = createMockHostNode('div');
		shortsPlayer.setAttribute('id', 'shorts-player');
		shortsPlayer.__setRect({ width: 341.44, height: 607 });
		const videoContainer = createMockHostNode('div');
		videoContainer.setAttribute('class', 'html5-video-container');
		videoContainer.__setRect({ width: 341.44, height: 0 });
		const videoEl = createMockHostNode('video');
		videoEl.__setRect({ width: 341.44, height: 0 });

		rootEl.appendChild(shortsPlayer);
		shortsPlayer.appendChild(videoContainer);
		videoContainer.appendChild(videoEl);

		host.setNode(10, shortsPlayer, true);
		host.setNode(11, videoContainer, true);
		host.setNode(12, videoEl, true);
		host.mediaNodeIds.add(12);

		// Simulate only priorityLayoutNodeIds holding ancestor #shorts-player.
		host.dirtyLayoutNodeIds.clear();
		host.observedLayoutNodeIds.clear();
		host.priorityLayoutNodeIds.clear();
		host.priorityLayoutNodeIds.add(10);

		host.syncDirtyLayouts(true);

		const ids = new Set(synced.map((e) => e.nodeId));
		assert.ok(ids.has(10), 'expected #shorts-player (10) to be measured');
		assert.ok(
			ids.has(11),
			'expected .html5-video-container (11) to be measured',
		);
		assert.ok(ids.has(12), 'expected <video> (12) to be measured');

		const playerEntry = synced.find((e) => e.nodeId === 10);
		assert.equal(playerEntry.width, 341.44);
		assert.equal(playerEntry.height, 607);

		host.dispose();
	});

	test('media_play emits canonical volumechange and retries muted on NotAllowedError', async () => {
		const mediaEvents = [];
		const { host, rootEl } = createMockViewportEnv({
			onMediaEvent: (ev) => mediaEvents.push(ev),
		});

		const videoEl = createMockHostNode('video');
		let rejectFirstPlay;
		let playCalls = 0;
		videoEl.play = () => {
			playCalls += 1;
			if (playCalls === 1) {
				return new Promise((_resolve, reject) => {
					rejectFirstPlay = reject;
				});
			}
			videoEl.paused = false;
			return Promise.resolve();
		};
		rootEl.appendChild(videoEl);
		host.setNode(42, videoEl, true);

		host.handleMediaCommand({ type: 'media_play', nodeId: 42 });

		const notAllowed = new Error('play() blocked');
		notAllowed.name = 'NotAllowedError';
		rejectFirstPlay(notAllowed);
		await new Promise((r) => setTimeout(r, 10));

		assert.equal(videoEl.muted, true);
		assert.equal(playCalls, 2);
		const volEv = mediaEvents.find((ev) => ev.type === 'volumechange');
		assert.ok(volEv, 'expected canonical volumechange event');
		assert.equal(volEv.kind, 'media');
		assert.equal(volEv.nodeId, 42);
		assert.equal(volEv.state?.muted, true);
		assert.equal(volEv.state?.volume, 1);

		host.dispose();
	});

	test('WorkerDomBridge history.pushState, replaceState, and navigation.navigate propagate URL changes', () => {
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		const target = {
			document: doc,
			console,
			URL,
			URLSearchParams,
		};
		const changes = [];
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/',
			onUrlChange: (url, meta) => changes.push({ url, meta }),
		});

		target.history.pushState({ page: 'shorts' }, '', '/shorts/');
		assert.equal(target.location.href, 'https://www.youtube.com/shorts/');
		assert.deepEqual(changes[0], {
			url: 'https://www.youtube.com/shorts/',
			meta: undefined,
		});

		target.history.replaceState({ page: 'short-1' }, '', '/shorts/abc123');
		assert.equal(target.location.href, 'https://www.youtube.com/shorts/abc123');
		assert.deepEqual(changes[1], {
			url: 'https://www.youtube.com/shorts/abc123',
			meta: { replace: true },
		});

		target.navigation.navigate('/shorts/def456');
		assert.equal(target.location.href, 'https://www.youtube.com/shorts/def456');
		assert.equal(changes[2]?.url, 'https://www.youtube.com/shorts/def456');

		bridge.dispose();
	});
});
