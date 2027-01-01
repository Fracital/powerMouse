import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const TARGET_FILES = [
	'src/server/Sync.ts',
	'src/server/documentEncodings.ts',
	'src/server/embedderPolicies.ts',
	'src/server/httpsOnly.ts',
	'src/server/navigationHints.ts',
	'src/server/requestClients.ts',
	'src/server/srcdocVouches.ts',
	'src/server/visitedHops.ts',
];

test('all 8 server state map files use single-iterator 1/8 FIFO batch eviction', () => {
	for (const file of TARGET_FILES) {
		const src = fs.readFileSync(file, 'utf8');
		assert.equal(
			src.includes('keys().next().value'),
			false,
			`${file} still calls keys().next().value`,
		);
		assert.equal(
			src.includes('values().next().value'),
			false,
			`${file} still calls values().next().value`,
		);
		assert.match(src, /if \(--drop === 0\) break;/, `${file} missing batch`);
	}
});

test('1/8 batch eviction preserves FIFO order and clears Sync timers', () => {
	const map = new Map();
	const timers = new Map();
	const cleared = [];
	const limit = 2048;
	const batch = Math.max(1, limit >> 3);

	for (let i = 0; i < limit; i++) {
		map.set(`k${i}`, i);
		timers.set(`k${i}`, i);
	}
	if (map.size >= limit) {
		let drop = batch;
		for (const oldest of map.keys()) {
			const timer = timers.get(oldest);
			if (timer !== undefined) {
				cleared.push(timer);
				timers.delete(oldest);
			}
			map.delete(oldest);
			if (--drop === 0) break;
		}
	}
	map.set(`k${limit}`, limit);
	timers.set(`k${limit}`, limit);

	assert.equal(map.size, limit - batch + 1);
	assert.equal(cleared.length, batch);
	assert.equal(cleared[0], 0);
	assert.equal(cleared[batch - 1], batch - 1);
	assert.equal(map.has('k0'), false);
	assert.equal(map.has(`k${batch - 1}`), false);
	assert.equal(map.has(`k${batch}`), true);
	assert.equal(map.get(`k${limit}`), limit);
});
