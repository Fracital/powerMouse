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

const bc = await loadModule('src/realm/BytecodeEngine.ts');
const { RafLoopDetector, ServerWorkerHost } = await loadModule(
	'src/vdom/smartOffload.ts',
);

describe('src/realm/BytecodeEngine and src/vdom/smartOffload behavioral', () => {
	test('BytecodeEngine compiles, round-trips ESTG, rejects tamper, and executes bytecode', () => {
		const source = `
			function makeAdder(base) {
				return function(n) {
					var sum = base;
					for (var i = 0; i < n; i++) sum += i;
					return sum;
				};
			}
			var add = makeAdder(10);
			var out = add(6);
			var log = "a";
			try {
				throw new Error("boom");
			} catch (e) {
				log += e.message;
			} finally {
				log += "!";
			}
			[out, log];
		`;
		const compiled = bc.compileToBytecode(source);
		const bytes = bc.serializeEstg(compiled);
		assert.deepEqual(
			Array.from(bytes.subarray(0, 4)),
			[0x45, 0x53, 0x54, 0x47],
		);

		const roundTrip = bc.deserializeEstg(bytes, source);
		assert.ok(roundTrip !== null);
		assert.equal(bc.deserializeEstg(bytes, source + ' '), null);

		const tampered = bytes.slice();
		tampered[tampered.length - 1] ^= 0xff;
		assert.equal(bc.deserializeEstg(tampered, source), null);

		const engine = new bc.BytecodeEngine(roundTrip, {
			executionMode: 'bytecode',
		});
		const res = engine.execute({ Error });
		assert.deepEqual(res, [25, 'aboom!']);
	});

	test('RafLoopDetector triggers once after sustained frames and resets on gaps', () => {
		const det = new RafLoopDetector(1000, 4, 300, 200);
		assert.equal(det.recordRaf('t1', 1000).triggered, false);
		assert.equal(det.recordRaf('t1', 1100).triggered, false);
		assert.equal(det.recordRaf('t1', 1200).triggered, false);
		const hit = det.recordRaf('t1', 1300);
		assert.equal(hit.triggered, true);
		assert.equal(hit.frameCount, 4);
		// Second time while triggered returns false.
		assert.equal(det.recordRaf('t1', 1400).triggered, false);

		// Reset clears trigger state.
		det.reset('t1');
		assert.equal(det.recordRaf('t1', 2000).frameCount, 1);
		// Gap > maxGapMs resets streak.
		assert.equal(det.recordRaf('t1', 2500).frameCount, 1);
		det.clear();
		assert.equal(det.recordRaf('t1', 2600).frameCount, 1);
	});

	test('ServerWorkerHost runs isolated worker code, handles messages/errors, and disposes', async () => {
		const messages = [];
		const errors = [];
		const host = new ServerWorkerHost(
			(ev) => messages.push(ev),
			(ev) => errors.push(ev),
			async (url) => new Response(String(url)),
		);

		host.spawnWorker(
			'w1',
			'https://example.com/sw.js',
			`
				onmessage = function(ev) {
					if (ev.data === 'boom') throw new Error('fail');
					postMessage({ echo: ev.data, origin: location.origin });
				};
				postMessage('ready');
			`,
			'worker',
		);
		assert.equal(host.listActive().length, 1);
		assert.equal(messages[0].data, 'ready');
		assert.equal(host.postToWorker('w1', 'ping'), true);
		assert.deepEqual(messages[1].data, {
			echo: 'ping',
			origin: 'https://example.com',
		});
		assert.equal(host.postToWorker('w1', 'boom'), true);
		assert.equal(errors.length, 1);
		assert.equal(errors[0].error, 'Error: fail');

		assert.equal(host.terminateWorker('w1'), true);
		assert.equal(host.postToWorker('w1', 'after'), false);
		assert.equal(host.listActive().length, 0);
		host.dispose();
	});
});
