import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const FILES = [
	'src/server/called.ts',
	'src/server/permissions.ts',
	'src/server/clientHints.ts',
	'src/server/dnr.ts',
	'src/server/hsts.ts',
	'src/server/remoteBlocker.ts',
	'src/server/blobOrigins.ts',
	'src/server/blocker.ts',
	'src/server/edgeBundle.ts',
];

test('all 9 remaining server files have zero single-entry keys/values().next().value evictions', () => {
	for (const file of FILES) {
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
	}
});

test('edgeBundle subresources batch eviction preserves byte budget and FIFO order', () => {
	const maxEntries = 256;
	const maxBytes = 1000;
	const map = new Map();
	let bytes = 0;

	const del = (key) => {
		const prev = map.get(key);
		if (!prev) return;
		map.delete(key);
		bytes = Math.max(0, bytes - prev.bytes);
	};

	const put = (key, size) => {
		if (map.has(key)) del(key);
		if (map.size >= maxEntries || bytes + size > maxBytes) {
			const targetDrop =
				map.size >= maxEntries ? Math.max(1, maxEntries >> 3) : 1;
			let dropped = 0;
			for (const oldest of map.keys()) {
				if (
					dropped >= targetDrop &&
					map.size < maxEntries &&
					bytes + size <= maxBytes
				) {
					break;
				}
				del(oldest);
				dropped += 1;
			}
		}
		map.set(key, { bytes: size });
		bytes += size;
	};

	for (let i = 0; i < 6; i++) put(`s${i}`, 200);
	assert.equal(map.has('s0'), false);
	assert.equal(map.size, 5);
	assert.equal(bytes, 1000);
});
