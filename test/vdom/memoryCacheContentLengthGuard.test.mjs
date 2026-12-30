import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const out = esbuild.buildSync({
	entryPoints: ['src/server/cache.ts'],
	bundle: true,
	format: 'cjs',
	platform: 'node',
	write: false,
});
const mod = { exports: {} };
new Function('exports', 'require', 'module', out.outputFiles[0].text)(
	mod.exports,
	require,
	mod,
);
const { MemoryCache } = mod.exports;

test('MemoryCache.keeps rejects NaN, Infinity, and negative content-length', () => {
	const make = (cl) =>
		new Headers({
			'cache-control': 'public, max-age=60',
			...(cl === null ? {} : { 'content-length': cl }),
		});
	assert.equal(MemoryCache.keeps(200, make(null)), true);
	assert.equal(MemoryCache.keeps(200, make('1024')), true);
	assert.equal(MemoryCache.keeps(200, make('NaN')), false);
	assert.equal(MemoryCache.keeps(200, make('invalid')), false);
	assert.equal(MemoryCache.keeps(200, make('Infinity')), false);
	assert.equal(MemoryCache.keeps(200, make('-1')), false);
});
