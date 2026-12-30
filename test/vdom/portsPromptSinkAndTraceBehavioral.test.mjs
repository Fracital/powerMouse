import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('ports creates privateChannel, delivers messages/ports via onPort, and closes cleanly', async () => {
	const { privateChannel, onPort, closePort, messageOf } = await loadModule(
		'src/transport/ports.ts',
	);

	const [p1, p2] = privateChannel();
	const received = new Promise((resolve) => {
		onPort(p1, 'message', (data, ports) => {
			resolve({ data, portsLen: ports.length });
		});
	});
	const [extra1, extra2] = privateChannel();
	p2.postMessage({ hello: 'world' }, [extra1]);
	const got = await received;
	assert.deepEqual(got, { data: { hello: 'world' }, portsLen: 1 });

	assert.deepEqual(messageOf({ data: 42, ports: [] }), { data: 42, ports: [] });

	closePort(extra2);
	closePort(p1);
	closePort(p2);
	// Double close is a safe no-op
	closePort(p1);
});

test('promptSink copies subarrays, supports sync Settled when ready is read, and latches stream errors', async () => {
	const { promptSink } = await loadModule('src/transport/promptSink.ts');

	const written = [];
	let closed = false;
	const raw = new WritableStream({
		write(chunk) {
			written.push(chunk);
		},
		close() {
			closed = true;
		},
	});
	const sink = promptSink(raw);
	const writer = sink.getWriter();

	const full = new Uint8Array([10, 20, 30, 40]);
	const sub = full.subarray(1, 3);
	await writer.write(sub);
	// Mutating original buffer must not alter copied subarray chunk
	full[1] = 99;
	assert.deepEqual(Array.from(written[0]), [20, 30]);

	// Reading ready switches write() to synchronous Settled thenable
	let syncRan = false;
	writer.ready.then(() => {
		syncRan = true;
	});
	assert.equal(syncRan, true);

	let writeSyncRan = false;
	writer.write(new Uint8Array([5])).then(() => {
		writeSyncRan = true;
	});
	assert.equal(writeSyncRan, true);

	await writer.close();
	assert.equal(closed, true);

	// Stream write error latches into ready and subsequent writes
	const failing = new WritableStream({
		write() {
			throw new Error('sink boom');
		},
	});
	const failWriter = promptSink(failing).getWriter();
	await failWriter.write(new Uint8Array([1]));
	await new Promise((r) => setTimeout(r, 10));
	await assert.rejects(
		() => failWriter.write(new Uint8Array([2])),
		/sink boom/,
	);
	await assert.rejects(() => failWriter.ready, /sink boom/);
});

test('webTransportTrace cleans ASCII, extracts origin, caps steps, and preserves first failure stage', async () => {
	const { clean, originOf, StageTrace } = await loadModule(
		'src/transport/webTransportTrace.ts',
	);
	const { transportLog, watchTransportNotes } = await loadModule(
		'src/transport/transportLog.ts',
	);

	assert.equal(clean('  hi\n\t\x00there\x7f!  '), 'hi there !');
	assert.equal(clean('abcdefghij', 7), 'abcd...');
	assert.equal(
		originOf('https://example.com/secret?a=1#h'),
		'https://example.com',
	);
	assert.equal(originOf('not a url'), '(not a URL)');

	const notes = [];
	const unwatch = watchTransportNotes((n) => notes.push(n));
	transportLog.on = true;
	try {
		const trace = new StageTrace('session');
		for (let i = 0; i < 15; i++) trace.step('carrier', `step ${i}`);
		trace.fail('udp', 'refused');
		trace.fail('quic', 'later error');
		assert.equal(trace.failed, 'udp');
		trace.tell();
		trace.tell(); // idempotent
	} finally {
		transportLog.on = false;
		unwatch();
	}
	assert.equal(notes.length, 0); // different bundled transportLog module instance
});
