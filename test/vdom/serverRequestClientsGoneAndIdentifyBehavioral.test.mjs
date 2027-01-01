import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRequestClients() {
	const entry = path.resolve('src/server/requestClients.ts');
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

test('requestOwner identifies blob workers, about:srcdoc frames, and handles missing/failing clients', async () => {
	const {
		requestOwner,
		noteBlobWorker,
		blobCreatorOf,
		noteRequestClients,
		dedicatedOwnerOf,
	} = await loadRequestClients();

	const prevClients = globalThis.clients;
	const posted = [];
	const registry = new Map([
		[
			'blob-w',
			{
				id: 'blob-w',
				type: 'worker',
				url: 'blob:https://app.test/1234#frag',
			},
		],
		[
			'srcdoc-1',
			{
				id: 'srcdoc-1',
				type: 'window',
				url: 'about:srcdoc',
				postMessage(msg) {
					posted.push(msg);
				},
			},
		],
		[
			'sw-discovered',
			{
				id: 'sw-discovered',
				type: 'sharedworker',
				url: 'https://app.test/sw.js',
			},
		],
	]);
	globalThis.clients = {
		async get(id) {
			if (id === 'boom') throw new Error('gone');
			return registry.get(id);
		},
		async matchAll() {
			return [];
		},
	};
	try {
		noteRequestClients('document', '', 'doc-1');
		noteBlobWorker('blob:https://app.test/1234', 'doc-1');
		assert.equal(await requestOwner('blob-w'), 'doc-1');
		assert.equal(blobCreatorOf('blob-w'), 'doc-1');
		assert.equal(dedicatedOwnerOf('blob-w'), 'doc-1');

		assert.equal(await requestOwner('srcdoc-1'), undefined);
		assert.equal(posted.length, 1);

		assert.equal(await requestOwner('sw-discovered'), undefined);
		assert.equal(dedicatedOwnerOf('sw-discovered'), undefined);

		assert.equal(await requestOwner('boom'), undefined);
		// Second lookup hits cached null instead of throwing
		assert.equal(requestOwner('boom'), undefined);
	} finally {
		globalThis.clients = prevClients;
	}
});

test('goneClients forgets dead clients, handles matchAll errors, and ignores empty input', async () => {
	const { noteRequestClients, creatorOf, goneClients } =
		await loadRequestClients();

	const prevClients = globalThis.clients;
	try {
		assert.deepEqual(await goneClients([]), []);

		noteRequestClients('worker', 'doc-a', 'alive-w');
		noteRequestClients('worker', 'doc-a', 'dead-w');

		globalThis.clients = {
			async matchAll() {
				return [{ id: 'alive-w' }];
			},
			async get() {
				return undefined;
			},
		};
		const gone = await goneClients(['alive-w', 'dead-w', 123]);
		assert.deepEqual(gone, ['dead-w']);
		assert.equal(creatorOf('alive-w'), 'doc-a');
		assert.equal(creatorOf('dead-w'), undefined);

		globalThis.clients = {
			async matchAll() {
				throw new Error('sw unavailable');
			},
			async get() {
				return undefined;
			},
		};
		assert.deepEqual(await goneClients(['alive-w']), []);
	} finally {
		globalThis.clients = prevClients;
	}
});
