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

test('presentExtensionPage wraps the tagged location stand-in with chrome-extension parts and forwarding', async () => {
	const { presentExtensionPage, useNatives } = await loadPresent();
	const id = 'b'.repeat(32);
	const emulatedOrigin = `https://${id}.invalid`;
	const tag = Symbol('stomp.location');

	let currentHref = `${emulatedOrigin}/popup.html?a=1#top`;
	const forwarded = [];
	const inner = {};
	Object.defineProperties(inner, {
		href: {
			configurable: true,
			enumerable: true,
			get() {
				assert.equal(this, inner);
				return currentHref;
			},
			set(v) {
				assert.equal(this, inner);
				forwarded.push(['set.href', v]);
				currentHref = v;
			},
		},
		origin: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).origin;
			},
		},
		protocol: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).protocol;
			},
		},
		host: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).host;
			},
		},
		hostname: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).hostname;
			},
		},
		port: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).port;
			},
		},
		pathname: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).pathname;
			},
		},
		search: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).search;
			},
		},
		hash: {
			configurable: true,
			enumerable: true,
			get() {
				return new URL(currentHref).hash;
			},
		},
		customFlag: {
			configurable: true,
			enumerable: true,
			get() {
				assert.equal(this, inner);
				return 'forwarded-flag';
			},
		},
		reload: {
			configurable: true,
			enumerable: true,
			value(force) {
				assert.equal(this, inner);
				forwarded.push(['reload', force]);
			},
		},
		toString: {
			configurable: true,
			enumerable: true,
			value() {
				return currentHref;
			},
		},
	});

	const realLocation = {};
	Object.defineProperty(realLocation, tag, {
		value: inner,
		writable: true,
		configurable: true,
		enumerable: false,
	});

	useNatives({
		global: globalThis,
		location: realLocation,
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
	const standIn = realLocation[tag];
	assert.notEqual(standIn, inner);
	assert.equal(standIn.href, `chrome-extension://${id}/popup.html?a=1#top`);
	assert.equal(standIn.origin, `chrome-extension://${id}`);
	assert.equal(standIn.protocol, 'chrome-extension:');
	assert.equal(standIn.host, id);
	assert.equal(standIn.hostname, id);
	assert.equal(standIn.port, '');
	assert.equal(standIn.pathname, '/popup.html');
	assert.equal(standIn.search, '?a=1');
	assert.equal(standIn.hash, '#top');
	assert.equal(
		standIn.toString(),
		`chrome-extension://${id}/popup.html?a=1#top`,
	);
	assert.equal(standIn.customFlag, 'forwarded-flag');

	// Empty `?` and `#` are normalized to `''`, and setters/methods forward to inner.
	currentHref = `${emulatedOrigin}/?#`;
	assert.equal(standIn.pathname, '/');
	assert.equal(standIn.search, '');
	assert.equal(standIn.hash, '');
	standIn.href = `${emulatedOrigin}/next.html`;
	standIn.reload(true);
	assert.deepEqual(forwarded, [
		['set.href', `${emulatedOrigin}/next.html`],
		['reload', true],
	]);

	// Service worker `script` argument overrides inner.href.
	Object.defineProperty(realLocation, tag, {
		value: inner,
		writable: true,
		configurable: true,
		enumerable: false,
	});
	presentExtensionPage(`${emulatedOrigin}/sw.js`);
	const swStandIn = realLocation[tag];
	assert.equal(swStandIn.href, `chrome-extension://${id}/sw.js`);
	assert.equal(swStandIn.pathname, '/sw.js');
});
