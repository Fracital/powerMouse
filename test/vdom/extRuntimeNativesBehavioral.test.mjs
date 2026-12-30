import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadNatives() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					call,
					listen,
					masking,
					natives,
					scriptNatives,
					useNatives,
					webNatives,
				} from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('scriptNatives, useNatives, call, and listen operate on supplied realm natives', async () => {
	const { call, listen, masking, natives, scriptNatives, useNatives } =
		await loadNatives();

	const script = scriptNatives(globalThis);
	assert.equal(script.Promise, Promise);
	assert.equal(script.Error, Error);
	assert.equal(script.TypeError, TypeError);
	assert.equal(script.ownKeys, Reflect.ownKeys);
	assert.equal(script.JSON.parse('{"a":1}').a, 1);

	const wrapped = [];
	const target = new EventTarget();
	useNatives({
		...script,
		addEventListener: EventTarget.prototype.addEventListener,
		callback(fn) {
			const w = (ev) => {
				wrapped.push(ev.type);
				return fn(ev);
			};
			return w;
		},
	});
	assert.equal(natives.Promise, Promise);

	const result = call(
		function (x) {
			return this.base + x;
		},
		{ base: 10 },
		5,
	);
	assert.equal(result, 15);

	const seen = [];
	listen(
		target,
		'ping',
		(ev) => {
			seen.push(ev.type);
		},
		{ once: true },
	);
	target.dispatchEvent(new Event('ping'));
	target.dispatchEvent(new Event('ping'));
	assert.deepEqual(wrapped, ['ping']);
	assert.deepEqual(seen, ['ping']);

	// Default masking.native is a callable no-op.
	assert.equal(
		masking.native(() => {}, 'test'),
		undefined,
	);
});

test('webNatives captures getters, binds methods, and falls back when crypto.randomUUID is absent', async () => {
	const { webNatives } = await loadNatives();

	class FakeNode {}
	class FakeElement extends FakeNode {
		get localName() {
			return this._localName;
		}
		get scrollHeight() {
			return 42;
		}
		getAttribute() {}
		setAttribute() {}
		attachShadow() {}
	}
	class FakeDocument extends FakeNode {
		get readyState() {
			return 'complete';
		}
		get currentScript() {
			return null;
		}
		get documentElement() {
			return null;
		}
		get adoptedStyleSheets() {
			return [];
		}
		open() {}
		write() {}
		querySelector() {}
		querySelectorAll() {}
		createElement() {}
	}
	class FakeScript extends FakeElement {
		get src() {
			return 'https://example.test/a.js';
		}
	}
	class FakeIframe extends FakeElement {
		get contentWindow() {
			return null;
		}
	}

	const fakeGlobal = {
		name: 'win-1',
		crypto: {},
		BroadcastChannel: class FakeBC {},
		fetch: () => 'fetched',
		createImageBitmap: () => 'bitmap',
		atob: (s) => s,
		Blob: class FakeBlob {},
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		structuredClone,
		URL,
		console: { error: () => {}, warn: () => {} },
		CSSStyleSheet: class FakeSheet {},
		document: new FakeDocument(),
		location: { href: 'https://example.test/' },
		Document: FakeDocument,
		Element: FakeElement,
		Node: FakeNode,
		EventTarget,
		Event,
		MessageEvent,
		Request,
		Response,
		DOMException,
		HTMLScriptElement: FakeScript,
		HTMLIFrameElement: FakeIframe,
		navigator: {
			language: 'en-US',
			languages: ['en-US', 'en'],
			userAgent: 'ua',
		},
	};

	const web = webNatives(fakeGlobal);
	assert.equal(web.fetch(), 'fetched');
	assert.equal(web.windowName(fakeGlobal), 'win-1');
	const el = new FakeElement();
	el._localName = 'div';
	assert.equal(web.localName(el), 'div');
	assert.equal(web.scrollHeight(el), 42);
	assert.equal(web.readyState(fakeGlobal.document), 'complete');
	assert.equal(web.scriptSrc(new FakeScript()), 'https://example.test/a.js');
	assert.deepEqual(web.languages, ['en-US', 'en']);
	assert.match(web.randomUUID(), /^[0-9a-f]+-[0-9a-f.]+$/);
});
