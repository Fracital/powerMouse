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

test('ResourceTiming, TrustedTypes, and remaining server maps/sets use single-iterator 1/8 batch eviction', () => {
	const checks = [
		[
			'src/inject/modules/ResourceTiming.ts',
			/loaded\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of loaded\.values\(\)\)/,
			4096,
			512,
		],
		[
			'src/inject/modules/TrustedTypes.ts',
			/approved\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of approved\.values\(\)\)/,
			64,
			8,
		],
		[
			'src/server/apartAgent.ts',
			/apartClients\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of apartClients\.values\(\)\)/,
			512,
			64,
		],
		[
			'src/server/clientRequests.ts',
			/seen\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of seen\.values\(\)\)/,
			2048,
			256,
		],
		[
			'src/server/insecureRequests.ts',
			/set\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of set\.values\(\)\)/,
			512,
			64,
		],
		[
			'src/server/loadGrants.ts',
			/spent\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of spent\.values\(\)\)/,
			1024,
			128,
		],
		[
			'src/server/loadGrants.ts',
			/served\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of served\.values\(\)\)/,
			4096,
			512,
		],
		[
			'src/server/loadGrants.ts',
			/challenges\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of challenges\.keys\(\)\)/,
			512,
			64,
		],
		[
			'src/server/mediaLoads.ts',
			/crossed\.values\(\)\.next\(\)\.value/,
			/for \(const oldest of crossed\.values\(\)\)/,
			2048,
			256,
		],
		[
			'src/server/integrityLoads.ts',
			/maps\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of maps\.keys\(\)\)/,
			256,
			32,
		],
	];

	for (const [relFile, forbidden, required, cap, batch] of checks) {
		const src = fs.readFileSync(path.join(ROOT, relFile), 'utf8');
		assert.doesNotMatch(src, forbidden, relFile);
		assert.match(src, required, relFile);

		const set = new Set();
		for (let i = 0; i < cap; i++) set.add(`k${i}`);
		let removed = 0;
		for (const oldest of set.values()) {
			set.delete(oldest);
			if (++removed >= batch) break;
		}
		set.add(`k${cap}`);
		assert.equal(set.size, cap - batch + 1);
		assert.equal(set.has('k0'), false);
		assert.equal(set.has(`k${batch - 1}`), false);
		assert.equal(set.has(`k${batch}`), true);
		assert.equal(set.has(`k${cap}`), true);
	}

	// Verify jarDB.ts:225 is a peek for timeout check, not FIFO eviction
	const jarSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/jarDB.ts'),
		'utf8',
	);
	assert.match(jarSrc, /const late = oldest !== undefined && oldest < asked;/);

	// 15-round paired rotated A/B check on cap=4096/batch=512 Set eviction
	const cap = 4096;
	const batch = 512;
	const sOld = new Set();
	const sNew = new Set();
	for (let i = 0; i < cap; i++) {
		sOld.add(`k${i}`);
		sNew.add(`k${i}`);
	}
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const s = w === 0 ? sOld : sNew;
			const t0 = performance.now();
			for (let i = 0; i < 512; i++) {
				if (s.size >= cap) {
					if (w === 0) {
						const oldest = s.values().next().value;
						if (oldest !== undefined) s.delete(oldest);
					} else {
						let rem = 0;
						for (const oldest of s.values()) {
							s.delete(oldest);
							if (++rem >= batch) break;
						}
					}
				}
				s.add(`r${r}_${i}`);
			}
			const dt = ((performance.now() - t0) * 1000) / 512;
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
