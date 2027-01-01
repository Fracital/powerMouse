import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	noteRequestClients,
	noteBlobWorker,
	creatorOf,
	blobCreatorOf,
	dedicatedOwnerOf,
	requestOwner,
	goneClients,
} = await loadModule('src/server/requestClients.ts');

describe('src/server/requestClients', () => {
	test('tracks nested worker ownership, excludes shared workers from dedicatedOwnerOf, and resolves blob workers', async () => {
		noteRequestClients('document', '', 'doc-1');
		noteRequestClients('worker', 'doc-1', 'w-1');
		noteRequestClients('worker', 'w-1', 'w-2');
		noteRequestClients('sharedworker', 'doc-1', 'sw-1');
		noteRequestClients('worker', 'sw-1', 'w-under-sw');

		assert.equal(creatorOf('doc-1'), undefined);
		assert.equal(creatorOf('w-1'), 'doc-1');
		assert.equal(creatorOf('w-2'), 'w-1');
		assert.equal(requestOwner('w-2'), 'doc-1');
		assert.equal(dedicatedOwnerOf('w-2'), 'doc-1');
		assert.equal(dedicatedOwnerOf('sw-1'), undefined);
		assert.equal(dedicatedOwnerOf('w-under-sw'), undefined);

		const prevClients = globalThis.clients;
		const blobUrl = 'blob:https://proxy.example/worker-1';
		noteBlobWorker(`${blobUrl}#hash`, 'doc-1');
		globalThis.clients = {
			get: async (id) =>
				id === 'bw-1' ? { id, type: 'worker', url: blobUrl } : undefined,
			matchAll: async () => [{ id: 'doc-1' }],
		};
		try {
			assert.equal(await requestOwner('bw-1'), 'doc-1');
			assert.equal(blobCreatorOf('bw-1'), 'doc-1');
			assert.deepEqual(await goneClients(['doc-1', 'w-1', 'bw-1']), [
				'w-1',
				'bw-1',
			]);
			assert.equal(creatorOf('w-1'), undefined);
			assert.equal(blobCreatorOf('bw-1'), undefined);
		} finally {
			if (prevClients === undefined) delete globalThis.clients;
			else globalThis.clients = prevClients;
		}
	});
});
