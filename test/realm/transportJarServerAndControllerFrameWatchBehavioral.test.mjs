import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { serveJar, jarChanged } from './src/transport/jarServer.ts';
				export { watchFrame } from './src/controller/frameWatch.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('jarServer: serveJar broadcasts jarChanged to all ports except sender', async () => {
	const { serveJar, jarChanged } = await loadModules();
	const c1 = new MessageChannel();
	const c2 = new MessageChannel();
	const received1 = [];
	const received2 = [];
	c1.port2.onmessage = (e) => received1.push(e.data);
	c2.port2.onmessage = (e) => received2.push(e.data);

	serveJar(c1.port1);
	serveJar(c2.port1);

	c1.port2.postMessage({ jarChanged: 'a.example' });
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.deepEqual(received1, []);
	assert.deepEqual(received2, [{ jarChanged: 'a.example' }]);

	jarChanged('b.example');
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.deepEqual(received1, [{ jarChanged: 'b.example' }]);
	assert.deepEqual(received2, [
		{ jarChanged: 'a.example' },
		{ jarChanged: 'b.example' },
	]);

	c1.port1.close();
	c1.port2.close();
	c2.port1.close();
	c2.port2.close();
});

test('watchFrame: fails immediately on invalid URL and cleans up cleanly on stop()', async () => {
	const { watchFrame } = await loadModules();
	const prevLocation = globalThis.location;
	globalThis.location = {
		href: 'https://host.example/app',
		origin: 'https://host.example',
	};
	try {
		let failedErr = null;
		const stopInvalid = watchFrame(
			{
				src: 'http://[::1',
				addEventListener: () => {},
				removeEventListener: () => {},
			},
			(err) => {
				failedErr = err;
			},
		);
		stopInvalid();
		assert.equal(failedErr?.name, 'ControllerFrameError');
		assert.match(failedErr?.message ?? '', /invalid/);

		const listeners = new Map();
		const stopValid = watchFrame(
			{
				src: 'https://proxy.example/stomp/controllerFrame.html',
				addEventListener: (t, fn) => listeners.set(t, fn),
				removeEventListener: (t) => listeners.delete(t),
			},
			() => {
				throw new Error('should not fail after stop');
			},
		);
		assert.equal(listeners.has('load'), true);
		stopValid();
		assert.equal(listeners.has('load'), false);
	} finally {
		if (prevLocation === undefined) delete globalThis.location;
		else globalThis.location = prevLocation;
	}
});
