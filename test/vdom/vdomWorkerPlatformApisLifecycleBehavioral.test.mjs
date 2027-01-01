import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerPlatformApis() {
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
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('installWorkerPlatformApis installs MessageChannel/indexedDB/caches and dispose cleans up', async () => {
	const { VirtualMessageChannel, installWorkerPlatformApis } =
		await loadWorkerPlatformApis();
	assert.equal(
		Object.prototype.toString.call(new VirtualMessageChannel()),
		'[object MessageChannel]',
	);
	const desc = Object.getOwnPropertyDescriptor(
		VirtualMessageChannel.prototype,
		Symbol.toStringTag,
	);
	assert.equal(desc?.value, 'MessageChannel');
	assert.equal(desc?.enumerable, false);
	assert.equal(desc?.configurable, true);

	const target = {};
	const handle = installWorkerPlatformApis(target, {
		url: 'https://example.com/app',
		origin: 'https://example.com',
	});

	assert.equal(typeof target.MessageChannel, 'function');
	assert.ok(target.indexedDB);
	assert.ok(target.caches);

	const channel = new target.MessageChannel();
	assert.equal(
		Object.prototype.toString.call(channel),
		'[object MessageChannel]',
	);

	const received = await new Promise((resolve) => {
		channel.port2.onmessage = (event) => resolve(event.data);
		channel.port1.postMessage({ msg: 'hello' });
	});
	assert.deepEqual(received, { msg: 'hello' });

	handle.dispose();
	assert.equal('MessageChannel' in target, false);
	assert.equal('indexedDB' in target, false);
	assert.equal('caches' in target, false);

	// Double dispose is idempotent
	handle.dispose();
});
