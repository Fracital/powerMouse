import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadSmartOffload() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/smartOffload.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const { RafLoopDetector, ServerWorkerHost } = loadSmartOffload();

test('RafLoopDetector enforces duration, resets on gap, triggers once, and supports reset/clear', () => {
	const det = new RafLoopDetector(1000, 3, 200, 150);

	// Gap > 150ms resets streak start and drops earlier frames.
	assert.equal(det.recordRaf('t1', 1000).triggered, false);
	const afterGap = det.recordRaf('t1', 1300);
	assert.equal(afterGap.triggered, false);
	assert.equal(afterGap.frameCount, 1);
	assert.equal(afterGap.durationMs, 0);

	// Three consecutive frames within 200ms do not satisfy minDurationMs.
	assert.equal(det.recordRaf('t1', 1350).triggered, false);
	const tooShort = det.recordRaf('t1', 1400);
	assert.equal(tooShort.triggered, false);
	assert.equal(tooShort.frameCount, 3);
	assert.equal(tooShort.durationMs, 100);

	// Once duration reaches 200ms it triggers once, then stays latched.
	const fired = det.recordRaf('t1', 1500);
	assert.equal(fired.triggered, true);
	assert.equal(fired.frameCount, 4);
	assert.equal(fired.durationMs, 200);
	assert.equal(det.recordRaf('t1', 1550).triggered, false);

	det.reset('t1');
	assert.equal(det.recordRaf('t1', 2000).frameCount, 1);

	det.clear();
	assert.equal(det.recordRaf('t1', 2100).frameCount, 1);
});

test('ServerWorkerHost runs worker scripts, resolves fetch URLs, routes messages/errors, and cleans up', async () => {
	const messages = [];
	const errors = [];
	const fetchedUrls = [];

	const host = new ServerWorkerHost(
		(ev) => messages.push(ev),
		(ev) => errors.push(ev),
		async (input) => {
			fetchedUrls.push(String(input));
			return new Response('ok', { status: 200 });
		},
	);

	try {
		host.spawnWorker(
			'w1',
			'https://example.test/app/worker.js',
			`
				let count = 0;
				const seen = [];
				const extra = (ev) => { seen.push('L:' + ev.data.n); };
				self.addEventListener('message', extra);
				self.onmessage = (ev) => {
					if (ev.data.cmd === 'drop') {
						self.removeEventListener('message', extra);
						return;
					}
					if (ev.data.cmd === 'boom') {
						throw new Error('worker-boom');
					}
					if (ev.data.cmd === 'fetch') {
						fetch('./data.json');
						return;
					}
					count++;
					postMessage({ count, href: location.href, seen: seen.slice() });
				};
				postMessage({ ready: true, origin: location.origin });
			`,
			'worker',
		);

		assert.equal(host.listActive().length, 1);
		assert.deepEqual(messages[0], {
			workerId: 'w1',
			kind: 'worker',
			data: { ready: true, origin: 'https://example.test' },
		});

		assert.equal(host.postToWorker('w1', { n: 1 }), true);
		assert.equal(messages[1].data.count, 1);
		assert.equal(messages[1].data.href, 'https://example.test/app/worker.js');

		host.postToWorker('w1', { cmd: 'drop' });
		host.postToWorker('w1', { n: 2 });
		assert.deepEqual(messages[2].data.seen, ['L:1']);

		host.postToWorker('w1', { cmd: 'fetch' });
		assert.deepEqual(fetchedUrls, ['https://example.test/app/data.json']);

		host.postToWorker('w1', { cmd: 'boom' });
		assert.equal(errors.length, 1);
		assert.equal(errors[0].workerId, 'w1');
		assert.equal(errors[0].error, 'Error: worker-boom');

		assert.equal(host.terminateWorker('w1'), true);
		assert.equal(host.terminateWorker('w1'), false);
		assert.equal(host.postToWorker('w1', { n: 3 }), false);
		assert.equal(host.listActive().length, 0);
	} finally {
		host.dispose();
	}
});
