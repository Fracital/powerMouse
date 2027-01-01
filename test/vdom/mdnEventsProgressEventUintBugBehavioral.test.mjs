import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnEvents() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualProgressEvent } from './src/vdom/mdnEvents.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualProgressEvent coerces non-finite, negative, -0, and float loaded/total values', async () => {
	const { VirtualProgressEvent } = await loadMdnEvents();

	const def = new VirtualProgressEvent('progress');
	assert.equal(def.lengthComputable, false);
	assert.equal(Object.is(def.loaded, 0), true);
	assert.equal(Object.is(def.total, 0), true);

	const nonFinite = new VirtualProgressEvent('progress', {
		loaded: Number.NaN,
		total: Number.POSITIVE_INFINITY,
	});
	assert.equal(Object.is(nonFinite.loaded, 0), true);
	assert.equal(Object.is(nonFinite.total, 0), true);

	const negAndFloat = new VirtualProgressEvent('progress', {
		lengthComputable: true,
		loaded: -5,
		total: 1.9,
	});
	assert.equal(negAndFloat.lengthComputable, true);
	assert.equal(Object.is(negAndFloat.loaded, 0), true);
	assert.equal(negAndFloat.total, 1);

	const negZero = new VirtualProgressEvent('progress', {
		loaded: -0,
		total: Number.NEGATIVE_INFINITY,
	});
	assert.equal(Object.is(negZero.loaded, 0), true);
	assert.equal(Object.is(negZero.total, 0), true);

	const valid = new VirtualProgressEvent('loadend', {
		lengthComputable: true,
		loaded: 512,
		total: 1024,
	});
	assert.equal(valid.loaded, 512);
	assert.equal(valid.total, 1024);
});
