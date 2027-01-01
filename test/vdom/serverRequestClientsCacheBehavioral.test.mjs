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

test('requestClients tracks worker owners, sharedworkers, and FIFO evicts past 2048 entries', async () => {
	const {
		noteRequestClients,
		creatorOf,
		dedicatedOwnerOf,
		noteBlobWorker,
		requestOwner,
	} = await loadRequestClients();

	// Register worker created by doc-1 and nested worker created by worker-1
	noteRequestClients('worker', 'doc-1', 'worker-1');
	noteRequestClients('worker', 'worker-1', 'worker-2');
	noteRequestClients('sharedworker', 'doc-1', 'sw-1');

	assert.equal(creatorOf('worker-1'), 'doc-1');
	assert.equal(requestOwner('worker-2'), 'doc-1');
	assert.equal(dedicatedOwnerOf('sw-1'), undefined);
	assert.equal(dedicatedOwnerOf('worker-1'), 'doc-1');

	// Re-registering existing client updates owner without losing entry
	noteRequestClients('worker', 'doc-2', 'worker-1');
	assert.equal(creatorOf('worker-1'), 'doc-2');
	assert.equal(requestOwner('worker-2'), 'doc-2');

	// Re-registering sharedworker as regular worker restores dedicated owner
	noteRequestClients('worker', 'doc-1', 'sw-1');
	assert.equal(dedicatedOwnerOf('sw-1'), 'doc-1');

	// Fill past LIMIT (2048) to confirm FIFO eviction drops oldest entry
	noteRequestClients('worker', 'doc-old', 'oldest-worker');
	for (let i = 0; i < 2050; i++) {
		noteRequestClients('worker', 'doc-new', `w-${i}`);
	}
	assert.equal(creatorOf('oldest-worker'), undefined);
	assert.equal(creatorOf('w-2049'), 'doc-new');

	// noteBlobWorker strips hash fragment cleanly without throwing
	noteBlobWorker('blob:https://example.test/id#frag', 'doc-1');
});
