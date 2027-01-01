import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs, plugins = []) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/workerBlobs.ts records, looks up, forgets, and validates blobs across minter tables', async () => {
	const mod = await bundleAndImport(
		path.join(ROOT, 'src/inject/workerBlobs.ts'),
	);
	const {
		blobTable,
		recordBlob,
		blobOf,
		forgetBlob,
		isBlob,
		WORKER_LOADED,
		PRIVATE_URL_MS,
	} = mod;

	assert.equal(WORKER_LOADED, '$stomp$workerLoaded');
	assert.equal(PRIVATE_URL_MS, 60000);

	const t1 = blobTable();
	const t2 = blobTable();
	const b1 = new Blob(['one'], { type: 'text/plain' });
	const b2 = new Blob(['two'], { type: 'text/plain' });

	recordBlob('blob:https://a.example/1', b1, t1);
	recordBlob('blob:https://b.example/2', b2, t2);
	assert.equal(blobOf('blob:https://a.example/1'), b1);
	assert.equal(blobOf('blob:https://b.example/2'), b2);
	assert.equal(blobOf('blob:https://missing.example/0'), undefined);

	forgetBlob('blob:https://a.example/1');
	assert.equal(blobOf('blob:https://a.example/1'), undefined);
	assert.equal(blobOf('blob:https://b.example/2'), b2);
	// Forgetting an already-forgotten URL is a no-op
	forgetBlob('blob:https://a.example/1');

	assert.equal(isBlob(b1), true);
	assert.equal(isBlob(new File(['x'], 'x.txt')), true);
	assert.equal(isBlob(null), false);
	assert.equal(isBlob('blob:abc'), false);
	assert.equal(isBlob({}), false);
});

test('src/inject/cacheCalls.ts addAll and match enforce response.ok and partition-scoped caches', async () => {
	const stubPlugin = {
		name: 'cache-calls-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\/modules\/Fetch$/ }, () => ({
				path: 'fetch-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^fetch-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const cacheableResponse = (r) => r;',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/storageRedirect$/ }, () => ({
				path: 'redirect-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^redirect-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const redirected = (that, key) => [that, key];',
				loader: 'js',
			}));
		},
	};
	const { cacheCalls } = await bundleAndImport(
		path.join(ROOT, 'src/inject/cacheCalls.ts'),
		[stubPlugin],
	);

	const puts = [];
	const store = new Map();
	const makeCache = (name) => ({
		name,
		async match(req) {
			return store.get(name)?.get(req.url);
		},
	});
	const storage = {};
	const fakeGlobal = {
		fetch: async (req) => {
			if (req.url.endsWith('/fail'))
				return new Response('err', { status: 500 });
			return new Response(`body:${req.url}`, { status: 200 });
		},
	};
	const calls = cacheCalls({
		global: fakeGlobal,
		asRequest: (input) =>
			input instanceof Request ? input : new Request(String(input)),
		put: async (_req, res) => {
			puts.push([_req.url, await res.text()]);
		},
		keys: async () => [...store.keys()],
		open: async (name) => makeCache(name),
		has: async (name) => store.has(name),
		client: { nativeKey: 'siteA' },
		scoped: (name, key) => `${String(name)}@${key}`,
	});

	// addAll stores ok responses
	await calls.addAll({}, ['https://site.example/a', 'https://site.example/b']);
	assert.deepEqual(puts, [
		['https://site.example/a', 'body:https://site.example/a'],
		['https://site.example/b', 'body:https://site.example/b'],
	]);

	// addAll throws TypeError on non-ok response
	puts.length = 0;
	await assert.rejects(
		() => calls.addAll({}, ['https://site.example/fail']),
		TypeError,
	);
	assert.equal(puts.length, 0);

	// Populate caches for siteA and siteB
	const hitA = new Response('from-siteA');
	const hitB = new Response('from-siteB');
	store.set('c1@siteB', new Map([['https://site.example/x', hitB]]));
	store.set('c2@siteA', new Map([['https://site.example/x', hitA]]));

	// Unscoped match ignores siteB and returns siteA hit
	assert.equal(await calls.match(storage, ['https://site.example/x']), hitA);
	assert.equal(
		await calls.match(storage, ['https://site.example/missing']),
		undefined,
	);

	// Named cache match returns undefined when missing, hit when present
	assert.equal(
		await calls.match(storage, ['https://site.example/x', { cacheName: 'c1' }]),
		undefined,
	);
	assert.equal(
		await calls.match(storage, ['https://site.example/x', { cacheName: 'c2' }]),
		hitA,
	);
});
