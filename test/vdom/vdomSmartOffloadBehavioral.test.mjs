import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { RafLoopDetector, ServerWorkerHost } = await loadModule(
	'src/vdom/smartOffload.ts',
);

describe('src/vdom/smartOffload RafLoopDetector', () => {
	test('triggers once inside sliding window after minDurationMs and resets cleanly', () => {
		const detector = new RafLoopDetector(1500, 3, 200, 250);
		assert.equal(detector.recordRaf('tab-1', 1000).triggered, false);
		assert.equal(detector.recordRaf('tab-1', 1100).triggered, false);
		const third = detector.recordRaf('tab-1', 1200);
		assert.equal(third.triggered, true);
		assert.equal(third.frameCount, 3);
		assert.equal(third.durationMs, 200);

		// Already triggered: does not trigger again until reset.
		assert.equal(detector.recordRaf('tab-1', 1250).triggered, false);

		detector.reset('tab-1');
		assert.equal(detector.recordRaf('tab-1', 2000).triggered, false);
		assert.equal(detector.recordRaf('tab-1', 2100).triggered, false);
		assert.equal(detector.recordRaf('tab-1', 2200).triggered, true);

		detector.clear();
		assert.equal(detector.recordRaf('tab-1', 3000).frameCount, 1);
	});
});

describe('src/vdom/smartOffload ServerWorkerHost', () => {
	test('spawns worker, round-trips postMessage, lists active, terminates, and disposes', () => {
		const received = [];
		const errors = [];
		const host = new ServerWorkerHost(
			(ev) => received.push(ev),
			(ev) => errors.push(ev),
		);
		host.spawnWorker(
			'w1',
			'https://app.example/worker.js',
			'self.onmessage = (ev) => postMessage(ev.data * 2);',
			'worker',
		);
		assert.deepEqual(host.listActive(), [
			{ workerId: 'w1', url: 'https://app.example/worker.js', kind: 'worker' },
		]);
		assert.equal(host.postToWorker('w1', 21), true);
		assert.deepEqual(received, [{ workerId: 'w1', kind: 'worker', data: 42 }]);
		assert.equal(errors.length, 0);

		assert.equal(host.terminateWorker('w1'), true);
		assert.equal(host.postToWorker('w1', 5), false);
		assert.deepEqual(host.listActive(), []);

		host.dispose();
	});
});
