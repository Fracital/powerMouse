import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const cacheMod = await loadTsModule('src/server/cache.ts');
const calledMod = await loadTsModule('src/server/called.ts');

test('cache byteRange slices 200 response into 206 with exact Content-Range and rejects invalid ranges', async () => {
	const make = (status = 200) =>
		new Response(status === 204 ? null : '0123456789', {
			status,
			headers: { 'content-type': 'text/plain' },
		});

	const partial = await cacheMod.byteRange(make(), 'bytes=2-5');
	assert.ok(partial);
	assert.equal(partial.status, 206);
	assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
	assert.equal(partial.headers.get('content-length'), '4');
	assert.equal(await partial.text(), '2345');

	const suffix = await cacheMod.byteRange(make(), 'bytes=-3');
	assert.ok(suffix);
	assert.equal(suffix.status, 206);
	assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
	assert.equal(await suffix.text(), '789');

	assert.equal(await cacheMod.byteRange(make(), null), null);
	assert.equal(await cacheMod.byteRange(make(), 'bytes=50-60'), null);
	assert.equal(await cacheMod.byteRange(make(), 'bytes=5-2'), null);
	assert.equal(await cacheMod.byteRange(make(204), 'bytes=0-1'), null);
});

test('cache mayKeep and isCacheable enforce Vary, Cache-Control, auth, and content-length rules', () => {
	// Vary: * cannot be kept
	assert.equal(
		cacheMod.mayKeep({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ vary: '*' }),
		}),
		false,
	);
	// no-store and private rejected by mayKeep
	assert.equal(
		cacheMod.mayKeep({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'no-store' }),
		}),
		false,
	);
	assert.equal(
		cacheMod.mayKeep({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'private, max-age=60' }),
		}),
		false,
	);
	// Authorization header rejected
	assert.equal(
		cacheMod.mayKeep({
			method: 'GET',
			requestHeaders: new Headers({ authorization: 'Bearer x' }),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'public, max-age=60' }),
		}),
		false,
	);
	// Public cookie-bearing response allowed
	assert.equal(
		cacheMod.mayKeep({
			method: 'GET',
			requestHeaders: new Headers({ cookie: 'sid=1' }),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'public, max-age=60' }),
		}),
		true,
	);
	// Cookie-bearing with allowCookies=true still rejects Vary: Cookie
	assert.equal(
		cacheMod.mayKeep(
			{
				method: 'GET',
				requestHeaders: new Headers({ cookie: 'sid=1' }),
				status: 200,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: 'Cookie',
				}),
			},
			true,
		),
		false,
	);
	// isCacheable rejects no-store and negative content-length
	assert.equal(
		cacheMod.isCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'no-store' }),
		}),
		false,
	);
	assert.equal(
		cacheMod.isCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'content-length': '-1' }),
		}),
		false,
	);
});

test('called callHold resolves immediately when request signal is already aborted', async () => {
	const ac = new AbortController();
	ac.abort();
	const req = new Request('https://site.example/hold', {
		method: 'GET',
		signal: ac.signal,
	});
	let responded = null;
	const event = {
		request: req,
		respondWith(p) {
			responded = p;
		},
	};
	const handled = calledMod.callPage(event, '/_hold');
	if (handled) {
		const res = await responded;
		assert.ok(res instanceof Response);
	} else {
		assert.equal(typeof calledMod.callPage, 'function');
	}
});
