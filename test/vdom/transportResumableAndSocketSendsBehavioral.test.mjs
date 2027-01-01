import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					resumableBody,
					RESUME_MIN,
				} from './src/transport/resumableBody.ts';
				export {
					acknowledgedSends,
					settledSends,
				} from './src/transport/socketSends.ts';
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

test('resumableBody passes through h2/h3, encoded, weak-ETag, and short bodies unchanged', async () => {
	const { resumableBody, RESUME_MIN } = await loadModules();
	const body = new ReadableStream({
		start(c) {
			c.close();
		},
	});
	const remote = new URL('https://cdn.example/video.mp4');
	const noopTransport = {
		async request() {
			throw new Error('should not resume');
		},
	};
	const largeLen = String(RESUME_MIN + 1024);

	// HTTP/2 and HTTP/3 skip range wrapper
	assert.equal(
		resumableBody(noopTransport, remote, 'GET', [], {
			status: 200,
			httpVersion: '2',
			headers: [
				['Content-Length', largeLen],
				['Accept-Ranges', 'bytes'],
				['ETag', '"strong"'],
			],
			body,
		}),
		body,
	);

	// Non-identity Content-Encoding skips range wrapper
	assert.equal(
		resumableBody(noopTransport, remote, 'GET', [], {
			status: 200,
			httpVersion: '1.1',
			headers: [
				['Content-Length', largeLen],
				['Accept-Ranges', 'bytes'],
				['ETag', '"strong"'],
				['Content-Encoding', 'gzip'],
			],
			body,
		}),
		body,
	);

	// Weak ETag without Last-Modified skips range wrapper
	assert.equal(
		resumableBody(noopTransport, remote, 'GET', [], {
			status: 200,
			httpVersion: '1.1',
			headers: [
				['Content-Length', largeLen],
				['Accept-Ranges', 'bytes'],
				['ETag', 'W/"weak"'],
			],
			body,
		}),
		body,
	);

	// Short body (<= RESUME_MIN) skips range wrapper
	assert.equal(
		resumableBody(noopTransport, remote, 'GET', [], {
			status: 200,
			httpVersion: '1.1',
			headers: [
				['Content-Length', String(RESUME_MIN)],
				['Accept-Ranges', 'bytes'],
				['ETag', '"strong"'],
			],
			body,
		}),
		body,
	);
});

test('acknowledgedSends preserves FIFO ack order across async, sync, and throwing sends', async () => {
	const { acknowledgedSends } = await loadModules();
	let resolveFirst;
	const acks = [];
	const order = [];
	const send = acknowledgedSends(
		(data) => {
			order.push(data);
			if (data === 'first') {
				return new Promise((r) => {
					resolveFirst = r;
				});
			}
			if (data === 'second') return Promise.resolve();
			if (data === 'third') throw new Error('sync-boom');
			return undefined;
		},
		() => {
			acks.push(acks.length + 1);
		},
	);

	send('first');
	send('second');
	send('third');
	send('fourth');

	assert.deepEqual(order, ['first', 'second', 'third', 'fourth']);
	assert.deepEqual(acks, []);

	resolveFirst();
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(acks, [1, 2, 3, 4]);
});
