import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as ports from './src/transport/ports.ts';
				export * as shards from './src/transport/shards.ts';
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

test('ports helpers deliver messages, transfer ports, read messageOf, and close safely', async () => {
	const { ports } = await loadModules();
	const [keep, send] = ports.privateChannel();
	const [extraA, extraB] = ports.privateChannel();

	const received = new Promise((resolve) => {
		ports.onPort(keep, 'message', (data, transferred) => {
			resolve({ data, transferred });
		});
	});

	send.postMessage({ ok: true }, [extraB]);
	const msg = await received;
	assert.deepEqual(msg.data, { ok: true });
	assert.equal(msg.transferred.length, 1);

	const event = new MessageEvent('message', { data: 'hello' });
	const replayed = new MessageEvent('message', { data: 'hello' });
	ports.replayOf(event, replayed);
	const parsed = ports.messageOf(event);
	assert.ok(parsed);
	assert.equal(parsed.data, 'hello');
	assert.equal(parsed.ports.length, 0);

	// Throwing event getter causes messageOf to return null
	const badEvent = {};
	Object.defineProperty(badEvent, 'data', {
		get() {
			throw new Error('unreadable');
		},
	});
	assert.equal(ports.messageOf(badEvent), null);

	// closePort handles both real ports and invalid values without throwing
	ports.closePort(extraA);
	ports.closePort(msg.transferred[0]);
	ports.closePort(keep);
	ports.closePort(send);
	ports.closePort(null);
});

test('shards exports constants, errorText, and Saturation state', async () => {
	const { shards } = await loadModules();

	assert.equal(shards.SHARD_WORKER_NAME, 'stomp-shard');
	assert.equal(shards.SHARD_RPC, '$stomp$shard');
	assert.equal(shards.SATURATED_LAG_MS, 6);

	assert.equal(shards.errorText(new Error('boom')), 'boom');
	assert.equal(shards.errorText('plain'), 'plain');
	assert.equal(shards.errorText(null), 'null');
	assert.equal(shards.errorText(undefined), 'undefined');
	assert.equal(shards.errorText(42), '42');

	const changes = [];
	const sat = new shards.Saturation((s) => changes.push(s));
	assert.equal(sat.saturated, false);
	assert.equal(sat.lag, 0);
	assert.deepEqual(changes, []);
});

test('Saturation reports saturated when lag exceeds SATURATED_LAG_MS and resets after quiet', async (t) => {
	const { shards } = await loadModules();
	const OrigMessageChannel = globalThis.MessageChannel;
	const createdChannels = [];
	let onProbeDone = null;
	globalThis.MessageChannel = class extends OrigMessageChannel {
		constructor() {
			super();
			createdChannels.push(this);
			const origAdd = this.port1.addEventListener.bind(this.port1);
			origAdd('message', () => {
				if (onProbeDone) {
					const fn = onProbeDone;
					onProbeDone = null;
					queueMicrotask(fn);
				}
			});
		}
	};

	let fakeNow = 1000;
	let probeCalls = 0;
	t.mock.method(performance, 'now', () => {
		const val = fakeNow;
		// Advance time on each call during probe->measure to simulate heavy lag
		if (probeCalls > 0) fakeNow += 20;
		return val;
	});

	t.mock.timers.enable({ apis: ['setTimeout'] });
	const changes = [];
	const sat = new shards.Saturation((s) => changes.push(s));
	try {
		sat.busy();
		sat.busy();

		probeCalls = 1;
		const firstDone = new Promise((r) => {
			onProbeDone = r;
		});
		t.mock.timers.tick(100);
		await firstDone;
		assert.equal(sat.saturated, true);
		assert.ok(sat.lag > shards.SATURATED_LAG_MS);
		assert.deepEqual(changes, [true]);

		// Advance past QUIET_MS (1000ms) with no further busy() calls
		probeCalls = 0;
		fakeNow += 1500;
		const secondDone = new Promise((r) => {
			onProbeDone = r;
		});
		t.mock.timers.tick(100);
		await secondDone;
		assert.equal(sat.saturated, false);
		assert.equal(sat.lag, 0);
		assert.deepEqual(changes, [true, false]);
	} finally {
		t.mock.timers.reset();
		globalThis.MessageChannel = OrigMessageChannel;
		for (const ch of createdChannels) {
			ch.port1.close();
			ch.port2.close();
		}
	}
});
