import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-parity-test-'));

async function loadBundledModule(entrySource, fileName) {
	const outPath = path.join(tmpDir, fileName);
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: REPO_ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outPath,
		external: ['node:*'],
	});
	assert.equal(result.errors.length, 0);
	return import(pathToFileURL(outPath).href);
}

test.after(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('uploadListeners skips native unload registration when disallowed by policy', async () => {
	const mod = await loadBundledModule(
		`export { trackUploadListeners } from './src/inject/uploadListeners.ts';`,
		'uploadListeners.mjs',
	);

	function runCase(featureAllowed, permissionsAllowed) {
		const calls = [];
		let reportCalls = 0;
		class FakeEventTarget {
			addEventListener(...args) {
				calls.push(['add', ...args]);
			}
			removeEventListener(...args) {
				calls.push(['remove', ...args]);
			}
		}
		const fakeGlobal = {
			EventTarget: FakeEventTarget,
			AbortSignal,
			document: {
				featurePolicy: { allowsFeature: () => featureAllowed },
				permissionsPolicy: { allowsFeature: () => permissionsAllowed },
			},
		};
		const proxyModule = {
			wrapFunction(orig, handler) {
				return function (...args) {
					return handler(orig, this, args);
				};
			},
		};
		mod.trackUploadListeners(fakeGlobal, proxyModule, () => {
			reportCalls++;
		});
		const target = new FakeEventTarget();
		target.addEventListener('unload', () => {});
		target.addEventListener('pagehide', () => {});
		return { calls, reportCalls };
	}

	const blockedByFeature = runCase(false, true);
	assert.equal(blockedByFeature.calls.length, 1);
	assert.equal(blockedByFeature.calls[0][1], 'pagehide');
	assert.equal(blockedByFeature.reportCalls, 0);

	const blockedByPermissions = runCase(true, false);
	assert.equal(blockedByPermissions.calls.length, 1);
	assert.equal(blockedByPermissions.calls[0][1], 'pagehide');
	assert.equal(blockedByPermissions.reportCalls, 0);

	const allowed = runCase(true, true);
	assert.equal(allowed.calls.length, 2);
	assert.equal(allowed.calls[0][1], 'unload');
	assert.equal(allowed.reportCalls, 1);
});

test('StompRealm compartmentGlobal exposes intrinsic descriptors, ownKeys, receiver, and ES2025 intrinsics', async () => {
	const mod = await loadBundledModule(
		`export { StompRealm } from './src/realm/StompRealm.ts';`,
		'stompRealm.mjs',
	);
	const realm = new mod.StompRealm({
		origin: 'https://example.test',
		url: 'https://example.test/',
		isolationMode: 'compartment',
	});
	try {
		const res = JSON.parse(
			realm.evaluate(`
			const arrayDesc = Object.getOwnPropertyDescriptor(globalThis, 'Array');
			const selfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
			const keys = Reflect.ownKeys(globalThis);
			Object.defineProperty(globalThis, '__rxTest', {
				configurable: true,
				get() { return this === globalThis; },
			});
			const rxOk = globalThis.__rxTest;
			JSON.stringify({
				hasArrayDesc: Boolean(arrayDesc && arrayDesc.value === Array),
				hasSelfDesc: Boolean(selfDesc && selfDesc.value === globalThis),
				hasArrayInKeys: keys.includes('Array'),
				hasWindowInKeys: keys.includes('window'),
				rxOk,
				es2025Matches: ['Float16Array', 'Iterator', 'SuppressedError', 'DisposableStack', 'AsyncDisposableStack'],
			});
		`),
		);
		assert.equal(res.hasArrayDesc, true);
		assert.equal(res.hasSelfDesc, true);
		assert.equal(res.hasArrayInKeys, true);
		assert.equal(res.hasWindowInKeys, true);
		assert.equal(res.rxOk, true);

		for (const name of res.es2025Matches) {
			if (globalThis[name] !== undefined) {
				assert.equal(
					realm.evaluate(`globalThis.${name} === undefined`),
					false,
					`Expected ${name} to be exposed in StompRealm`,
				);
			}
		}
	} finally {
		realm.dispose();
	}
});

test('WorkerBrowserParityApis removes Temporal stub, isolates realms, supports scheduler delay/signal, and rejects fake EME', async () => {
	const mod = await loadBundledModule(
		`export { installWorkerBrowserParityApis } from './src/vdom/WorkerBrowserParityApis.ts';`,
		'browserParity.mjs',
	);
	const targetA = { navigator: {}, EventTarget };
	const targetB = { navigator: {}, EventTarget };
	mod.installWorkerBrowserParityApis({
		target: targetA,
		currentUrl: () => 'https://example.test/',
		navigatorObj: targetA.navigator,
	});
	mod.installWorkerBrowserParityApis({
		target: targetB,
		currentUrl: () => 'https://example.test/',
		navigatorObj: targetB.navigator,
	});

	assert.equal('Temporal' in targetA, false);
	assert.notEqual(targetA.scheduler, targetB.scheduler);
	assert.notEqual(
		targetA.documentPictureInPicture,
		targetB.documentPictureInPicture,
	);

	// scheduler.postTask respects delay and abort signal
	const ac = new AbortController();
	const abortedTask = targetA.scheduler.postTask(() => 'should-not-run', {
		delay: 100,
		signal: ac.signal,
	});
	ac.abort(new Error('cancelled'));
	await assert.rejects(abortedTask, /cancelled/);

	const delayedTask = await targetA.scheduler.postTask(() => 'ok', {
		delay: 10,
	});
	assert.equal(delayedTask, 'ok');

	// requestMediaKeySystemAccess rejects cleanly with NotSupportedError
	await assert.rejects(
		targetA.navigator.requestMediaKeySystemAccess('com.widevine.alpha', [
			{ initDataTypes: ['cenc'] },
		]),
		(err) => err && err.name === 'NotSupportedError',
	);
});

test('WorkerGraphicsMediaApis MSE, Canvas2D hasInstance, readback, IDL handlers, and WebGL LRU pool', async () => {
	const mod = await loadBundledModule(
		`export {
			VirtualMediaSource,
			VirtualSourceBufferList,
			VirtualEventSource,
			installWorkerGraphicsMediaApis,
		} from './src/vdom/WorkerGraphicsMediaApis.ts';
		export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
		'graphicsMedia.mjs',
	);

	const { VirtualMediaSource, VirtualSourceBufferList, VirtualEventSource } =
		mod;

	// MSE MIME validation
	assert.equal(VirtualMediaSource.isTypeSupported('video/mp4'), false);
	assert.equal(VirtualMediaSource.isTypeSupported('audio/mp4'), false);
	assert.equal(VirtualMediaSource.isTypeSupported('video/webm'), false);
	assert.equal(VirtualMediaSource.isTypeSupported('audio/ogg'), false);
	assert.equal(
		VirtualMediaSource.isTypeSupported('video/mp4; profiles="isom"'),
		false,
	);
	assert.equal(
		VirtualMediaSource.isTypeSupported(
			'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
		),
		true,
	);
	assert.equal(VirtualMediaSource.isTypeSupported('audio/mpeg'), true);
	assert.equal(
		VirtualMediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"'),
		false,
	);
	assert.equal(
		VirtualMediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"'),
		false,
	);
	assert.equal(
		VirtualMediaSource.isTypeSupported('audio/mp4; codecs="ac-3"'),
		false,
	);
	assert.equal(
		VirtualMediaSource.isTypeSupported('audio/mp4; codecs="ec-3"'),
		false,
	);
	assert.equal(
		VirtualMediaSource.isTypeSupported('audio/mp4; codecs="alac"'),
		false,
	);

	// IDL on* handlers fire once with ev.target === instance
	const ms = new VirtualMediaSource();
	let msTarget = null;
	let msCount = 0;
	ms.onsourceended = (ev) => {
		msTarget = ev.target;
		msCount++;
	};
	ms.endOfStream();
	assert.equal(msCount, 1);
	assert.equal(msTarget, ms);

	const sbl = new VirtualSourceBufferList();
	let sblTarget = null;
	let sblCount = 0;
	sbl.onaddsourcebuffer = (ev) => {
		sblTarget = ev.target;
		sblCount++;
	};
	sbl._add({});
	assert.equal(sblCount, 1);
	assert.equal(sblTarget, sbl);

	const esProtoDesc = Object.getOwnPropertyDescriptor(
		VirtualEventSource.prototype,
		'onmessage',
	);
	assert.equal(typeof esProtoDesc?.get, 'function');
	assert.equal(typeof esProtoDesc?.set, 'function');

	// Fake OffscreenCanvas to test readback, ctx.canvas binding, hasInstance, and WebGL LRU pool
	const lostIds = [];
	let nextGlId = 1;
	const origOffscreen = globalThis.OffscreenCanvas;
	class FakeOffscreenCanvas {
		constructor(w, h) {
			this.width = w;
			this.height = h;
			this._ctx = null;
		}
		getContext(type) {
			if (type === '2d') {
				this._ctx = {
					[Symbol.toStringTag]: 'OffscreenCanvasRenderingContext2D',
					getImageData: () => ({
						data: new Uint8ClampedArray(this.width * this.height * 4).fill(255),
					}),
				};
				return this._ctx;
			}
			if (type === 'webgl' || type === 'webgl2') {
				const id = nextGlId++;
				this._ctx = {
					id,
					getExtension(name) {
						if (name === 'WEBGL_lose_context') {
							return {
								loseContext() {
									lostIds.push(id);
								},
							};
						}
						return null;
					},
				};
				return this._ctx;
			}
			return null;
		}
		async convertToBlob(opts) {
			return new Blob(['pixel-data'], { type: opts?.type ?? 'image/png' });
		}
		transferToImageBitmap() {
			return { width: this.width, height: this.height, marker: 'native-bmp' };
		}
	}
	globalThis.OffscreenCanvas = FakeOffscreenCanvas;

	try {
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const target = { document: doc, navigator: {} };
		const handle = mod.installWorkerGraphicsMediaApis(target, {
			url: 'https://example.test/',
			origin: 'https://example.test',
		});

		const c2dEl = new target.HTMLCanvasElement(2, 2);
		const ctx2d = c2dEl.getContext('2d');
		assert.equal(ctx2d instanceof target.CanvasRenderingContext2D, true);
		assert.equal(ctx2d.canvas, c2dEl);
		assert.ok(c2dEl.toDataURL().startsWith('data:image/png;base64,'));
		const blob = await c2dEl.convertToBlob({ type: 'image/png' });
		assert.equal(await blob.text(), 'pixel-data');
		const cbBlob = await new Promise((resolve) => c2dEl.toBlob(resolve));
		assert.equal(await cbBlob.text(), 'pixel-data');
		assert.equal(c2dEl.transferToImageBitmap().marker, 'native-bmp');

		const cTransfer = new target.HTMLCanvasElement(4, 4);
		const osc = cTransfer.transferControlToOffscreen();
		assert.equal(osc.width, 4);
		assert.throws(() => cTransfer.transferControlToOffscreen());

		// WebGL LRU pool max 12 active contexts + dispose loss
		const glCanvases = [];
		for (let i = 0; i < 14; i++) {
			const c = new target.HTMLCanvasElement(4, 4);
			const gl = c.getContext('webgl');
			assert.equal(gl.canvas, c);
			glCanvases.push({ c, gl });
		}
		assert.equal(lostIds.includes(1), true);
		assert.equal(lostIds.includes(2), true);
		handle.dispose();
		assert.equal(lostIds.length, 14);
	} finally {
		if (origOffscreen === undefined) {
			delete globalThis.OffscreenCanvas;
		} else {
			globalThis.OffscreenCanvas = origOffscreen;
		}
	}
});

test('WorkerDomBridge history.state, #hash nav, fetch normalization, XHR, WS, observers, cookieJar, and no double onmessage', async () => {
	const mod = await loadBundledModule(
		`export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
		export { VirtualDocument, VirtualElement } from './src/vdom/VirtualDOM.ts';
		export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';`,
		'workerDomBridge.mjs',
	);

	const doc = new mod.VirtualDocument({ url: 'https://example.test/app' });
	const styleEngine = new mod.ScopedStyleEngine('t1');
	const target = { EventTarget };
	const navCalls = [];
	const fetchCalls = [];
	const wsSent = [];
	let wsEventListener = null;

	const bridge = mod.installWorkerDomGlobals(target, {
		doc,
		styleEngine,
		url: 'https://example.test/app',
		origin: 'https://example.test',
		devicePixelRatio: 2,
		onNavigate: (u) => navCalls.push(u),
		binaryFetchFn: async (url, init) => {
			fetchCalls.push({ url, init });
			if (url.endsWith('/hang')) {
				return new Promise(() => {});
			}
			if (url.endsWith('/204')) {
				return {
					status: 204,
					statusText: 'No Content',
					url,
					headers: {},
					body: new Uint8Array(0),
				};
			}
			if (url.endsWith('/doc')) {
				const bytes = new TextEncoder().encode(
					'<html><body><p id="x">hi</p></body></html>',
				);
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'text/html' },
					body: bytes,
				};
			}
			return {
				status: 200,
				statusText: 'OK',
				url,
				headers: { 'content-type': 'text/plain' },
				body: new TextEncoder().encode('ok'),
			};
		},
		wsBridge: {
			open: () => {},
			send: (_id, data) => wsSent.push(data),
			close: () => {},
			onEvent: (cb) => {
				wsEventListener = cb;
				return () => {
					wsEventListener = null;
				};
			},
		},
	});

	try {
		// history.state referential identity
		target.history.pushState({ page: 1 }, '', '/app?p=1');
		const s1 = target.history.state;
		const s2 = target.history.state;
		assert.equal(s1, s2);
		assert.deepEqual(s1, { page: 1 });

		// Same-document #hash navigation avoids onNavigate full reload
		let hashEvents = 0;
		let popEvents = 0;
		target.addEventListener('hashchange', () => hashEvents++);
		target.addEventListener('popstate', () => popEvents++);
		target.location.href = '#sec1';
		target.location.assign('#sec2');
		target.location.replace('#sec3');
		assert.equal(navCalls.length, 0);
		assert.equal(hashEvents, 3);
		assert.equal(popEvents, 3);
		assert.equal(target.location.hash, '#sec3');

		// fetch() body Content-Type, case-insensitive headers, request flags, abort reason
		const params = new URLSearchParams({ a: '1', b: '2' });
		await target.fetch('/form', {
			method: 'POST',
			body: params,
			credentials: 'include',
			redirect: 'manual',
			mode: 'cors',
			referrer: 'https://example.test/ref',
			referrerPolicy: 'no-referrer',
		});
		assert.match(
			fetchCalls[0].init.headers['content-type'],
			/application\/x-www-form-urlencoded/,
		);
		assert.equal(fetchCalls[0].init.credentials, 'include');
		assert.equal(fetchCalls[0].init.redirect, 'manual');
		assert.equal(fetchCalls[0].init.mode, 'cors');
		assert.equal(fetchCalls[0].init.referrer, 'https://example.test/ref');
		assert.equal(fetchCalls[0].init.referrerPolicy, 'no-referrer');

		const fd = new FormData();
		fd.append('k', 'v');
		await target.fetch('/upload', {
			method: 'POST',
			body: fd,
		});
		assert.match(
			fetchCalls[1].init.headers['content-type'],
			/multipart\/form-data; boundary=/,
		);

		const blob = new Blob(['hello'], { type: 'application/custom' });
		await target.fetch('/blob', {
			method: 'POST',
			headers: { 'Content-Type': 'application/override' },
			body: blob,
		});
		assert.equal(
			fetchCalls[2].init.headers['Content-Type'],
			'application/override',
		);

		const customReason = new Error('custom-abort-reason');
		const ac = new AbortController();
		const hangPromise = target.fetch('/hang', { signal: ac.signal });
		ac.abort(customReason);
		await assert.rejects(hangPromise, (err) => err === customReason);

		// BridgeResponse null-body status 204
		const r204 = await target.fetch('/204');
		assert.equal(r204.body, null);

		// BridgeURL.parse & BridgeRequest.clone
		assert.equal(target.URL.parse('not a url'), null);
		assert.equal(
			target.URL.parse('/x', 'https://example.test').href,
			'https://example.test/x',
		);
		const req = new target.Request('/clone-me', { method: 'POST', body: 'hi' });
		const clonedReq = req.clone();
		assert.ok(clonedReq instanceof target.Request);

		// BridgeXMLHttpRequest IDL handlers, ProgressEvent, document responseType
		const xhr = new target.XMLHttpRequest();
		let xhrLoadEvent = null;
		xhr.onload = (ev) => {
			xhrLoadEvent = ev;
		};
		xhr.responseType = 'document';
		xhr.open('GET', '/doc');
		await new Promise((resolve, reject) => {
			xhr.addEventListener('loadend', resolve);
			xhr.addEventListener('error', reject);
			xhr.send();
		});
		assert.equal(xhrLoadEvent.target, xhr);
		assert.equal(xhrLoadEvent instanceof target.ProgressEvent, true);
		assert.ok(xhr.responseXML);
		assert.equal(xhr.responseXML.getElementById('x')?.textContent, 'hi');

		// BridgeWebSocket IDL handlers, trusted events, serialized blob send
		const ws = new target.WebSocket('wss://example.test/ws');
		let wsOpenEv = null;
		ws.onopen = (ev) => {
			wsOpenEv = ev;
		};
		wsEventListener({ wsId: ws._wsId, type: 'open' });
		assert.equal(wsOpenEv.target, ws);
		assert.equal(wsOpenEv.isTrusted, true);
		ws.send(new Blob(['first']));
		ws.send('second');
		assert.equal(ws.bufferedAmount > 0, true);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(ws.bufferedAmount, 0);
		assert.equal(new TextDecoder().decode(wsSent[0]), 'first');
		assert.equal(wsSent[1], 'second');

		// BridgeResizeObserver devicePixelContentBoxSize
		const htmlEl = doc.documentElement ?? doc.createElement('html');
		if (!doc.documentElement) doc.appendChild(htmlEl);
		const bodyEl = doc.body ?? doc.createElement('body');
		if (!doc.body) htmlEl.appendChild(bodyEl);
		const roTarget = doc.createElement('div');
		bodyEl.appendChild(roTarget);
		const roEntry = await new Promise((resolve) => {
			const ro = new target.ResizeObserver((entries) => {
				ro.disconnect();
				resolve(entries[0]);
			});
			ro.observe(roTarget);
		});
		assert.ok(Array.isArray(roEntry.devicePixelContentBoxSize));
		assert.equal(roEntry.devicePixelContentBoxSize.length, 1);

		// BridgeIntersectionObserver sorted thresholds & range check
		const io = new target.IntersectionObserver(() => {}, {
			threshold: [1, 0.25, 0.5],
		});
		assert.deepEqual(io.thresholds, [0.25, 0.5, 1]);
		assert.throws(
			() => new target.IntersectionObserver(() => {}, { threshold: 1.5 }),
			RangeError,
		);

		// No double window.onmessage firing
		let msgCount = 0;
		target.onmessage = () => {
			msgCount++;
		};
		bridge.dispatchMessage({ hello: true }, 'https://example.test');
		assert.equal(msgCount, 1);

		// cookieJar + getUrl wired to cookieStore
		target.document.cookie = 'sid=abc123; path=/';
		const gotCookie = await target.cookieStore.get('sid');
		assert.equal(gotCookie?.value, 'abc123');
	} finally {
		bridge.dispose();
	}
});

test('vdomWorker static contracts: STOMP_WASM_MODULES order, cleanupSignal, _markPendingRemovedDestroyedOnHost, 11 media prefs, decodeAudioData 15000ms', () => {
	const vdomWorkerSrc = fs.readFileSync(
		path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	const graphicsSrc = fs.readFileSync(
		path.join(REPO_ROOT, 'src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);

	// STOMP_WASM_MODULES handled before __stompTabId lookup
	const dispatchIdx = vdomWorkerSrc.indexOf('function dispatchWorkerMessage(');
	const wasmCheckIdx = vdomWorkerSrc.indexOf(
		"type === 'STOMP_WASM_MODULES'",
		dispatchIdx,
	);
	const tabLookupIdx = vdomWorkerSrc.indexOf(
		"'__stompTabId' in raw",
		dispatchIdx,
	);
	assert.ok(wasmCheckIdx > dispatchIdx && wasmCheckIdx < tabLookupIdx);

	// cleanupSignal invoked on FETCH_STREAM_END and FETCH_STREAM_ERROR
	const streamEndIdx = vdomWorkerSrc.indexOf(
		"customKind === 'FETCH_STREAM_END'",
	);
	const streamErrIdx = vdomWorkerSrc.indexOf(
		"customKind === 'FETCH_STREAM_ERROR'",
	);
	assert.ok(
		vdomWorkerSrc
			.slice(streamEndIdx, streamErrIdx)
			.includes('cleanupSignal?.()'),
	);
	assert.ok(
		vdomWorkerSrc
			.slice(streamErrIdx, streamErrIdx + 700)
			.includes('cleanupSignal?.()'),
	);

	// _markPendingRemovedDestroyedOnHost called in flushMutations
	assert.ok(vdomWorkerSrc.includes('_markPendingRemovedDestroyedOnHost()'));

	// All 11 media preferences present in evaluateMediaQuery
	const evalMqIdx = vdomWorkerSrc.indexOf('private evaluateMediaQuery(');
	const evalMqBody = vdomWorkerSrc.slice(evalMqIdx, evalMqIdx + 1200);
	for (const pref of [
		'colorScheme',
		'reducedMotion',
		'forcedColors',
		'prefersContrast',
		'prefersReducedTransparency',
		'invertedColors',
		'colorGamut',
		'hover',
		'anyHover',
		'pointer',
		'anyPointer',
	]) {
		assert.ok(evalMqBody.includes(pref), `Missing media pref ${pref}`);
	}

	// AudioContext.decodeAudioData timeout raised to 15000ms
	assert.ok(graphicsSrc.includes('}, 15000);'));
	assert.ok(!graphicsSrc.includes('}, 250);'));
});
