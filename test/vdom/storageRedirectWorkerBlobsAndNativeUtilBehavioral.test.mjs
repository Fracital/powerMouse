import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('storageRedirect: redirects mapped handles and strips partition/origin suffixes', async () => {
	const { storageRedirects, redirected, unsuffixed } = await bundleAndImport(
		'src/inject/storageRedirect.ts',
	);

	const handle = {};
	const real = {};
	storageRedirects.set(handle, [real, 'first-party']);

	assert.deepEqual(redirected(handle, 'third-party'), [real, 'first-party']);
	const other = {};
	assert.deepEqual(redirected(other, 'third-party'), [other, 'third-party']);
	assert.deepEqual(redirected(null, 'third-party'), [null, 'third-party']);

	assert.equal(unsuffixed('mydb@tp', 'tp', 'fp'), 'mydb');
	assert.equal(unsuffixed('mydb@fp', 'tp', 'fp'), 'mydb');
	assert.equal(unsuffixed('mydb@other', 'tp', 'fp'), 'mydb@other');
	assert.equal(unsuffixed('plain', 'tp', 'fp'), 'plain');
});

test('workerBlobs: records, looks up, forgets blobs, and checks isBlob', async () => {
	const {
		blobTable,
		recordBlob,
		blobOf,
		forgetBlob,
		WORKER_LOADED,
		PRIVATE_URL_MS,
		isBlob,
	} = await bundleAndImport('src/inject/workerBlobs.ts');

	assert.equal(WORKER_LOADED, '$stomp$workerLoaded');
	assert.equal(PRIVATE_URL_MS, 60000);

	const table = blobTable();
	const blob = new Blob(['hello'], { type: 'text/plain' });
	const url = 'blob:https://example.test/123';
	recordBlob(url, blob, table);
	assert.equal(blobOf(url), blob);

	forgetBlob(url);
	assert.equal(blobOf(url), undefined);
	forgetBlob('blob:https://example.test/missing');

	assert.equal(isBlob(blob), true);
	assert.equal(isBlob(new File(['x'], 'a.txt')), true);
	assert.equal(isBlob({}), false);
	assert.equal(isBlob(null), false);
});

test('nativeUtil: formats native function source strings and validates isNative', async () => {
	const { nativeLeft, nativeRight, nativeFunction, isNative } =
		await bundleAndImport('src/inject/nativeUtil.ts');

	const expected = nativeFunction('fetch');
	assert.equal(expected, `${nativeLeft}fetch${nativeRight}`);
	assert.equal(isNative(expected), true);
	assert.equal(isNative(nativeFunction('get href')), true);
	assert.equal(isNative(nativeFunction('set href')), true);
	assert.equal(isNative(nativeFunction('')), true);
	assert.equal(isNative('function fetch() { return 1; }'), false);
	assert.equal(isNative(nativeFunction('bad name')), false);
});
