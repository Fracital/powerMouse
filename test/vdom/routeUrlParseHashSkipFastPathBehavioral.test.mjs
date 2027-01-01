import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMod() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseRoutedURL, coreFile, libraryFile, injectDocumentFile, injectWorkerFile } from './src/routeURL.ts';
				export { XORCodec } from './src/Codecs.ts';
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

test('parseRoutedURL clears embedded decoded hash when routed has no fragment and skips setter otherwise', async () => {
	const {
		parseRoutedURL,
		coreFile,
		libraryFile,
		injectDocumentFile,
		injectWorkerFile,
		XORCodec,
	} = await loadMod();
	const codec = new XORCodec('0123456789abcdef');
	const dir = '/stomp/k7qx2m/';

	const plain = `${dir}binary/${codec.encode('https://cdn.example.com/app.js')}`;
	assert.equal(
		parseRoutedURL(plain, codec, dir).url.toString(),
		'https://cdn.example.com/app.js',
	);

	// Embedded hash inside decoded URL must still be cleared when routed has no `#`.
	const embedded = `${dir}binary/${codec.encode('https://cdn.example.com/app.js#inside')}`;
	assert.equal(
		parseRoutedURL(embedded, codec, dir).url.toString(),
		'https://cdn.example.com/app.js',
	);

	// Explicit routed fragment is kept.
	const withFrag = `${dir}binary/${codec.encode('https://cdn.example.com/app.js')}#outer`;
	assert.equal(
		parseRoutedURL(withFrag, codec, dir).url.toString(),
		'https://cdn.example.com/app.js#outer',
	);

	// Precomputed asset query helpers stay valid.
	assert.ok(coreFile().includes('.wasm'));
	assert.ok(libraryFile().includes('.js'));
	assert.ok(injectDocumentFile().includes('.js'));
	assert.ok(injectWorkerFile().includes('.js'));
});
