import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { StompRealm } from '../../dist/realm.mjs';
import {
	bindWorkerDomToRealm,
	createShadowFrame,
	decodeWireFrame,
	encodeWireFrame,
	ScopedStyleEngine,
	VirtualDocument,
	WIRE_OP,
} from '../../dist/vdom.mjs';

const SYNC_DIALOG_BUFFER_BYTES = 65536;
const SYNC_DIALOG_HEADER_BYTES = 64;
const SYNC_DIALOG_IDX_STATE = 0;
const SYNC_DIALOG_IDX_RESULT_LEN = 1;
const SYNC_DIALOG_IDX_TYPE = 2;
const SYNC_DIALOG_STATE_OK = 1;
const SYNC_DIALOG_STATE_CANCEL = 2;
const dialogEncoder = new TextEncoder();

function handleSyncDialogBuffer(dialogBuffer, req, onDialog) {
	const ctrl = new Int32Array(dialogBuffer, 0, 16);
	const payload = new Uint8Array(dialogBuffer, SYNC_DIALOG_HEADER_BYTES);
	const typeCode = req.type === 'confirm' ? 1 : req.type === 'prompt' ? 2 : 0;
	Atomics.store(ctrl, SYNC_DIALOG_IDX_TYPE, typeCode);

	let resultState = SYNC_DIALOG_STATE_CANCEL;
	let resultLen = 0;
	try {
		const rawResult = onDialog ? onDialog(req) : undefined;
		if (req.type === 'alert') {
			resultState = SYNC_DIALOG_STATE_OK;
		} else if (req.type === 'confirm') {
			resultState = rawResult ? SYNC_DIALOG_STATE_OK : SYNC_DIALOG_STATE_CANCEL;
		} else if (rawResult !== null && rawResult !== undefined) {
			const encoded = dialogEncoder.encode(String(rawResult));
			resultLen = Math.min(encoded.byteLength, payload.byteLength);
			payload.set(encoded.subarray(0, resultLen), 0);
			resultState = SYNC_DIALOG_STATE_OK;
		}
	} catch {
		resultState = SYNC_DIALOG_STATE_CANCEL;
		resultLen = 0;
	}
	Atomics.store(ctrl, SYNC_DIALOG_IDX_RESULT_LEN, resultLen);
	Atomics.store(ctrl, SYNC_DIALOG_IDX_STATE, resultState);
	Atomics.notify(ctrl, SYNC_DIALOG_IDX_STATE, 1);
}

function createFakeHostDocument() {
	let idCounter = 0;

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

	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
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
				return attrs.get('class') ?? '';
			},
			set className(v) {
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
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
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
				sr.mode = mode;
				sr.host = node;
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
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
			_dispatch(type, event, capture = false) {
				const key = `${type}:${capture ? 'c' : 'b'}`;
				for (const fn of listeners.get(key) ?? []) {
					fn(event);
				}
			},
		};
		return node;
	}

	return {
		createElement(tag) {
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createComment(text) {
			const n = makeNode(8);
			n.textContent = text;
			return n;
		},
	};
}

function findHostElementByTag(root, tagUpper) {
	if (!root) return null;
	if (root.tagName === tagUpper) return root;
	for (const child of root.childNodes ?? []) {
		const found = findHostElementByTag(child, tagUpper);
		if (found) return found;
	}
	return null;
}

test('native code spoofing and Symbol.toStringTag in StompRealm vm and ShadowFrame', async () => {
	const checkScript = `JSON.stringify((() => {
		function myFn() { return 1; }
		let threwTypeError = false;
		try {
			Function.prototype.toString.call({});
		} catch (err) {
			threwTypeError = err instanceof TypeError;
		}
		return {
			fetchStr: Function.prototype.toString.call(fetch),
			createElementCallStr: Function.prototype.toString.call(document.createElement),
			setTimeoutStr: Function.prototype.toString.call(setTimeout),
			createElementOwnStr: document.createElement.toString(),
			navigatorCtorStr: Navigator.toString(),
			threwTypeError,
			myFnStr: myFn.toString(),
			windowTag: Object.prototype.toString.call(window),
			locationTag: Object.prototype.toString.call(location),
			navigatorTag: Object.prototype.toString.call(navigator),
			identityOk: self === window && window === globalThis,
		};
	})())`;

	// 1a. StompRealm in vm isolation mode with bindWorkerDomToRealm
	const url = 'https://spoof.example/app';
	const doc = new VirtualDocument({ url });
	const styleEngine = new ScopedStyleEngine('spoof-vm');
	const realm = new StompRealm({
		id: 'spoof-vm',
		url,
		origin: 'https://spoof.example',
		isolationMode: 'vm',
	});
	const bridge = bindWorkerDomToRealm(realm, {
		doc,
		styleEngine,
		url,
		origin: 'https://spoof.example',
		fetchFn: async () => new Response('ok', { status: 200 }),
	});
	assert.equal(realm.stats().isolationMode, 'vm');

	const vmResult = JSON.parse(realm.evaluate(checkScript));
	assert.match(vmResult.fetchStr, /\[native code\]/);
	assert.match(vmResult.createElementCallStr, /\[native code\]/);
	assert.match(vmResult.setTimeoutStr, /\[native code\]/);
	assert.match(vmResult.createElementOwnStr, /\[native code\]/);
	assert.match(vmResult.navigatorCtorStr, /\[native code\]/);
	assert.equal(vmResult.threwTypeError, true);
	assert.equal(vmResult.myFnStr.includes('[native code]'), false);
	assert.match(vmResult.myFnStr, /function myFn\(\)\s*\{\s*return 1;\s*\}/);
	assert.equal(vmResult.windowTag, '[object Window]');
	assert.equal(vmResult.locationTag, '[object Location]');
	assert.equal(vmResult.navigatorTag, '[object Navigator]');
	assert.equal(vmResult.identityOk, true);

	bridge.dispose();
	realm.dispose();
	doc.dispose();

	// 1b. In-process ShadowFrame
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'spoof-shadow',
		url: 'https://shadow.example/page',
		hostDocument: hostDoc,
		inProcess: true,
	});
	frame.loadHTML(
		'<html><body><div>ok</div></body></html>',
		'https://shadow.example/page',
	);

	const sfResult = JSON.parse(await frame.eval(checkScript));
	assert.match(sfResult.fetchStr, /\[native code\]/);
	assert.match(sfResult.createElementCallStr, /\[native code\]/);
	assert.match(sfResult.setTimeoutStr, /\[native code\]/);
	assert.match(sfResult.createElementOwnStr, /\[native code\]/);
	assert.match(sfResult.navigatorCtorStr, /\[native code\]/);
	assert.equal(sfResult.threwTypeError, true);
	assert.equal(sfResult.myFnStr.includes('[native code]'), false);
	assert.match(sfResult.myFnStr, /function myFn\(\)\s*\{\s*return 1;\s*\}/);
	assert.equal(sfResult.windowTag, '[object Window]');
	assert.equal(sfResult.locationTag, '[object Location]');
	assert.equal(sfResult.navigatorTag, '[object Navigator]');
	assert.equal(sfResult.identityOk, true);

	frame.dispose();
});

for (const mode of ['vm', 'compartment']) {
	test(`worker stealth hides worker-only globals in ${mode} mode`, () => {
		const url = 'https://stealth.example/view';
		const doc = new VirtualDocument({ url });
		const styleEngine = new ScopedStyleEngine(`stealth-${mode}`);
		const realm = new StompRealm({
			id: `stealth-${mode}`,
			url,
			origin: 'https://stealth.example',
			isolationMode: mode,
		});
		const bridge = bindWorkerDomToRealm(realm, {
			doc,
			styleEngine,
			url,
			origin: 'https://stealth.example',
		});

		assert.equal(realm.stats().isolationMode, mode);

		const probe = JSON.parse(
			realm.evaluate(`JSON.stringify({
				typeofDedicated: typeof DedicatedWorkerGlobalScope,
				typeofWorkerGlobal: typeof WorkerGlobalScope,
				typeofShared: typeof SharedWorkerGlobalScope,
				typeofService: typeof ServiceWorkerGlobalScope,
				typeofWorkerLoc: typeof WorkerLocation,
				typeofWorkerNav: typeof WorkerNavigator,
				typeofImportScripts: typeof importScripts,
				inDedicated: 'DedicatedWorkerGlobalScope' in globalThis,
				descDedicated: Object.getOwnPropertyDescriptor(globalThis, 'DedicatedWorkerGlobalScope'),
			})`),
		);

		assert.equal(probe.typeofDedicated, 'undefined');
		assert.equal(probe.typeofWorkerGlobal, 'undefined');
		assert.equal(probe.typeofShared, 'undefined');
		assert.equal(probe.typeofService, 'undefined');
		assert.equal(probe.typeofWorkerLoc, 'undefined');
		assert.equal(probe.typeofWorkerNav, 'undefined');
		assert.equal(probe.typeofImportScripts, 'undefined');
		assert.equal(probe.inDedicated, false);
		assert.equal(probe.descDedicated, undefined);

		bridge.dispose();
		realm.dispose();
		doc.dispose();
	});
}

test('stack trace sanitization, pushState remapping, and trusted ViewportHost event dispatch', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		url: 'https://app.example/start',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		'<html><body><button id="btn" type="button">Go</button><input id="inp" type="text"></body></html>',
		'https://app.example/start',
	);

	const forbiddenPatterns = [
		'node:vm',
		'vdomWorker',
		'WorkerDomBridge',
		'StompRealm',
		'VirtualDOM',
		'ShadowFrame',
		'dist/vdom.mjs',
		'eval at',
	];

	const initialStack = await frame.eval(`new Error('probe').stack`);
	assert.equal(typeof initialStack, 'string');
	assert.ok(initialStack.includes('https://app.example/start'), initialStack);
	for (const token of forbiddenPatterns) {
		assert.equal(
			initialStack.includes(token),
			false,
			`unexpected internal token "${token}" in stack: ${initialStack}`,
		);
	}

	const afterPush = JSON.parse(
		await frame.eval(`JSON.stringify((() => {
			history.pushState(null, '', '/next-route?x=1');
			return {
				href: location.href,
				stack: new Error('after-push').stack,
			};
		})())`),
	);
	assert.equal(afterPush.href, 'https://app.example/next-route?x=1');
	assert.ok(
		afterPush.stack.includes('https://app.example/next-route?x=1'),
		afterPush.stack,
	);
	for (const token of forbiddenPatterns) {
		assert.equal(
			afterPush.stack.includes(token),
			false,
			`unexpected internal token "${token}" after pushState: ${afterPush.stack}`,
		);
	}

	// Register click and keydown listeners and verify trusted vs untrusted events.
	await frame.eval(`(() => {
		window.__events = [];
		const btn = document.getElementById('btn');
		btn.addEventListener('click', (event) => {
			window.__events.push({
				kind: 'click',
				isTrusted: event.isTrusted,
				timeStamp: event.timeStamp,
				viewIsWindow: event.view === window,
				clientX: event.clientX,
				clientY: event.clientY,
				composedPathLen: Array.isArray(event.composedPath()) ? event.composedPath().length : -1,
				stack: new Error('in-listener').stack,
			});
		});
		const inp = document.getElementById('inp');
		inp.addEventListener('keydown', (event) => {
			window.__events.push({
				kind: 'keydown',
				isTrusted: event.isTrusted,
				timeStamp: event.timeStamp,
				viewIsWindow: event.view === window,
				key: event.key,
				composedPathLen: Array.isArray(event.composedPath()) ? event.composedPath().length : -1,
				stack: new Error('in-keydown').stack,
			});
		});
	})()`);

	const btnHostNode = findHostElementByTag(container._closedShadow, 'BUTTON');
	const inpHostNode = findHostElementByTag(container._closedShadow, 'INPUT');
	assert.ok(btnHostNode);
	assert.ok(inpHostNode);

	const sentBefore = frame.wireStats.framesSent;
	container._closedShadow._dispatch(
		'click',
		{
			target: btnHostNode,
			bubbles: true,
			cancelable: true,
			clientX: 120,
			clientY: 240,
			stopPropagation() {},
		},
		false,
	);
	container._closedShadow._dispatch(
		'keydown',
		{
			target: inpHostNode,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			stopPropagation() {},
		},
		false,
	);
	assert.ok(frame.wireStats.framesSent >= sentBefore + 2);

	const recorded = JSON.parse(
		await frame.eval(`JSON.stringify((() => {
			const btn = document.getElementById('btn');
			const synthetic = new Event('click', { bubbles: true, cancelable: true });
			const syntheticTrustedBefore = synthetic.isTrusted;
			btn.dispatchEvent(synthetic);
			return {
				events: window.__events,
				syntheticTrustedBefore,
			};
		})())`),
	);

	assert.equal(recorded.syntheticTrustedBefore, false);
	assert.equal(recorded.events.length, 3);

	const trustedClick = recorded.events[0];
	assert.equal(trustedClick.kind, 'click');
	assert.equal(trustedClick.isTrusted, true);
	assert.equal(typeof trustedClick.timeStamp, 'number');
	assert.ok(trustedClick.timeStamp > 0);
	assert.equal(trustedClick.viewIsWindow, true);
	assert.equal(trustedClick.clientX, 120);
	assert.equal(trustedClick.clientY, 240);
	assert.ok(trustedClick.composedPathLen >= 2);
	for (const token of [
		'_invokeListeners',
		'dispatchEvent',
		'vdomWorker',
		'node:vm',
	]) {
		assert.equal(
			trustedClick.stack.includes(token),
			false,
			`unexpected token "${token}" in listener stack: ${trustedClick.stack}`,
		);
	}

	const trustedKey = recorded.events[1];
	assert.equal(trustedKey.kind, 'keydown');
	assert.equal(trustedKey.isTrusted, true);
	assert.equal(typeof trustedKey.timeStamp, 'number');
	assert.ok(trustedKey.timeStamp >= trustedClick.timeStamp);
	assert.equal(trustedKey.viewIsWindow, true);
	assert.equal(trustedKey.key, 'Enter');
	assert.ok(trustedKey.composedPathLen >= 2);
	for (const token of [
		'_invokeListeners',
		'dispatchEvent',
		'vdomWorker',
		'node:vm',
	]) {
		assert.equal(
			trustedKey.stack.includes(token),
			false,
			`unexpected token "${token}" in keydown listener stack: ${trustedKey.stack}`,
		);
	}

	const untrustedClick = recorded.events[2];
	assert.equal(untrustedClick.kind, 'click');
	assert.equal(untrustedClick.isTrusted, false);

	frame.dispose();
});

test('in-process ShadowFrame synchronous alert, confirm, and prompt via onDialog', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const seenDialogs = [];

	const frame = createShadowFrame(container, {
		tabId: 'dialog-inproc',
		url: 'https://dialog.example/',
		hostDocument: hostDoc,
		inProcess: true,
		onDialog: (req) => {
			seenDialogs.push(req);
			if (req.type === 'confirm') {
				return req.message === 'sure?';
			}
			if (req.type === 'prompt') {
				return req.message === 'name?' ? 'alice' : null;
			}
			return undefined;
		},
	});
	frame.loadHTML('<html><body></body></html>', 'https://dialog.example/');

	const res = JSON.parse(
		await frame.eval(`JSON.stringify({
			a: alert('hi'),
			cTrue: confirm('sure?'),
			cFalse: confirm('nope?'),
			pCustom: prompt('name?', 'def'),
			pCancel: prompt('cancel-me?', 'def'),
		})`),
	);

	assert.equal(res.a, undefined);
	assert.equal(res.cTrue, true);
	assert.equal(res.cFalse, false);
	assert.equal(res.pCustom, 'alice');
	assert.equal(res.pCancel, null);
	assert.deepEqual(seenDialogs, [
		{ type: 'alert', message: 'hi' },
		{ type: 'confirm', message: 'sure?' },
		{ type: 'confirm', message: 'nope?' },
		{ type: 'prompt', message: 'name?', defaultValue: 'def' },
		{ type: 'prompt', message: 'cancel-me?', defaultValue: 'def' },
	]);

	frame.dispose();
});

test('multi-threaded worker_threads synchronous prompt and confirm over SharedArrayBuffer and Atomics', async () => {
	const vdomHref = pathToFileURL(
		path.resolve(process.cwd(), 'dist/vdom.mjs'),
	).href;
	const workerSource = `
		import { parentPort } from 'node:worker_threads';
		import { VdomWorkerRuntime } from ${JSON.stringify(vdomHref)};
		const runtime = new VdomWorkerRuntime((msg, transfer) => {
			parentPort.postMessage(msg, transfer || []);
		});
		parentPort.on('message', (msg) => {
			runtime.handleMessage(msg);
		});
	`;
	const workerUrl = new URL(
		`data:text/javascript,${encodeURIComponent(workerSource)}`,
	);
	const worker = new Worker(workerUrl);
	const dialogBuffer = new SharedArrayBuffer(SYNC_DIALOG_BUFFER_BYTES);
	const seenDialogs = [];
	const pendingEvals = new Map();
	let readyPromiseResolve;
	const readyPromise = new Promise((resolve) => {
		readyPromiseResolve = resolve;
	});

	worker.on('message', (raw) => {
		const frame = decodeWireFrame(raw);
		if (frame.opcode === WIRE_OP.READY) {
			readyPromiseResolve();
		} else if (frame.opcode === WIRE_OP.EVAL_RESULT) {
			const id = frame.payload.id ?? frame.seq;
			const pending = pendingEvals.get(id);
			if (pending) {
				pendingEvals.delete(id);
				if (frame.payload.error) {
					pending.reject(new Error(String(frame.payload.error)));
				} else {
					pending.resolve(frame.payload.value);
				}
			}
		} else if (frame.opcode === WIRE_OP.SYNC_DIALOG) {
			const req = {
				type: frame.payload.type,
				message: frame.payload.message,
				defaultValue: frame.payload.defaultValue,
			};
			seenDialogs.push(req);
			handleSyncDialogBuffer(dialogBuffer, req, (r) => {
				if (r.type === 'confirm') return r.message === 'ok?';
				if (r.type === 'prompt') {
					return r.message === 'token?' ? 'secret-42' : null;
				}
				return undefined;
			});
		}
	});

	try {
		const initBuf = encodeWireFrame(
			WIRE_OP.INIT,
			{ tabId: 'sab-tab', url: 'https://sab.example/' },
			{ seq: 1 },
		);
		worker.postMessage(initBuf, [initBuf]);
		worker.postMessage({
			type: 'SYNC_DIALOG_INIT',
			tabId: 'sab-tab',
			dialogBuffer,
		});
		await readyPromise;

		const loadBuf = encodeWireFrame(
			WIRE_OP.LOAD_HTML,
			{ html: '<html><body></body></html>', url: 'https://sab.example/' },
			{ seq: 2 },
		);
		worker.postMessage(loadBuf, [loadBuf]);

		const evalResult = JSON.parse(
			await new Promise((resolve, reject) => {
				pendingEvals.set(3, { resolve, reject });
				const evalBuf = encodeWireFrame(
					WIRE_OP.EVAL,
					{
						requestId: 3,
						code: `JSON.stringify((() => {
							const p1 = prompt('token?', 'init');
							const c1 = confirm('ok?');
							const c2 = confirm('no?');
							const p2 = prompt('abort?', 'fallback');
							alert('done');
							return { p1, c1, c2, p2 };
						})())`,
					},
					{ seq: 3 },
				);
				worker.postMessage(evalBuf, [evalBuf]);
			}),
		);

		assert.deepEqual(evalResult, {
			p1: 'secret-42',
			c1: true,
			c2: false,
			p2: null,
		});
		assert.deepEqual(seenDialogs, [
			{ type: 'prompt', message: 'token?', defaultValue: 'init' },
			{ type: 'confirm', message: 'ok?', defaultValue: undefined },
			{ type: 'confirm', message: 'no?', defaultValue: undefined },
			{ type: 'prompt', message: 'abort?', defaultValue: 'fallback' },
			{ type: 'alert', message: 'done', defaultValue: undefined },
		]);
	} finally {
		await worker.terminate();
	}
});

test('Wave 6B-8A browser parity APIs in ShadowFrame', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'parity-tab',
		url: 'https://parity.example/home',
		hostDocument: hostDoc,
		inProcess: true,
	});
	frame.loadHTML(
		'<html><body><div id="box"></div></body></html>',
		'https://parity.example/home',
	);

	await frame.eval(`(() => {
		window.__parityDone = null;
		window.__parityError = null;
		(async () => {
			try {
				// 1. adoptedStyleSheets on document and shadowRoot
				const docSheet = new CSSStyleSheet();
				docSheet.replaceSync('body { color: red; }');
				document.adoptedStyleSheets = [docSheet];
				const host = document.createElement('div');
				const shadowRoot = host.attachShadow({ mode: 'open' });
				const shadowSheet = new CSSStyleSheet();
				shadowSheet.replaceSync('span { color: blue; }');
				shadowRoot.adoptedStyleSheets = [shadowSheet];

				// 2. TrustedTypes default policy + innerHTML
				const policy = trustedTypes.createPolicy('default', {
					createHTML: (input) => String(input).replace(/<script>/gi, ''),
				});
				const trustedHtml = policy.createHTML('<span>safe</span>');
				const box = document.getElementById('box');
				box.innerHTML = trustedHtml;

				// 3. Web Animations API + document.timeline
				const anim = box.animate(
					[{ opacity: 0 }, { opacity: 1 }],
					{ duration: 100 },
				);

				// 4. Blob object URLs + fetch + revokeObjectURL
				const blobUrl = URL.createObjectURL(new Blob(['hello']));
				const fetchedText = await (await fetch(blobUrl)).text();
				URL.revokeObjectURL(blobUrl);
				let fetchAfterRevokeFailed = false;
				try {
					await fetch(blobUrl);
				} catch {
					fetchAfterRevokeFailed = true;
				}

				// 5. Canvas, window.chrome, navigator.userAgentData, navigator.gpu, plugins, performance.memory
				const canvas = document.createElement('canvas');
				const ctx2d = canvas.getContext('2d');
				const uaDataHigh = await navigator.userAgentData.getHighEntropyValues(['platformVersion']);

				window.__parityDone = JSON.stringify({
					docAdoptedLen: document.adoptedStyleSheets.length,
					shadowAdoptedLen: shadowRoot.adoptedStyleSheets.length,
					isTrustedHtml: trustedTypes.isHTML(trustedHtml),
					boxInnerHtml: box.innerHTML,
					hasTimeline: document.timeline !== null && typeof document.timeline.currentTime === 'number',
					animPlayState: anim.playState,
					blobUrl,
					fetchedText,
					fetchAfterRevokeFailed,
					isHtmlCanvas: canvas instanceof HTMLCanvasElement,
					hasCtx2d: Boolean(ctx2d),
					hasChromeApp: Boolean(window.chrome && window.chrome.app),
					uaBrandsLen: Array.isArray(navigator.userAgentData?.brands) ? navigator.userAgentData.brands.length : 0,
					uaPlatformVersion: uaDataHigh.platformVersion,
					hasGpu: Boolean(navigator.gpu),
					pluginsLen: navigator.plugins.length,
					hasPerfMemory: Boolean(
						performance.memory &&
							typeof performance.memory.jsHeapSizeLimit === 'number',
					),
				});
			} catch (err) {
				window.__parityError = String(err && err.stack ? err.stack : err);
			}
		})();
		return true;
	})()`);

	let rawParity = null;
	for (let i = 0; i < 50; i++) {
		const err = await frame.eval('window.__parityError');
		if (err) {
			throw new Error(`Parity eval failed: ${err}`);
		}
		rawParity = await frame.eval('window.__parityDone');
		if (rawParity) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.ok(rawParity, 'expected async parity check to finish');
	const res = JSON.parse(rawParity);

	assert.equal(res.docAdoptedLen, 1);
	assert.equal(res.shadowAdoptedLen, 1);
	assert.equal(res.isTrustedHtml, true);
	assert.equal(res.boxInnerHtml, '<span>safe</span>');
	assert.equal(res.hasTimeline, true);
	assert.equal(typeof res.animPlayState, 'string');
	assert.ok(
		res.blobUrl.startsWith('blob:https://parity.example/'),
		res.blobUrl,
	);
	assert.equal(res.blobUrl.startsWith('blob:nodedata:'), false);
	assert.equal(res.fetchedText, 'hello');
	assert.equal(res.fetchAfterRevokeFailed, true);
	assert.equal(res.isHtmlCanvas, true);
	assert.equal(res.hasCtx2d, true);
	assert.equal(res.hasChromeApp, true);
	assert.ok(res.uaBrandsLen >= 1);
	assert.equal(typeof res.uaPlatformVersion, 'string');
	assert.equal(res.hasGpu, true);
	assert.ok(res.pluginsLen >= 1);
	assert.equal(res.hasPerfMemory, true);

	frame.dispose();
});
