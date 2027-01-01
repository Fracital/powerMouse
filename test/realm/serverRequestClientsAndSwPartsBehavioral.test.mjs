import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-rc-swparts-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						noteRequestClients,
						noteBlobWorker,
						goneClients,
						creatorOf,
						blobCreatorOf,
						dedicatedOwnerOf,
						requestOwner,
					} from './src/server/requestClients.ts';
					export { swPart } from './src/server/swParts.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
			banner: {
				js: 'function __stompSwParts() { /*\u0002alpha\u0003hello *\u0001/ world\u0002beta\u0003second*/ }',
			},
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('requestClients tracks worker chains, shared worker exclusion, blob workers, and goneClients cleanup', async () => {
	const { mod, dir } = await loadModules();
	const hadClients = Object.prototype.hasOwnProperty.call(
		globalThis,
		'clients',
	);
	const prevClients = globalThis.clients;
	const liveMap = new Map([
		['doc-1', { id: 'doc-1', type: 'window', url: 'https://example.com/' }],
		[
			'blob-w',
			{
				id: 'blob-w',
				type: 'worker',
				url: 'blob:https://example.com/123#frag',
			},
		],
	]);
	globalThis.clients = {
		get: async (id) => liveMap.get(id),
		matchAll: async () => [...liveMap.values()],
	};
	try {
		mod.noteRequestClients('document', 'doc-0', 'doc-1');
		assert.equal(mod.creatorOf('doc-1'), undefined);
		assert.equal(mod.requestOwner('doc-1'), undefined);

		mod.noteRequestClients('worker', 'doc-1', 'w-1');
		mod.noteRequestClients('worker', 'w-1', 'w-2');
		assert.equal(mod.creatorOf('w-1'), 'doc-1');
		assert.equal(mod.requestOwner('w-2'), 'doc-1');
		assert.equal(mod.dedicatedOwnerOf('w-2'), 'doc-1');

		mod.noteRequestClients('sharedworker', 'doc-1', 'sw-1');
		mod.noteRequestClients('worker', 'sw-1', 'w-under-sw');
		assert.equal(mod.dedicatedOwnerOf('sw-1'), undefined);
		assert.equal(mod.dedicatedOwnerOf('w-under-sw'), undefined);

		// Blob worker resolves through clients.get and records blobCreatorOf.
		mod.noteBlobWorker('blob:https://example.com/123#other', 'doc-1');
		const blobOwner = await mod.requestOwner('blob-w');
		assert.equal(blobOwner, 'doc-1');
		assert.equal(mod.blobCreatorOf('blob-w'), 'doc-1');

		// goneClients reports missing ids and evicts them from maps.
		const gone = await mod.goneClients(['doc-1', 'w-1', 'sw-1']);
		assert.deepEqual(gone, ['w-1', 'sw-1']);
		assert.equal(mod.creatorOf('w-1'), undefined);
		assert.equal(mod.creatorOf('sw-1'), undefined);
	} finally {
		if (hadClients) globalThis.clients = prevClients;
		else delete globalThis.clients;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('swPart extracts comment parts, unescapes closing sequences, and throws on missing name', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.swPart('alpha'), 'hello */ world');
		assert.equal(mod.swPart('beta'), 'second');
		assert.throws(() => mod.swPart('missing'), /no part 'missing'/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
