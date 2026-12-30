import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('socketPool: fieldsOf, reportsVersion, endpointOf, and untilDone', async () => {
	const mod = await bundleAndImport('src/transport/socketPool.ts');
	assert.equal(mod.PER_GROUP, 6);
	assert.equal(mod.TOTAL, 256);
	assert.equal(mod.WEBSOCKETS, 255);

	const fields = mod.fieldsOf(new URL('https://example.test:8443/a'), [
		['$stomp$queue', '3 anonymous r1 1000 image'],
		['$stomp$network', 'https://top.test same-site'],
	]);
	assert.equal(fields.origin, 'https://example.test:8443');
	assert.equal(fields.urgency, 3);
	assert.equal(fields.credentials, 'anonymous');
	assert.equal(fields.id, 'r1');
	assert.equal(fields.asked, 1000);
	assert.equal(fields.image, true);
	assert.equal(fields.partition, 'https://top.test same-site');

	assert.equal(
		mod.reportsVersion({ fieldSupport: { httpVersion: true } }),
		true,
	);
	assert.equal(mod.reportsVersion({}), false);

	assert.equal(mod.endpointOf(new URL('wss://ws.test/chat')), 'ws.test:443');
	assert.equal(mod.endpointOf(new URL('ws://ws.test/chat')), 'ws.test:80');
	assert.equal(
		mod.endpointOf(new URL('wss://ws.test:9000/chat')),
		'ws.test:9000',
	);

	let doneCount = 0;
	const tracked = mod.untilDone(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.close();
			},
		}),
		() => {
			doneCount++;
		},
	);
	const reader = tracked.getReader();
	assert.deepEqual([...(await reader.read()).value], [1, 2]);
	assert.equal((await reader.read()).done, true);
	assert.equal(doneCount, 1);
});

test('socketPool: enforces PER_GROUP=6, orders by urgency/raise, cancels, and unlocks on h2', async () => {
	const mod = await bundleAndImport('src/transport/socketPool.ts');
	const pool = new mod.SocketPool();
	const url = new URL('https://api.test/');
	const held = [];
	for (let i = 0; i < mod.PER_GROUP; i++) {
		held.push(
			await pool.take(url, [['$stomp$queue', `1 credentialed h${i} ${i + 1}`]]),
		);
	}

	const order = [];
	const waitsSeen = [];
	const low = pool
		.take(url, [['$stomp$queue', '5 credentialed low 100 image']], (id) =>
			waitsSeen.push(id),
		)
		.then((t) => {
			order.push('low');
			return t;
		});
	const cancelled = pool.take(url, [
		['$stomp$queue', '2 credentialed cancel-me 101'],
	]);
	const mid = pool
		.take(url, [['$stomp$queue', '3 credentialed mid 102']])
		.then((t) => {
			order.push('mid');
			return t;
		});

	// Raising low to urgency 1 puts it ahead of mid.
	pool.raise('low', 1);
	pool.cancel('cancel-me');
	await assert.rejects(() => cancelled, mod.QueuedCancel);
	assert.deepEqual(waitsSeen, ['low']);

	// Release one slot: low goes first.
	held[0].failed();
	const lowTicket = await low;
	assert.deepEqual(order, ['low']);

	// Answering with HTTP/2 marks the group multiplexed and releases mid immediately.
	lowTicket.answered({
		status: 200,
		statusText: 'OK',
		headers: [],
		body: null,
		httpVersion: '2',
	});
	const midTicket = await mid;
	assert.deepEqual(order, ['low', 'mid']);
	midTicket.failed();
	for (let i = 1; i < held.length; i++) held[i].failed();
});

test('socketPool: WebSocketGate serializes per endpoint and enforces limit', async () => {
	const mod = await bundleAndImport('src/transport/socketPool.ts');
	const gate = new mod.WebSocketGate(2);
	const wsUrl = new URL('wss://sock.test/live');

	const p1 = await gate.admit(wsUrl);
	assert.ok(p1);

	let secondAdmitted = false;
	const p2Promise = gate.admit(wsUrl).then((pass) => {
		secondAdmitted = true;
		return pass;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(secondAdmitted, false);

	// Limit of 2 is already reached while p1 is open and p2 is queued.
	assert.equal(await gate.admit(new URL('wss://other.test/')), null);

	p1.connected();
	const p2 = await p2Promise;
	assert.equal(secondAdmitted, true);
	p2.connected();
	p1.closed();
	p2.closed();

	const p3 = await gate.admit(new URL('wss://other.test/'));
	assert.ok(p3);
	p3.connected();
	p3.closed();
});
