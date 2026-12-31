import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const ROOT_SW_SRC = readFileSync(
	path.resolve('demo/public/test/root-sw.js'),
	'utf8',
);

test('demo/public/test/root-sw.js skips waiting, claims clients, and broadcasts revive and hello messages', async () => {
	const listeners = new Map();
	const clientA = {
		messages: [],
		postMessage: (m) => clientA.messages.push(m),
	};
	const clientB = {
		messages: [],
		postMessage: (m) => clientB.messages.push(m),
	};
	let skipped = 0;
	let claimed = 0;
	let matchAllOpts = null;

	const self = {
		skipWaiting: async () => {
			skipped++;
		},
		clients: {
			claim: async () => {
				claimed++;
			},
			matchAll: async (opts) => {
				matchAllOpts = opts;
				return [clientA, clientB];
			},
		},
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(fn);
		},
	};

	vm.runInNewContext(ROOT_SW_SRC, { self }, { filename: 'root-sw.js' });

	const runEvent = async (type, extra = {}) => {
		const waited = [];
		for (const fn of listeners.get(type) ?? []) {
			fn({
				...extra,
				waitUntil(p) {
					waited.push(Promise.resolve(p));
				},
			});
		}
		await Promise.all(waited);
	};

	await runEvent('install');
	assert.equal(skipped, 1);

	await runEvent('activate');
	assert.equal(claimed, 1);
	assert.deepEqual({ ...matchAllOpts }, { includeUncontrolled: true });
	const expected = [
		{ $stomp$swRevive: { build: 'foreign' } },
		{ hello: 'from the host root worker' },
	];
	const norm = (x) => JSON.parse(JSON.stringify(x));
	assert.deepEqual(norm(clientA.messages), expected);
	assert.deepEqual(norm(clientB.messages), expected);

	await runEvent('message', { data: 'ignore' });
	assert.equal(clientA.messages.length, 2);

	await runEvent('message', { data: 'broadcast' });
	assert.deepEqual(norm(clientA.messages), [...expected, ...expected]);
	assert.deepEqual(norm(clientB.messages), [...expected, ...expected]);
});
