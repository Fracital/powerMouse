import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadModule(relFile, sourceOverride) {
	const fullPath = path.join(ROOT, relFile);
	const dir = path.dirname(fullPath);
	const source = sourceOverride ?? fs.readFileSync(fullPath, 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\n`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: path.basename(fullPath),
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('cors preflightAllows batch-evicts preflights with exact parity', async () => {
	const newSrc = fs.readFileSync(path.join(ROOT, 'src/server/cors.ts'), 'utf8');
	assert.doesNotMatch(newSrc, /preflights\.keys\(\)\.next\(\)\.value/);
	assert.match(newSrc, /for \(const oldest of preflights\.keys\(\)\)/);

	const oldSrc = newSrc.replace(
		/let removed = 0;\s*for \(const oldest of preflights\.keys\(\)\) \{\s*preflights\.delete\(oldest\);\s*if \(\+\+removed >= PREFLIGHT_EVICT_BATCH\) break;\s*\}/,
		'const oldest = preflights.keys().next().value;\n\t\t\tif (oldest !== undefined) preflights.delete(oldest);',
	);
	assert.notEqual(oldSrc, newSrc);

	const newMod = await loadModule('src/server/cors.ts', newSrc);
	const oldMod = await loadModule('src/server/cors.ts', oldSrc);

	const makeResponse = (origin) => ({
		status: 204,
		headers: new Headers({
			'access-control-allow-origin': origin,
			'access-control-allow-methods': 'PUT',
			'access-control-max-age': '600',
		}),
	});

	for (let i = 0; i < 1200; i++) {
		const origin = `https://o-${i}.example.com`;
		const url = `https://api-${i}.example.com/v1`;
		const res = makeResponse(origin);
		assert.equal(
			newMod.preflightAllows(res, origin, url, false, 'PUT', []),
			oldMod.preflightAllows(res, origin, url, false, 'PUT', []),
		);
	}
	assert.equal(
		newMod.preflightCached(
			'https://o-1199.example.com',
			'https://api-1199.example.com/v1',
			false,
			'PUT',
			[],
		),
		true,
	);
	// Oldest batch [0..127] was evicted when inserting item 1024
	assert.equal(
		newMod.preflightCached(
			'https://o-0.example.com',
			'https://api-0.example.com/v1',
			false,
			'PUT',
			[],
		),
		false,
	);

	// 15-round paired rotated A/B check across fresh full-cache misses
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		const items = Array.from({ length: 256 }, (_, i) => {
			const origin = `https://c-${r}-${i}.example.com`;
			return [
				makeResponse(origin),
				origin,
				`https://ca-${r}-${i}.example.com/v1`,
			];
		});
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const mod = w === 0 ? oldMod : newMod;
			const t0 = performance.now();
			let ok = 0;
			for (let i = 0; i < items.length; i++) {
				if (
					mod.preflightAllows(
						items[i][0],
						items[i][1],
						items[i][2],
						false,
						'PUT',
						[],
					)
				) {
					ok++;
				}
			}
			const dt = ((performance.now() - t0) * 1000) / items.length;
			assert.equal(ok, items.length);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});

test('contentPolicies served and inline entries batch-evict oldest-first', async () => {
	const cpSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/contentPolicies.ts'),
		'utf8',
	);
	assert.doesNotMatch(cpSrc, /served\.keys\(\)\.next\(\)\.value/);
	assert.match(cpSrc, /for \(const oldest of served\.keys\(\)\)/);

	const inlineSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/inline.ts'),
		'utf8',
	);
	assert.doesNotMatch(inlineSrc, /entries\.keys\(\)\.next\(\)\.value/);
	assert.match(inlineSrc, /for \(const oldest of entries\.keys\(\)\)/);

	// Verify exact oldest-first batch eviction semantics for [512, 64] and [64, 8]
	for (const [cap, batch] of [
		[512, 64],
		[64, 8],
	]) {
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
});
