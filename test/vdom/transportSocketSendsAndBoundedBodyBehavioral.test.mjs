import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const builtSends = await esbuild.build({
	entryPoints: [`${root}src/transport/socketSends.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { acknowledgedSends, settledSends } = await import(
	`data:text/javascript;base64,${Buffer.from(builtSends.outputFiles[0].text).toString('base64')}#socket-sends-w793`
);

const builtBounded = await esbuild.build({
	entryPoints: [`${root}src/transport/boundedBody.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { HOLD_MAX, boundedBody } = await import(
	`data:text/javascript;base64,${Buffer.from(builtBounded.outputFiles[0].text).toString('base64')}#bounded-body-w793`
);

test('acknowledgedSends preserves order and settledSends serializes epoxy socket sends', async () => {
	const acks = [];
	const deferreds = [];
	const sendFn = acknowledgedSends(
		(data) =>
			new Promise((resolve, reject) => {
				deferreds.push({ data, resolve, reject });
			}),
		() => acks.push(acks.length + 1),
	);

	void sendFn('first');
	void sendFn('second');
	assert.equal(acks.length, 0);

	deferreds[1].resolve();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(acks.length, 0);

	deferreds[0].reject(new Error('fail'));
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(acks, [1, 2]);

	const order = [];
	class FakeEpoxy {
		constructor() {
			this.client = {
				connect_websocket: async () => ({
					send: async (d) => {
						order.push(`start:${d}`);
						await new Promise((r) => setTimeout(r, 5));
						order.push(`end:${d}`);
					},
					close: async (code) => {
						order.push(`close:${code}`);
					},
				}),
			};
		}
		connect() {
			void this.client.connect_websocket();
			return [() => {}, () => {}];
		}
	}
	const Wrapped = settledSends(FakeEpoxy);
	const inst = new Wrapped();
	const [send, close] = inst.connect();
	const p1 = send('a');
	const p2 = send('b');
	close(1000, 'bye');
	await Promise.all([p1, p2]);
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(order, [
		'start:a',
		'end:a',
		'start:b',
		'end:b',
		'close:1000',
	]);
});

test('boundedBody keeps HOLD_MAX at 64 MiB and bypasses h2, h3, unknown protocol, and short bodies', () => {
	assert.equal(HOLD_MAX, 64 * 1024 * 1024);
	const body = new ReadableStream({
		start(controller) {
			controller.close();
		},
	});

	assert.equal(
		boundedBody({ body, headers: [], httpVersion: 'h2' }, body),
		body,
	);
	assert.equal(
		boundedBody({ body, headers: [], httpVersion: 'h3' }, body),
		body,
	);
	assert.equal(boundedBody({ body, headers: [] }, body), body);
	assert.equal(
		boundedBody(
			{ body, headers: [['content-length', '1024']], httpVersion: 'http/1.1' },
			body,
		),
		body,
	);
	assert.equal(
		boundedBody(
			{
				body,
				headers: [['content-length', String(HOLD_MAX)]],
				httpVersion: 'http/1.1',
			},
			body,
		),
		body,
	);
});
