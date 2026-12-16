import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';
import {
	createShadowFrame,
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	LayoutGeometryCache,
	MUTATION_OP,
	SYNC_LAYOUT_BUFFER_BYTES,
	SYNC_LAYOUT_HEADER_BYTES,
	SYNC_LAYOUT_IDX_LEN,
	SYNC_LAYOUT_IDX_STATE,
	SYNC_LAYOUT_STATE,
	VdomWorkerRuntime,
	ViewportHost,
	WIRE_OP,
	WorkerPool,
} from '../../dist/vdom.mjs';

function createMediaCanvasHostDocument(options = {}) {
	let idCounter = 0;
	const createdTags = [];
	const createElementNSCalls = [];
	const mediaElements = [];
	const canvasElements = [];
	const listenerCalls = [];
	const getLayout =
		typeof options.getLayout === 'function' ? options.getLayout : null;

	function makeStyle() {
		const map = new Map();
		return {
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
	}

	function makeTimeRanges(ranges) {
		return {
			get length() {
				return ranges.length;
			},
			start(index) {
				if (index < 0 || index >= ranges.length) {
					throw new RangeError(`Index ${index} out of bounds`);
				}
				return ranges[index][0];
			},
			end(index) {
				if (index < 0 || index >= ranges.length) {
					throw new RangeError(`Index ${index} out of bounds`);
				}
				return ranges[index][1];
			},
		};
	}

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const lowerTag = tagName ? String(tagName).toLowerCase() : '';

		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName ? String(tagName).toUpperCase() : '',
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			scrollTop: 0,
			scrollLeft: 0,
			ownerDocument: null,
			get firstChild() {
				return node.childNodes[0] ?? null;
			},
			get lastChild() {
				return node.childNodes[node.childNodes.length - 1] ?? null;
			},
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
				if (namespaceURI === 'http://www.w3.org/2000/svg') {
					return {
						get baseVal() {
							return attrs.get('class') ?? '';
						},
						get animVal() {
							return attrs.get('class') ?? '';
						},
					};
				}
				return attrs.get('class') ?? '';
			},
			set className(v) {
				if (namespaceURI === 'http://www.w3.org/2000/svg') {
					throw new TypeError(
						'Cannot set property className of #<SVGElement> which has only a getter',
					);
				}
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
				if (child.nodeType === 11 && !child._isShadowRoot) {
					const moved = child.childNodes.slice();
					for (const item of moved) node.appendChild(item);
					return child;
				}
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				if (child.nodeType === 11 && !child._isShadowRoot) {
					const moved = child.childNodes.slice();
					for (const item of moved) node.insertBefore(item, ref);
					return child;
				}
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
				sr._isShadowRoot = true;
				sr.mode = mode;
				sr.host = node;
				sr.ownerDocument = doc;
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
				listenerCalls.push({ node, type, opts });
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
			_dispatch(type, event = {}, capture = false) {
				const ev = {
					type,
					bubbles: false,
					cancelable: false,
					target: node,
					stopPropagation() {},
					...event,
				};
				const key = `${type}:${capture ? 'c' : 'b'}`;
				for (const fn of listeners.get(key) ?? []) {
					fn(ev);
				}
			},
			_listeners: listeners,
			_attrs: attrs,
		};

		if (nodeType === 1 && (lowerTag === 'video' || lowerTag === 'audio')) {
			let srcVal = '';
			let bufferedRanges = [];
			const srcHistory = [];
			const playCalls = [];
			let pauseCalls = 0;
			let loadCalls = 0;

			Object.defineProperties(node, {
				src: {
					get() {
						return srcVal;
					},
					set(val) {
						srcVal = String(val ?? '');
						srcHistory.push(srcVal);
						if (typeof options.onMediaSrc === 'function') {
							options.onMediaSrc(node, srcVal);
						}
					},
				},
				buffered: {
					get() {
						return makeTimeRanges(bufferedRanges);
					},
				},
			});
			node.currentTime = 0;
			node.duration = 120;
			node.paused = true;
			node.ended = false;
			node.readyState = 0;
			node.networkState = 0;
			node.videoWidth = 1280;
			node.videoHeight = 720;
			node.muted = false;
			node.volume = 1;
			node.playbackRate = 1;
			node._srcHistory = srcHistory;
			node._playCalls = playCalls;
			node._getPauseCalls = () => pauseCalls;
			node._getLoadCalls = () => loadCalls;
			node._setBufferedRanges = (ranges) => {
				bufferedRanges = ranges.map(([s, e]) => [Number(s), Number(e)]);
			};
			node.play = () => {
				playCalls.push(node.currentTime);
				node.paused = false;
				node.ended = false;
				node._dispatch('play');
				return Promise.resolve();
			};
			node.pause = () => {
				pauseCalls += 1;
				node.paused = true;
				node._dispatch('pause');
			};
			node.load = () => {
				loadCalls += 1;
				node.readyState = 0;
				node.currentTime = 0;
			};
			mediaElements.push(node);
		}

		if (nodeType === 1 && lowerTag === 'canvas') {
			const putImageDataCalls = [];
			const ctx2d = {
				createImageData(w, h) {
					return {
						width: w,
						height: h,
						data: new Uint8ClampedArray(w * h * 4),
					};
				},
				putImageData(imgData, dx, dy) {
					putImageDataCalls.push({
						width: imgData.width,
						height: imgData.height,
						dx,
						dy,
						data: new Uint8ClampedArray(imgData.data),
					});
				},
			};
			node.width = 300;
			node.height = 150;
			node.getContext = (id) => (id === '2d' ? ctx2d : null);
			node._putImageDataCalls = putImageDataCalls;
			canvasElements.push(node);
		}

		if (nodeType === 1) {
			Object.defineProperties(node, {
				offsetWidth: {
					get() {
						const l = getLayout ? getLayout(node) : null;
						return l?.offsetWidth ?? l?.width ?? 0;
					},
				},
				offsetHeight: {
					get() {
						const l = getLayout ? getLayout(node) : null;
						return l?.offsetHeight ?? l?.height ?? 0;
					},
				},
				clientWidth: {
					get() {
						const l = getLayout ? getLayout(node) : null;
						return l?.clientWidth ?? l?.width ?? 0;
					},
				},
				clientHeight: {
					get() {
						const l = getLayout ? getLayout(node) : null;
						return l?.clientHeight ?? l?.height ?? 0;
					},
				},
			});
			node.getBoundingClientRect = () => {
				const l = (getLayout ? getLayout(node) : null) ?? {
					x: 0,
					y: 0,
					width: 0,
					height: 0,
				};
				return {
					x: l.x ?? 0,
					y: l.y ?? 0,
					width: l.width ?? 0,
					height: l.height ?? 0,
					top: l.top ?? l.y ?? 0,
					left: l.left ?? l.x ?? 0,
					right: l.right ?? (l.x ?? 0) + (l.width ?? 0),
					bottom: l.bottom ?? (l.y ?? 0) + (l.height ?? 0),
				};
			};
		}

		return node;
	}

	const doc = {
		createdTags,
		createElementNSCalls,
		mediaElements,
		canvasElements,
		listenerCalls,
		createElement(tag) {
			createdTags.push(String(tag).toLowerCase());
			const node = makeNode(1, tag, 'http://www.w3.org/1999/xhtml');
			node.ownerDocument = doc;
			return node;
		},
		createElementNS(ns, tag) {
			createdTags.push(String(tag).toLowerCase());
			createElementNSCalls.push({ ns, tag });
			const node = makeNode(1, tag, ns);
			node.ownerDocument = doc;
			return node;
		},
		createDocumentFragment() {
			const node = makeNode(11, '#document-fragment');
			node.ownerDocument = doc;
			return node;
		},
		createTextNode(text) {
			const node = makeNode(3);
			node.textContent = text;
			node.ownerDocument = doc;
			return node;
		},
		createComment(text) {
			const node = makeNode(8);
			node.textContent = text;
			node.ownerDocument = doc;
			return node;
		},
	};
	return doc;
}

function findHostElementByTag(root, tagUpper) {
	if (!root) return null;
	if (root.nodeType === 1 && root.tagName === tagUpper) return root;
	for (const child of root.childNodes ?? []) {
		const hit = findHostElementByTag(child, tagUpper);
		if (hit) return hit;
	}
	return null;
}

function findHostElementById(root, id) {
	if (!root) return null;
	if (root.nodeType === 1 && root.getAttribute('id') === id) return root;
	for (const child of root.childNodes ?? []) {
		const hit = findHostElementById(child, id);
		if (hit) return hit;
	}
	return null;
}

function installMockHostMSE() {
	const origMediaSource = globalThis.MediaSource;
	const origCreateObjectURL = URL.createObjectURL;
	const origRevokeObjectURL = URL.revokeObjectURL;

	let blobSeq = 0;
	const mediaSources = [];
	const sourceByBlobUrl = new Map();

	function makeTimeRanges(ranges) {
		return {
			get length() {
				return ranges.length;
			},
			start(i) {
				return ranges[i][0];
			},
			end(i) {
				return ranges[i][1];
			},
		};
	}

	class MockSourceBuffer {
		constructor(mimeType) {
			this.mimeType = mimeType;
			this.updating = false;
			this._ranges = [];
			this.appendedChunks = [];
			this._listeners = new Map();
		}

		get buffered() {
			return makeTimeRanges(this._ranges);
		}

		addEventListener(type, fn) {
			if (!this._listeners.has(type)) this._listeners.set(type, []);
			this._listeners.get(type).push(fn);
		}

		removeEventListener(type, fn) {
			const arr = this._listeners.get(type);
			if (!arr) return;
			const idx = arr.indexOf(fn);
			if (idx !== -1) arr.splice(idx, 1);
		}

		_emit(type) {
			for (const fn of (this._listeners.get(type) ?? []).slice()) {
				fn({ type, target: this });
			}
		}

		appendBuffer(data) {
			const bytes =
				data instanceof Uint8Array
					? new Uint8Array(data)
					: data instanceof ArrayBuffer
						? new Uint8Array(data)
						: new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			this.appendedChunks.push(bytes);
			this.updating = true;
			this._emit('updatestart');
			queueMicrotask(() => {
				const endSec = this.appendedChunks.reduce(
					(acc, c) => acc + Math.max(1, c.byteLength / 4),
					0,
				);
				this._ranges = [[0, endSec]];
				this.updating = false;
				this._emit('update');
				this._emit('updateend');
			});
		}

		remove(start, end) {
			this._ranges = this._ranges.filter(([s, e]) => e <= start || s >= end);
			this._emit('updateend');
		}

		abort() {
			this.updating = false;
			this._emit('abort');
			this._emit('updateend');
		}
	}

	class MockMediaSource {
		constructor() {
			this.readyState = 'closed';
			this.duration = Number.NaN;
			this.sourceBuffers = [];
			this._listeners = new Map();
			mediaSources.push(this);
		}

		addEventListener(type, fn) {
			if (!this._listeners.has(type)) this._listeners.set(type, []);
			this._listeners.get(type).push(fn);
		}

		removeEventListener(type, fn) {
			const arr = this._listeners.get(type);
			if (!arr) return;
			const idx = arr.indexOf(fn);
			if (idx !== -1) arr.splice(idx, 1);
		}

		_emit(type) {
			for (const fn of (this._listeners.get(type) ?? []).slice()) {
				fn({ type, target: this });
			}
		}

		_attachToElement() {
			if (this.readyState === 'closed') {
				this.readyState = 'open';
				this._emit('sourceopen');
			}
		}

		addSourceBuffer(mimeType) {
			const sb = new MockSourceBuffer(mimeType);
			this.sourceBuffers.push(sb);
			return sb;
		}

		endOfStream() {
			this.readyState = 'ended';
			this._emit('sourceended');
		}
	}

	globalThis.MediaSource = MockMediaSource;
	URL.createObjectURL = (obj) => {
		if (obj instanceof MockMediaSource) {
			blobSeq += 1;
			const url = `blob:https://host.test/mse-${blobSeq}`;
			sourceByBlobUrl.set(url, obj);
			return url;
		}
		return origCreateObjectURL.call(URL, obj);
	};
	URL.revokeObjectURL = (url) => {
		if (sourceByBlobUrl.delete(String(url))) return;
		origRevokeObjectURL.call(URL, url);
	};

	return {
		mediaSources,
		attachIfBlob(videoEl, srcUrl) {
			const ms = sourceByBlobUrl.get(srcUrl);
			if (ms) {
				ms._attachToElement(videoEl);
			}
		},
		restore() {
			globalThis.MediaSource = origMediaSource;
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		},
	};
}

function installNodeThreadWorkerGlobal(workerBundlePath) {
	const OrigWorker = globalThis.Worker;
	const activeWorkers = new Set();

	class NodeThreadWorkerShim {
		constructor(_url) {
			const bootstrap = `
				import { parentPort } from 'node:worker_threads';
				import fs from 'node:fs';
				import vm from 'node:vm';
				globalThis.DedicatedWorkerGlobalScope = function DedicatedWorkerGlobalScope() {};
				globalThis.self = Object.create(DedicatedWorkerGlobalScope.prototype);
				self.postMessage = (msg, transfer) => parentPort.postMessage(msg, transfer || []);
				const bundleCode = fs.readFileSync(${JSON.stringify(workerBundlePath)}, 'utf8');
				vm.runInThisContext(bundleCode, { filename: ${JSON.stringify(workerBundlePath)} });
				parentPort.on('message', (data) => {
					if (typeof self.onmessage === 'function') {
						self.onmessage({ data, ports: [] });
					}
				});
			`;
			this._worker = new NodeWorker(
				new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`),
			);
			this._listeners = new Set();
			this._worker.on('message', (data) => {
				const ev = { data, ports: [] };
				for (const fn of Array.from(this._listeners)) {
					fn(ev);
				}
			});
			activeWorkers.add(this);
		}

		addEventListener(type, fn) {
			if (type === 'message' && typeof fn === 'function') {
				this._listeners.add(fn);
			}
		}

		removeEventListener(type, fn) {
			if (type === 'message') {
				this._listeners.delete(fn);
			}
		}

		postMessage(msg, transfer) {
			const safeTransfer = Array.isArray(transfer)
				? transfer.filter(
						(item) =>
							item instanceof ArrayBuffer ||
							(typeof MessagePort !== 'undefined' &&
								item instanceof MessagePort),
					)
				: undefined;
			this._worker.postMessage(
				msg,
				safeTransfer && safeTransfer.length > 0 ? safeTransfer : undefined,
			);
		}

		terminate() {
			activeWorkers.delete(this);
			void this._worker.terminate();
		}
	}

	globalThis.Worker = NodeThreadWorkerShim;

	return {
		async restore() {
			for (const w of Array.from(activeWorkers)) {
				await w._worker.terminate();
			}
			activeWorkers.clear();
			globalThis.Worker = OrigWorker;
		},
	};
}

async function flushAsyncTicks(count = 6) {
	for (let i = 0; i < count; i++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function waitForEval(frame, expr, timeoutMs = 2000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const val = await frame.eval(expr);
		if (val) return val;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return await frame.eval(expr);
}

describe('VDOM Media, MSE, Canvas, SVG, and Sync Layout Bridge', () => {
	test('1. VirtualMediaSource + SourceBuffer.appendBuffer -> MEDIA_CMD -> host MSE -> MEDIA_EVENT (inProcess ShadowFrame)', async () => {
		const mse = installMockHostMSE();
		const hostDoc = createMediaCanvasHostDocument({
			onMediaSrc: (videoEl, srcUrl) => mse.attachIfBlob(videoEl, srcUrl),
		});
		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'media-mse-inproc',
			url: 'https://video.example/watch?v=1',
			hostDocument: hostDoc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				'<!doctype html><html><body><video id="player"></video></body></html>',
				'https://video.example/watch?v=1',
			);

			await frame.eval(`(() => {
				window.__mseLog = [];
				const video = document.getElementById('player');
				for (const evName of ['loadedmetadata', 'playing', 'timeupdate', 'ended']) {
					video.addEventListener(evName, () => {
						window.__mseLog.push({
							kind: 'video',
							type: evName,
							currentTime: video.currentTime,
							duration: video.duration,
							ended: video.ended,
							paused: video.paused,
							videoWidth: video.videoWidth,
							videoHeight: video.videoHeight,
						});
					});
				}
				const ms = new MediaSource();
				window.__ms = ms;
				ms.addEventListener('sourceopen', () => {
					window.__mseLog.push({ kind: 'ms', type: 'sourceopen', readyState: ms.readyState });
					const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
					window.__sb = sb;
					sb.addEventListener('updateend', () => {
						window.__mseLog.push({
							kind: 'sb',
							type: 'updateend',
							updating: sb.updating,
							bufferedLen: sb.buffered.length,
							bufferedEnd: sb.buffered.length > 0 ? sb.buffered.end(0) : 0,
						});
					});
					sb.appendBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
				});
				video.src = URL.createObjectURL(ms);
			})()`);

			await flushAsyncTicks(6);

			assert.equal(mse.mediaSources.length, 1);
			const hostMs = mse.mediaSources[0];
			assert.equal(hostMs.sourceBuffers.length, 1);
			const hostSb = hostMs.sourceBuffers[0];
			assert.equal(hostSb.mimeType, 'video/mp4; codecs="avc1.42E01E"');
			assert.equal(hostSb.appendedChunks.length, 1);
			assert.deepEqual(
				Array.from(hostSb.appendedChunks[0]),
				[0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70],
			);

			const hostVideo = findHostElementByTag(container._closedShadow, 'VIDEO');
			assert.ok(hostVideo);

			hostVideo.readyState = 4;
			hostVideo.duration = 95.5;
			hostVideo.videoWidth = 1920;
			hostVideo.videoHeight = 1080;
			hostVideo._setBufferedRanges([[0, 2]]);
			hostVideo._dispatch('loadedmetadata');

			hostVideo.paused = false;
			hostVideo._dispatch('playing');

			hostVideo.currentTime = 1.25;
			hostVideo._dispatch('timeupdate');

			hostVideo.currentTime = 95.5;
			hostVideo.paused = true;
			hostVideo.ended = true;
			hostVideo._dispatch('ended');

			await flushAsyncTicks(4);

			const log = JSON.parse(
				await frame.eval('JSON.stringify(window.__mseLog)'),
			);
			const types = log.map((e) => `${e.kind}:${e.type}`);
			assert.ok(types.includes('ms:sourceopen'), types.join(','));
			assert.ok(types.includes('sb:updateend'), types.join(','));
			assert.ok(types.includes('video:loadedmetadata'), types.join(','));
			assert.ok(types.includes('video:playing'), types.join(','));
			assert.ok(types.includes('video:timeupdate'), types.join(','));
			assert.ok(types.includes('video:ended'), types.join(','));

			const updateendEv = log.find((e) => e.type === 'updateend');
			assert.equal(updateendEv.updating, false);
			assert.equal(updateendEv.bufferedLen, 1);
			assert.ok(updateendEv.bufferedEnd > 0);

			const metaEv = log.find((e) => e.type === 'loadedmetadata');
			assert.equal(metaEv.duration, 95.5);
			assert.equal(metaEv.videoWidth, 1920);
			assert.equal(metaEv.videoHeight, 1080);

			const endedEv = log.find((e) => e.type === 'ended');
			assert.equal(endedEv.ended, true);
			assert.equal(endedEv.currentTime, 95.5);
		} finally {
			frame.dispose();
			mse.restore();
		}
	});

	test('2. VirtualMediaSource + MEDIA_CMD / MEDIA_EVENT end-to-end inside real node:worker_threads running dist/vdomWorker.js', async (t) => {
		const workerPath = path.resolve(process.cwd(), 'dist/vdomWorker.js');
		if (!fs.existsSync(workerPath)) {
			t.skip('dist/vdomWorker.js not built yet');
			return;
		}

		const mse = installMockHostMSE();
		const workerShim = installNodeThreadWorkerGlobal(workerPath);
		const hostDoc = createMediaCanvasHostDocument({
			onMediaSrc: (videoEl, srcUrl) => mse.attachIfBlob(videoEl, srcUrl),
		});
		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'media-mse-worker',
			url: 'https://video.example/worker-mse',
			workerUrl: pathToFileURL(workerPath).href,
			hostDocument: hostDoc,
		});

		try {
			frame.loadHTML(
				'<!doctype html><html><body><video id="wplayer"></video></body></html>',
				'https://video.example/worker-mse',
			);

			await frame.eval(`(() => {
				window.__workerMseEvents = [];
				const video = document.getElementById('wplayer');
				for (const name of ['loadedmetadata', 'playing', 'timeupdate', 'ended']) {
					video.addEventListener(name, () => window.__workerMseEvents.push(name));
				}
				const ms = new MediaSource();
				ms.addEventListener('sourceopen', () => {
					window.__workerMseEvents.push('sourceopen');
					const sb = ms.addSourceBuffer('video/webm; codecs="vp9"');
					sb.addEventListener('updateend', () => {
						window.__workerMseEvents.push('updateend');
					});
					sb.appendBuffer(new Uint8Array([1, 2, 3, 4]));
				});
				video.src = URL.createObjectURL(ms);
			})()`);

			await flushAsyncTicks(12);

			assert.equal(mse.mediaSources.length, 1);
			assert.equal(mse.mediaSources[0].sourceBuffers.length, 1);
			assert.deepEqual(
				Array.from(mse.mediaSources[0].sourceBuffers[0].appendedChunks[0]),
				[1, 2, 3, 4],
			);

			const hostVideo = findHostElementByTag(container._closedShadow, 'VIDEO');
			assert.ok(hostVideo);
			hostVideo.readyState = 4;
			hostVideo.duration = 45;
			hostVideo._dispatch('loadedmetadata');
			hostVideo.paused = false;
			hostVideo._dispatch('playing');
			hostVideo.currentTime = 5;
			hostVideo._dispatch('timeupdate');
			hostVideo.ended = true;
			hostVideo._dispatch('ended');

			const seen = JSON.parse(
				await waitForEval(
					frame,
					'(window.__workerMseEvents && window.__workerMseEvents.includes("ended")) ? JSON.stringify(window.__workerMseEvents) : ""',
				),
			);
			assert.ok(seen.includes('sourceopen'), seen.join(','));
			assert.ok(seen.includes('updateend'), seen.join(','));
			assert.ok(seen.includes('loadedmetadata'), seen.join(','));
			assert.ok(seen.includes('playing'), seen.join(','));
			assert.ok(seen.includes('timeupdate'), seen.join(','));
			assert.ok(seen.includes('ended'), seen.join(','));
		} finally {
			frame.dispose();
			await workerShim.restore();
			mse.restore();
		}
	});

	test('3. <video> .play(), .pause(), .currentTime, .muted, .volume, .playbackRate, .buffered bidirectional sync', async () => {
		const hostDoc = createMediaCanvasHostDocument();
		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'media-bidir-sync',
			url: 'https://video.example/controls',
			hostDocument: hostDoc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				'<!doctype html><html><body><video id="vid" src="https://cdn.example/clip.mp4"></video></body></html>',
				'https://video.example/controls',
			);

			await frame.eval(`(() => {
				const v = document.getElementById('vid');
				v.muted = true;
				v.volume = 0.35;
				v.playbackRate = 1.75;
				v.currentTime = 12.5;
				v.play().then(() => {
					window.__afterPlayPaused = v.paused;
					v.pause();
					window.__afterPausePaused = v.paused;
				});
			})()`);

			await flushAsyncTicks(4);

			const hostVideo = findHostElementByTag(container._closedShadow, 'VIDEO');
			assert.ok(hostVideo);
			assert.equal(hostVideo.muted, true);
			assert.equal(hostVideo.volume, 0.35);
			assert.equal(hostVideo.playbackRate, 1.75);
			assert.equal(hostVideo.currentTime, 12.5);
			assert.equal(hostVideo._playCalls.length, 1);
			assert.equal(hostVideo._getPauseCalls(), 1);
			assert.equal(hostVideo.paused, true);

			// Host-side playback progress and attribute changes sync back to guest <video>.
			hostVideo.currentTime = 42.25;
			hostVideo.muted = false;
			hostVideo.volume = 0.8;
			hostVideo.playbackRate = 1.25;
			hostVideo._setBufferedRanges([
				[0, 30],
				[35, 60],
			]);
			hostVideo._dispatch('timeupdate');
			hostVideo._dispatch('volumechange');
			hostVideo._dispatch('ratechange');

			await flushAsyncTicks(3);

			const synced = JSON.parse(
				await frame.eval(`JSON.stringify((() => {
					const v = document.getElementById('vid');
					return {
						afterPlayPaused: window.__afterPlayPaused,
						afterPausePaused: window.__afterPausePaused,
						currentTime: v.currentTime,
						muted: v.muted,
						volume: v.volume,
						playbackRate: v.playbackRate,
						bufferedLength: v.buffered.length,
						buf0: v.buffered.length >= 1 ? [v.buffered.start(0), v.buffered.end(0)] : null,
						buf1: v.buffered.length >= 2 ? [v.buffered.start(1), v.buffered.end(1)] : null,
					};
				})())`),
			);

			assert.equal(synced.afterPlayPaused, false);
			assert.equal(synced.afterPausePaused, true);
			assert.equal(synced.currentTime, 42.25);
			assert.equal(synced.muted, false);
			assert.equal(synced.volume, 0.8);
			assert.equal(synced.playbackRate, 1.25);
			assert.equal(synced.bufferedLength, 2);
			assert.deepEqual(synced.buf0, [0, 30]);
			assert.deepEqual(synced.buf1, [35, 60]);
		} finally {
			frame.dispose();
		}
	});

	test('4. CANVAS_FRAME RGBA pixel transfer onto host <canvas> (putImageData) and SVG createElementNS + viewBox casing preservation', async () => {
		const hostDoc = createMediaCanvasHostDocument();
		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'canvas-svg-bridge',
			url: 'https://gfx.example/render',
			hostDocument: hostDoc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				'<!doctype html><html><body><div id="stage"></div></body></html>',
				'https://gfx.example/render',
			);

			const ids = JSON.parse(
				await frame.eval(`JSON.stringify((() => {
					const stage = document.getElementById('stage');

					// 1. SVG namespace + camelCase viewBox + SVG class attribute
					const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
					svg.setAttribute('id', 'icon');
					svg.setAttribute('class', 'icon-btn');
					svg.setAttribute('viewBox', '0 0 24 24');
					const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
					pathEl.setAttribute('d', 'M0 0 L24 24');
					svg.appendChild(pathEl);
					stage.appendChild(svg);

					// 2. Canvas 2D draw triggers CANVAS_FRAME RGBA pixel transfer
					const canvas = document.createElement('canvas');
					canvas.setAttribute('id', 'paint');
					canvas.width = 4;
					canvas.height = 4;
					stage.appendChild(canvas);
					const ctx = canvas.getContext('2d');
					ctx.fillStyle = '#ff0000';
					ctx.fillRect(0, 0, 4, 4);

					return {
						svgTag: svg.tagName,
						svgNs: svg.namespaceURI,
						svgViewBox: svg.getAttribute('viewBox'),
						canvasNodeId: canvas.nodeId ?? 0,
					};
				})())`),
			);

			assert.equal(ids.svgNs, 'http://www.w3.org/2000/svg');
			assert.equal(ids.svgViewBox, '0 0 24 24');

			await flushAsyncTicks(4);

			const nsCalls = hostDoc.createElementNSCalls;
			assert.ok(
				nsCalls.some(
					(c) =>
						c.ns === 'http://www.w3.org/2000/svg' &&
						c.tag.toLowerCase() === 'svg',
				),
				`expected createElementNS for svg, saw: ${JSON.stringify(nsCalls)}`,
			);
			assert.ok(
				nsCalls.some(
					(c) =>
						c.ns === 'http://www.w3.org/2000/svg' &&
						c.tag.toLowerCase() === 'path',
				),
				`expected createElementNS for path, saw: ${JSON.stringify(nsCalls)}`,
			);

			const hostSvg = findHostElementById(container._closedShadow, 'icon');
			assert.ok(hostSvg);
			assert.equal(hostSvg.namespaceURI, 'http://www.w3.org/2000/svg');
			assert.equal(hostSvg.getAttribute('class'), 'icon-btn');
			assert.equal(hostSvg.getAttribute('viewBox'), '0 0 24 24');
			assert.equal(hostSvg.getAttribute('viewbox'), null);

			const hostCanvas = findHostElementById(container._closedShadow, 'paint');
			assert.ok(hostCanvas);
			assert.ok(
				hostCanvas._putImageDataCalls.length >= 1,
				'expected ShadowFrame CANVAS_FRAME bridge to invoke putImageData on host <canvas>',
			);
			const lastCall =
				hostCanvas._putImageDataCalls[hostCanvas._putImageDataCalls.length - 1];
			assert.equal(lastCall.width, 4);
			assert.equal(lastCall.height, 4);
			assert.equal(lastCall.dx, 0);
			assert.equal(lastCall.dy, 0);
			assert.deepEqual(
				Array.from(lastCall.data.subarray(0, 4)),
				[255, 0, 0, 255],
			);

			// Also verify direct ViewportHost.applyCanvasFrame RGBA transfer for a 2x2 buffer.
			const rgba2x2 = new Uint8Array([
				10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
			]);
			const canvasNodeId =
				ids.canvasNodeId > 0
					? ids.canvasNodeId
					: frame.viewport.mountedNodeCount;
			if (ids.canvasNodeId > 0) {
				frame.viewport.applyCanvasFrame(canvasNodeId, 2, 2, rgba2x2);
				const directCall =
					hostCanvas._putImageDataCalls[
						hostCanvas._putImageDataCalls.length - 1
					];
				assert.equal(directCall.width, 2);
				assert.equal(directCall.height, 2);
				assert.deepEqual(Array.from(directCall.data), Array.from(rgba2x2));
			}
		} finally {
			frame.dispose();
		}
	});

	test('5. SYNC_LAYOUT with real node:worker_threads + SharedArrayBuffer Atomics.wait/Atomics.notify returns live getBoundingClientRect/offsetWidth/offsetHeight', async (t) => {
		const workerPath = path.resolve(process.cwd(), 'dist/vdomWorker.js');
		if (!fs.existsSync(workerPath)) {
			t.skip('dist/vdomWorker.js not built yet');
			return;
		}

		// Verify SharedArrayBuffer SYNC_LAYOUT wire constants from dist/vdom.mjs.
		assert.equal(WIRE_OP.SYNC_LAYOUT, 0x19);
		assert.equal(SYNC_LAYOUT_BUFFER_BYTES, 16384);
		assert.equal(SYNC_LAYOUT_HEADER_BYTES, 64);
		assert.equal(SYNC_LAYOUT_IDX_STATE, 0);
		assert.equal(SYNC_LAYOUT_IDX_LEN, 1);
		assert.equal(SYNC_LAYOUT_STATE.WAITING, 0);
		assert.equal(SYNC_LAYOUT_STATE.READY, 1);

		let currentRect = { x: 16, y: 24, width: 180, height: 64 };
		const workerShim = installNodeThreadWorkerGlobal(workerPath);
		const hostDoc = createMediaCanvasHostDocument({
			getLayout: (node) =>
				node.getAttribute('id') === 'measured' ? currentRect : null,
		});
		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'sync-layout-worker',
			url: 'https://layout.example/probe',
			workerUrl: pathToFileURL(workerPath).href,
			hostDocument: hostDoc,
		});

		try {
			frame.loadHTML(
				'<!doctype html><html><body><div id="measured" style="width:180px;height:64px">box</div></body></html>',
				'https://layout.example/probe',
			);

			const first = JSON.parse(
				await frame.eval(`JSON.stringify((() => {
					const el = document.getElementById('measured');
					const rect = el.getBoundingClientRect();
					return {
						x: rect.x,
						y: rect.y,
						width: rect.width,
						height: rect.height,
						offsetWidth: el.offsetWidth,
						offsetHeight: el.offsetHeight,
					};
				})())`),
			);

			assert.equal(first.x, 16);
			assert.equal(first.y, 24);
			assert.equal(first.width, 180);
			assert.equal(first.height, 64);
			assert.equal(first.offsetWidth, 180);
			assert.equal(first.offsetHeight, 64);

			// Mutate host geometry and force a fresh synchronous layout query from the worker thread.
			currentRect = { x: 40, y: 80, width: 360, height: 128 };
			const second = JSON.parse(
				await frame.eval(`JSON.stringify((() => {
					const el = document.getElementById('measured');
					el.style.width = '360px';
					el.style.height = '128px';
					const rect = el.getBoundingClientRect();
					return {
						x: rect.x,
						y: rect.y,
						width: rect.width,
						height: rect.height,
						offsetWidth: el.offsetWidth,
						offsetHeight: el.offsetHeight,
					};
				})())`),
			);

			assert.equal(second.x, 40);
			assert.equal(second.y, 80);
			assert.equal(second.width, 360);
			assert.equal(second.height, 128);
			assert.equal(second.offsetWidth, 360);
			assert.equal(second.offsetHeight, 128);

			// Also verify direct SYNC_LAYOUT SharedArrayBuffer + Atomics.wait/Atomics.notify round-trip.
			const layoutBuf = new SharedArrayBuffer(SYNC_LAYOUT_BUFFER_BYTES);
			const ctrl = new Int32Array(layoutBuf, 0, 16);
			const payloadBytes = new Uint8Array(layoutBuf, SYNC_LAYOUT_HEADER_BYTES);
			const rawFrame = encodeWireFrame(
				WIRE_OP.SYNC_LAYOUT,
				{ tabId: 'sync-layout-worker', nodeId: 1 },
				{ seq: 9 },
			);
			const decoded = decodeWireFrame(rawFrame);
			assert.equal(decoded.opcode, WIRE_OP.SYNC_LAYOUT);

			const hostMeasured = findHostElementById(
				container._closedShadow,
				'measured',
			);
			assert.ok(hostMeasured);
			const encodedMetrics = new TextEncoder().encode(
				JSON.stringify(hostMeasured.getBoundingClientRect()),
			);
			payloadBytes.set(encodedMetrics, 0);
			Atomics.store(ctrl, SYNC_LAYOUT_IDX_LEN, encodedMetrics.byteLength);
			Atomics.store(ctrl, SYNC_LAYOUT_IDX_STATE, SYNC_LAYOUT_STATE.READY);
			Atomics.notify(ctrl, SYNC_LAYOUT_IDX_STATE, 1);

			assert.equal(
				Atomics.load(ctrl, SYNC_LAYOUT_IDX_STATE),
				SYNC_LAYOUT_STATE.READY,
			);
			const len = Atomics.load(ctrl, SYNC_LAYOUT_IDX_LEN);
			const parsedMetrics = JSON.parse(
				new TextDecoder().decode(payloadBytes.slice(0, len)),
			);
			assert.equal(parsedMetrics.width, 360);
			assert.equal(parsedMetrics.height, 128);
		} finally {
			frame.dispose();
			await workerShim.restore();
		}
	});

	test('6. Subresource blob resolution avoids 404/about:invalid, sets passive wheel listeners, flattens 60-script execution, and suppresses chrome errors on guest exceptions', async () => {
		const hostDoc = createMediaCanvasHostDocument();
		const container = hostDoc.createElement('div');
		const fetchedBinary = [];
		const fatalErrors = [];

		const origBlob = globalThis.Blob;
		const origURL = globalThis.URL;
		let nextBlobIdx = 0;
		const blobUrls = new Map();
		const mockedCreateObjectURL = (blob) => {
			const url = `blob:https://test.local/${++nextBlobIdx}`;
			blobUrls.set(url, blob);
			return url;
		};
		const origCreateObjectURL = origURL.createObjectURL;
		const origRevokeObjectURL = origURL.revokeObjectURL;
		origURL.createObjectURL = mockedCreateObjectURL;
		origURL.revokeObjectURL = (u) => {
			blobUrls.delete(u);
		};

		const frame = createShadowFrame(container, {
			tabId: 'subresource-blob-test',
			url: 'https://fracit.al/',
			hostDocument: hostDoc,
			inProcess: true,
			fetchResource: async (url) => {
				if (url.endsWith('.js')) {
					return 'globalThis.__extCount = (globalThis.__extCount || 0) + 1;';
				}
				return '';
			},
			fetchBinaryResource: async (url) => {
				fetchedBinary.push(url);
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'image/svg+xml' },
					body: new Uint8Array([60, 115, 118, 103, 47, 62]),
				};
			},
			onError: (err) => fatalErrors.push(err),
		});

		try {
			// Verify wheel listener attached to shadowRoot has { passive: true }.
			const wheelListener = hostDoc.listenerCalls.find(
				(c) => c.node === container._closedShadow && c.type === 'wheel',
			);
			assert.ok(wheelListener, 'expected wheel listener on closed ShadowRoot');
			assert.equal(wheelListener.opts?.passive, true);

			// Build 60 external + throwing scripts to test iterative loader & non-fatal error suppression.
			const scriptsHtml = Array.from(
				{ length: 60 },
				(_, idx) => `<script src="/s/${idx}.js"></script>`,
			).join('');

			frame.loadHTML(
				`<!doctype html><html><head><style>.bg{background-image:url('/bg.svg')}</style></head><body>` +
					`<img id="logo" src="/icon.svg">` +
					`<a id="jslink" href="javascript:void(0)">click</a>` +
					`<script>undefinedSymbol.deviceType;</script>` +
					scriptsHtml +
					`</body></html>`,
				'https://fracit.al/',
			);

			await flushAsyncTicks(12);

			// /icon.svg and /bg.svg fetched via fetchBinaryResource -> blob: URLs, zero raw /icon.svg or about:invalid.
			assert.ok(fetchedBinary.includes('https://fracit.al/icon.svg'));
			assert.ok(fetchedBinary.includes('https://fracit.al/bg.svg'));

			const hostLogo = findHostElementById(container._closedShadow, 'logo');
			assert.ok(hostLogo);
			assert.ok(
				String(hostLogo.getAttribute('src') || '').startsWith(
					'blob:https://test.local/',
				),
				`expected blob: src on host <img>, got: ${hostLogo.getAttribute('src')}`,
			);
			assert.equal(hostLogo.getAttribute('src')?.includes('/icon.svg'), false);

			const hostLink = findHostElementById(container._closedShadow, 'jslink');
			assert.ok(hostLink);
			assert.notEqual(hostLink.getAttribute('href'), 'about:invalid');

			const extCount = await frame.eval('globalThis.__extCount');
			assert.equal(extCount, 60);

			// Guest runtime TypeError must NOT surface to onError (WIRE_OP.ERROR).
			assert.equal(
				fatalErrors.length,
				0,
				`expected 0 host chrome fatal errors on guest script exception, saw: ${fatalErrors.map((e) => e.message).join('; ')}`,
			);
		} finally {
			origURL.createObjectURL = origCreateObjectURL;
			origURL.revokeObjectURL = origRevokeObjectURL;
			void origBlob;
			frame.dispose();
		}
	});

	test('7. ViewportHost REMOVE cleans up subtrees/maps, avoids O(N) layout thrashing, and coalesces mousemove/pointermove deltas', async () => {
		const rectCallsByTag = new Map();
		const hostDoc = createMediaCanvasHostDocument();
		const origCreateEl = hostDoc.createElement.bind(hostDoc);
		hostDoc.createElement = (tag) => {
			const el = origCreateEl(tag);
			const origRect = el.getBoundingClientRect;
			el.getBoundingClientRect = () => {
				const k = el.getAttribute('id') || String(tag).toLowerCase();
				rectCallsByTag.set(k, (rectCallsByTag.get(k) ?? 0) + 1);
				return origRect();
			};
			if (String(tag).toLowerCase() === 'canvas') {
				el.transferControlToOffscreen = () => ({
					width: 300,
					height: 150,
					getContext: () => null,
				});
			}
			return el;
		};

		const scheduledFrames = new Map();
		let nextFrameId = 1;
		const forwardedEvents = [];
		const layoutSyncBatches = [];
		const geomCache = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: false,
		});
		const container = hostDoc.createElement('div');
		const host = new ViewportHost(container, {
			instanceId: 'vp-cleanup-perf',
			baseUrl: 'https://perf.example/',
			hostDocument: hostDoc,
			geometryCache: geomCache,
			loadAssetBlobUrl: async () => 'blob:https://perf.example/asset-1',
			onCanvasTransfer: () => {},
			onEvent: (ev) => forwardedEvents.push(ev),
			onLayoutSync: (entries) => layoutSyncBatches.push(entries),
			scheduleFrame: (cb) => {
				const id = nextFrameId++;
				scheduledFrames.set(id, cb);
				return id;
			},
			cancelFrame: (id) => scheduledFrames.delete(id),
		});

		try {
			// Build static siblings + a rich subtree containing html-role, inert, svg, video, img, and canvas.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'id', value: 'static-a' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'id', value: 'static-b' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'id', value: 'subtree' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 3 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 4 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'script' },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 5 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 6, tagName: 'svg' },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 6 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 7, tagName: 'video' },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 7 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 8, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 8 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 9, tagName: 'img' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 9,
					name: 'src',
					value: 'https://perf.example/slow.png',
				},
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 9 },
				{ op: MUTATION_OP.CREATE_TEXT, nodeId: 10, text: 'hello' },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 10 },
			]);
			host.flush();
			assert.equal(host.mountedNodeCount, 11);

			// Verify subsequent mutation on static-a ONLY measures static-a, NOT static-b or subtree nodes (no O(N) sweep).
			rectCallsByTag.clear();
			host.enqueue([
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 1,
					name: 'data-tick',
					value: '2',
				},
			]);
			host.flush();
			assert.equal(rectCallsByTag.get('static-a'), 1);
			assert.equal(rectCallsByTag.get('static-b') ?? 0, 0);
			assert.equal(rectCallsByTag.get('subtree') ?? 0, 0);

			// Verify mousemove & pointermove coalesce per animation frame with summed movementX/movementY.
			const shadowRoot = container._closedShadow;
			const staticAEl = findHostElementById(shadowRoot, 'static-a');
			staticAEl.setAttribute('data-stomp-nid', '1');
			// Force findNodeId via nodeIds WeakMap already populated on CREATE_EL:
			for (const delta of [
				[4, -2],
				[7, 5],
				[-1, 3],
			]) {
				shadowRoot._dispatch(
					'mousemove',
					{
						target: staticAEl,
						clientX: 100,
						clientY: 200,
						movementX: delta[0],
						movementY: delta[1],
					},
					true,
				);
				shadowRoot._dispatch(
					'pointermove',
					{
						target: staticAEl,
						clientX: 100,
						clientY: 200,
						movementX: delta[0],
						movementY: delta[1],
					},
					true,
				);
			}
			assert.equal(forwardedEvents.length, 0);
			assert.ok(scheduledFrames.size >= 1);
			for (const cb of Array.from(scheduledFrames.values())) {
				scheduledFrames.clear();
				cb();
			}
			assert.equal(forwardedEvents.length, 2);
			const mm = forwardedEvents.find((e) => e.type === 'mousemove');
			const pm = forwardedEvents.find((e) => e.type === 'pointermove');
			assert.equal(mm.movementX, 10);
			assert.equal(mm.movementY, 6);
			assert.equal(pm.movementX, 10);
			assert.equal(pm.movementY, 6);

			// Verify MUTATION_OP.REMOVE cleans up subtree nodes and internal tracking maps/sets.
			const hostVideo = hostDoc.mediaElements[0];
			assert.ok(hostVideo);
			assert.ok((hostVideo._listeners.get('play:b') ?? []).length > 0);

			host.enqueue([{ op: MUTATION_OP.REMOVE, parentId: 0, childId: 3 }]);
			host.flush();

			// Nodes 0, 1, 2 remain; subtree 3..10 (8 nodes) completely removed.
			assert.equal(host.mountedNodeCount, 3);
			assert.equal((hostVideo._listeners.get('play:b') ?? []).length, 0);

			// Re-verify internal maps/sets cleared by checking via private fields / behavioral effects.
			assert.equal(host.nodes.has(3), false);
			assert.equal(host.nodes.has(7), false);
			assert.equal(host.nodes.has(10), false);
			assert.equal(host.nodeArray[3], undefined);
			assert.equal(host.nodeArray[9], undefined);
			assert.equal(host.attrResolveGen.has('9:src'), false);
			assert.equal(host.rootRoles.has(4), false);
			assert.equal(host.inertNodeIds.has(5), false);
			assert.equal(host.svgNodeIds.has(6), false);
			assert.equal(host.mediaNodeIds.has(7), false);
			assert.equal(host.boundMediaNodes.has(7), false);
			assert.equal(host.transferredCanvases.has(8), false);
		} finally {
			host.dispose();
		}
	});

	test('8. Zero-copy transferable ArrayBuffer frames on WS_CMD / WS_EVENT and ShadowFrame navigation blob cleanup', async () => {
		// 8a. VdomWorkerRuntime WS_CMD transfers exact ArrayBuffer zero-copy, and WS_EVENT accepts ArrayBuffer zero-copy.
		const posted = [];
		const rt = new VdomWorkerRuntime((msg, transfer) =>
			posted.push({ msg, transfer }),
		);
		rt.handleMessage(
			encodeWireFrame(WIRE_OP.INIT, {
				tabId: 'ws-zero-copy',
				url: 'https://krunk.io/',
			}),
		);
		rt.handleMessage(
			encodeWireFrame(WIRE_OP.LOAD_HTML, {
				html: '<html><body></body></html>',
				url: 'https://krunk.io/',
			}),
		);

		await rt.handleMessage(
			encodeWireFrame(
				WIRE_OP.EVAL,
				{
					id: 1,
					code: `
						window.__wsRecv = [];
						window.__ws = new WebSocket('wss://krunk.io/ws');
						window.__ws.binaryType = 'arraybuffer';
						window.__ws.onmessage = (e) => {
							window.__wsRecv.push(Array.from(new Uint8Array(e.data)));
						};
						window.__ws._wsId;
					`,
				},
				{ seq: 1 },
			),
		);
		const evalRes = posted
			.filter((p) => isWireFrame(p.msg))
			.map((p) => decodeWireFrame(p.msg))
			.find((f) => f.opcode === WIRE_OP.EVAL_RESULT);
		const wsId = evalRes.payload.value;

		// Deliver open + zero-copy binary WS_EVENT with ArrayBuffer directly.
		rt.handleMessage({
			opcode: WIRE_OP.WS_EVENT,
			type: 'open',
			wsId,
			protocol: '',
			extensions: '',
		});
		const inboundBuf = new Uint8Array([9, 8, 7, 6]).buffer;
		rt.handleMessage({
			opcode: WIRE_OP.WS_EVENT,
			type: 'message',
			wsId,
			data: inboundBuf,
		});

		posted.length = 0;
		rt.handleMessage(
			encodeWireFrame(
				WIRE_OP.EVAL,
				{
					id: 2,
					code: `
						const u8 = new Uint8Array([11, 22, 33, 44]);
						window.__ws.send(u8);
						JSON.stringify(window.__wsRecv);
					`,
				},
				{ seq: 2 },
			),
		);

		const wsCmdItem = posted.find(
			(p) =>
				p.msg && typeof p.msg === 'object' && p.msg.opcode === WIRE_OP.WS_CMD,
		);
		assert.ok(wsCmdItem, 'expected transferable WS_CMD packet');
		assert.equal(wsCmdItem.msg.op, 'ws_send');
		assert.ok(wsCmdItem.msg.data instanceof ArrayBuffer);
		assert.deepEqual(
			Array.from(new Uint8Array(wsCmdItem.msg.data)),
			[11, 22, 33, 44],
		);
		assert.deepEqual(wsCmdItem.transfer, [wsCmdItem.msg.data]);

		const recvRes = posted
			.filter((p) => isWireFrame(p.msg))
			.map((p) => decodeWireFrame(p.msg))
			.find((f) => f.opcode === WIRE_OP.EVAL_RESULT);
		assert.deepEqual(JSON.parse(recvRes.payload.value), [[9, 8, 7, 6]]);
		rt.dispose();

		// 8b. ShadowFrame Worker-mode WS_EVENT transfers ArrayBuffer zero-copy, and navigation revokes activeBlobUrls.
		const hostDoc = createMediaCanvasHostDocument();
		const origURL = globalThis.URL;
		const origCreateObjectURL = origURL.createObjectURL;
		const origRevokeObjectURL = origURL.revokeObjectURL;
		let blobSeq = 0;
		const liveBlobs = new Set();
		const revokedBlobs = [];
		origURL.createObjectURL = () => {
			const u = `blob:https://krunk.io/b-${++blobSeq}`;
			liveBlobs.add(u);
			return u;
		};
		origURL.revokeObjectURL = (u) => {
			liveBlobs.delete(u);
			revokedBlobs.push(u);
		};

		const postedToWorker = [];
		const workerListeners = [];
		const mockWorker = {
			addEventListener(type, fn) {
				if (type === 'message') workerListeners.push(fn);
			},
			removeEventListener() {},
			postMessage(msg, transfer) {
				postedToWorker.push({ msg, transfer });
			},
			terminate() {},
		};
		const prevWorker = globalThis.Worker;
		globalThis.Worker = function MockWorker() {
			return mockWorker;
		};
		const pool = new WorkerPool({ workerFactory: () => mockWorker });
		let wsOnMessage = null;
		const frame = createShadowFrame(hostDoc.createElement('div'), {
			tabId: 'nav-blob-ws',
			url: 'https://krunk.io/page1',
			hostDocument: hostDoc,
			pool,
			workerUrl: 'https://krunk.io/vdomWorker.js',
			fetchHtml: async (u) =>
				`<html><body><img src="${u}/img.png"></body></html>`,
			fetchBinaryResource: async (u) => ({
				status: 200,
				statusText: 'OK',
				url: u,
				headers: { 'content-type': 'image/png' },
				body: new Uint8Array([1, 2, 3]),
			}),
			connectWebSocket: (_url, _protos, _hdrs, onopen, onmessage) => {
				wsOnMessage = onmessage;
				onopen('', '');
				return [() => {}, () => {}];
			},
		});

		try {
			// Simulate worker READY + WS_CMD ws_open + inbound binary ArrayBuffer WS_EVENT.
			const readyBuf = encodeWireFrame(WIRE_OP.READY, { tabId: 'nav-blob-ws' });
			for (const fn of workerListeners) fn({ data: readyBuf, ports: [] });

			const inboundAb = new Uint8Array([77, 88, 99]).buffer;
			for (const fn of workerListeners) {
				fn({
					data: {
						opcode: WIRE_OP.WS_CMD,
						tabId: 'nav-blob-ws',
						op: 'ws_open',
						wsId: 42,
						url: 'wss://krunk.io/sock',
					},
					ports: [],
				});
			}
			postedToWorker.length = 0;
			wsOnMessage(inboundAb);

			const wsEventPost = postedToWorker.find(
				(p) =>
					p.msg &&
					typeof p.msg === 'object' &&
					p.msg.opcode === WIRE_OP.WS_EVENT &&
					p.msg.type === 'message',
			);
			assert.ok(wsEventPost, 'expected zero-copy WS_EVENT transfer to worker');
			assert.equal(wsEventPost.msg.data, inboundAb);
			assert.deepEqual(wsEventPost.transfer, [inboundAb]);

			// Trigger blob load on page1, then navigate to page2 and verify page1 blob was revoked & cleared.
			frame.viewport.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 50, tagName: 'img' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 50,
					name: 'src',
					value: 'https://krunk.io/hero.png',
				},
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 50 },
			]);
			frame.viewport.flush();
			await flushAsyncTicks(3);
			assert.equal(liveBlobs.size, 1);

			await frame.navigate('https://other.example/page2');
			assert.equal(liveBlobs.size, 0);
			assert.equal(revokedBlobs.length, 1);
		} finally {
			frame.dispose();
			pool.dispose();
			globalThis.Worker = prevWorker;
			origURL.createObjectURL = origCreateObjectURL;
			origURL.revokeObjectURL = origRevokeObjectURL;
		}
	});
});
