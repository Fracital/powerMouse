import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadWorldIndex() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				import { makeWorld } from './src/extensions/runtime/world/index.ts';
				globalThis.__makeWorld = makeWorld;
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'iife',
		platform: 'browser',
		write: false,
	});
	const worldCtx = vm.createContext({
		URL,
		TextEncoder,
		TextDecoder,
		MessagePort,
		MessageChannel,
		BroadcastChannel,
		EventTarget,
		Event,
		MessageEvent,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
	});
	// Match a browser window's 3-level prototype chain (Window -> WindowProperties -> EventTarget).
	vm.runInContext(
		`const _t = { constructor: function EventTarget() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, when() {} };
		const _n = Object.create(_t);
		const _w = Object.create(_n);
		_w.constructor = function Window() {};
		Object.setPrototypeOf(globalThis, _w);`,
		worldCtx,
	);
	vm.runInContext(result.outputFiles[0].text, worldCtx);
	return { makeWorld: worldCtx.__makeWorld };
}

function makeFakePage() {
	class FakeNode {}
	class FakeElement extends FakeNode {}
	class FakeDocument extends FakeNode {}
	class FakeWindow {}
	class FakeStorage {}
	class FakeDOMStringMap {}
	class FakeCSSStyleDeclaration {}
	class FakeOptions {}
	class FakeSelect extends FakeElement {}
	class FakeForm extends FakeElement {}
	class FakeScript extends FakeElement {}
	class FakeRange {}
	class FakeDOMParser {}
	class FakeDOMException extends Error {}
	class FakeBC {
		constructor() {}
		postMessage() {}
		close() {}
	}

	const pageWin = new FakeWindow();
	pageWin.window = pageWin;

	return {
		window: pageWin,
		natives: {
			global: pageWin,
			BroadcastChannel: FakeBC,
			randomUUID: () => 'uuid-1',
			fetch: async () => ({ ok: false, status: 404, text: async () => '' }),
			createImageBitmap: async () => ({}),
			atob: (s) => Buffer.from(s, 'base64').toString('binary'),
			Blob,
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			structuredClone,
			URL,
			console: { error: () => {}, warn: () => {} },
			CSSStyleSheet: class {},
			document: new FakeDocument(),
			location: { href: 'https://example.test/' },
			documentOpen: () => {},
			documentWrite: () => {},
			querySelector: () => null,
			querySelectorAll: () => [],
			getAttribute: () => null,
			setAttribute: () => {},
			createElement: () => new FakeElement(),
			appendChild: (n) => n,
			removeChild: (n) => n,
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => true,
			EventTarget,
			Event,
			MessageEvent,
			Request,
			Response,
			stopImmediatePropagation: () => {},
			DOMException: FakeDOMException,
			localName: () => 'div',
			attachShadow: () => ({}),
			windowName: () => '',
			readyState: () => 'complete',
			currentScript: () => null,
			scriptSrc: () => '',
			documentElement: () => null,
			contentWindow: () => null,
			scrollHeight: () => 0,
			language: 'en-US',
			languages: ['en-US'],
			userAgent: 'test',
			callback: (fn) => fn,
		},
		access: () => undefined,
		object: () => ({}),
		array: () => [],
		promise: (exec) => new Promise(exec),
		protos: {
			Object: Object.prototype,
			Function: Function.prototype,
			Node: FakeNode.prototype,
			Element: FakeElement.prototype,
			Document: FakeDocument.prototype,
			Window: FakeWindow.prototype,
			Storage: FakeStorage.prototype,
			DOMStringMap: FakeDOMStringMap.prototype,
			CSSStyleDeclaration: FakeCSSStyleDeclaration.prototype,
			HTMLOptionsCollection: FakeOptions.prototype,
			HTMLSelectElement: FakeSelect.prototype,
			HTMLFormElement: FakeForm.prototype,
			HTMLScriptElement: FakeScript.prototype,
			Range: FakeRange.prototype,
			DOMParser: FakeDOMParser.prototype,
			Promise: Promise.prototype,
			Error: Error.prototype,
			DOMException: FakeDOMException.prototype,
		},
		then: Promise.prototype.then,
		reflect: Reflect,
		localName: () => 'div',
		snapshot: () => {},
		original: () => undefined,
	};
}

test('isolated world makeWorld runs scripts, shares world vars, handles exec/$result, and serializes json', async () => {
	const { makeWorld } = await loadWorldIndex();
	const extId = 'a'.repeat(32);
	const world = makeWorld(makeFakePage(), {
		ext: JSON.stringify({
			id: extId,
			name: 'TestExt',
			version: '1.0.0',
			generation: 1,
			permissions: [],
		}),
		channel: '/stomp/ch1/',
		url: 'https://example.test/',
		token: 'tok',
	});

	world.placed(JSON.stringify({ tabId: 3, frameId: 0 }));

	world.run(
		'var sharedVal = 20; function doubleIt(x) { return x * 2; }',
		'chrome-extension://a/c.js',
	);
	assert.equal(
		world.exec('doubleIt(sharedVal + 1)', 'chrome-extension://a/e1.js'),
		42,
	);
	assert.equal(
		world.exec('$result({ ok: true }); 999', 'chrome-extension://a/e2.js').ok,
		true,
	);
	assert.equal(world.json(undefined), 'null');
	assert.equal(world.json({ a: 1 }), '{"a":1}');

	// run() catches thrown errors without escaping.
	assert.doesNotThrow(() =>
		world.run(
			'throw new Error("isolated boom")',
			'chrome-extension://a/bad.js',
		),
	);
});
