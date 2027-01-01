import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					contentRange,
					askedRange,
					sameVersion,
				} from './src/server/cache.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('contentRange parses valid byte ranges and rejects malformed or out-of-bounds headers', async () => {
	const { contentRange } = await loadCache();

	assert.deepEqual(contentRange('bytes 0-99/1000'), {
		from: 0,
		to: 99,
		size: 1000,
	});
	assert.deepEqual(contentRange('bytes 5-5/6'), { from: 5, to: 5, size: 6 });

	assert.equal(contentRange(null), null);
	assert.equal(contentRange('bytes 0-99/*'), null);
	assert.equal(contentRange('bytes 10-5/20'), null);
	assert.equal(contentRange('bytes 0-20/20'), null);
	assert.equal(contentRange('items 0-5/10'), null);
	assert.equal(
		contentRange('bytes 0-99999999999999999/100000000000000000'),
		null,
	);
});

test('askedRange handles open, closed, suffix, multi-range, and out-of-bounds requests', async () => {
	const { askedRange } = await loadCache();

	assert.equal(askedRange(null, 100), null);
	assert.deepEqual(askedRange('bytes=0-9', 100), { from: 0, to: 9, size: 100 });
	assert.deepEqual(askedRange('bytes=90-999', 100), {
		from: 90,
		to: 99,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=50-', 100), {
		from: 50,
		to: 99,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=-10', 100), {
		from: 90,
		to: 99,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=-500', 100), {
		from: 0,
		to: 99,
		size: 100,
	});

	assert.equal(askedRange('bytes=-', 100), undefined);
	assert.equal(askedRange('bytes=0-1, 2-3', 100), undefined);
	assert.equal(askedRange('items=0-5', 100), undefined);
	assert.equal(askedRange('bytes=100-120', 100), undefined);
	assert.equal(askedRange('bytes=20-10', 100), undefined);
	assert.equal(askedRange('bytes=-0', 100), undefined);
});

test('sameVersion compares etag first, then falls back to last-modified', async () => {
	const { sameVersion } = await loadCache();

	// Matching etag wins even if last-modified differs
	assert.equal(
		sameVersion(
			new Headers({
				etag: '"v1"',
				'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
			}),
			new Headers({
				etag: '"v1"',
				'last-modified': 'Tue, 02 Jan 2024 00:00:00 GMT',
			}),
		),
		true,
	);
	// Mismatched etag fails even if last-modified matches
	assert.equal(
		sameVersion(
			new Headers({
				etag: '"v1"',
				'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
			}),
			new Headers({
				etag: '"v2"',
				'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
			}),
		),
		false,
	);
	// Fallback to last-modified when a has no etag
	assert.equal(
		sameVersion(
			new Headers({ 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }),
			new Headers({ 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }),
		),
		true,
	);
	assert.equal(
		sameVersion(
			new Headers({ 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }),
			new Headers({ 'last-modified': 'Tue, 02 Jan 2024 00:00:00 GMT' }),
		),
		false,
	);
	assert.equal(sameVersion(new Headers(), new Headers()), false);
});
