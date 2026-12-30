import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = resolve(import.meta.dirname, '../..');

async function loadRemoteTransport() {
	const result = await esbuild.build({
		entryPoints: [resolve(root, 'src/transport/RemoteTransport.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).default;
}

test('RemoteTransport handles rejected port promise without unhandledRejection', async () => {
	const RemoteTransport = await loadRemoteTransport();
	const unhandled = [];
	const onUnhandled = (reason) => unhandled.push(reason);
	process.on('unhandledRejection', onUnhandled);
	try {
		let rejectPort;
		const portPromise = new Promise((_, reject) => {
			rejectPort = reject;
		});
		const transport = new RemoteTransport(portPromise);
		transport.requeue('req-1', 'cancel');
		rejectPort(new Error('port failed'));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(unhandled.length, 0);
	} finally {
		process.off('unhandledRejection', onUnhandled);
	}
});
