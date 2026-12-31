import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadOrigin() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					chromeExtensionURL,
					cleanPath,
					displayExtensionOrigin,
					displayExtensionURL,
					extensionOfHost,
					extensionOfURL,
					extensionOrigin,
					extensionURL,
					resolveExtensionURL,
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('extensionOrigin, extensionURL, extensionOfHost, and extensionOfURL validate id range and protocol/port', async () => {
	const { extensionOfHost, extensionOfURL, extensionOrigin, extensionURL } =
		await loadOrigin();
	const id = 'a'.repeat(32);

	assert.equal(extensionOrigin(id), `https://${id}.invalid`);
	assert.equal(
		extensionURL(id, '///popup.html?x=1'),
		`https://${id}.invalid/popup.html?x=1`,
	);
	assert.equal(extensionOfHost(`${id}.invalid`), id);
	assert.equal(extensionOfHost(`${'q'.repeat(32)}.invalid`), null);
	assert.equal(extensionOfHost(`${id}.com`), null);

	assert.equal(extensionOfURL(`chrome-extension://${id.toUpperCase()}/p`), id);
	assert.equal(extensionOfURL(`https://${id}.invalid/p.html`), id);
	assert.equal(extensionOfURL(`https://${id}.invalid:8443/p.html`), null);
	assert.equal(extensionOfURL(`http://${id}.invalid/p.html`), null);
	assert.equal(extensionOfURL('https://example.test/'), null);
});

test('resolveExtensionURL, displayExtensionURL, displayExtensionOrigin, chromeExtensionURL, and cleanPath', async () => {
	const {
		chromeExtensionURL,
		cleanPath,
		displayExtensionOrigin,
		displayExtensionURL,
		resolveExtensionURL,
	} = await loadOrigin();
	const id = 'p'.repeat(32);

	assert.equal(
		resolveExtensionURL(`CHROME-EXTENSION://${id.toUpperCase()}/dir/a.js`),
		`https://${id}.invalid/dir/a.js`,
	);
	assert.equal(
		resolveExtensionURL('https://example.test/a.js'),
		'https://example.test/a.js',
	);
	assert.equal(
		displayExtensionURL(`https://${id}.invalid/a.html?q=1#h`),
		`chrome-extension://${id}/a.html?q=1#h`,
	);
	assert.equal(
		displayExtensionURL(`https://${id}.invalid:9000/a.html`),
		`https://${id}.invalid:9000/a.html`,
	);
	assert.equal(
		displayExtensionOrigin(`https://${id}.invalid`),
		`chrome-extension://${id}`,
	);
	assert.equal(
		displayExtensionOrigin('https://example.test'),
		'https://example.test',
	);

	// chromeExtensionURL strips only one leading slash and preserves query/hash.
	assert.equal(
		chromeExtensionURL(id, '/a/../b.html?x=1#y'),
		`chrome-extension://${id}/b.html?x=1#y`,
	);
	assert.equal(chromeExtensionURL(id, null), `chrome-extension://${id}/`);

	// cleanPath strips query/hash, leading slashes, dots, and clamps `..` at root.
	assert.equal(cleanPath('/../../a/./b/../c.js?v=1#top'), 'a/c.js');
	assert.equal(cleanPath('dir/file.json#frag'), 'dir/file.json');
	assert.equal(cleanPath('../../../'), '');
});
