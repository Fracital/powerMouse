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
					mayKeep,
					isCacheable,
					contentRange,
					sameVersion,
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

test('mayKeep enforces method, auth, cache-control, Vary, and allowCookies rules', async () => {
	const { mayKeep } = await loadCache();

	const base = {
		method: 'GET',
		requestHeaders: new Headers(),
		status: 200,
		responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
	};
	assert.equal(mayKeep(base), true);
	assert.equal(mayKeep({ ...base, method: 'HEAD' }), true);
	assert.equal(mayKeep({ ...base, method: 'POST' }), false);
	assert.equal(
		mayKeep({
			...base,
			requestHeaders: new Headers({ authorization: 'Bearer x' }),
		}),
		false,
	);
	assert.equal(
		mayKeep({
			...base,
			responseHeaders: new Headers({ 'cache-control': 'no-store' }),
		}),
		false,
	);
	assert.equal(
		mayKeep({
			...base,
			responseHeaders: new Headers({ 'cache-control': 'private' }),
		}),
		false,
	);
	assert.equal(
		mayKeep({
			...base,
			responseHeaders: new Headers({ vary: 'Accept-Encoding, *' }),
		}),
		false,
	);

	// Cookie present: rejected unless public or allowCookies=true with fresh non-cookie-varying response.
	const withCookie = {
		...base,
		requestHeaders: new Headers({ cookie: 'sid=1' }),
	};
	assert.equal(mayKeep(withCookie), false);
	assert.equal(mayKeep(withCookie, true), true);
	assert.equal(
		mayKeep(
			{
				...withCookie,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: 'Origin, Cookie',
				}),
			},
			true,
		),
		false,
	);
	assert.equal(
		mayKeep(
			{
				...withCookie,
				responseHeaders: new Headers({ 'cache-control': 'max-age=0' }),
			},
			true,
		),
		false,
	);
	assert.equal(
		mayKeep(
			{
				...withCookie,
				responseHeaders: new Headers({ 'cache-control': 'public, max-age=60' }),
			},
			false,
		),
		true,
	);
});

test('isCacheable checks method, status, content-length, no-store, and Vary: * with validator', async () => {
	const { isCacheable } = await loadCache();

	const base = {
		method: 'GET',
		requestHeaders: new Headers(),
		status: 200,
		responseHeaders: new Headers({ 'content-length': '12' }),
	};
	assert.equal(isCacheable(base), true);
	assert.equal(isCacheable({ ...base, method: 'HEAD' }), false);
	assert.equal(isCacheable({ ...base, status: 103 }), false);
	assert.equal(
		isCacheable({
			...base,
			responseHeaders: new Headers({ 'cache-control': 'no-store' }),
		}),
		false,
	);
	assert.equal(
		isCacheable({
			...base,
			responseHeaders: new Headers({ 'content-length': '-1' }),
		}),
		false,
	);
	assert.equal(
		isCacheable({
			...base,
			responseHeaders: new Headers({ vary: '*' }),
		}),
		false,
	);
	assert.equal(
		isCacheable({
			...base,
			responseHeaders: new Headers({ vary: '*', etag: '"v1"' }),
		}),
		true,
	);
});

test('contentRange and sameVersion validate byte ranges and response validators', async () => {
	const { contentRange, sameVersion } = await loadCache();

	assert.deepEqual(contentRange('bytes 0-9/100'), {
		from: 0,
		to: 9,
		size: 100,
	});
	assert.equal(contentRange('bytes 0-9/*'), null);
	assert.equal(contentRange('bytes 10-5/100'), null);
	assert.equal(contentRange('bytes 0-100/100'), null);
	assert.equal(contentRange(null), null);

	assert.equal(
		sameVersion(new Headers({ etag: '"a"' }), new Headers({ etag: '"a"' })),
		true,
	);
	assert.equal(
		sameVersion(
			new Headers({
				etag: '"a"',
				'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
			}),
			new Headers({
				etag: '"b"',
				'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
			}),
		),
		false,
	);
	assert.equal(
		sameVersion(
			new Headers({ 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }),
			new Headers({ 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }),
		),
		true,
	);
	assert.equal(sameVersion(new Headers(), new Headers()), false);
});
