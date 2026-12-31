import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadEntryBundle() {
	const result = await esbuild.build({
		entryPoints: ['src/extensions/runtime/entry.ts'],
		plugins: [
			{
				name: 'world-source-stub',
				setup(build) {
					build.onResolve({ filter: /^extensions-world:source$/ }, () => ({
						path: 'extensions-world:source',
						namespace: 'world-source',
					}));
					build.onLoad({ filter: /.*/, namespace: 'world-source' }, () => ({
						contents: 'export default "";',
						loader: 'js',
					}));
				},
			},
		],
		bundle: true,
		format: 'iife',
		platform: 'browser',
		write: false,
	});
	const typesResult = await esbuild.build({
		stdin: {
			contents: `export { RUNTIME_GLOBAL } from './src/extensions/types.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const { RUNTIME_GLOBAL } = await import(
		`data:text/javascript;base64,${Buffer.from(
			typesResult.outputFiles[0].text,
		).toString('base64')}`
	);
	return { code: result.outputFiles[0].text, RUNTIME_GLOBAL };
}

function makeFakeDoc(href, fetched) {
	const listeners = new Map();
	const docEl = {
		tagName: 'HTML',
		appendChild: (c) => c,
		removeChild: (c) => c,
	};
	function FakeNode() {}
	FakeNode.prototype.appendChild = (c) => c;
	FakeNode.prototype.removeChild = (c) => c;
	function FakeElement() {}
	FakeElement.prototype = Object.create(FakeNode.prototype);
	FakeElement.prototype.getAttribute = () => null;
	FakeElement.prototype.setAttribute = () => {};
	FakeElement.prototype.attachShadow = () => ({ appendChild: (c) => c });
	Object.defineProperty(FakeElement.prototype, 'localName', {
		get() {
			return String(this.tagName ?? 'div').toLowerCase();
		},
		configurable: true,
	});
	Object.defineProperty(FakeElement.prototype, 'scrollHeight', {
		get: () => 0,
		configurable: true,
	});
	function FakeDocument() {}
	FakeDocument.prototype = Object.create(FakeNode.prototype);
	FakeDocument.prototype.open = function open() {
		return this;
	};
	FakeDocument.prototype.write = function write() {};
	FakeDocument.prototype.createElement = function createElement(tag) {
		return {
			tagName: String(tag).toUpperCase(),
			nonce: '',
			setAttribute() {},
			getAttribute() {
				return null;
			},
			addEventListener() {},
			removeEventListener() {},
			appendChild: (c) => c,
			removeChild: (c) => c,
		};
	};
	FakeDocument.prototype.querySelector = () => null;
	FakeDocument.prototype.querySelectorAll = () => [];
	FakeDocument.prototype.addEventListener = (type, fn) => {
		let list = listeners.get(type);
		if (!list) listeners.set(type, (list = []));
		list.push(fn);
	};
	FakeDocument.prototype.removeEventListener = () => {};
	FakeDocument.prototype.dispatchEvent = () => true;
	Object.defineProperty(FakeDocument.prototype, 'documentElement', {
		get: () => docEl,
		configurable: true,
	});
	Object.defineProperty(FakeDocument.prototype, 'currentScript', {
		get: () => null,
		configurable: true,
	});
	Object.defineProperty(FakeDocument.prototype, 'readyState', {
		get: () => 'loading',
		configurable: true,
	});
	Object.defineProperty(FakeDocument.prototype, 'contentType', {
		get: () => 'text/html',
		configurable: true,
	});
	const doc = new FakeDocument();
	const loc = { href, origin: new URL(href).origin };
	const fetch = async (url) => {
		fetched.push(String(url));
		return { ok: true, status: 200, text: async () => '' };
	};
	return { doc, loc, fetch, FakeNode, FakeElement, FakeDocument, docEl };
}

test('entry.ts localDocument defines about and filters match_about_blank vs match_origin_as_fallback without ReferenceError', async () => {
	const { code, RUNTIME_GLOBAL } = await loadEntryBundle();
	const fetched = [];
	const errors = [];
	const main = makeFakeDoc('https://example.test/top', fetched);

	class FakeBC {
		constructor() {
			this.onmessage = null;
		}
		postMessage() {}
		close() {}
	}
	class FakeWindow {}
	class FakeStorage {}
	class FakeDOMStringMap {}
	class FakeCSSStyleDeclaration {}
	class FakeOptions {}
	class FakeSelect {}
	class FakeForm {}
	class FakeScript {}
	Object.defineProperty(FakeScript.prototype, 'src', {
		get() {
			return '';
		},
		configurable: true,
	});
	class FakeIFrame {}
	Object.defineProperty(FakeIFrame.prototype, 'contentWindow', {
		get() {
			return null;
		},
		configurable: true,
	});
	class FakeRange {}
	class FakeDOMParser {}
	class FakeDOMException extends Error {}
	class FakeCSSStyleSheet {}

	class FakeEventTarget {
		addEventListener() {}
		removeEventListener() {}
		dispatchEvent() {
			return true;
		}
	}
	const ctxObj = {
		URL,
		TextEncoder,
		TextDecoder,
		MessagePort,
		MessageChannel,
		BroadcastChannel: FakeBC,
		EventTarget: FakeEventTarget,
		Event,
		MessageEvent,
		Request,
		Response,
		Blob,
		Headers,
		DOMException: FakeDOMException,
		CSSStyleSheet: FakeCSSStyleSheet,
		Node: main.FakeNode,
		Element: main.FakeElement,
		Document: main.FakeDocument,
		Window: FakeWindow,
		Storage: FakeStorage,
		DOMStringMap: FakeDOMStringMap,
		CSSStyleDeclaration: FakeCSSStyleDeclaration,
		HTMLOptionsCollection: FakeOptions,
		HTMLSelectElement: FakeSelect,
		HTMLFormElement: FakeForm,
		HTMLScriptElement: FakeScript,
		HTMLIFrameElement: FakeIFrame,
		Range: FakeRange,
		DOMParser: FakeDOMParser,
		location: main.loc,
		fetch: main.fetch,
		createImageBitmap: async () => ({}),
		structuredClone,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		crypto: globalThis.crypto,
		atob: globalThis.atob,
		btoa: globalThis.btoa,
		navigator: {
			userAgent: 'TestAgent/1.0',
			language: 'en-US',
			languages: ['en-US'],
		},
		console: {
			error: (...args) => errors.push(args),
			warn: () => {},
			log: () => {},
		},
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => true,
		name: '',
		top: null,
		self: null,
		window: null,
	};
	Object.defineProperty(ctxObj, 'parent', {
		get() {
			return this._parent;
		},
		set(v) {
			this._parent = v;
		},
		configurable: true,
	});
	Object.defineProperty(ctxObj, 'document', {
		get() {
			return this._document;
		},
		set(v) {
			this._document = v;
		},
		configurable: true,
	});
	const realm = vm.createContext(ctxObj);
	realm.window = realm;
	realm.self = realm;
	realm.top = realm;
	realm._parent = realm;
	realm._document = main.doc;

	vm.runInContext(code, realm);
	const vmGlobal = vm.runInContext('globalThis', realm);
	const runtime = realm[RUNTIME_GLOBAL];
	assert.ok(runtime && typeof runtime.prepare === 'function');

	const extId = 'd'.repeat(32);
	runtime.prepare({
		url: 'https://example.test/top',
		channel: 'chan-local-about',
		client: 'client-1',
		top: true,
		tokens: { [extId]: 'tok-1' },
		content: [
			{
				id: extId,
				name: 'LocalTest',
				version: '1.0',
				manifestVersion: 3,
				origin: `https://${extId}.invalid`,
				permissions: [],
				origins: ['<all_urls>'],
				messages: [],
				entries: [
					{
						key: 'about-entry',
						js: true,
						css: '',
						runAt: 'document_start',
						world: 'MAIN',
						local: 'about',
					},
					{
						key: 'origin-entry',
						js: true,
						css: '',
						runAt: 'document_start',
						world: 'MAIN',
						local: 'origin',
					},
				],
			},
		],
	});

	// Trigger start(payload) via document.open().
	main.doc.open();
	await new Promise((r) => setTimeout(r, 15));

	const makeChildWin = (childUrl) => {
		const childFetched = [];
		const childDoc = makeFakeDoc(childUrl, childFetched);
		const childWin = {
			...ctxObj,
			Object,
			Function,
			Error,
			Promise,
			Reflect,
			Number,
			location: childDoc.loc,
			fetch: childDoc.fetch,
			_parent: vmGlobal,
			_document: childDoc.doc,
			top: vmGlobal,
		};
		Object.defineProperty(childWin, 'parent', {
			get() {
				return this._parent;
			},
			configurable: true,
		});
		Object.defineProperty(childWin, 'document', {
			get() {
				return this._document;
			},
			configurable: true,
		});
		childWin.window = childWin;
		childWin.self = childWin;
		return { childWin, childFetched };
	};

	const runCase = async (url) => {
		fetched.length = 0;
		const { childWin } = makeChildWin(url);
		runtime.localDocument(childWin, url, null);
		await new Promise((r) => setTimeout(r, 15));
		return [...fetched];
	};

	const blankRoutes = await runCase('about:blank');
	const srcdocRoutes = await runCase('about:srcdoc');
	const blobRoutes = await runCase('blob:https://example.test/1');
	const dataRoutes = await runCase('data:text/html,hi');

	// Previously every call threw ReferenceError: about is not defined into console.error.
	assert.equal(
		errors.some((e) =>
			/ReferenceError|could not run in a frame/i.test(
				String(e[0]) + String(e[1] ?? ''),
			),
		),
		false,
	);
	assert.equal(
		blankRoutes.some((u) => u.endsWith('/about-entry.js')),
		true,
	);
	assert.equal(
		blankRoutes.some((u) => u.endsWith('/origin-entry.js')),
		true,
	);
	assert.equal(
		srcdocRoutes.some((u) => u.endsWith('/about-entry.js')),
		true,
	);
	assert.equal(
		srcdocRoutes.some((u) => u.endsWith('/origin-entry.js')),
		true,
	);
	assert.equal(
		blobRoutes.some((u) => u.endsWith('/about-entry.js')),
		false,
	);
	assert.equal(
		blobRoutes.some((u) => u.endsWith('/origin-entry.js')),
		true,
	);
	assert.equal(
		dataRoutes.some((u) => u.endsWith('/about-entry.js')),
		false,
	);
	assert.equal(
		dataRoutes.some((u) => u.endsWith('/origin-entry.js')),
		true,
	);
});
