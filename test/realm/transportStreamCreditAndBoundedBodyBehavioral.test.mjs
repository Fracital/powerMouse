import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					STREAM_CREDIT,
					STREAM_LIMIT,
					namesStreamCredit,
					serverStreamLimit,
					relayCredit,
					StreamCreditWatch,
				} from './src/transport/streamCredit.ts';
				export { HOLD_MAX, boundedBody } from './src/transport/boundedBody.ts';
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

function makeInfoPacket(extensions, streamId = 0) {
	const parts = [];
	let total = 7;
	for (const { id, payload = new Uint8Array(0) } of extensions) {
		parts.push({ id, payload });
		total += 5 + payload.length;
	}
	const buf = new Uint8Array(total);
	buf[0] = 0x05; // INFO
	buf[1] = streamId & 0xff;
	buf[2] = (streamId >>> 8) & 0xff;
	buf[3] = (streamId >>> 16) & 0xff;
	buf[4] = (streamId >>> 24) & 0xff;
	// version u16 LE = 2
	buf[5] = 2;
	buf[6] = 0;
	let at = 7;
	for (const { id, payload } of parts) {
		buf[at] = id;
		const len = payload.length;
		buf[at + 1] = len & 0xff;
		buf[at + 2] = (len >>> 8) & 0xff;
		buf[at + 3] = (len >>> 16) & 0xff;
		buf[at + 4] = (len >>> 24) & 0xff;
		buf.set(payload, at + 5);
		at += 5 + len;
	}
	return buf;
}

function u32leBytes(val) {
	const b = new Uint8Array(4);
	b[0] = val & 0xff;
	b[1] = (val >>> 8) & 0xff;
	b[2] = (val >>> 16) & 0xff;
	b[3] = (val >>> 24) & 0xff;
	return b;
}

test('streamCredit: namesStreamCredit and serverStreamLimit parse INFO packets', async () => {
	const { STREAM_CREDIT, STREAM_LIMIT, namesStreamCredit, serverStreamLimit } =
		await loadModules();

	assert.equal(namesStreamCredit(new Uint8Array(6)), false);
	assert.equal(
		namesStreamCredit(makeInfoPacket([{ id: STREAM_CREDIT }], 1)),
		false,
	);
	assert.equal(
		namesStreamCredit(
			makeInfoPacket([{ id: 0x01, payload: new Uint8Array([9]) }]),
		),
		false,
	);
	assert.equal(
		namesStreamCredit(
			makeInfoPacket([
				{ id: 0x01, payload: new Uint8Array([1, 2]) },
				{ id: STREAM_CREDIT },
			]),
		),
		true,
	);

	// truncated extension length stops parsing cleanly
	const truncated = makeInfoPacket([{ id: STREAM_CREDIT }]);
	truncated[8] = 0xff;
	assert.equal(namesStreamCredit(truncated), false);

	assert.equal(serverStreamLimit(new Uint8Array(6)), null);
	assert.equal(
		serverStreamLimit(
			makeInfoPacket([{ id: STREAM_LIMIT, payload: u32leBytes(0) }]),
		),
		null,
	);
	assert.equal(
		serverStreamLimit(
			makeInfoPacket([{ id: STREAM_LIMIT, payload: u32leBytes(64) }]),
		),
		64,
	);
	assert.equal(
		serverStreamLimit(
			makeInfoPacket([{ id: STREAM_LIMIT, payload: new Uint8Array([1, 2]) }]),
		),
		null,
	);
});

test('streamCredit: StreamCreditWatch tracks newest settled open connection', async () => {
	const { STREAM_CREDIT, relayCredit, StreamCreditWatch } = await loadModules();
	const creditInfo = makeInfoPacket([{ id: STREAM_CREDIT }]);
	const continuePkt = new Uint8Array([0x03, 0, 0, 0, 0]);

	assert.equal(relayCredit.on, false);

	const w1 = new StreamCreditWatch();
	w1.fromServer(creditInfo);
	assert.equal(w1.settled, 0);
	assert.equal(relayCredit.on, false);
	w1.fromClient(creditInfo);
	assert.equal(w1.on, true);
	assert.equal(relayCredit.on, true);

	// newer v1 connection overrides relayCredit.on to false until it ends
	const w2 = new StreamCreditWatch();
	w2.fromServer(continuePkt);
	assert.equal(w2.on, false);
	assert.equal(relayCredit.on, false);

	w2.end();
	assert.equal(relayCredit.on, true);

	w1.end();
	assert.equal(relayCredit.on, false);
});

test('boundedBody: bypasses protected bodies and buffers/cancels unbounded h1 bodies', async () => {
	const { HOLD_MAX, relayCredit, boundedBody } = await loadModules();
	relayCredit.on = false;

	const makeStream = (chunks) =>
		new ReadableStream({
			start(c) {
				for (const ch of chunks) c.enqueue(ch);
				c.close();
			},
		});

	// bypass when body !== response.body
	const bodyA = makeStream([]);
	const otherBody = makeStream([]);
	assert.equal(
		boundedBody(
			{ body: bodyA, headers: [], httpVersion: 'http/1.1' },
			otherBody,
		),
		otherBody,
	);

	// bypass for h2, h3, missing protocol
	for (const httpVersion of ['h2', 'h3', undefined]) {
		const b = makeStream([]);
		assert.equal(boundedBody({ body: b, headers: [], httpVersion }, b), b);
	}

	// bypass when content-length is within HOLD_MAX (whitespace-trimmed, mixed case)
	const shortBody = makeStream([]);
	assert.equal(
		boundedBody(
			{
				body: shortBody,
				headers: [['Content-Length', ` ${HOLD_MAX} `]],
				httpVersion: 'http/1.1',
			},
			shortBody,
		),
		shortBody,
	);

	// bypass when relayCredit.on is true
	relayCredit.on = true;
	const creditedBody = makeStream([]);
	assert.equal(
		boundedBody(
			{ body: creditedBody, headers: [], httpVersion: 'http/1.1' },
			creditedBody,
		),
		creditedBody,
	);
	relayCredit.on = false;

	// unbounded http/1.1 body is wrapped and delivers chunks in order
	const raw = makeStream([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]);
	const wrapped = boundedBody(
		{ body: raw, headers: [], httpVersion: 'http/1.1' },
		raw,
	);
	assert.notEqual(wrapped, raw);
	const out = [];
	const reader = wrapped.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out.push(...value);
	}
	assert.deepEqual(out, [1, 2, 3, 4, 5]);

	// cancel propagates to underlying stream
	let cancelledReason = null;
	const cancellable = new ReadableStream({
		cancel(reason) {
			cancelledReason = reason;
		},
	});
	const wrappedCancel = boundedBody(
		{ body: cancellable, headers: [], httpVersion: 'http/1.1' },
		cancellable,
	);
	await wrappedCancel.cancel('stop');
	assert.equal(cancelledReason, 'stop');
});
