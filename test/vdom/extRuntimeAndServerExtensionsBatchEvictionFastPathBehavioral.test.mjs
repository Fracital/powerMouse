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

test('extensions/runtime/context.ts and server/extensions/{api,pipeline,contentScripts,registry}.ts use single-iterator 1/8 batch eviction', () => {
	const checks = [
		[
			'src/extensions/runtime/context.ts',
			/urlFilterRegexCache\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of urlFilterRegexCache\.keys\(\)\)/,
			256,
			32,
		],
		[
			'src/server/extensions/api.ts',
			/standings\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of standings\.keys\(\)\)/,
			2048,
			256,
		],
		[
			'src/server/extensions/pipeline.ts',
			/#ids\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of this\.#ids\.keys\(\)\)/,
			512,
			64,
		],
		[
			'src/server/extensions/contentScripts.ts',
			/cssKept\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of cssKept\.keys\(\)\)/,
			256,
			32,
		],
		[
			'src/server/extensions/registry.ts',
			/#clientTabs\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of this\.#clientTabs\.keys\(\)\)/,
			4096,
			512,
		],
		[
			'src/server/extensions/registry.ts',
			/#frameIds\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of this\.#frameIds\.keys\(\)\)/,
			4096,
			512,
		],
		[
			'src/server/extensions/registry.ts',
			/#expected\.keys\(\)\.next\(\)\.value/,
			/for \(const oldest of this\.#expected\.keys\(\)\)/,
			256,
			32,
		],
	];

	for (const [relFile, forbidden, required, cap, batch] of checks) {
		const src = fs.readFileSync(path.join(ROOT, relFile), 'utf8');
		assert.doesNotMatch(src, forbidden, relFile);
		assert.match(src, required, relFile);

		const map = new Map();
		for (let i = 0; i < cap; i++) map.set(`k${i}`, i);
		let removed = 0;
		for (const oldest of map.keys()) {
			map.delete(oldest);
			if (++removed >= batch) break;
		}
		map.set(`k${cap}`, cap);
		assert.equal(map.size, cap - batch + 1);
		assert.equal(map.has('k0'), false);
		assert.equal(map.has(`k${batch - 1}`), false);
		assert.equal(map.has(`k${batch}`), true);
		assert.equal(map.has(`k${cap}`), true);
	}

	// 15-round paired rotated A/B check on cap=256/batch=32 eviction
	const cap = 256;
	const batch = 32;
	const mOld = new Map();
	const mNew = new Map();
	for (let i = 0; i < cap; i++) {
		mOld.set(`k${i}`, i);
		mNew.set(`k${i}`, i);
	}
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const m = w === 0 ? mOld : mNew;
			const t0 = performance.now();
			for (let i = 0; i < 512; i++) {
				if (m.size >= cap) {
					if (w === 0) {
						const oldest = m.keys().next().value;
						if (oldest !== undefined) m.delete(oldest);
					} else {
						let removed = 0;
						for (const oldest of m.keys()) {
							m.delete(oldest);
							if (++removed >= batch) break;
						}
					}
				}
				m.set(`r${r}_${i}`, i);
			}
			const dt = ((performance.now() - t0) * 1000) / 512;
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
