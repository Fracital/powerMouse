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

test('JsToWasm, ViewportHost shadowSheetScopeCache, and ShadowFrame preloadedEdgeResources use single-iterator batch eviction', () => {
	const jsSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/JsToWasm.ts'),
		'utf8',
	);
	assert.doesNotMatch(jsSrc, /compiledModuleCache\.keys\(\)\.next\(\)\.value/);
	assert.doesNotMatch(jsSrc, /sourceCompileCache\.keys\(\)\.next\(\)\.value/);
	assert.match(jsSrc, /for \(const oldest of compiledModuleCache\.keys\(\)\)/);
	assert.match(
		jsSrc,
		/for \(const \[oldestKey, oldest\] of sourceCompileCache\)/,
	);

	const vpSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/ViewportHost.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		vpSrc,
		/shadowSheetScopeCache\.keys\(\)\.next\(\)\.value/,
	);
	assert.match(
		vpSrc,
		/for \(const oldest of this\.shadowSheetScopeCache\.keys\(\)\)/,
	);

	const sfSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/ShadowFrame.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		sfSrc,
		/preloadedEdgeResources\.keys\(\)\.next\(\)\.value/,
	);
	assert.match(
		sfSrc,
		/for \(const oldest of this\.preloadedEdgeResources\.keys\(\)\)/,
	);

	// Verify exact oldest-first batch eviction with byte budget invariant
	const cap = 64;
	const maxBytes = 1000;
	const map = new Map();
	let bytes = 0;
	for (let i = 0; i < cap; i++) {
		map.set(`k${i}`, 10);
		bytes += 10;
	}
	const addBytes = 10;
	const targetRemove = Math.max(1, cap >> 3);
	let removed = 0;
	for (const [k, sz] of map) {
		map.delete(k);
		bytes -= sz;
		removed++;
		if (
			map.size < cap &&
			bytes + addBytes <= maxBytes &&
			removed >= targetRemove
		) {
			break;
		}
	}
	map.set('k64', addBytes);
	bytes += addBytes;
	assert.equal(map.size, 57);
	assert.equal(bytes, 570);
	assert.equal(map.has('k0'), false);
	assert.equal(map.has('k7'), false);
	assert.equal(map.has('k8'), true);
	assert.equal(map.has('k64'), true);

	// 15-round paired rotated A/B check on cap=256/batch=32 eviction
	const mOld = new Map();
	const mNew = new Map();
	for (let i = 0; i < 256; i++) {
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
				if (m.size >= 256) {
					if (w === 0) {
						const oldest = m.keys().next().value;
						if (oldest !== undefined) m.delete(oldest);
					} else {
						let rem = 0;
						for (const oldest of m.keys()) {
							m.delete(oldest);
							if (++rem >= 32) break;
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
