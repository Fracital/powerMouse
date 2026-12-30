import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadSmartOffload() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { ServerWorkerHost } from './src/vdom/smartOffload.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		external: ['node:vm'],
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/smartOffload.ts ServerWorkerHost behavioral', () => {
	test('spawns workers, exchanges messages, reports errors, lists active, and terminates cleanly', async () => {
		const { ServerWorkerHost } = await loadSmartOffload();
		const messages = [];
		const errors = [];
		const host = new ServerWorkerHost(
			(ev) => messages.push(ev),
			(ev) => errors.push(ev),
		);

		host.spawnWorker(
			'w1',
			'https://app.example/worker.js',
			`
				onmessage = (ev) => {
					postMessage({ echo: ev.data.n * 2 });
				};
				postMessage({ ready: true });
			`,
			'worker',
		);

		assert.deepEqual(host.listActive(), [
			{
				workerId: 'w1',
				url: 'https://app.example/worker.js',
				kind: 'worker',
			},
		]);
		assert.equal(host.postToWorker('w1', { n: 21 }), true);
		assert.equal(host.postToWorker('missing', {}), false);

		assert.deepEqual(messages[0].data, { ready: true });
		assert.deepEqual(messages[1].data, { echo: 42 });

		host.spawnWorker(
			'bad',
			'https://app.example/bad.js',
			`throw new Error('worker boom');`,
			'service-worker',
		);
		assert.equal(errors.length, 1);
		assert.match(errors[0].error, /worker boom/);

		assert.equal(host.terminateWorker('w1'), true);
		assert.equal(host.terminateWorker('w1'), false);
		assert.equal(host.postToWorker('w1', { n: 1 }), false);

		host.dispose();
		assert.deepEqual(host.listActive(), []);
	});
});
