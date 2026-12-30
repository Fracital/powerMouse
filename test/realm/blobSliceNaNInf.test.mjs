import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRealmModule() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualBlob.slice handles NaN, Infinity, negative, and fractional bounds', async () => {
	const mod = await loadRealmModule();
	const blob = new mod.VirtualBlob(['abcdef']);
	assert.equal(await blob.slice(Number.NaN, 3).text(), 'abc');
	assert.equal(await blob.slice(0, Number.NaN).text(), '');
	assert.equal(await blob.slice(Number.NEGATIVE_INFINITY, 2).text(), 'ab');
	assert.equal(await blob.slice(4, Number.POSITIVE_INFINITY).text(), 'ef');
	assert.equal(await blob.slice(-2).text(), 'ef');
	assert.equal(await blob.slice(1.9, 4.9).text(), 'bcd');
});
