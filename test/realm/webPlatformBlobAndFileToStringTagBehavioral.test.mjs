import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualBlob and VirtualFile expose WebIDL Symbol.toStringTag', async () => {
	const { VirtualBlob, VirtualFile } = await loadWebPlatform();

	const blob = new VirtualBlob([]);
	const file = new VirtualFile(['hi'], 'doc.txt');

	assert.equal(blob[Symbol.toStringTag], 'Blob');
	assert.equal(Object.prototype.toString.call(blob), '[object Blob]');
	assert.equal(file[Symbol.toStringTag], 'File');
	assert.equal(Object.prototype.toString.call(file), '[object File]');
});
