import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadChannel() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualMessageChannel } from './src/realm/mdnStreamsCrypto.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualMessageChannel supports bidirectional postMessage, structured clones, and close', async () => {
	const { VirtualMessageChannel } = await loadChannel();
	const channel = new VirtualMessageChannel();

	const fromPort1 = [];
	const fromPort2 = [];

	await new Promise((resolve) => {
		channel.port2.onmessage = (ev) => {
			fromPort2.push(ev.data);
			if (ev.data?.step === 1) {
				channel.port2.postMessage({ reply: 'pong' });
			}
		};
		channel.port1.onmessage = (ev) => {
			fromPort1.push(ev.data);
			resolve();
		};
		channel.port1.postMessage({ step: 1, msg: 'ping' });
	});

	assert.deepEqual(fromPort2, [{ step: 1, msg: 'ping' }]);
	assert.deepEqual(fromPort1, [{ reply: 'pong' }]);

	// Closing a port prevents further message delivery.
	channel.port1.close();
	channel.port2.postMessage({ afterClose: true });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(fromPort1.length, 1);
	channel.port2.close();
});
