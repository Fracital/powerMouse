import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as sv from './src/server/srcdocVouches.ts';
				export * as rc from './src/server/requestClients.ts';
				export { CLIENT_ID } from './src/transport/messages.ts';
			`,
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

test('srcdocVouches handles vouch-before-claim, claim-before-vouch, empty token, and bindCalled', async () => {
	const { sv } = await loadModules();

	// Vouch before claim.
	sv.vouch('tok-1', { origin: 'https://v1.test', top: 'https://top.test' });
	sv.claim('tok-1', 'c1');
	const b1 = await sv.boundClient('c1', false);
	assert.equal(b1?.client.origin, 'https://v1.test');
	assert.equal(b1?.top, 'https://top.test');

	// Claim before vouch with waiting boundClient.
	sv.claim('tok-2', 'c2');
	const waiting = sv.boundClient('c2', true);
	sv.vouch('tok-2', { origin: 'https://v2.test', top: null });
	const b2 = await waiting;
	assert.equal(b2?.client.origin, 'https://v2.test');
	assert.equal(b2?.top, null);

	// Empty token settles client as unbound.
	sv.claim('', 'c-empty');
	assert.equal(await sv.boundClient('c-empty', true), null);

	// bindCalled binds origin and full URL without token.
	sv.bindCalled('c-call', 'https://called.test', 'https://called.test/page');
	const bc = await sv.boundClient('c-call', false);
	assert.equal(bc?.client.origin, 'https://called.test');
	assert.equal(bc?.url, 'https://called.test/page');
});

test('requestClients tracks worker creator chains, sharedworker exclusions, blob workers, and goneClients', async () => {
	const { rc, CLIENT_ID } = await loadModules();

	// Document -> dedicated worker -> nested dedicated worker.
	rc.noteRequestClients('document', '', 'doc-1');
	rc.noteRequestClients('worker', 'doc-1', 'w-1');
	rc.noteRequestClients('worker', 'w-1', 'w-2');
	assert.equal(rc.creatorOf('w-2'), 'w-1');
	assert.equal(rc.dedicatedOwnerOf('w-2'), 'doc-1');
	assert.equal(rc.requestOwner('w-2'), 'doc-1');

	// Shared worker and its children have no dedicated owner.
	rc.noteRequestClients('sharedworker', 'doc-1', 'sw-1');
	rc.noteRequestClients('worker', 'sw-1', 'sw-child');
	assert.equal(rc.dedicatedOwnerOf('sw-1'), undefined);
	assert.equal(rc.dedicatedOwnerOf('sw-child'), undefined);

	// Blob worker identification and about:srcdoc CLIENT_ID postMessage.
	rc.noteBlobWorker('blob:https://site.test/abc#frag', 'doc-1');
	const posted = [];
	const prevClients = globalThis.clients;
	globalThis.clients = {
		get: async (id) => {
			if (id === 'blob-w') {
				return { type: 'worker', url: 'blob:https://site.test/abc#other' };
			}
			if (id === 'srcdoc-1') {
				return {
					type: 'window',
					url: 'about:srcdoc',
					postMessage: (m) => posted.push(m),
				};
			}
			return undefined;
		},
		matchAll: async () => [{ id: 'doc-1' }],
	};
	try {
		assert.equal(await rc.requestOwner('blob-w'), 'doc-1');
		assert.equal(rc.blobCreatorOf('blob-w'), 'doc-1');
		await rc.requestOwner('srcdoc-1');
		assert.deepEqual(posted, [{ [CLIENT_ID]: 'srcdoc-1' }]);

		// goneClients drops missing clients from internal maps.
		const gone = await rc.goneClients(['doc-1', 'blob-w', 'w-2']);
		assert.deepEqual(gone, ['blob-w', 'w-2']);
		assert.equal(rc.blobCreatorOf('blob-w'), undefined);
		assert.equal(rc.creatorOf('w-2'), undefined);
	} finally {
		globalThis.clients = prevClients;
	}
});
