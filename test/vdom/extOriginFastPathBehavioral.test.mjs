import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrigin() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					extensionOfURL,
					displayExtensionURL,
					chromeExtensionURL,
				} from './src/extensions/origin.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('origin fast paths skip URL constructor for canonical inputs and match fallback on edge cases', async () => {
	const { extensionOfURL, displayExtensionURL, chromeExtensionURL } =
		await loadOrigin();
	const id = 'abcdefghijklmnopabcdefghijklmnop';
	const upperId = id.toUpperCase();
	const OrigURL = globalThis.URL;
	let urlCalls = 0;
	globalThis.URL = class CountingURL extends OrigURL {
		constructor(...args) {
			urlCalls++;
			super(...args);
		}
	};

	try {
		// Fast paths: zero URL constructor calls
		assert.equal(extensionOfURL(`https://${id}.invalid`), id);
		assert.equal(extensionOfURL(`https://${id}.invalid/popup.html?x=1#h`), id);
		assert.equal(extensionOfURL(`chrome-extension://${id}/popup.html`), id);
		assert.equal(extensionOfURL(`https://${id}.invalid:8443/a`), null);
		assert.equal(
			displayExtensionURL(`https://${id}.invalid`),
			`chrome-extension://${id}/`,
		);
		assert.equal(
			displayExtensionURL(`https://${id}.invalid/a/b.js?v=1#top`),
			`chrome-extension://${id}/a/b.js?v=1#top`,
		);
		assert.equal(
			chromeExtensionURL(id, '/icons/16.png?v=2#a'),
			`chrome-extension://${id}/icons/16.png?v=2#a`,
		);
		assert.equal(chromeExtensionURL(id, ''), `chrome-extension://${id}/`);
		assert.equal(urlCalls, 0);

		// Fallback parity cases
		assert.equal(extensionOfURL(`HTTPS://${upperId}.INVALID/popup.html`), id);
		assert.equal(extensionOfURL(`https://user@${id}.invalid/a`), id);
		assert.equal(
			extensionOfURL(`CHROME-EXTENSION://${upperId}/popup.html`),
			id,
		);
		assert.equal(
			displayExtensionURL(`https://${upperId}.INVALID/a/../b`),
			`chrome-extension://${id}/b`,
		);
		assert.equal(
			displayExtensionURL(`https://${id}.invalid/a/./b`),
			`chrome-extension://${id}/a/b`,
		);
		assert.equal(
			displayExtensionURL(`https://${id}.invalid:443/a`),
			`chrome-extension://${id}/a`,
		);
		assert.equal(
			displayExtensionURL(`https://${id}.invalid:8443/a`),
			`https://${id}.invalid:8443/a`,
		);
		assert.equal(
			chromeExtensionURL(id, 'a/../b?q=1#f'),
			`chrome-extension://${id}/b?q=1#f`,
		);
		assert.equal(
			chromeExtensionURL(id, 'has space.html'),
			`chrome-extension://${id}/has%20space.html`,
		);
		assert.ok(urlCalls >= 7);
	} finally {
		globalThis.URL = OrigURL;
	}
});
