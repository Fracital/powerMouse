import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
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

const keptLoadsMod = await loadTsModule('src/server/keptLoads.ts');
const reqClientsMod = await loadTsModule('src/server/requestClients.ts');

test('keptLoads records and returns kept load entries by URL array', () => {
	const url = 'https://cdn.example/app.js';
	assert.deepEqual(keptLoadsMod.keptLoads([url]), [[]]);

	keptLoadsMod.noteKeptLoad(url, 'client-1', {
		status: 200,
		type: 'script',
		fromCache: true,
	});
	const list = keptLoadsMod.keptLoads([url, 'https://cdn.example/missing.js']);
	assert.equal(list.length, 2);
	assert.equal(list[0].length, 1);
	assert.deepEqual(list[1], []);
});

test('requestClients tracks creatorOf, blobCreatorOf, and dedicatedOwnerOf', () => {
	reqClientsMod.noteRequestClients('document', '', 'client-doc');
	reqClientsMod.noteRequestClients('worker', 'client-doc', 'client-worker');
	reqClientsMod.noteRequestClients('sharedworker', 'client-doc', 'client-sw');
	reqClientsMod.noteRequestClients('worker', 'client-sw', 'client-sw-child');

	assert.equal(reqClientsMod.creatorOf('client-doc'), undefined);
	assert.equal(reqClientsMod.creatorOf('client-worker'), 'client-doc');
	assert.equal(reqClientsMod.dedicatedOwnerOf('client-worker'), 'client-doc');
	assert.equal(reqClientsMod.dedicatedOwnerOf('client-sw'), undefined);
	assert.equal(reqClientsMod.dedicatedOwnerOf('client-sw-child'), undefined);
	assert.equal(reqClientsMod.creatorOf('client-unknown'), undefined);

	reqClientsMod.noteBlobWorker('blob:https://a.example/1', 'client-doc');
	assert.equal(reqClientsMod.blobCreatorOf('client-unknown'), undefined);
});
