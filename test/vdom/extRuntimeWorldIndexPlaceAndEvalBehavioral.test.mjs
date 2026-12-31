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
	vm.runInContext(
		`const _t = { constructor: function EventTarget() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, when() {} };
		const _n = Object.create(_t);
		const _w = Object.create(_n);
		_w.constructor = function Window() {};
		Object.setPrototypeOf(globalThis, _w);`,
		worldCtx,
	);
	vm.runInContext(result.outputFiles[0].text, worldCtx);
	return { makeWorld: worldCtx.__makeWorld, worldCtx };
}

function makeFakePage({ posted = [], onBcCreate = null } = {}) {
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
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			this.closed = false;
			if (onBcCreate) onBcCreate(this);
		}
		postMessage(msg) {
			posted.push({ name: this.name, msg });
		}
		close() {
			this.closed = true;
		}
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
			scrollWidth: () => 0,
			getBoundingClientRect: () => ({
				left: 0,
				top: 0,
				width: 0,
				height: 0,
			}),
			defineProperty: Object.defineProperty,
			getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
			ownKeys: Reflect.ownKeys,
			setPrototypeOf: Object.setPrototypeOf,
			getPrototypeOf: Object.getPrototypeOf,
			apply: Reflect.apply,
			callback: (fn) => fn,
			userAgent: 'TestAgent/1.0',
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

test('makeWorld exec prefers explicit $result, encodes sourceURL whitespace, cleans $world$scope, and json handles undefined', async () => {
	const { makeWorld, worldCtx } = await loadWorldIndex();
	const posted = [];
	const channels = [];
	const page = makeFakePage({
		posted,
		onBcCreate: (ch) => channels.push(ch),
	});
	const ext = {
		id: 'b'.repeat(32),
		manifest: { manifest_version: 3, name: 'Test', version: '1.0' },
		permissions: [],
		origins: [],
		collect: false,
	};
	const world = makeWorld(page, {
		ext: JSON.stringify(ext),
		channel: 'ext-chan-1',
		url: 'https://example.test/page',
		token: 'tok-1',
	});

	// json serializes undefined to 'null'.
	assert.equal(world.json(undefined), 'null');
	assert.equal(world.json({ a: 1 }), '{"a":1}');

	// exec returns completion value when $result is not called.
	assert.equal(world.exec('2 + 3', 'https://ext.test/my script.js'), 5);

	// exec returns explicit $result even when it is undefined (overrides completion value).
	assert.equal(
		world.exec('$result(undefined); 99', 'https://ext.test/has space.js'),
		undefined,
	);
	assert.equal(world.exec('$result(42); 99', 'https://ext.test/ok.js'), 42);

	// Whitespace in url is encoded as %20 in thrown Error stack frames.
	let errStack = '';
	try {
		world.exec('throw new Error("boom")', 'https://ext.test/a b c.js');
	} catch (err) {
		errStack = String(err?.stack ?? '');
	}
	assert.equal(errStack.includes('a%20b%20c.js'), true);

	// $world$scope is deleted in finally even after a throw.
	assert.equal('$world$scope' in worldCtx, false);

	// run catches thrown errors instead of propagating them.
	assert.doesNotThrow(() => {
		world.run('throw new Error("contained")', 'https://ext.test/run.js');
	});
	assert.equal('$world$scope' in worldCtx, false);

	// placed(null) resolves without throwing and announces presence on the channel.
	world.placed(null);
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(
		posted.some(
			(p) => p.name.endsWith(`ext-chan-1|${ext.id}`) && p.msg?.t === 'presence',
		),
		true,
	);
	assert.ok(channels.length >= 1);
});

test('makeWorld placed parses JSON coordinates and channelOf delivers incoming messages through onmessage', async () => {
	const { makeWorld } = await loadWorldIndex();
	const posted = [];
	const channels = [];
	const page = makeFakePage({
		posted,
		onBcCreate: (ch) => channels.push(ch),
	});
	const ext = {
		id: 'c'.repeat(32),
		manifest: { manifest_version: 3, name: 'Test2', version: '1.0' },
		permissions: [],
		origins: [],
		collect: false,
	};
	const world = makeWorld(page, {
		ext: JSON.stringify(ext),
		channel: 'ext-chan-2',
		url: 'https://example.test/sub',
		token: undefined,
	});

	world.placed(JSON.stringify({ tabId: 7, frameId: 2, documentId: 'doc-7' }));
	await new Promise((r) => setTimeout(r, 15));
	const presence = posted.find(
		(p) => p.name.endsWith(`ext-chan-2|${ext.id}`) && p.msg?.t === 'presence',
	);
	assert.ok(presence);
	assert.equal(presence.msg.p.tabId, 7);
	assert.equal(presence.msg.p.frameId, 2);

	// Delivering a `roll` message through the BroadcastChannel triggers a fresh presence reply.
	const countBefore = posted.filter((p) => p.msg?.t === 'presence').length;
	assert.equal(typeof channels[0].onmessage, 'function');
	channels[0].onmessage({ data: { t: 'roll' } });
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(
		posted.filter((p) => p.msg?.t === 'presence').length > countBefore,
		true,
	);
});
