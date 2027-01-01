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
					PER_GROUP,
					QueuedCancel,
					SocketPool,
					WebSocketGate,
					endpointOf,
					fieldsOf,
				} from './src/transport/socketPool.ts';
				export { shardCount } from './src/transport/ShardedTransport.ts';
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

test('socketPool: SocketPool enforces PER_GROUP=6, orders by urgency, cancels queued, and promotes h2', async () => {
	const { PER_GROUP, QueuedCancel, SocketPool, fieldsOf } = await loadModules();
	assert.equal(PER_GROUP, 6);

	const f = fieldsOf(new URL('https://a.example/x'), [
		['$stomp$queue', '2 anonymous req-1 500 image'],
		['$stomp$network', 'p1'],
	]);
	assert.equal(f.origin, 'https://a.example');
	assert.equal(f.partition, 'p1');
	assert.equal(f.credentials, 'anonymous');
	assert.equal(f.urgency, 2);
	assert.equal(f.id, 'req-1');
	assert.equal(f.asked, 500);
	assert.equal(f.image, true);

	const pool = new SocketPool(null);
	const url = new URL('https://h1.example/res');
	const held = [];
	for (let i = 0; i < PER_GROUP; i++) {
		held.push(
			await pool.take(url, [
				['$stomp$queue', `1 credentialed a${i} ${100 + i}`],
			]),
		);
	}

	const order = [];
	const lowP = pool
		.take(url, [['$stomp$queue', '3 credentialed low 200']])
		.then((t) => {
			order.push('low');
			return t;
		});
	const cancelP = pool.take(url, [['$stomp$queue', '2 credentialed gone 201']]);
	const highP = pool
		.take(url, [['$stomp$queue', '0 credentialed high 202']])
		.then((t) => {
			order.push('high');
			return t;
		});

	pool.cancel('gone');
	await assert.rejects(() => cancelP, QueuedCancel);

	// Release two slots: high runs before low
	held[0].failed();
	held[1].failed();
	const highT = await highP;
	const lowT = await lowP;
	assert.deepEqual(order, ['high', 'low']);

	// Learning h2 unblocks queued requests immediately without holding slots
	const queuedAfter = pool.take(url, [
		['$stomp$queue', '1 credentialed h2q 300'],
	]);
	highT.answered({ status: 200, headers: [], body: null, httpVersion: '2' });
	const h2T = await queuedAfter;
	lowT.failed();
	h2T.failed();
	for (let i = 2; i < held.length; i++) held[i].failed();
});

test('socketPool: WebSocketGate serializes handshakes per endpoint and enforces limit', async () => {
	const { WebSocketGate, endpointOf } = await loadModules();
	assert.equal(endpointOf(new URL('wss://ws.example/chat')), 'ws.example:443');
	assert.equal(endpointOf(new URL('ws://ws.example:9000/')), 'ws.example:9000');

	const gate = new WebSocketGate(2);
	const u = new URL('wss://ws.example/chat');
	const p1 = await gate.admit(u);
	assert.ok(p1);

	let secondOpened = false;
	const p2Promise = gate.admit(u).then((p) => {
		secondOpened = true;
		return p;
	});
	// Third request exceeds limit=2 immediately
	assert.equal(await gate.admit(u), null);
	assert.equal(secondOpened, false);

	p1.connected();
	const p2 = await p2Promise;
	assert.ok(p2);
	assert.equal(secondOpened, true);

	p1.closed();
	p2.closed();
});

test('ShardedTransport: shardCount clamps numeric and object specs', async () => {
	const { shardCount } = await loadModules();
	assert.deepEqual(shardCount(1), { max: 1, start: 1 });
	assert.deepEqual(shardCount(99), { max: 16, start: 1 });
	assert.deepEqual(shardCount({ max: 4, start: 10 }), { max: 4, start: 4 });
	assert.deepEqual(shardCount({ max: 3, start: 2 }), { max: 3, start: 2 });
});
