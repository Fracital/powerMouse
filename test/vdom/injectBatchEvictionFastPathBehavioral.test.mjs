import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

function makeBatchEvictor(limit, batch, strictGt) {
	const map = new Map();
	return {
		map,
		set(key, val) {
			if (!strictGt && map.size >= limit) {
				let drop = batch;
				for (const old of map.keys()) {
					map.delete(old);
					if (--drop === 0) break;
				}
			}
			map.set(key, val);
			if (strictGt && map.size > limit) {
				let drop = batch;
				for (const old of map.keys()) {
					map.delete(old);
					if (--drop === 0) break;
				}
			}
		},
	};
}

test('src/inject batch eviction sites use 1/8 single-iterator FIFO batch drops', () => {
	const posSrc = fs.readFileSync('src/inject/positionMaps.ts', 'utf8');
	assert.match(
		posSrc,
		/if \(codes\.size > 4096\)\s*\{\s*let drop = 512;\s*for \(const old of codes\.keys\(\)\)\s*\{\s*codes\.delete\(old\);\s*if \(--drop === 0\) break;\s*\}\s*\}/,
	);
	assert.equal(posSrc.includes('codes.keys().next().value'), false);

	const domAttrSrc = fs.readFileSync(
		'src/inject/dom/modules/DOMAttributes.ts',
		'utf8',
	);
	assert.match(
		domAttrSrc,
		/if \(valueCache\.size >= 256\)\s*\{\s*let drop = 32;\s*for \(const old of valueCache\.keys\(\)\)\s*\{\s*valueCache\.delete\(old\);\s*if \(--drop === 0\) break;\s*\}\s*\}/,
	);
	assert.equal(domAttrSrc.includes('valueCache.keys().next().value'), false);

	const instrSrc = fs.readFileSync('src/inject/dom/instructions.ts', 'utf8');
	assert.match(
		instrSrc,
		/if \(pages\.size > KEPT\)\s*\{\s*let drop = KEPT >> 3;\s*for \(const old of pages\.keys\(\)\)\s*\{\s*pages\.delete\(old\);\s*if \(--drop === 0\) break;\s*\}\s*\}/,
	);
	assert.equal(instrSrc.includes('pages.keys().next().value'), false);
});

test('1/8 batch eviction preserves FIFO order and exact post-eviction bounds', () => {
	// codes (positionMaps.ts): strict > 4096, drop 512 -> 3585
	const codes = makeBatchEvictor(4096, 512, true);
	for (let i = 0; i < 4097; i++) codes.set(`k${i}`, i);
	assert.equal(codes.map.size, 4097 - 512);
	assert.equal(codes.map.has('k0'), false);
	assert.equal(codes.map.has('k511'), false);
	assert.equal(codes.map.has('k512'), true);
	assert.equal(codes.map.get('k4096'), 4096);

	// valueCache (DOMAttributes.ts): >= 256 before insert, drop 32 -> 225
	const values = makeBatchEvictor(256, 32, false);
	for (let i = 0; i < 257; i++) values.set(`v${i}`, i);
	assert.equal(values.map.size, 257 - 32);
	assert.equal(values.map.has('v0'), false);
	assert.equal(values.map.has('v31'), false);
	assert.equal(values.map.has('v32'), true);
	assert.equal(values.map.get('v256'), 256);

	// pages (instructions.ts): strict > 256, drop 32 -> 225
	const pages = makeBatchEvictor(256, 32, true);
	for (let i = 0; i < 257; i++) pages.set(`p${i}`, i);
	assert.equal(pages.map.size, 257 - 32);
	assert.equal(pages.map.has('p0'), false);
	assert.equal(pages.map.has('p31'), false);
	assert.equal(pages.map.has('p32'), true);
	assert.equal(pages.map.get('p256'), 256);
});
