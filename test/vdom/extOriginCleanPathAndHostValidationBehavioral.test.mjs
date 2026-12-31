import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					chromeExtensionURL,
					cleanPath,
					displayExtensionOrigin,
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('extensionOfHost and extensionOfURL validate id alphabet, length, scheme, and port', () => {
	const id = 'a'.repeat(32);
	assert.equal(mod.extensionOfHost(`${id}.invalid`), id);
	assert.equal(mod.extensionOfHost(`${'q'.repeat(32)}.invalid`), null);
	assert.equal(mod.extensionOfHost(`${id.slice(0, 31)}.invalid`), null);
	assert.equal(mod.extensionOfHost(`${id}.example`), null);

	assert.equal(mod.extensionOfURL(`chrome-extension://${id}/a.js`), id);
	assert.equal(mod.extensionOfURL(`https://${id}.invalid/a.js`), id);
	assert.equal(mod.extensionOfURL(`https://${id}.invalid:8443/a.js`), null);
	assert.equal(mod.extensionOfURL(`http://${id}.invalid/a.js`), null);
});

test('origin conversion helpers and cleanPath normalize slashes, dot segments, and queries', () => {
	const id = 'p'.repeat(32);
	assert.equal(mod.extensionOrigin(id), `https://${id}.invalid`);
	assert.equal(
		mod.extensionURL(id, '///js/bg.js'),
		`https://${id}.invalid/js/bg.js`,
	);
	assert.equal(
		mod.resolveExtensionURL(`chrome-extension://${id}/ui/index.html`),
		`https://${id}.invalid/ui/index.html`,
	);
	assert.equal(
		mod.displayExtensionOrigin(`https://${id}.invalid`),
		`chrome-extension://${id}`,
	);
	assert.equal(
		mod.displayExtensionOrigin('https://example.com'),
		'https://example.com',
	);
	assert.equal(
		mod.chromeExtensionURL(id, '/dir/../app.js?v=1#h'),
		`chrome-extension://${id}/app.js?v=1#h`,
	);
	assert.equal(mod.cleanPath('/../../a/./b/../c.js?q=1#x'), 'a/c.js');
});
