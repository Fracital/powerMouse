import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualMessageChannel,
					installWorkerPlatformApis,
				} from './src/vdom/WorkerPlatformApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualMessageChannel relays messages between port1 and port2', async () => {
	const { VirtualMessageChannel } = await loadModule();
	const ch = new VirtualMessageChannel();
	const received = [];
	ch.port2.onmessage = (ev) => received.push(ev.data);
	ch.port2.start();
	ch.port1.postMessage({ ping: true });
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(received, [{ ping: true }]);
});

test('installWorkerPlatformApis installs lazy properties and dispose restores prior descriptors', async () => {
	const { installWorkerPlatformApis } = await loadModule();

	const prevCache = { sentinel: true };
	const target = {
		Cache: prevCache,
	};
	const handle = installWorkerPlatformApis(target, {
		url: 'https://app.test/page',
		origin: 'https://app.test',
	});

	// Before read, lazy properties are installed as accessors
	const idbDesc = Object.getOwnPropertyDescriptor(target, 'indexedDB');
	assert.equal(typeof idbDesc?.get, 'function');

	// First read materializes and caches as a data property
	const idb1 = target.indexedDB;
	const idb2 = target.indexedDB;
	assert.ok(idb1);
	assert.equal(idb1, idb2);
	const materializedDesc = Object.getOwnPropertyDescriptor(target, 'indexedDB');
	assert.equal(materializedDesc?.value, idb1);

	assert.ok(target.IDBKeyRange);
	assert.ok(target.caches);
	assert.notEqual(target.Cache, prevCache);

	// dispose() restores overwritten properties and deletes added ones
	handle.dispose();
	assert.equal(target.Cache, prevCache);
	assert.equal('indexedDB' in target, false);
	assert.equal('IDBKeyRange' in target, false);
	assert.equal('caches' in target, false);

	// Calling dispose() twice is safe
	handle.dispose();
	assert.equal(target.Cache, prevCache);
});
