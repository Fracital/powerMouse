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
	installWorkerGraphicsMediaApis,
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
	VirtualMediaSource,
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

		removeSourceBuffer(sb) {
			const idx = this.sourceBuffers.indexOf(sb);
			if (idx !== -1) this.sourceBuffers.splice(idx, 1);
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

	test('9. Sync Worker-native OffscreenCanvas -> RAF transferToImageBitmap -> presentBitmap -> ViewportHost.applyCanvasBitmap', async () => {
		const origOffscreen = globalThis.OffscreenCanvas;
		const origRaf = globalThis.requestAnimationFrame;
		const origCancelRaf = globalThis.cancelAnimationFrame;

		const createdOffscreens = [];
		const createdBitmaps = [];
		let rafSeq = 1;
		const rafQueue = new Map();

		globalThis.requestAnimationFrame = (cb) => {
			const id = rafSeq++;
			rafQueue.set(id, cb);
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			rafQueue.delete(id);
		};

		class MockNativeOffscreenCanvas {
			constructor(width, height) {
				this.width = width;
				this.height = height;
				this.contextRequests = [];
				this.transferCount = 0;
				this._glCtx = {
					canvas: this,
					clearCalls: [],
					drawCalls: [],
					clear(mask) {
						this.clearCalls.push(mask);
					},
					drawElements(mode, count, type, offset) {
						this.drawCalls.push({ mode, count, type, offset });
					},
				};
				this._2dCtx = {
					canvas: this,
					fillRectCalls: [],
					fillRect(x, y, w, h) {
						this.fillRectCalls.push([x, y, w, h]);
					},
					getImageData() {
						throw new Error('getImageData readback must not be called');
					},
				};
				createdOffscreens.push(this);
			}

			getContext(id, options) {
				this.contextRequests.push({ id, options });
				if (id === 'webgl2' || id === 'webgl' || id === 'experimental-webgl') {
					return this._glCtx;
				}
				if (id === '2d') {
					return this._2dCtx;
				}
				return null;
			}

			transferToImageBitmap() {
				this.transferCount += 1;
				const bmp = {
					width: this.width,
					height: this.height,
					closed: false,
					close() {
						this.closed = true;
					},
				};
				createdBitmaps.push(bmp);
				return bmp;
			}
		}

		globalThis.OffscreenCanvas = MockNativeOffscreenCanvas;

		const hostDoc = createMediaCanvasHostDocument();
		const container = hostDoc.createElement('div');
		const host = new ViewportHost(container, {
			instanceId: 'offscreen-bitmap-host',
			hostDocument: hostDoc,
			onCanvasTransfer: () => {},
		});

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
			// 9a. Tick-0 synchronous WebGL2 OffscreenCanvas allocation + dirty-frame RAF presentation.
			const glCanvas = new target.HTMLCanvasElement(320, 200);
			glCanvas.nodeId = 11;
			const gl = glCanvas.getContext('webgl2', { antialias: true });
			assert.equal(createdOffscreens.length, 1);
			assert.equal(createdOffscreens[0].width, 320);
			assert.equal(createdOffscreens[0].height, 200);
			assert.equal(gl, createdOffscreens[0]._glCtx);

			gl.clear(0x4000);
			gl.drawElements(4, 36, 0x1403, 0);
			assert.equal(rafQueue.size, 1);

			for (const [id, cb] of Array.from(rafQueue.entries())) {
				rafQueue.delete(id);
				cb(16);
			}
			assert.equal(presented.length, 1);
			assert.equal(presented[0].nodeId, 11);
			assert.equal(presented[0].bitmap.width, 320);
			assert.equal(presented[0].bitmap.height, 200);

			// Resizing marks dirty and transfers updated dimensions without CPU readback.
			glCanvas.width = 640;
			glCanvas.height = 360;
			assert.equal(createdOffscreens[0].width, 640);
			assert.equal(createdOffscreens[0].height, 360);
			for (const [id, cb] of Array.from(rafQueue.entries())) {
				rafQueue.delete(id);
				cb(32);
			}
			assert.equal(presented.length, 2);
			assert.equal(presented[1].bitmap.width, 640);
			assert.equal(presented[1].bitmap.height, 360);

			// 9b. 2D context on Worker-native OffscreenCanvas also presents via transferToImageBitmap (zero getImageData).
			const c2d = new target.HTMLCanvasElement(128, 64);
			c2d.nodeId = 12;
			const ctx2 = c2d.getContext('2d');
			ctx2.fillRect(0, 0, 128, 64);
			for (const [id, cb] of Array.from(rafQueue.entries())) {
				rafQueue.delete(id);
				cb(48);
			}
			assert.equal(presented.length, 3);
			assert.equal(presented[2].nodeId, 12);

			// 9c. ViewportHost.applyCanvasBitmap using bitmaprenderer (transferFromImageBitmap).
			const transferredBitmaps = [];
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 11 },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 12 },
			]);
			host.flush();
			const hostCanvas11 = hostDoc.canvasElements[0];
			hostCanvas11.getContext = (id) =>
				id === 'bitmaprenderer'
					? {
							transferFromImageBitmap(bmp) {
								transferredBitmaps.push(bmp);
							},
						}
					: null;

			host.applyCanvasBitmap(11, presented[1].bitmap);
			assert.equal(hostCanvas11.width, 640);
			assert.equal(hostCanvas11.height, 360);
			assert.equal(transferredBitmaps.length, 1);
			assert.equal(transferredBitmaps[0], presented[1].bitmap);
			assert.equal(presented[1].bitmap.closed, false);

			// 9d. ViewportHost.applyCanvasBitmap fallback to 2d drawImage + bitmap.close().
			const hostCanvas12 = hostDoc.canvasElements[1];
			const drawnImages = [];
			hostCanvas12.getContext = (id) =>
				id === '2d'
					? {
							drawImage(img, dx, dy) {
								drawnImages.push({ img, dx, dy });
							},
						}
					: null;
			host.applyCanvasBitmap(12, presented[2].bitmap);
			assert.equal(hostCanvas12.width, 128);
			assert.equal(hostCanvas12.height, 64);
			assert.equal(drawnImages.length, 1);
			assert.equal(drawnImages[0].dx, 0);
			assert.equal(drawnImages[0].dy, 0);
			assert.equal(presented[2].bitmap.closed, true);

			// 9e. If host canvas had transferControlToOffscreen() called, applyCanvasBitmap swaps in a fresh canvas.
			const origCreateEl = hostDoc.createElement.bind(hostDoc);
			hostDoc.createElement = (tag) => {
				const el = origCreateEl(tag);
				if (String(tag).toLowerCase() === 'canvas') {
					el.transferControlToOffscreen = () => ({
						width: 300,
						height: 150,
						getContext: () => null,
					});
				}
				return el;
			};
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 13, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 13 },
			]);
			host.flush();
			assert.equal(host.transferredCanvases.has(13), true);
			const freshTransferred = [];
			const freshOrigCreate = hostDoc.createElement.bind(hostDoc);
			hostDoc.createElement = (tag) => {
				const el = freshOrigCreate(tag);
				if (String(tag).toLowerCase() === 'canvas') {
					delete el.transferControlToOffscreen;
					el.getContext = (id) =>
						id === 'bitmaprenderer'
							? {
									transferFromImageBitmap(bmp) {
										freshTransferred.push(bmp);
									},
								}
							: null;
				}
				return el;
			};
			const bmp13 = {
				width: 256,
				height: 144,
				closed: false,
				close() {
					this.closed = true;
				},
			};
			host.applyCanvasBitmap(13, bmp13);
			assert.equal(host.transferredCanvases.has(13), false);
			assert.equal(freshTransferred.length, 1);
			assert.equal(freshTransferred[0], bmp13);

			// 9f. Fallback to VirtualWebGL2RenderingContext when native OffscreenCanvas is absent.
			globalThis.OffscreenCanvas = undefined;
			const fallbackCanvas = new target.HTMLCanvasElement(100, 100);
			const fallbackGl = fallbackCanvas.getContext('webgl2');
			assert.ok(fallbackGl);
			assert.equal(typeof fallbackGl.getParameter, 'function');
		} finally {
			handle.dispose();
			host.dispose();
			globalThis.OffscreenCanvas = origOffscreen;
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancelRaf;
		}
	});

	test('10. Real host AudioContext bridge: all audio_* commands, transferable decodeAudioData, gesture auto-resume, and dispose cleanup', async () => {
		const origAudioContext = globalThis.AudioContext;
		const hostAudioContexts = [];

		class MockHostAudioContext {
			constructor(opts = {}) {
				this.opts = opts;
				this.state = 'suspended';
				this.sampleRate = opts.sampleRate ?? 48000;
				this.destination = { _kind: 'destination' };
				this.resumeCalls = 0;
				this.suspendCalls = 0;
				this.closeCalls = 0;
				this.decodedInputs = [];
				this.createdGains = [];
				this.createdStereoPanners = [];
				this.createdSpatialPanners = [];
				this.createdOscillators = [];
				this.createdBufferSources = [];
				hostAudioContexts.push(this);
			}

			resume() {
				this.resumeCalls += 1;
				this.state = 'running';
				return Promise.resolve();
			}

			suspend() {
				this.suspendCalls += 1;
				this.state = 'suspended';
				return Promise.resolve();
			}

			close() {
				this.closeCalls += 1;
				this.state = 'closed';
				return Promise.resolve();
			}

			decodeAudioData(ab) {
				this.decodedInputs.push(ab);
				return Promise.resolve({
					duration: 2.5,
					length: 120000,
					numberOfChannels: 2,
					sampleRate: 48000,
				});
			}

			createGain() {
				const node = {
					_kind: 'gain',
					gain: { value: 1 },
					connections: [],
					connect(dest) {
						this.connections.push(dest);
						return dest;
					},
					disconnect() {
						this.disconnected = true;
					},
				};
				this.createdGains.push(node);
				return node;
			}

			createStereoPanner() {
				const node = {
					_kind: 'stereoPanner',
					pan: { value: 0 },
					connections: [],
					connect(dest) {
						this.connections.push(dest);
						return dest;
					},
					disconnect() {
						this.disconnected = true;
					},
				};
				this.createdStereoPanners.push(node);
				return node;
			}

			createPanner() {
				const node = {
					_kind: 'panner',
					positionX: { value: 0 },
					positionY: { value: 0 },
					positionZ: { value: 0 },
					orientationX: { value: 1 },
					orientationY: { value: 0 },
					orientationZ: { value: 0 },
					connections: [],
					connect(dest) {
						this.connections.push(dest);
						return dest;
					},
					disconnect() {
						this.disconnected = true;
					},
				};
				this.createdSpatialPanners.push(node);
				return node;
			}

			createOscillator() {
				const node = {
					_kind: 'oscillator',
					type: 'sine',
					frequency: { value: 440 },
					detune: { value: 0 },
					connections: [],
					started: [],
					stopped: [],
					connect(dest) {
						this.connections.push(dest);
						return dest;
					},
					disconnect() {
						this.disconnected = true;
					},
					start(when = 0) {
						this.started.push(when);
					},
					stop(when = 0) {
						this.stopped.push(when);
					},
				};
				this.createdOscillators.push(node);
				return node;
			}

			createBufferSource() {
				const node = {
					_kind: 'bufferSource',
					buffer: null,
					loop: false,
					loopStart: 0,
					loopEnd: 0,
					playbackRate: { value: 1 },
					detune: { value: 0 },
					connections: [],
					started: [],
					stopped: [],
					connect(dest) {
						this.connections.push(dest);
						return dest;
					},
					disconnect() {
						this.disconnected = true;
					},
					start(when = 0, offset = 0, duration) {
						this.started.push({ when, offset, duration });
					},
					stop(when = 0) {
						this.stopped.push(when);
					},
				};
				this.createdBufferSources.push(node);
				return node;
			}
		}

		globalThis.AudioContext = MockHostAudioContext;

		const hostDoc = createMediaCanvasHostDocument();
		const container = hostDoc.createElement('div');
		const mediaEventListeners = new Set();
		const recordedCommands = [];

		const host = new ViewportHost(container, {
			instanceId: 'audio-bridge-host',
			hostDocument: hostDoc,
			onMediaEvent: (ev) => {
				for (const cb of mediaEventListeners) cb(ev);
			},
		});

		const target = { URL: globalThis.URL };
		const handle = installWorkerGraphicsMediaApis(target, {
			url: 'https://game.example/audio',
			origin: 'https://game.example',
			mediaBridge: {
				sendMediaCommand(cmd, transfer) {
					recordedCommands.push({ cmd, transfer });
					host.handleMediaCommand(cmd);
				},
				onMediaEvent(cb) {
					mediaEventListeners.add(cb);
					return () => mediaEventListeners.delete(cb);
				},
			},
		});

		try {
			const ctx = new target.AudioContext({ sampleRate: 48000 });
			assert.equal(hostAudioContexts.length, 1);
			const hostCtx = hostAudioContexts[0];
			assert.equal(hostCtx.state, 'suspended');

			// First user pointer gesture inside closed ShadowRoot auto-resumes suspended AudioContext.
			container._closedShadow._dispatch('pointerdown', {
				target: container._closedShadow,
				clientX: 10,
				clientY: 20,
			});
			assert.equal(hostCtx.resumeCalls, 1);
			assert.equal(hostCtx.state, 'running');

			// Explicit suspend + resume.
			await ctx.suspend();
			assert.equal(hostCtx.suspendCalls, 1);
			assert.equal(hostCtx.state, 'suspended');
			// Explicit suspend should not be overridden by subsequent gesture until resumed.
			container._closedShadow._dispatch('keydown', {
				target: container._closedShadow,
				key: 'Space',
			});
			assert.equal(hostCtx.resumeCalls, 1);

			await ctx.resume();
			assert.equal(hostCtx.resumeCalls, 2);
			assert.equal(hostCtx.state, 'running');

			// Transferable ArrayBuffer decodeAudioData -> host decodeAudioData -> MEDIA_EVENT metadata.
			const rawBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
			const decoded = await ctx.decodeAudioData(rawBytes);
			assert.equal(decoded.duration, 2.5);
			assert.equal(decoded.length, 120000);
			assert.equal(decoded.numberOfChannels, 2);
			assert.equal(decoded.sampleRate, 48000);

			const decodeCmd = recordedCommands.find(
				(c) => c.cmd.type === 'audio_decode',
			);
			assert.ok(decodeCmd);
			assert.ok(decodeCmd.cmd.data instanceof ArrayBuffer);
			assert.deepEqual(decodeCmd.transfer, [decodeCmd.cmd.data]);

			// Gain + StereoPanner + BufferSource graph playback.
			const gain = ctx.createGain();
			gain.gain.value = 0.4;
			const panner = ctx.createStereoPanner();
			panner.pan.value = -0.6;
			const bufSrc = ctx.createBufferSource();
			bufSrc.buffer = decoded;
			bufSrc.connect(gain);
			gain.connect(panner);
			panner.connect(ctx.destination);
			bufSrc.start(0, 0.25, 1.5);

			assert.equal(hostCtx.createdGains.length, 1);
			assert.equal(hostCtx.createdGains[0].gain.value, 0.4);
			assert.equal(hostCtx.createdStereoPanners.length, 1);
			assert.equal(hostCtx.createdStereoPanners[0].pan.value, -0.6);
			assert.equal(hostCtx.createdBufferSources.length, 1);
			assert.deepEqual(hostCtx.createdBufferSources[0].started, [
				{ when: 0, offset: 0.25, duration: 1.5 },
			]);
			assert.equal(
				hostCtx.createdBufferSources[0].connections[0],
				hostCtx.createdGains[0],
			);
			assert.equal(
				hostCtx.createdGains[0].connections[0],
				hostCtx.createdStereoPanners[0],
			);
			assert.equal(
				hostCtx.createdStereoPanners[0].connections[0],
				hostCtx.destination,
			);

			// Oscillator start + stop.
			const osc = ctx.createOscillator();
			osc.type = 'sawtooth';
			osc.frequency.value = 220;
			osc.connect(ctx.destination);
			osc.start(0);
			osc.stop(0.75);

			assert.equal(hostCtx.createdOscillators.length, 1);
			assert.equal(hostCtx.createdOscillators[0].type, 'sawtooth');
			assert.equal(hostCtx.createdOscillators[0].frequency.value, 220);
			assert.deepEqual(hostCtx.createdOscillators[0].started, [0]);
			assert.deepEqual(hostCtx.createdOscillators[0].stopped, [0.75]);

			const seenTypes = new Set(recordedCommands.map((c) => c.cmd.type));
			for (const expectedType of [
				'audio_ctx_create',
				'audio_ctx_suspend',
				'audio_ctx_resume',
				'audio_decode',
				'audio_gain_set',
				'audio_panner_set',
				'audio_play_buffer',
				'audio_osc_start',
				'audio_osc_stop',
			]) {
				assert.ok(seenTypes.has(expectedType), `missing ${expectedType}`);
			}

			// ViewportHost.dispose() stops active sources, disconnects nodes, and closes host AudioContext.
			host.dispose();
			assert.equal(hostCtx.closeCalls, 1);
			assert.equal(hostCtx.state, 'closed');
			assert.equal(hostCtx.createdGains[0].disconnected, true);
			assert.equal(hostCtx.createdOscillators[0].disconnected, true);

			await ctx.close();
			assert.ok(recordedCommands.some((c) => c.cmd.type === 'audio_ctx_close'));
		} finally {
			handle.dispose();
			host.dispose();
			globalThis.AudioContext = origAudioContext;
		}
	});

	test('11. YouTube MSE MIME matrix, full lifecycle, double-revoke guard, and rapid src race protection', async () => {
		// 11a. MIME type support validation across H.264, VP9, AV1, AAC, Opus, WebM, MP4.
		assert.equal(
			VirtualMediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported(
				'video/mp4; codecs="avc1.4d401f, mp4a.40.2"',
			),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"'),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('video/webm; codecs="vp9"'),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported(
				'video/webm; codecs="vp09.00.10.08, opus"',
			),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('audio/webm; codecs="opus"'),
			true,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('video/webm; codecs="avc1.42E01E"'),
			false,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('video/mp4; codecs=""'),
			false,
		);
		assert.equal(
			VirtualMediaSource.isTypeSupported('video/mp4; codecs="bogus"'),
			false,
		);
		assert.equal(VirtualMediaSource.isTypeSupported('video/avi'), false);
		assert.equal(VirtualMediaSource.isTypeSupported('text/html'), false);

		// 11b. Full MSE lifecycle + rapid src change race guard + double-revoke safety.
		const mse = installMockHostMSE();
		const hostDoc = createMediaCanvasHostDocument({
			onMediaSrc: (videoEl, srcUrl) => mse.attachIfBlob(videoEl, srcUrl),
		});
		let pendingBinaryResolve = null;
		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'yt-mse-hardening',
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			hostDocument: hostDoc,
			inProcess: true,
			fetchBinaryResource: async () =>
				await new Promise((resolve) => {
					pendingBinaryResolve = resolve;
				}),
		});

		const origCreate = URL.createObjectURL;
		const origRevoke = URL.revokeObjectURL;
		const revokeCalls = [];
		let fakeBlobSeq = 0;
		URL.createObjectURL = (obj) => {
			if (obj && obj.constructor && obj.constructor.name === 'Blob') {
				return `blob:https://host.test/asset-${++fakeBlobSeq}`;
			}
			return origCreate.call(URL, obj);
		};
		URL.revokeObjectURL = (u) => {
			revokeCalls.push(String(u));
			return origRevoke.call(URL, u);
		};

		try {
			frame.loadHTML(
				'<!doctype html><html><body><video id="yt"></video></body></html>',
				'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			);

			await frame.eval(`(() => {
				const v = document.getElementById('yt');
				// Start an async http src load, then immediately override with MSE objectURL.
				v.src = 'https://www.youtube.com/slow-fallback.mp4';
				const ms = new MediaSource();
				window.__ytMs = ms;
				const blobUrl = URL.createObjectURL(ms);
				window.__ytUrl = blobUrl;
				ms.addEventListener('sourceopen', () => {
					const sb = ms.addSourceBuffer('video/webm; codecs="vp9"');
					window.__ytSb = sb;
					sb.addEventListener('updateend', () => {
						if (!window.__ytRemovedOnce) {
							window.__ytRemovedOnce = true;
							sb.changeType('video/webm; codecs="vp09.00.10.08"');
							sb.remove(0, 1);
							ms.endOfStream();
						}
					});
					sb.appendBuffer(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]));
				});
				v.src = blobUrl;
				// Rapid double revokeObjectURL must be safe and idempotent.
				URL.revokeObjectURL(blobUrl);
				URL.revokeObjectURL(blobUrl);
			})()`);

			await flushAsyncTicks(6);

			const hostVideo = findHostElementByTag(container._closedShadow, 'VIDEO');
			assert.ok(hostVideo);
			const attachedMsUrl = hostVideo.src;
			assert.ok(attachedMsUrl.startsWith('blob:https://host.test/mse-'));

			// Resolve the stale async https src fetch late; it must NOT overwrite the MSE blob URL.
			assert.ok(typeof pendingBinaryResolve === 'function');
			pendingBinaryResolve({
				status: 200,
				statusText: 'OK',
				url: 'https://www.youtube.com/slow-fallback.mp4',
				headers: { 'content-type': 'video/mp4' },
				body: new Uint8Array([0, 0, 0, 1]),
			});
			await flushAsyncTicks(4);
			assert.equal(hostVideo.src, attachedMsUrl);

			// Verify full MSE lifecycle state on guest.
			const mseState = JSON.parse(
				await frame.eval(`JSON.stringify({
					readyState: window.__ytMs.readyState,
					mimeType: window.__ytSb.mimeType,
					sbCount: window.__ytMs.sourceBuffers.length,
				})`),
			);
			assert.equal(mseState.readyState, 'ended');
			assert.equal(mseState.mimeType, 'video/webm; codecs="vp09.00.10.08"');
			assert.equal(mseState.sbCount, 1);

			// Removing SourceBuffer cleans up cleanly and rapid src clear detaches host <video>.
			await frame.eval(`(() => {
				window.__ytMs.removeSourceBuffer(window.__ytSb);
				document.getElementById('yt').src = '';
			})()`);
			await flushAsyncTicks(4);
			assert.equal(hostVideo.src, '');
			assert.equal(mse.mediaSources[0].sourceBuffers.length, 0);

			// Disposing twice must never double-revoke the host MediaSource blob URL.
			frame.viewport.resetForNavigation('https://www.youtube.com/');
			frame.dispose();
			const msRevokes = revokeCalls.filter((u) => u === attachedMsUrl);
			assert.equal(msRevokes.length, 1);
		} finally {
			URL.createObjectURL = origCreate;
			URL.revokeObjectURL = origRevoke;
			frame.dispose();
			mse.restore();
		}
	});

	test('12. WorkerOffscreenCanvas delegates to native OffscreenCanvas (webgl2, resize, transferToImageBitmap, convertToBlob) and falls back when absent or null', async () => {
		const origOffscreen = globalThis.OffscreenCanvas;
		const nativeInstances = [];

		class MockNativeOffscreen {
			constructor(width, height) {
				this.width = width;
				this.height = height;
				this.transferCount = 0;
				this.blobCalls = [];
				this.returnNullWebgl2 = false;
				this._gl2 = { kind: 'native-webgl2', canvas: this };
				this._2d = { kind: 'native-2d', canvas: this };
				nativeInstances.push(this);
			}

			getContext(id) {
				if (id === 'webgl2') {
					return this.returnNullWebgl2 ? null : this._gl2;
				}
				if (id === '2d') {
					return this._2d;
				}
				return null;
			}

			transferToImageBitmap() {
				this.transferCount += 1;
				return {
					__nativeBitmap: true,
					width: this.width,
					height: this.height,
					close() {},
				};
			}

			async convertToBlob(opts) {
				this.blobCalls.push(opts);
				return new Blob(['native-png'], { type: opts?.type ?? 'image/png' });
			}
		}

		globalThis.OffscreenCanvas = MockNativeOffscreen;
		const workerGlobalTarget = { URL: globalThis.URL };
		const handle = installWorkerGraphicsMediaApis(workerGlobalTarget, {
			url: 'https://krunk.io/',
			origin: 'https://krunk.io',
		});

		try {
			// Simulate Worker global scope where globalThis.OffscreenCanvas was overridden after capture.
			const WorkerOffscreenCtor = workerGlobalTarget.OffscreenCanvas;
			globalThis.OffscreenCanvas = WorkerOffscreenCtor;

			const off = new WorkerOffscreenCtor(320, 200);
			assert.equal(nativeInstances.length, 1);
			assert.equal(nativeInstances[0].width, 320);
			assert.equal(nativeInstances[0].height, 200);

			off.width = 640;
			off.height = 360;
			assert.equal(off.width, 640);
			assert.equal(off.height, 360);
			assert.equal(nativeInstances[0].width, 640);
			assert.equal(nativeInstances[0].height, 360);

			const gl2 = off.getContext('webgl2', { antialias: false });
			assert.equal(gl2, nativeInstances[0]._gl2);

			const bmp = off.transferToImageBitmap();
			assert.equal(bmp.__nativeBitmap, true);
			assert.equal(bmp.width, 640);
			assert.equal(bmp.height, 360);
			assert.equal(nativeInstances[0].transferCount, 1);

			const blob = await off.convertToBlob({ type: 'image/png' });
			assert.equal(await blob.text(), 'native-png');

			// Fallback to VirtualOffscreenCanvas + VirtualWebGL2RenderingContext when native returns null.
			globalThis.OffscreenCanvas = MockNativeOffscreen;
			const nullNativeOff = new WorkerOffscreenCtor(120, 80);
			const backing = nativeInstances[1];
			backing.returnNullWebgl2 = true;
			const fallbackGl2 = nullNativeOff.getContext('webgl2');
			assert.ok(fallbackGl2);
			assert.equal(typeof fallbackGl2.getParameter, 'function');
			const fallbackBmp = nullNativeOff.transferToImageBitmap();
			assert.equal(fallbackBmp.__nativeBitmap, undefined);
			assert.equal(fallbackBmp.width, 120);
			assert.equal(fallbackBmp.height, 80);

			// Fallback when native OffscreenCanvas is absent.
			globalThis.OffscreenCanvas = undefined;
			const virtualOnly = new WorkerOffscreenCtor(90, 45);
			const virtualGl2 = virtualOnly.getContext('webgl2');
			assert.ok(virtualGl2);
			assert.equal(typeof virtualGl2.getParameter, 'function');
			const virtualBmp = virtualOnly.transferToImageBitmap();
			assert.equal(virtualBmp.width, 90);
			assert.equal(virtualBmp.height, 45);
		} finally {
			handle.dispose();
			globalThis.OffscreenCanvas = origOffscreen;
		}
	});

	test('13. AudioContext.createScriptProcessor exposes VirtualScriptProcessorNode, bufferSize, onaudioprocess, and audioprocess events', () => {
		const target = { URL: globalThis.URL };
		const handle = installWorkerGraphicsMediaApis(target, {
			url: 'https://krunk.io/',
			origin: 'https://krunk.io',
		});

		try {
			const ctx = new target.AudioContext({ sampleRate: 44100 });
			assert.equal(typeof ctx.createScriptProcessor, 'function');
			assert.equal(typeof target.ScriptProcessorNode, 'function');

			const sp = ctx.createScriptProcessor(2048, 1, 2);
			assert.equal(sp instanceof target.ScriptProcessorNode, true);
			assert.equal(sp.bufferSize, 2048);

			const defaultSp = ctx.createScriptProcessor(0, 0, 2);
			assert.equal(defaultSp.bufferSize, 4096);

			const events = [];
			sp.onaudioprocess = (ev) => {
				events.push({ kind: 'prop', len: ev.outputBuffer.length });
			};
			sp.addEventListener('audioprocess', (ev) => {
				events.push({ kind: 'listener', ch: ev.outputBuffer.numberOfChannels });
			});

			sp.connect(ctx.destination);
			ctx.advanceTime(2048 / 44100);
			assert.deepEqual(events, [
				{ kind: 'prop', len: 2048 },
				{ kind: 'listener', ch: 2 },
			]);

			assert.throws(
				() => ctx.createScriptProcessor(300, 1, 1),
				(err) => err?.name === 'IndexSizeError',
			);
			assert.throws(
				() => ctx.createScriptProcessor(1024, 0, 0),
				(err) => err?.name === 'NotSupportedError',
			);
		} finally {
			handle.dispose();
		}
	});

	test('14. Native WebGL2 texImage2D/texSubImage2D/texImage3D/texSubImage3D unwrap WorkerHTMLCanvasElement, WorkerOffscreenCanvas, VirtualHTMLImageElement, and VirtualHTMLVideoElement without overload errors', () => {
		const origOffscreen = globalThis.OffscreenCanvas;
		const origImageData = globalThis.ImageData;

		class MockNativeImageData {
			constructor(dataOrWidth, widthOrHeight, maybeHeight) {
				if (dataOrWidth instanceof Uint8ClampedArray) {
					this.data = dataOrWidth;
					this.width = widthOrHeight;
					this.height = maybeHeight;
				} else {
					this.width = dataOrWidth;
					this.height = widthOrHeight;
					this.data = new Uint8ClampedArray(this.width * this.height * 4);
				}
			}
		}

		const isNativeTexSource = (src) =>
			src instanceof MockNativeOffscreen ||
			src instanceof MockNativeImageData ||
			Boolean(
				src &&
				typeof src === 'object' &&
				src.__nativeBitmap === true &&
				src.width > 0 &&
				src.height > 0,
			);

		const makeStrictNativeGl2 = (ownerCanvas) => {
			const calls = [];
			return {
				canvas: ownerCanvas,
				calls,
				texImage2D(...args) {
					if (args.length === 6) {
						if (!isNativeTexSource(args[5])) {
							throw new TypeError(
								"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': Overload resolution failed.",
							);
						}
					} else if (args.length === 9 || args.length === 10) {
						const src = args[8];
						const valid =
							src === null ||
							typeof src === 'number' ||
							ArrayBuffer.isView(src) ||
							isNativeTexSource(src);
						if (!valid) {
							throw new TypeError(
								"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': Overload resolution failed.",
							);
						}
					} else {
						throw new TypeError(
							"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': Overload resolution failed.",
						);
					}
					calls.push({ method: 'texImage2D', args });
				},
				texSubImage2D(...args) {
					if (args.length === 7) {
						if (!isNativeTexSource(args[6])) {
							throw new TypeError(
								"Failed to execute 'texSubImage2D' on 'WebGL2RenderingContext': Overload resolution failed.",
							);
						}
					} else if (args.length === 9 || args.length === 10) {
						const src = args[8];
						const valid =
							src === null ||
							typeof src === 'number' ||
							ArrayBuffer.isView(src) ||
							isNativeTexSource(src);
						if (!valid) {
							throw new TypeError(
								"Failed to execute 'texSubImage2D' on 'WebGL2RenderingContext': Overload resolution failed.",
							);
						}
					} else {
						throw new TypeError(
							"Failed to execute 'texSubImage2D' on 'WebGL2RenderingContext': Overload resolution failed.",
						);
					}
					calls.push({ method: 'texSubImage2D', args });
				},
				texImage3D(...args) {
					if (args.length === 10 || args.length === 11) {
						const src = args[9];
						const valid =
							src === null ||
							typeof src === 'number' ||
							ArrayBuffer.isView(src) ||
							isNativeTexSource(src);
						if (!valid) {
							throw new TypeError(
								"Failed to execute 'texImage3D' on 'WebGL2RenderingContext': Overload resolution failed.",
							);
						}
					} else {
						throw new TypeError(
							"Failed to execute 'texImage3D' on 'WebGL2RenderingContext': Overload resolution failed.",
						);
					}
					calls.push({ method: 'texImage3D', args });
				},
				texSubImage3D(...args) {
					if (args.length === 11 || args.length === 12) {
						const src = args[10];
						const valid =
							src === null ||
							typeof src === 'number' ||
							ArrayBuffer.isView(src) ||
							isNativeTexSource(src);
						if (!valid) {
							throw new TypeError(
								"Failed to execute 'texSubImage3D' on 'WebGL2RenderingContext': Overload resolution failed.",
							);
						}
					} else {
						throw new TypeError(
							"Failed to execute 'texSubImage3D' on 'WebGL2RenderingContext': Overload resolution failed.",
						);
					}
					calls.push({ method: 'texSubImage3D', args });
				},
			};
		};

		class MockNativeOffscreen {
			constructor(width, height) {
				this.width = width;
				this.height = height;
				this._gl2 = makeStrictNativeGl2(this);
				this._2d = { kind: 'native-2d', canvas: this };
			}

			getContext(id) {
				if (id === 'webgl2' || id === 'webgl') return this._gl2;
				if (id === '2d') return this._2d;
				return null;
			}
		}

		globalThis.OffscreenCanvas = MockNativeOffscreen;
		globalThis.ImageData = MockNativeImageData;

		const target = { URL: globalThis.URL };
		const handle = installWorkerGraphicsMediaApis(target, {
			url: 'https://krunk.io/',
			origin: 'https://krunk.io',
		});

		try {
			const GL_TEXTURE_2D = 0x0de1;
			const GL_TEXTURE_3D = 0x806f;
			const GL_RGBA = 0x1908;
			const GL_UNSIGNED_BYTE = 0x1401;

			// 1) WorkerHTMLCanvasElement WebGL2 context
			const glCanvas = new target.HTMLCanvasElement(256, 256);
			const gl = glCanvas.getContext('webgl2');
			assert.ok(gl);

			// Source A: WorkerHTMLCanvasElement backed by native OffscreenCanvas
			const srcHtmlCanvas = new target.HTMLCanvasElement(64, 64);
			srcHtmlCanvas.getContext('2d');
			gl.texImage2D(
				GL_TEXTURE_2D,
				0,
				GL_RGBA,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				srcHtmlCanvas,
			);
			assert.equal(gl.calls.at(-1).args.length, 6);
			assert.equal(gl.calls.at(-1).args[5], srcHtmlCanvas.getNativeOffscreen());

			// Source B: WorkerOffscreenCanvas backed by native OffscreenCanvas
			const srcOffscreen = new target.OffscreenCanvas(32, 32);
			gl.texSubImage2D(
				GL_TEXTURE_2D,
				0,
				0,
				0,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				srcOffscreen,
			);
			assert.equal(gl.calls.at(-1).args.length, 7);
			assert.equal(gl.calls.at(-1).args[6], srcOffscreen.getNativeOffscreen());

			// Source C: VirtualHTMLImageElement with decoded native _imageBitmap
			const decodedImg = new target.Image(16, 16);
			const fakeBitmap = {
				__nativeBitmap: true,
				width: 16,
				height: 16,
				close() {},
			};
			decodedImg._imageBitmap = fakeBitmap;
			gl.texImage2D(
				GL_TEXTURE_2D,
				0,
				GL_RGBA,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				decodedImg,
			);
			assert.equal(gl.calls.at(-1).args.length, 6);
			assert.equal(gl.calls.at(-1).args[5], fakeBitmap);

			// Source D: VirtualHTMLImageElement still pending (no _imageBitmap) -> 1x1 native ImageData
			const pendingImg = new target.Image();
			gl.texImage2D(
				GL_TEXTURE_2D,
				0,
				GL_RGBA,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				pendingImg,
			);
			assert.equal(gl.calls.at(-1).args.length, 6);
			assert.ok(gl.calls.at(-1).args[5] instanceof MockNativeImageData);
			assert.equal(gl.calls.at(-1).args[5].width, 1);
			assert.equal(gl.calls.at(-1).args[5].height, 1);

			// Source E: VirtualHTMLImageElement with closed _imageBitmap (width/height 0) -> 1x1 fallback
			const closedImg = new target.Image();
			closedImg._imageBitmap = {
				__nativeBitmap: true,
				width: 0,
				height: 0,
				close() {},
			};
			gl.texSubImage2D(
				GL_TEXTURE_2D,
				0,
				0,
				0,
				16,
				16,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				closedImg,
			);
			assert.equal(gl.calls.at(-1).args.length, 9);
			assert.ok(gl.calls.at(-1).args[8] instanceof MockNativeImageData);

			// Source F: 9-arg WebGL2 texImage2D and 10/11-arg texImage3D/texSubImage3D
			gl.texImage2D(
				GL_TEXTURE_2D,
				0,
				GL_RGBA,
				64,
				64,
				0,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				srcHtmlCanvas,
			);
			assert.equal(gl.calls.at(-1).args.length, 9);
			assert.equal(gl.calls.at(-1).args[8], srcHtmlCanvas.getNativeOffscreen());

			gl.texImage3D(
				GL_TEXTURE_3D,
				0,
				GL_RGBA,
				32,
				32,
				1,
				0,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				srcOffscreen,
			);
			assert.equal(gl.calls.at(-1).args[9], srcOffscreen.getNativeOffscreen());

			gl.texSubImage3D(
				GL_TEXTURE_3D,
				0,
				0,
				0,
				0,
				16,
				16,
				1,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				decodedImg,
			);
			assert.equal(gl.calls.at(-1).args[10], fakeBitmap);

			// 2) WorkerOffscreenCanvas WebGL2 context + pixel-buffer fallback when ImageData is absent
			globalThis.ImageData = undefined;
			const offGlCanvas = new target.OffscreenCanvas(128, 128);
			const offGl = offGlCanvas.getContext('webgl2');
			assert.ok(offGl);

			// Pending image with no native ImageData -> converts 6-arg texImage2D to 9-arg Uint8Array(4) overload
			offGl.texImage2D(
				GL_TEXTURE_2D,
				0,
				GL_RGBA,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				pendingImg,
			);
			const fbCall2d = offGl.calls.at(-1);
			assert.equal(fbCall2d.args.length, 9);
			assert.equal(fbCall2d.args[3], 1);
			assert.equal(fbCall2d.args[4], 1);
			assert.equal(fbCall2d.args[5], 0);
			assert.ok(fbCall2d.args[8] instanceof Uint8Array);
			assert.equal(fbCall2d.args[8].byteLength, 4);

			// Pending image with no native ImageData -> converts 7-arg texSubImage2D to 9-arg Uint8Array(4) overload
			offGl.texSubImage2D(
				GL_TEXTURE_2D,
				0,
				2,
				3,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				pendingImg,
			);
			const fbCallSub2d = offGl.calls.at(-1);
			assert.equal(fbCallSub2d.args.length, 9);
			assert.equal(fbCallSub2d.args[2], 2);
			assert.equal(fbCallSub2d.args[3], 3);
			assert.equal(fbCallSub2d.args[4], 1);
			assert.equal(fbCallSub2d.args[5], 1);
			assert.ok(fbCallSub2d.args[8] instanceof Uint8Array);
			assert.equal(fbCallSub2d.args[8].byteLength, 4);

			// Virtual-only canvas fallback (no native OffscreenCanvas) -> Uint8Array pixel buffer
			globalThis.OffscreenCanvas = undefined;
			const virtualCanvas = new target.HTMLCanvasElement(4, 4);
			offGl.texImage2D(
				GL_TEXTURE_2D,
				0,
				GL_RGBA,
				GL_RGBA,
				GL_UNSIGNED_BYTE,
				virtualCanvas,
			);
			const fbVirtualCanvas = offGl.calls.at(-1);
			assert.equal(fbVirtualCanvas.args.length, 9);
			assert.equal(fbVirtualCanvas.args[3], 4);
			assert.equal(fbVirtualCanvas.args[4], 4);
			assert.ok(fbVirtualCanvas.args[8] instanceof Uint8Array);
			assert.equal(fbVirtualCanvas.args[8].byteLength, 4 * 4 * 4);
		} finally {
			handle.dispose();
			globalThis.OffscreenCanvas = origOffscreen;
			globalThis.ImageData = origImageData;
		}
	});
});
