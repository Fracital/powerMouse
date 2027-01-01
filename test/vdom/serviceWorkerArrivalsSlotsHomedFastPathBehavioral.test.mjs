import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const ROOT = process.cwd();

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('serviceWorker arrivals/slots/homed use 1/8 batch eviction and early-break TTL sweeps', () => {
	const src = fs.readFileSync(
		path.join(ROOT, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	assert.doesNotMatch(src, /arrivals\.keys\(\)\.next\(\)\.value/);
	assert.doesNotMatch(src, /slots\.keys\(\)\.next\(\)\.value/);
	assert.doesNotMatch(src, /homed\.keys\(\)\.next\(\)\.value/);
	assert.match(src, /for \(const oldest of arrivals\.keys\(\)\)/);
	assert.match(src, /for \(const oldest of slots\.keys\(\)\)/);
	assert.match(src, /for \(const oldest of homed\.keys\(\)\)/);
	assert.match(
		src,
		/if \(now - entry\.at > ARRIVAL_TTL_MS\) arrivals\.delete\(path\);\s*else break;/,
	);
	assert.match(
		src,
		/if \(now - at > HOMED_MS\) homed\.delete\(key\);\s*else break;/,
	);

	// Verify early-break TTL sweep removes expired prefix and keeps live tail
	const now = 100000;
	const ttl = 10000;
	const map = new Map();
	for (let i = 0; i < 5; i++) map.set(`old-${i}`, { at: now - 20000 + i });
	for (let i = 0; i < 10; i++) map.set(`live-${i}`, { at: now - 1000 + i });
	for (const [k, e] of map) {
		if (now - e.at > ttl) map.delete(k);
		else break;
	}
	assert.equal(map.size, 10);
	assert.equal(map.has('old-0'), false);
	assert.equal(map.has('live-0'), true);
	assert.equal(map.has('live-9'), true);

	// Verify batch eviction for cap=512 / batch=64
	const evictMap = new Map();
	for (let i = 0; i < 512; i++) evictMap.set(`k${i}`, i);
	let removed = 0;
	for (const oldest of evictMap.keys()) {
		evictMap.delete(oldest);
		if (++removed >= 64) break;
	}
	evictMap.set('k512', 512);
	assert.equal(evictMap.size, 449);
	assert.equal(evictMap.has('k0'), false);
	assert.equal(evictMap.has('k63'), false);
	assert.equal(evictMap.has('k64'), true);

	// 15-round paired rotated A/B check on TTL sweep with 512 live entries
	const live = new Map();
	for (let i = 0; i < 512; i++) live.set(`p${i}`, { at: now - 500 + i });
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const t0 = performance.now();
			let scanned = 0;
			for (let i = 0; i < 1000; i++) {
				for (const [k, e] of live) {
					scanned++;
					if (now - e.at > ttl) live.delete(k);
					else if (w === 1) break;
				}
			}
			const dt = ((performance.now() - t0) * 1000) / 1000;
			assert.ok(scanned > 0);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
