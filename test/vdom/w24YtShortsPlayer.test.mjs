import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w24-yt-shorts-player-bundle.mjs`;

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

const { ViewportHost } = await import(pathToFileURL(bundlePath).href);

function createMockHostNode(tagName, nodeType = 1) {
	const attrs = new Map();
	const listeners = new Map();
	const styleMap = new Map();
	const rect = { x: 0, y: 0, left: 0, top: 0, width: 341, height: 607 };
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
		__fireEvent(type, ev = {}) {
			const set = listeners.get(type);
			if (!set) return;
			for (const fn of set) fn({ type, target: node, ...ev });
		},
		getBoundingClientRect() {
			return { ...rect };
		},
	};
	return node;
}

function createViewportEnv() {
	const shadowRoot = createMockHostNode('#shadow-root', 11);
	const hostEl = createMockHostNode('div', 1);
	hostEl.attachShadow = () => shadowRoot;
	const hostDoc = createMockHostNode('#document', 9);
	hostDoc.body = createMockHostNode('body', 1);
	hostDoc.documentElement = createMockHostNode('html', 1);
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
	const mediaEvents = [];
	const vh = new ViewportHost(hostEl, {
		instanceId: 'w24-test',
		hostDocument: hostDoc,
		onMediaEvent: (ev) => mediaEvents.push(ev),
	});
	return { vh, shadowRoot, mediaEvents };
}

async function flushMicrotasks() {
	await new Promise((r) => setTimeout(r, 0));
	await new Promise((r) => setTimeout(r, 0));
}

describe('Wave 24 YouTube Shorts autoplay mute guard', () => {
	test('keeps autoplay-muted video muted when guest sends muted=false before user gesture, then unmutes on gesture', async () => {
		const { vh, shadowRoot, mediaEvents } = createViewportEnv();
		try {
			const videoEl = createMockHostNode('video', 1);
			let playCalls = 0;
			videoEl.play = () => {
				playCalls += 1;
				if (!videoEl.muted) {
					const err = new Error('play() failed because user did not interact');
					err.name = 'NotAllowedError';
					return Promise.reject(err);
				}
				videoEl.paused = false;
				return Promise.resolve();
			};
			vh.nodes.set(42, videoEl);
			shadowRoot.appendChild(videoEl);

			// Guest requests unmuted autoplay before any user interaction
			vh.handleMediaCommand({ type: 'media_play', nodeId: 42 });
			await flushMicrotasks();

			assert.equal(playCalls, 2);
			assert.equal(videoEl.muted, true);
			assert.equal(videoEl.paused, false);
			assert.equal(
				mediaEvents.some(
					(e) =>
						e.kind === 'media' &&
						e.nodeId === 42 &&
						e.type === 'volumechange' &&
						e.state?.muted === true,
				),
				true,
			);

			// Guest attempts to unmute before user gesture: must stay muted so Chrome does not pause
			mediaEvents.length = 0;
			vh.handleMediaCommand({
				type: 'media_set_prop',
				nodeId: 42,
				prop: 'muted',
				value: false,
			});
			assert.equal(videoEl.muted, true);
			assert.equal(videoEl.paused, false);
			assert.equal(
				mediaEvents.some(
					(e) =>
						e.kind === 'media' &&
						e.nodeId === 42 &&
						e.type === 'volumechange' &&
						e.state?.muted === true,
				),
				true,
			);

			// First user gesture applies the deferred unmute
			shadowRoot.__fireEvent('pointerdown');
			assert.equal(videoEl.muted, false);
		} finally {
			vh.dispose();
		}
	});

	test('explicit muted=true cancels deferred unmute so user gesture leaves video muted', async () => {
		const { vh, shadowRoot } = createViewportEnv();
		try {
			const videoEl = createMockHostNode('video', 1);
			videoEl.play = () => {
				if (!videoEl.muted) {
					const err = new Error('NotAllowedError');
					err.name = 'NotAllowedError';
					return Promise.reject(err);
				}
				videoEl.paused = false;
				return Promise.resolve();
			};
			vh.nodes.set(77, videoEl);
			shadowRoot.appendChild(videoEl);

			vh.handleMediaCommand({ type: 'media_play', nodeId: 77 });
			await flushMicrotasks();
			assert.equal(videoEl.muted, true);

			// Guest tries unmute (deferred), then explicitly mutes again
			vh.handleMediaCommand({
				type: 'media_set_prop',
				nodeId: 77,
				prop: 'muted',
				value: false,
			});
			vh.handleMediaCommand({
				type: 'media_set_prop',
				nodeId: 77,
				prop: 'muted',
				value: true,
			});

			shadowRoot.__fireEvent('click');
			assert.equal(videoEl.muted, true);
		} finally {
			vh.dispose();
		}
	});
});
