import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/direct/cache.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { parseCacheControl } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#direct-cache-w780`
);

test('parseCacheControl rejects negative/zero max-age and parses quoted delta-seconds', () => {
	assert.deepEqual(parseCacheControl(undefined), { cacheable: true });
	assert.deepEqual(parseCacheControl('no-store'), { cacheable: false });
	assert.deepEqual(parseCacheControl('no-cache'), { cacheable: false });
	assert.deepEqual(parseCacheControl('max-age=0'), { cacheable: false });
	assert.deepEqual(parseCacheControl('max-age=-5'), { cacheable: false });
	assert.deepEqual(parseCacheControl('public, max-age="-10"'), {
		cacheable: false,
	});
	assert.deepEqual(parseCacheControl('max-age=60'), {
		cacheable: true,
		maxAgeMs: 60_000,
	});
	assert.deepEqual(parseCacheControl('max-age="120"'), {
		cacheable: true,
		maxAgeMs: 120_000,
	});
	assert.deepEqual(parseCacheControl('public, MAX-AGE="99999"'), {
		cacheable: true,
		maxAgeMs: 30 * 60 * 1000,
	});
	assert.deepEqual(parseCacheControl('s-maxage=120'), { cacheable: true });
});
