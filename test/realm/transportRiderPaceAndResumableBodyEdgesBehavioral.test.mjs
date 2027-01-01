import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { paceRider } from './src/transport/riderPace.ts';
				export {
					RESUME_MIN,
					resumableBody,
				} from './src/transport/resumableBody.ts';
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

function makePacket(type, streamId, payload = []) {
	const buf = new ArrayBuffer(5 + payload.length);
	const view = new Uint8Array(buf);
	view[0] = type;
	view[1] = streamId & 0xff;
	view[2] = (streamId >>> 8) & 0xff;
	view[3] = (streamId >>> 16) & 0xff;
	view[4] = (streamId >>> 24) & 0xff;
	view.set(payload, 5);
	return buf;
}

test('paceRider: forwards packets, reports took bytes, and drains on end(true)', async () => {
	const { paceRider } = await loadModules();
	const tookMessages = [];
	const delivered = [];
	const port = {
		postMessage: (msg) => tookMessages.push(msg),
	};

	const pace = paceRider(port, (pkt) => delivered.push(pkt));
	const tcpData = makePacket(0x02, 1, [1, 2, 3, 4]);
	const udpConnect = new Uint8Array(makePacket(0x01, 5, [0x02])); // UDP
	pace.sent(udpConnect);
	const udpData = makePacket(0x02, 5, [9, 8]);

	pace.take([tcpData, udpData]);
	assert.equal(delivered.length, 2);
	assert.equal(tookMessages.length, 1);
	assert.equal(tookMessages[0].took, tcpData.byteLength + udpData.byteLength);

	// Closing UDP stream removes it from bypass set; ending twice is a no-op
	pace.take([makePacket(0x04, 5)]);
	pace.end(true);
	pace.end(true);
	assert.equal(delivered.length, 3);
});

test('resumableBody: skips h2/h3, non-GET, weak ETag, encoded, and short responses', async () => {
	const { RESUME_MIN, resumableBody } = await loadModules();
	const noopTransport = {
		request: async () => {
			throw new Error('should not resume');
		},
	};
	const url = new URL('https://media.example/video.mp4');
	const makeBody = () => new ReadableStream();
	const bigLen = String(RESUME_MIN + 1024);

	// h2 and h3 bypass wrapper
	for (const httpVersion of ['h2', 'h3']) {
		const body = makeBody();
		const res = {
			status: 200,
			httpVersion,
			headers: [
				['ETag', '"abc"'],
				['Accept-Ranges', 'bytes'],
				['Content-Length', bigLen],
			],
			body,
		};
		assert.equal(resumableBody(noopTransport, url, 'GET', [], res), body);
	}

	// Non-GET bypasses wrapper
	{
		const body = makeBody();
		const res = {
			status: 200,
			httpVersion: 'http/1.1',
			headers: [
				['ETag', '"abc"'],
				['Accept-Ranges', 'bytes'],
				['Content-Length', bigLen],
			],
			body,
		};
		assert.equal(resumableBody(noopTransport, url, 'POST', [], res), body);
	}

	// Weak ETag without Last-Modified bypasses wrapper
	{
		const body = makeBody();
		const res = {
			status: 200,
			httpVersion: 'http/1.1',
			headers: [
				['ETag', 'W/"weak"'],
				['Accept-Ranges', 'bytes'],
				['Content-Length', bigLen],
			],
			body,
		};
		assert.equal(resumableBody(noopTransport, url, 'GET', [], res), body);
	}

	// Non-identity content-encoding bypasses wrapper
	{
		const body = makeBody();
		const res = {
			status: 200,
			httpVersion: 'http/1.1',
			headers: [
				['ETag', '"abc"'],
				['Accept-Ranges', 'bytes'],
				['Content-Length', bigLen],
				['Content-Encoding', 'gzip'],
			],
			body,
		};
		assert.equal(resumableBody(noopTransport, url, 'GET', [], res), body);
	}

	// Content-Length <= RESUME_MIN bypasses wrapper
	{
		const body = makeBody();
		const res = {
			status: 200,
			httpVersion: 'http/1.1',
			headers: [
				['ETag', '"abc"'],
				['Accept-Ranges', 'bytes'],
				['Content-Length', String(RESUME_MIN)],
			],
			body,
		};
		assert.equal(resumableBody(noopTransport, url, 'GET', [], res), body);
	}

	// Eligible HTTP/1.1 200 GET wraps body and delivers bytes in order
	const payload = new Uint8Array([10, 20, 30, 40]);
	const raw = new ReadableStream({
		start(c) {
			c.enqueue(payload);
			c.close();
		},
	});
	const wrapped = resumableBody(noopTransport, url, 'GET', [], {
		status: 200,
		httpVersion: 'http/1.1',
		headers: [
			['ETag', '"strong"'],
			['Accept-Ranges', 'bytes'],
			['Content-Length', bigLen],
		],
		body: raw,
	});
	assert.notEqual(wrapped, raw);
	const r = wrapped.getReader();
	const got = await r.read();
	assert.deepEqual([...got.value], [10, 20, 30, 40]);
	assert.equal((await r.read()).done, true);
});
