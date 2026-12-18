import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wbd-combined.mjs`;
await esbuild.build({
	stdin: {
		contents: `
export { installWorkerGraphicsMediaApis } from './src/vdom/WorkerGraphicsMediaApis.ts';
export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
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
const {
	installWorkerGraphicsMediaApis,
	VirtualDocument,
	ScopedStyleEngine,
	installWorkerDomGlobals,
	ViewportHost,
} = await import(pathToFileURL(bundlePath).href);

function createBridgeTarget(url, origin, extra = {}) {
	const doc = new VirtualDocument(url);
	const styleEngine = new ScopedStyleEngine(doc);
	const target = {};
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine,
		url,
		origin,
		...extra,
	});
	return { target, doc, styleEngine, handle };
}

function createMockViewportEnv(origin = { left: 100, top: 50 }) {
	const makeListenerStore = () => {
		const map = new Map();
		return {
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				let list = map.get(type);
				if (!list) {
					list = [];
					map.set(type, list);
				}
				list.push({ fn, capture });
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const list = map.get(type);
				if (!list) return;
				const idx = list.findIndex(
					(entry) => entry.fn === fn && entry.capture === capture,
				);
				if (idx >= 0) list.splice(idx, 1);
			},
			dispatch(type, ev, captureFilter) {
				const list = map.get(type);
				if (!list) return;
				for (const entry of list.slice()) {
					if (captureFilter !== undefined && entry.capture !== captureFilter) {
						continue;
					}
					entry.fn(ev);
				}
			},
			listenerCount(type) {
				return (map.get(type) ?? []).length;
			},
		};
	};

	const makeStyle = () => {
		const props = new Map();
		return {
			setProperty(k, v) {
				props.set(String(k), String(v));
			},
			removeProperty(k) {
				props.delete(String(k));
			},
			getPropertyValue(k) {
				return props.get(String(k)) ?? '';
			},
			get cssText() {
				return Array.from(props.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
		};
	};

	const makeEl = (tag) => {
		const attrs = new Map();
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			localName: tag.toLowerCase(),
			className: '',
			textContent: '',
			style: makeStyle(),
			parentNode: null,
			childNodes: [],
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			setAttribute(k, v) {
				attrs.set(String(k), String(v));
			},
			getAttribute(k) {
				return attrs.get(String(k)) ?? null;
			},
			removeAttribute(k) {
				attrs.delete(String(k));
			},
			hasAttribute(k) {
				return attrs.has(String(k));
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = this;
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx >= 0) this.childNodes.splice(idx, 0, child);
				else this.childNodes.push(child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx >= 0) {
					this.childNodes.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
			getBoundingClientRect() {
				return {
					left: origin.left,
					top: origin.top,
					x: origin.left,
					y: origin.top,
					width: 800,
					height: 600,
					right: origin.left + 800,
					bottom: origin.top + 600,
				};
			},
		};
		return el;
	};

	const shadowListeners = makeListenerStore();
	const docListeners = makeListenerStore();

	const shadowRoot = {
		...makeEl('shadow-root'),
		nodeType: 11,
		adoptedStyleSheets: [],
		addEventListener: shadowListeners.addEventListener,
		removeEventListener: shadowListeners.removeEventListener,
		_dispatch: shadowListeners.dispatch,
		_listenerCount: shadowListeners.listenerCount,
	};

	const hostDoc = {
		pointerLockElement: null,
		fullscreenElement: null,
		activeElement: null,
		body: makeEl('body'),
		head: makeEl('head'),
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (text) => ({
			nodeType: 3,
			textContent: String(text),
			parentNode: null,
		}),
		createComment: (text) => ({
			nodeType: 8,
			textContent: String(text),
			parentNode: null,
		}),
		addEventListener: docListeners.addEventListener,
		removeEventListener: docListeners.removeEventListener,
		_dispatch: docListeners.dispatch,
		_listenerCount: docListeners.listenerCount,
	};

	const hostEl = {
		...makeEl('div'),
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	const frames = new Map();
	let nextFrameId = 1;
	const scheduleFrame = (cb) => {
		const id = nextFrameId++;
		frames.set(id, cb);
		return id;
	};
	const cancelFrame = (id) => {
		frames.delete(id);
	};
	const flushFrames = () => {
		const pending = Array.from(frames.values());
		frames.clear();
		for (const cb of pending) cb();
	};

	return {
		hostEl,
		hostDoc,
		shadowRoot,
		makeEl,
		flushFrames,
		scheduleFrame,
		cancelFrame,
	};
}

function makeEventObj(type, props = {}) {
	let defaultPrevented = false;
	let propagationStopped = false;
	return {
		type,
		bubbles: true,
		cancelable: true,
		...props,
		get defaultPrevented() {
			return defaultPrevented;
		},
		get propagationStopped() {
			return propagationStopped;
		},
		preventDefault() {
			defaultPrevented = true;
		},
		stopPropagation() {
			propagationStopped = true;
		},
	};
}

test('CompressionStream and DecompressionStream stay native when available', async () => {
	const target = {};
	installWorkerGraphicsMediaApis(target, {
		url: 'https://www.instagram.com/',
		origin: 'https://www.instagram.com',
	});

	assert.equal(typeof globalThis.CompressionStream, 'function');
	assert.equal(typeof globalThis.DecompressionStream, 'function');
	assert.equal(target.CompressionStream, globalThis.CompressionStream);
	assert.equal(target.DecompressionStream, globalThis.DecompressionStream);

	const payload = new TextEncoder().encode('hello instagram native streams!');
	const source = new ReadableStream({
		start(controller) {
			controller.enqueue(payload);
			controller.close();
		},
	});
	const roundTripped = source
		.pipeThrough(new target.CompressionStream('gzip'))
		.pipeThrough(new target.DecompressionStream('gzip'));
	const reader = roundTripped.getReader();
	const chunks = [];
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
	let offset = 0;
	for (const c of chunks) {
		merged.set(c, offset);
		offset += c.byteLength;
	}
	assert.equal(
		new TextDecoder().decode(merged),
		'hello instagram native streams!',
	);

	// When native constructors are absent, fall back to virtual implementations.
	const savedComp = globalThis.CompressionStream;
	const savedDecomp = globalThis.DecompressionStream;
	try {
		delete globalThis.CompressionStream;
		delete globalThis.DecompressionStream;
		const fallbackTarget = {};
		installWorkerGraphicsMediaApis(fallbackTarget, {
			url: 'https://www.instagram.com/',
			origin: 'https://www.instagram.com',
		});
		assert.equal(typeof fallbackTarget.CompressionStream, 'function');
		assert.equal(typeof fallbackTarget.DecompressionStream, 'function');
		assert.notEqual(fallbackTarget.CompressionStream, savedComp);
		assert.notEqual(fallbackTarget.DecompressionStream, savedDecomp);
	} finally {
		globalThis.CompressionStream = savedComp;
		globalThis.DecompressionStream = savedDecomp;
	}
});

test('VirtualElement.dataset inherits DOMStringMap/Object.prototype cleanly', () => {
	const doc = new VirtualDocument('https://example.com/');
	const el = doc.createElement('div');
	el.setAttribute('data-foo', 'bar');
	el.setAttribute('data-baz-qux', '123');
	el.setAttribute('data-empty', '');

	assert.equal(el.dataset.foo, 'bar');
	assert.equal(el.dataset.bazQux, '123');
	assert.equal(el.dataset.empty, '');
	assert.equal(el.dataset.missing, undefined);

	// eslint-disable-next-line no-prototype-builtins
	assert.equal(el.dataset.hasOwnProperty('foo'), true);
	// eslint-disable-next-line no-prototype-builtins
	assert.equal(el.dataset.hasOwnProperty('empty'), true);
	// eslint-disable-next-line no-prototype-builtins
	assert.equal(el.dataset.hasOwnProperty('missing'), false);
	assert.equal(Object.prototype.hasOwnProperty.call(el.dataset, 'foo'), true);
	assert.equal(
		Object.prototype.hasOwnProperty.call(el.dataset, 'missing'),
		false,
	);
	assert.equal(
		Object.prototype.hasOwnProperty.call(el.dataset, 'hasOwnProperty'),
		false,
	);
	assert.equal('hasOwnProperty' in el.dataset, true);
	assert.equal('foo' in el.dataset, true);
	assert.equal('missing' in el.dataset, false);
	assert.equal(
		Object.prototype.toString.call(el.dataset),
		'[object DOMStringMap]',
	);
	assert.equal(el.dataset.toString(), '[object DOMStringMap]');
	assert.deepEqual(Object.keys(el.dataset), ['foo', 'bazQux', 'empty']);

	el.dataset.fooBar = 'ok';
	assert.equal(el.getAttribute('data-foo-bar'), 'ok');
	delete el.dataset.foo;
	assert.equal(el.hasAttribute('data-foo'), false);
	// eslint-disable-next-line no-prototype-builtins
	assert.equal(el.dataset.hasOwnProperty('foo'), false);
});

test('WebAssembly.instantiateStreaming reads from a clone so fallback reads stay usable', async () => {
	const { target, handle } = createBridgeTarget(
		'https://discord.com/app',
		'https://discord.com',
	);
	try {
		const guestWasm = target.WebAssembly;
		assert.equal(typeof guestWasm?.instantiateStreaming, 'function');

		// 1. Failing native Response (invalid wasm bytes): bodyUsed must stay false.
		const badBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
		const badRes = new Response(badBytes, {
			status: 200,
			headers: { 'content-type': 'application/wasm' },
		});
		await assert.rejects(() => guestWasm.instantiateStreaming(badRes));
		assert.equal(badRes.bodyUsed, false);
		const fallbackBytes = new Uint8Array(await badRes.arrayBuffer());
		assert.deepEqual(fallbackBytes, badBytes);

		// 2. Valid minimal wasm module: Response remains readable afterwards too.
		const validBytes = new Uint8Array([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		]);
		const validRes = new Response(validBytes, {
			status: 200,
			headers: { 'content-type': 'application/wasm' },
		});
		const inst = await guestWasm.instantiateStreaming(validRes);
		assert.ok(inst.module instanceof WebAssembly.Module);
		assert.ok(inst.instance instanceof WebAssembly.Instance);
		assert.equal(validRes.bodyUsed, false);
		assert.deepEqual(new Uint8Array(await validRes.arrayBuffer()), validBytes);

		// 3. BridgeResponse with live ReadableStream: clone tees cleanly on failure.
		const { target: liveTarget, handle: liveHandle } = createBridgeTarget(
			'https://discord.com/app',
			'https://discord.com',
			{
				binaryFetchFn: async () => ({
					status: 200,
					statusText: 'OK',
					url: 'https://discord.com/assets/libdiscore.wasm',
					headers: [['content-type', 'application/wasm']],
					bodyStream: new ReadableStream({
						start(controller) {
							controller.enqueue(badBytes);
							controller.close();
						},
					}),
				}),
			},
		);
		try {
			const bridgeRes = await liveTarget.fetch(
				'https://discord.com/assets/libdiscore.wasm',
			);
			await assert.rejects(() =>
				liveTarget.WebAssembly.instantiateStreaming(bridgeRes),
			);
			assert.equal(bridgeRes.bodyUsed, false);
			assert.deepEqual(new Uint8Array(await bridgeRes.arrayBuffer()), badBytes);
		} finally {
			liveHandle.dispose();
		}
	} finally {
		handle.dispose();
	}
});

test('Puzzle-slider drag, dragstart prevention, pointer capture, and touch drag work end-to-end', () => {
	const env = createMockViewportEnv({ left: 100, top: 50 });
	const mediaCommands = [];
	const forwardedToHost = [];

	// eslint-disable-next-line prefer-const
	let host;
	const { handle: bridge } = createBridgeTarget(
		'https://www.tiktok.com/verify',
		'https://www.tiktok.com',
		{
			mediaBridge: {
				sendMediaCommand(cmd) {
					mediaCommands.push(cmd);
					host.handleMediaCommand(cmd);
				},
				onMediaEvent() {
					return () => {};
				},
				createAudioContext() {
					return null;
				},
			},
		},
	);

	host = new ViewportHost(env.hostEl, {
		instanceId: 'tiktok-test',
		hostDocument: env.hostDoc,
		baseUrl: 'https://www.tiktok.com/verify',
		scheduleFrame: env.scheduleFrame,
		cancelFrame: env.cancelFrame,
		onEvent(ev) {
			forwardedToHost.push(ev);
			bridge.handleForwardedEvent(ev);
		},
	});

	try {
		const doc = bridge.document;
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const knob = doc.createElement('div');
		knob.setAttribute('class', 'slider-knob');
		const puzzleImg = doc.createElement('img');
		puzzleImg.setAttribute('alt', 'puzzle piece');
		const draggableEl = doc.createElement('div');
		draggableEl.setAttribute('draggable', 'true');
		const otherEl = doc.createElement('div');
		body.appendChild(knob);
		body.appendChild(puzzleImg);
		body.appendChild(draggableEl);
		body.appendChild(otherEl);

		// Mirror virtual nodes into the host shadow tree using matching nodeIds.
		const hostKnob = env.makeEl('div');
		let nativeCaptureCalls = 0;
		let nativeReleaseCalls = 0;
		hostKnob.setPointerCapture = (id) => {
			nativeCaptureCalls += 1;
			// Simulate NotFoundError on synthetic pointer IDs to ensure try/catch safety.
			throw new Error(`NotFoundError: invalid pointer ${id}`);
		};
		hostKnob.releasePointerCapture = () => {
			nativeReleaseCalls += 1;
		};
		const hostPuzzleImg = env.makeEl('img');
		const hostDraggable = env.makeEl('div');
		hostDraggable.setAttribute('draggable', 'true');
		const hostOther = env.makeEl('div');

		host.nodes.set(knob.nodeId, hostKnob);
		host.nodeIds.set(hostKnob, knob.nodeId);
		host.nodes.set(puzzleImg.nodeId, hostPuzzleImg);
		host.nodeIds.set(hostPuzzleImg, puzzleImg.nodeId);
		host.nodes.set(draggableEl.nodeId, hostDraggable);
		host.nodeIds.set(hostDraggable, draggableEl.nodeId);
		host.nodes.set(otherEl.nodeId, hostOther);
		host.nodeIds.set(hostOther, otherEl.nodeId);
		env.shadowRoot.appendChild(hostKnob);
		env.shadowRoot.appendChild(hostPuzzleImg);
		env.shadowRoot.appendChild(hostDraggable);
		env.shadowRoot.appendChild(hostOther);

		// 1. dragstart prevented for puzzle <img> and knob, preserved for draggable="true".
		const imgDrag = makeEventObj('dragstart', { target: hostPuzzleImg });
		env.shadowRoot._dispatch('dragstart', imgDrag, true);
		assert.equal(imgDrag.defaultPrevented, true);

		const knobDrag = makeEventObj('dragstart', { target: hostKnob });
		env.shadowRoot._dispatch('dragstart', knobDrag, true);
		assert.equal(knobDrag.defaultPrevented, true);

		const explicitDrag = makeEventObj('dragstart', { target: hostDraggable });
		env.shadowRoot._dispatch('dragstart', explicitDrag, true);
		assert.equal(explicitDrag.defaultPrevented, false);

		// 2. Mouse drag outside knob & outside viewport.
		const mouseLog = [];
		knob.addEventListener('mousedown', (e) =>
			mouseLog.push({ type: e.type, x: e.clientX, y: e.clientY }),
		);
		knob.addEventListener('mousemove', (e) =>
			mouseLog.push({
				type: e.type,
				x: e.clientX,
				y: e.clientY,
				buttons: e.buttons,
			}),
		);
		knob.addEventListener('mouseup', (e) =>
			mouseLog.push({ type: e.type, x: e.clientX, y: e.clientY }),
		);

		env.shadowRoot._dispatch(
			'mousedown',
			makeEventObj('mousedown', {
				target: hostKnob,
				clientX: 120,
				clientY: 80,
				button: 0,
				buttons: 1,
			}),
			false,
		);
		// Move outside viewport (hostDoc only).
		env.hostDoc._dispatch(
			'mousemove',
			makeEventObj('mousemove', {
				target: env.hostDoc.body,
				clientX: 960,
				clientY: 110,
				movementX: 840,
				movementY: 30,
				buttons: 1,
			}),
			true,
		);
		env.flushFrames();
		env.hostDoc._dispatch(
			'mouseup',
			makeEventObj('mouseup', {
				target: env.hostDoc.body,
				clientX: 960,
				clientY: 110,
				button: 0,
				buttons: 0,
			}),
			true,
		);
		assert.deepEqual(mouseLog, [
			{ type: 'mousedown', x: 20, y: 30 },
			{ type: 'mousemove', x: 860, y: 60, buttons: 1 },
			{ type: 'mouseup', x: 860, y: 60 },
		]);

		// After mouseup, hostDoc mousemove must not be forwarded.
		const countAfterUp = forwardedToHost.length;
		env.hostDoc._dispatch(
			'mousemove',
			makeEventObj('mousemove', {
				target: env.hostDoc.body,
				clientX: 500,
				clientY: 200,
				buttons: 0,
			}),
			true,
		);
		env.flushFrames();
		assert.equal(forwardedToHost.length, countAfterUp);

		// 3. setPointerCapture / releasePointerCapture retargeting + events.
		const ptrLog = [];
		knob.addEventListener('gotpointercapture', (e) => {
			ptrLog.push({
				type: e.type,
				pointerId: e.pointerId,
				captured: knob.hasPointerCapture(e.pointerId),
			});
		});
		knob.addEventListener('lostpointercapture', (e) => {
			ptrLog.push({
				type: e.type,
				pointerId: e.pointerId,
				captured: knob.hasPointerCapture(e.pointerId),
			});
		});
		knob.addEventListener('pointermove', (e) => {
			ptrLog.push({
				type: e.type,
				pointerId: e.pointerId,
				pointerType: e.pointerType,
				isPrimary: e.isPrimary,
				x: e.clientX,
				y: e.clientY,
				buttons: e.buttons,
			});
		});
		knob.addEventListener('pointerup', (e) => {
			ptrLog.push({
				type: e.type,
				pointerId: e.pointerId,
				x: e.clientX,
				y: e.clientY,
			});
		});

		knob.setPointerCapture(7);
		assert.equal(nativeCaptureCalls, 1);
		assert.deepEqual(mediaCommands[0], {
			op: 'SET_POINTER_CAPTURE',
			nodeId: knob.nodeId,
			pointerId: 7,
		});

		// Move over another element and outside viewport with pointerId 7.
		env.hostDoc._dispatch(
			'pointermove',
			makeEventObj('pointermove', {
				target: hostOther,
				pointerId: 7,
				pointerType: 'mouse',
				isPrimary: true,
				clientX: 250,
				clientY: 95,
				pageX: 250,
				pageY: 95,
				screenX: 350,
				screenY: 145,
				movementX: 10,
				movementY: 2,
				buttons: 1,
				button: -1,
			}),
			true,
		);
		env.flushFrames();
		env.hostDoc._dispatch(
			'pointerup',
			makeEventObj('pointerup', {
				target: env.hostDoc.body,
				pointerId: 7,
				pointerType: 'mouse',
				isPrimary: true,
				clientX: 280,
				clientY: 95,
				buttons: 0,
				button: 0,
			}),
			true,
		);

		assert.equal(nativeReleaseCalls, 1);
		assert.equal(knob.hasPointerCapture(7), false);
		assert.deepEqual(ptrLog, [
			{ type: 'gotpointercapture', pointerId: 7, captured: true },
			{
				type: 'pointermove',
				pointerId: 7,
				pointerType: 'mouse',
				isPrimary: true,
				x: 150,
				y: 45,
				buttons: 1,
			},
			{ type: 'pointerup', pointerId: 7, x: 180, y: 45 },
			{ type: 'lostpointercapture', pointerId: 7, captured: false },
		]);

		// Subsequent pointermove on hostDoc must not be forwarded.
		const countAfterPtrUp = forwardedToHost.length;
		env.hostDoc._dispatch(
			'pointermove',
			makeEventObj('pointermove', {
				target: env.hostDoc.body,
				pointerId: 7,
				clientX: 400,
				clientY: 200,
			}),
			true,
		);
		env.flushFrames();
		assert.equal(forwardedToHost.length, countAfterPtrUp);

		// 4. Touch drag on hostDoc forwards touches/targetTouches/changedTouches cleanly.
		const touchLog = [];
		for (const t of ['touchstart', 'touchmove', 'touchend']) {
			knob.addEventListener(t, (e) => {
				touchLog.push({
					type: e.type,
					touchesLen: e.touches.length,
					changedX: e.changedTouches[0]?.clientX,
					changedY: e.changedTouches[0]?.clientY,
				});
			});
		}
		const tStartPt = {
			identifier: 1,
			target: hostKnob,
			clientX: 130,
			clientY: 70,
			pageX: 130,
			pageY: 70,
		};
		const tMovePt = {
			identifier: 1,
			target: hostKnob,
			clientX: 240,
			clientY: 72,
			pageX: 240,
			pageY: 72,
		};
		env.shadowRoot._dispatch(
			'touchstart',
			makeEventObj('touchstart', {
				target: hostKnob,
				touches: [tStartPt],
				targetTouches: [tStartPt],
				changedTouches: [tStartPt],
			}),
			true,
		);
		env.hostDoc._dispatch(
			'touchmove',
			makeEventObj('touchmove', {
				target: env.hostDoc.body,
				touches: [tMovePt],
				targetTouches: [tMovePt],
				changedTouches: [tMovePt],
			}),
			true,
		);
		env.hostDoc._dispatch(
			'touchend',
			makeEventObj('touchend', {
				target: env.hostDoc.body,
				touches: [],
				targetTouches: [],
				changedTouches: [tMovePt],
			}),
			true,
		);
		assert.deepEqual(touchLog, [
			{ type: 'touchstart', touchesLen: 1, changedX: 30, changedY: 20 },
			{ type: 'touchmove', touchesLen: 1, changedX: 140, changedY: 22 },
			{ type: 'touchend', touchesLen: 0, changedX: 140, changedY: 22 },
		]);

		// Subsequent touchmove after touchend must not be forwarded.
		const countAfterTouchEnd = forwardedToHost.length;
		env.hostDoc._dispatch(
			'touchmove',
			makeEventObj('touchmove', {
				target: env.hostDoc.body,
				touches: [tMovePt],
				targetTouches: [tMovePt],
				changedTouches: [tMovePt],
			}),
			true,
		);
		assert.equal(forwardedToHost.length, countAfterTouchEnd);

		// Dispose removes all doc listeners we added.
		host.dispose();
		for (const evt of [
			'pointerup',
			'pointercancel',
			'touchmove',
			'touchend',
			'touchcancel',
		]) {
			assert.equal(
				env.hostDoc._listenerCount(evt),
				0,
				`expected ${evt} doc listener to be removed on dispose`,
			);
		}
		assert.equal(
			env.shadowRoot._listenerCount('dragstart'),
			0,
			'expected dragstart shadow listener to be removed on dispose',
		);
	} finally {
		host.dispose();
		bridge.dispose();
	}
});
