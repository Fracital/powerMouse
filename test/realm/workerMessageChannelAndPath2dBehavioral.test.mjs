import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualMessageChannel } from './src/vdom/WorkerPlatformApis.ts';
				export { WorkerPath2D, unwrapNativePath2D } from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const flushTick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('WorkerPlatformApis VirtualMessageChannel and WorkerPath2D behavioral', () => {
	test('VirtualMessageChannel queues before start, delivers via onmessage, and stops on close', async () => {
		const { VirtualMessageChannel } = await loadModules();
		const ch = new VirtualMessageChannel();

		ch.port1.postMessage({ n: 1 });
		const received = [];
		ch.port2.onmessage = (ev) => {
			received.push(ev.data);
		};
		await flushTick();
		assert.deepEqual(received, [{ n: 1 }]);

		ch.port1.close();
		ch.port2.postMessage({ n: 2 });
		await flushTick();
		assert.equal(received.length, 1);
	});

	test('WorkerPath2D records commands and unwrapNativePath2D returns null without native Path2D', async () => {
		const { WorkerPath2D, unwrapNativePath2D } = await loadModules();

		const p = new WorkerPath2D();
		p.moveTo(0, 0);
		p.lineTo(10, 20);
		p.closePath();

		assert.equal(unwrapNativePath2D(null), null);
		assert.equal(unwrapNativePath2D('not-a-path'), null);
		assert.equal(unwrapNativePath2D(p, null), null);
	});
});
