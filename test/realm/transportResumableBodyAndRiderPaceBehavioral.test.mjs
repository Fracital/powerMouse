import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					BUFFER_MAX,
					RESUME_AT,
					RESUME_MIN,
					resumableBody,
				} from './src/transport/resumableBody.ts';
				export { paceRider } from './src/transport/riderPace.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('resumableBody exports thresholds and leaves non-resumable responses untouched', async () => {
	const { BUFFER_MAX, RESUME_AT, RESUME_MIN, resumableBody } =
		await loadModules();

	assert.equal(BUFFER_MAX, 16 * 1024 * 1024);
	assert.equal(RESUME_AT, 4 * 1024 * 1024);
	assert.equal(RESUME_MIN, 8 * 1024 * 1024);

	const body = new ReadableStream({
		start(ctrl) {
			ctrl.enqueue(new Uint8Array([1, 2, 3]));
			ctrl.close();
		},
	});
	const res = {
		status: 200,
		headers: [['content-length', '3']],
		body,
	};
	const out = resumableBody(
		new URL('https://example.test/file'),
		'GET',
		[],
		res,
		() => Promise.reject(new Error('should not resume')),
	);
	assert.equal(out, undefined);

	// POST is never resumable
	const postRes = {
		status: 200,
		headers: [
			['content-length', String(BUFFER_MAX + RESUME_MIN + 1)],
			['accept-ranges', 'bytes'],
			['etag', '"strong"'],
		],
		body,
	};
	assert.equal(
		resumableBody(
			new URL('https://example.test/file'),
			'POST',
			[],
			postRes,
			() => Promise.reject(new Error('should not resume')),
		),
		undefined,
	);
});

test('paceRider forwards packets, reports took counts, and bypasses queue for UDP streams', async () => {
	const { paceRider } = await loadModules();

	const posted = [];
	const port = {
		postMessage(msg) {
			posted.push(msg);
		},
	};
	const enqueued = [];
	const rider = paceRider(port, (pkt) => enqueued.push(pkt));

	// Send a DATA packet for stream 1 (type=0x02, id=1 LE, payload='hi')
	const dataPkt = new Uint8Array([0x02, 1, 0, 0, 0, 104, 105]).buffer;
	rider.take([dataPkt]);
	assert.equal(enqueued.length, 1);
	assert.equal(posted.length, 1);
	assert.deepEqual(posted[0], { took: dataPkt.byteLength });

	// Mark stream 2 as UDP via CONNECT (type=0x01, id=2 LE, streamType=0x02)
	const connectUdp = new Uint8Array([0x01, 2, 0, 0, 0, 0x02]);
	rider.sent(connectUdp);
	const udpData = new Uint8Array([0x02, 2, 0, 0, 0, 99]).buffer;
	rider.take([udpData]);
	assert.equal(enqueued.length, 2);

	rider.end(true);
});
