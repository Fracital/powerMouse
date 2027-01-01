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

const { noteRequestClients, creatorOf, dedicatedOwnerOf, goneClients } =
	await loadModule('src/server/requestClients.ts');
const { recordCrossedMedia, mediaCrossed, registerMediaLoads } =
	await loadModule('src/server/mediaLoads.ts');

describe('src/server/requestClients', () => {
	test('tracks worker creator chains, excludes shared workers and documents, and prunes gone clients', async () => {
		noteRequestClients('document', '', 'doc-1');
		noteRequestClients('worker', 'doc-1', 'wrk-1');
		noteRequestClients('worker', 'wrk-1', 'wrk-2');
		noteRequestClients('sharedworker', 'doc-1', 'sw-1');

		assert.equal(creatorOf('doc-1'), undefined);
		assert.equal(creatorOf('wrk-1'), 'doc-1');
		assert.equal(creatorOf('wrk-2'), 'wrk-1');
		assert.equal(dedicatedOwnerOf('doc-1'), undefined);
		assert.equal(dedicatedOwnerOf('wrk-1'), 'doc-1');
		assert.equal(dedicatedOwnerOf('wrk-2'), 'doc-1');
		assert.equal(dedicatedOwnerOf('sw-1'), undefined);

		const prevClients = globalThis.clients;
		globalThis.clients = {
			matchAll: async () => [{ id: 'doc-1' }, { id: 'wrk-2' }],
		};
		try {
			assert.deepEqual(await goneClients(['doc-1', 'wrk-1', 'wrk-2']), [
				'wrk-1',
			]);
			assert.equal(creatorOf('wrk-1'), undefined);
		} finally {
			if (prevClients === undefined) delete globalThis.clients;
			else globalThis.clients = prevClients;
		}
	});
});

describe('src/server/mediaLoads', () => {
	test('records crossed media loads by fragment-stripped URL and registers /media/crossed', async () => {
		const router = { routes: new Map() };
		registerMediaLoads(router);
		assert.equal(router.routes.size, 1);

		const url = 'https://proxy.example/stomp/k1/binary/video.mp4';
		assert.equal(await mediaCrossed(url), false);
		await recordCrossedMedia(`${url}#t=10`);
		assert.equal(await mediaCrossed(`${url}#t=20`), true);
		assert.equal(
			await mediaCrossed('https://proxy.example/stomp/k1/binary/other.mp4'),
			false,
		);
	});
});
