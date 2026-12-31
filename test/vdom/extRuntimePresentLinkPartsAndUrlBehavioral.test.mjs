import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPresent() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { presentExtensionPage } from './src/extensions/runtime/present.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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

test('presentExtensionPage rewrites anchor parts, document.domain, and URL.createObjectURL', async (t) => {
	const { presentExtensionPage, useNatives } = await loadPresent();
	const id = 'a'.repeat(32);
	const emulatedHost = `${id}.invalid`;
	const emulatedOrigin = `https://${emulatedHost}`;

	class FakeAnchor {
		constructor(href) {
			this._href = href;
		}
		get href() {
			return this._href;
		}
		get origin() {
			return new URL(this._href).origin;
		}
		get protocol() {
			return new URL(this._href).protocol;
		}
		get host() {
			return new URL(this._href).host;
		}
		get hostname() {
			return new URL(this._href).hostname;
		}
	}
	class FakeDocument {
		constructor(domain) {
			this._domain = domain;
		}
		get domain() {
			return this._domain;
		}
	}

	const prevAnchor = globalThis.HTMLAnchorElement;
	const prevDoc = globalThis.Document;
	const prevCreateObjectURL = Object.getOwnPropertyDescriptor(
		globalThis.URL,
		'createObjectURL',
	);
	t.after(() => {
		globalThis.HTMLAnchorElement = prevAnchor;
		globalThis.Document = prevDoc;
		if (prevCreateObjectURL) {
			Object.defineProperty(
				globalThis.URL,
				'createObjectURL',
				prevCreateObjectURL,
			);
		}
	});

	globalThis.HTMLAnchorElement = FakeAnchor;
	globalThis.Document = FakeDocument;
	Object.defineProperty(globalThis.URL, 'createObjectURL', {
		configurable: true,
		writable: true,
		value: () => `blob:${emulatedOrigin}/1234-5678`,
	});

	const fakeLocation = {
		href: `${emulatedOrigin}/popup.html`,
		origin: emulatedOrigin,
		protocol: 'https:',
		host: emulatedHost,
		hostname: emulatedHost,
		port: '',
		pathname: '/popup.html',
		search: '',
		hash: '',
		toString() {
			return this.href;
		},
	};
	useNatives({
		global: globalThis,
		location: fakeLocation,
		URL,
		Function,
		Object,
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		ownKeys: Reflect.ownKeys,
		setPrototypeOf: Object.setPrototypeOf,
	});

	presentExtensionPage();

	const extLink = new FakeAnchor(`${emulatedOrigin}/options.html`);
	assert.equal(extLink.origin, `chrome-extension://${id}`);
	assert.equal(extLink.protocol, 'chrome-extension:');
	assert.equal(extLink.host, id);
	assert.equal(extLink.hostname, id);

	const webLink = new FakeAnchor('https://example.test/page');
	assert.equal(webLink.origin, 'https://example.test');
	assert.equal(webLink.protocol, 'https:');
	assert.equal(webLink.host, 'example.test');

	const doc = new FakeDocument(emulatedHost);
	assert.equal(doc.domain, id);

	assert.equal(
		globalThis.URL.createObjectURL({}),
		`blob:chrome-extension://${id}/1234-5678`,
	);
});
