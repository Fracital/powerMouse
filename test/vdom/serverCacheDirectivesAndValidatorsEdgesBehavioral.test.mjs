import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseCacheControl,
					alwaysRevalidated,
					hasValidator,
					freshnessLifetime,
					credentialsKey,
				} from './src/server/cache.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('parseCacheControl normalizes directives, quotes, and empty entries', async () => {
	const { parseCacheControl } = await loadCache();

	assert.equal(parseCacheControl(null).size, 0);
	assert.equal(parseCacheControl('').size, 0);

	const map = parseCacheControl(
		'MAX-AGE=120, , no-cache="set-cookie", x-quoted="a, b", x-one-quote="val',
	);
	assert.equal(map.get('max-age'), '120');
	assert.equal(map.get('no-cache'), 'set-cookie');
	assert.equal(map.get('x-quoted'), 'a, b');
	assert.equal(map.get('x-one-quote'), 'val');
	assert.equal(map.size, 4);
});

test('alwaysRevalidated and hasValidator follow Chrome semantics', async () => {
	const { alwaysRevalidated, hasValidator } = await loadCache();

	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
		true,
	);
	assert.equal(
		alwaysRevalidated(
			new Headers({ 'cache-control': 'no-cache="set-cookie"' }),
		),
		false,
	);
	assert.equal(
		alwaysRevalidated(
			new Headers({ 'cache-control': 'max-age=3600', pragma: 'no-cache' }),
		),
		true,
	);
	assert.equal(alwaysRevalidated(new Headers({ pragma: 'no-store' })), false);

	assert.equal(hasValidator(200, new Headers({ etag: '"v1"' })), true);
	assert.equal(
		hasValidator(
			200,
			new Headers({ 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }),
		),
		true,
	);
	assert.equal(hasValidator(200, new Headers()), false);
	assert.equal(hasValidator(206, new Headers({ etag: '"v1"' })), false);
	assert.equal(hasValidator(404, new Headers({ etag: '"v1"' })), false);
});

test('freshnessLifetime prioritizes max-age, Expires, heuristic 10%, and permanent statuses', async () => {
	const { freshnessLifetime } = await loadCache();
	const base = Date.parse('2025-01-01T00:10:00Z');

	// max-age beats s-maxage and Expires.
	assert.equal(
		freshnessLifetime(
			new Headers({
				'cache-control': 's-maxage=999, max-age=42',
				expires: 'Wed, 01 Jan 2025 01:00:00 GMT',
			}),
			200,
			base,
		),
		42,
	);

	// Non-digit max-age falls through to Expires.
	assert.equal(
		freshnessLifetime(
			new Headers({
				'cache-control': 'max-age=-5',
				date: 'Wed, 01 Jan 2025 00:10:00 GMT',
				expires: 'Wed, 01 Jan 2025 00:11:00 GMT',
			}),
			200,
			base,
		),
		60,
	);

	// Invalid Expires yields 0; past Expires clamps to 0.
	assert.equal(
		freshnessLifetime(new Headers({ expires: 'not-a-date' }), 200, base),
		0,
	);
	assert.equal(
		freshnessLifetime(
			new Headers({
				date: 'Wed, 01 Jan 2025 00:10:00 GMT',
				expires: 'Wed, 01 Jan 2025 00:05:00 GMT',
			}),
			200,
			base,
		),
		0,
	);

	// Heuristic freshness: 10% of (Date - Last-Modified) for 200.
	assert.equal(
		freshnessLifetime(
			new Headers({
				date: 'Wed, 01 Jan 2025 00:10:00 GMT',
				'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
			}),
			200,
			base,
		),
		60,
	);

	// Permanent statuses have Infinity lifetime; uncacheable status with no headers returns null.
	assert.equal(freshnessLifetime(new Headers(), 301, base), Infinity);
	assert.equal(freshnessLifetime(new Headers(), 308, base), Infinity);
	assert.equal(freshnessLifetime(new Headers(), 410, base), Infinity);
	assert.equal(freshnessLifetime(new Headers(), 200, base), null);
});

test('credentialsKey distinguishes empty, cookie-only, and authorization-only headers', async () => {
	const { credentialsKey } = await loadCache();

	assert.equal(credentialsKey(new Headers()), '');
	const cookieKey = credentialsKey(new Headers({ cookie: 'same' }));
	const authKey = credentialsKey(new Headers({ authorization: 'same' }));
	assert.ok(cookieKey.length > 0);
	assert.ok(authKey.length > 0);
	assert.notEqual(cookieKey, authKey);
	assert.equal(cookieKey, credentialsKey(new Headers({ cookie: 'same' })));
});
