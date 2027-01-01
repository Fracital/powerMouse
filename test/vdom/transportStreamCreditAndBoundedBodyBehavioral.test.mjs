import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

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
				export {
					HOLD_MAX,
					boundedBody,
				} from './src/transport/boundedBody.ts';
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

function makeInfo(extId, payload = []) {
	const pkt = new Uint8Array(7 + 5 + payload.length);
	pkt[0] = 0x05; // INFO
	// stream 0 (bytes 1..4 = 0), version (bytes 5..6 = 2, 0)
	pkt[5] = 2;
	pkt[7] = extId;
	const len = payload.length;
	pkt[8] = len & 0xff;
	pkt[9] = (len >>> 8) & 0xff;
	pkt[10] = (len >>> 16) & 0xff;
	pkt[11] = (len >>> 24) & 0xff;
	pkt.set(payload, 12);
	return pkt;
}

test('streamCredit parses 0xE2/0xE3 extensions and tracks relayCredit via StreamCreditWatch', async () => {
	const {
		STREAM_CREDIT,
		STREAM_LIMIT,
		namesStreamCredit,
		serverStreamLimit,
		relayCredit,
		StreamCreditWatch,
	} = await loadModules();

	const creditInfo = makeInfo(STREAM_CREDIT);
	const limitInfo = makeInfo(STREAM_LIMIT, [64, 0, 0, 0]);
	const unlimitedInfo = makeInfo(STREAM_LIMIT, [0, 0, 0, 0]);

	assert.equal(namesStreamCredit(creditInfo), true);
	assert.equal(namesStreamCredit(limitInfo), false);
	assert.equal(serverStreamLimit(limitInfo), 64);
	assert.equal(serverStreamLimit(unlimitedInfo), null);

	// Malformed 0xFFFFFFFF extension length breaks safely
	const overflow = new Uint8Array([
		0x05,
		0,
		0,
		0,
		0,
		2,
		0,
		STREAM_CREDIT,
		0xff,
		0xff,
		0xff,
		0xff,
	]);
	assert.equal(namesStreamCredit(overflow), false);

	const watch = new StreamCreditWatch();
	assert.equal(relayCredit.on, false);
	watch.fromServer(creditInfo);
	assert.equal(relayCredit.on, false);
	watch.fromClient(creditInfo);
	assert.equal(watch.on, true);
	assert.equal(relayCredit.on, true);
	watch.end();
	assert.equal(relayCredit.on, false);
});

test('boundedBody bypasses h2/short/relayCredit bodies and reads chunked HTTP/1.1 bodies intact', async () => {
	const { HOLD_MAX, boundedBody, relayCredit } = await loadModules();
	const stream = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([1, 2]));
			c.enqueue(new Uint8Array([3]));
			c.close();
		},
	});

	assert.equal(
		boundedBody(
			{ status: 200, httpVersion: '2', headers: [], body: stream },
			stream,
		),
		stream,
	);
	assert.equal(
		boundedBody(
			{
				status: 200,
				httpVersion: '1.1',
				headers: [['Content-Length', String(HOLD_MAX)]],
				body: stream,
			},
			stream,
		),
		stream,
	);

	relayCredit.on = true;
	try {
		assert.equal(
			boundedBody(
				{ status: 200, httpVersion: '1.1', headers: [], body: stream },
				stream,
			),
			stream,
		);
	} finally {
		relayCredit.on = false;
	}

	const wrapped = boundedBody(
		{ status: 200, httpVersion: '1.1', headers: [], body: stream },
		stream,
	);
	assert.notEqual(wrapped, stream);
	const reader = wrapped.getReader();
	const out = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out.push(...value);
	}
	assert.deepEqual(out, [1, 2, 3]);
});
