import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const entry = path.resolve('src/realm/mdnWebPlatform.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('VirtualBlob honors subarray/DataView offsets and snapshots source bytes', async () => {
	const { VirtualBlob } = await loadWebPlatform();

	// Uint8Array.subarray with non-zero byteOffset/byteLength (E304)
	const backing = new Uint8Array([1, 2, 3, 4, 5]);
	const sub = backing.subarray(1, 3);
	const subBlob = new VirtualBlob([sub]);
	backing[1] = 99;
	assert.equal(subBlob.size, 2);
	assert.deepEqual(Array.from(await subBlob.bytes()), [2, 3]);

	// DataView with non-zero byteOffset/byteLength (E305)
	const dvBuf = new Uint8Array([10, 20, 30, 40]).buffer;
	const dv = new DataView(dvBuf, 1, 2);
	const dvBlob = new VirtualBlob([dv]);
	new Uint8Array(dvBuf)[2] = 77;
	assert.equal(dvBlob.size, 2);
	assert.deepEqual(Array.from(await dvBlob.bytes()), [20, 30]);
});

test('VirtualBlob endings option and VirtualFile defaults match spec', async () => {
	const { VirtualBlob, VirtualFile } = await loadWebPlatform();

	// endings: 'native' vs 'transparent' (E306)
	const nativeBlob = new VirtualBlob(['a\r\nb\rc\n'], { endings: 'native' });
	assert.equal(await nativeBlob.text(), 'a\nb\nc\n');

	const transparentBlob = new VirtualBlob(['a\r\nb\rc\n'], {
		endings: 'transparent',
	});
	assert.equal(await transparentBlob.text(), 'a\r\nb\rc\n');

	assert.throws(() => new VirtualBlob(['x'], { endings: 'bogus' }), TypeError);

	// VirtualFile default metadata (E307) and slice (E308)
	const before = Date.now();
	const file = new VirtualFile(['hi'], 'doc.txt');
	const after = Date.now();
	assert.equal(file.name, 'doc.txt');
	assert.equal(file.size, 2);
	assert.equal(file.type, '');
	assert.equal(file.webkitRelativePath, '');
	assert.ok(file.lastModified >= before && file.lastModified <= after);
	assert.equal(await file.slice(0, 1).text(), 'h');
});
