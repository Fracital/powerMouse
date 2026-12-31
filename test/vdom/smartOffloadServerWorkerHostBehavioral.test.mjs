import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ServerWorkerHost } from './src/vdom/smartOffload.ts';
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

test('ServerWorkerHost runs guest worker in vm, routes messages/fetch/errors, and cleans up on terminate/dispose', async () => {
	const { ServerWorkerHost } = await loadModule();

	const messages = [];
	const errors = [];
	const fetchedUrls = [];
	const host = new ServerWorkerHost(
		(ev) => messages.push(ev),
		(ev) => errors.push(ev),
		async (url) => {
			fetchedUrls.push(String(url));
			return new Response('ok');
		},
	);

	host.spawnWorker(
		'w1',
		'https://app.test/assets/worker.js',
		`
			postMessage({ href: location.href, sameSelf: self === globalThis });
			self.onmessage = (ev) => {
				if (ev.data === 'boom') throw new Error('guest-fail');
				if (ev.data === 'fetch') { fetch('./data.json'); return; }
				postMessage({ echo: ev.data });
			};
			addEventListener('message', (ev) => {
				if (ev.data === 'ping') postMessage({ listener: 'pong' });
			});
			onerror = (ev) => {
				postMessage({ caught: ev.message });
			};
		`,
		'worker',
	);

	assert.deepEqual(host.listActive(), [
		{
			workerId: 'w1',
			url: 'https://app.test/assets/worker.js',
			kind: 'worker',
		},
	]);
	assert.deepEqual(messages[0], {
		workerId: 'w1',
		kind: 'worker',
		data: { href: 'https://app.test/assets/worker.js', sameSelf: true },
	});

	assert.equal(host.postToWorker('missing', 'x'), false);
	assert.equal(host.postToWorker('w1', 'ping'), true);
	assert.deepEqual(messages[1].data, { echo: 'ping' });
	assert.deepEqual(messages[2].data, { listener: 'pong' });

	// Relative fetch resolves against worker script URL
	host.postToWorker('w1', 'fetch');
	assert.deepEqual(fetchedUrls, ['https://app.test/assets/data.json']);

	// Errors fire both guest onerror and host onError
	host.postToWorker('w1', 'boom');
	assert.deepEqual(messages[3].data, { caught: 'Error: guest-fail' });
	assert.deepEqual(errors, [
		{ workerId: 'w1', kind: 'worker', error: 'Error: guest-fail' },
	]);

	// Guest close() terminates worker
	host.spawnWorker(
		'w2',
		'https://app.test/sw.js',
		'close(); postMessage("late");',
		'service-worker',
	);
	assert.equal(host.listActive().length, 1);
	assert.equal(host.terminateWorker('w2'), false);

	// terminateWorker removes w1 and clears timers
	host.spawnWorker(
		'w3',
		'https://app.test/t.js',
		'setTimeout(() => postMessage("timeout"), 15);',
		'worker',
	);
	assert.equal(host.terminateWorker('w3'), true);
	assert.equal(host.postToWorker('w3', 'x'), false);

	const countBefore = messages.length;
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(messages.length, countBefore);

	host.dispose();
	assert.deepEqual(host.listActive(), []);
});
