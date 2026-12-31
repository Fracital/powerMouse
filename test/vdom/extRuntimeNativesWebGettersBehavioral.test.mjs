import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadNatives() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					webNatives,
					scriptNatives,
					useNatives,
					call,
					listen,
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

test('webNatives captures bound helpers, prototype getters, languages copy, and UUID fallback', async () => {
	const { webNatives } = await loadNatives();
	class BaseNode {}
	class FakeElement extends BaseNode {
		get localName() {
			return this._localName;
		}
		get scrollHeight() {
			return 42;
		}
	}
	class FakeDoc {
		get readyState() {
			return 'complete';
		}
		get currentScript() {
			return null;
		}
		get documentElement() {
			return { root: true };
		}
	}
	class FakeScript {
		get src() {
			return 'https://example.test/a.js';
		}
	}
	class FakeIFrame {
		get contentWindow() {
			return null;
		}
	}
	const langs = ['en-US', 'en'];
	const fakeWin = {
		crypto: {},
		name: 'win-name',
		fetch: async function () {
			return this === fakeWin;
		},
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
		Document: FakeDoc,
		Element: FakeElement,
		Node: BaseNode,
		EventTarget,
		Event,
		MessageEvent,
		Request,
		Response,
		DOMException,
		HTMLScriptElement: FakeScript,
		HTMLIFrameElement: FakeIFrame,
		navigator: { language: 'en-US', languages: langs, userAgent: 'UA' },
		close: function () {
			return this === fakeWin;
		},
	};
	const web = webNatives(fakeWin);
	langs.push('fr');
	assert.deepEqual(web.languages, ['en-US', 'en']);
	assert.match(web.randomUUID(), /^[0-9a-f]+-[0-9a-f]+$/);
	assert.equal(await web.fetch(), true);
	assert.equal(web.close(), true);
	assert.equal(web.localName({ _localName: 'span' }), 'span');
	assert.equal(web.readyState(new FakeDoc()), 'complete');
	assert.equal(web.windowName({ name: 'real-name' }), 'real-name');
	assert.equal(web.scrollHeight(new FakeElement()), 42);
	assert.equal(web.scriptSrc(new FakeScript()), 'https://example.test/a.js');
	assert.equal(web.callback((x) => x)(7), 7);
});
