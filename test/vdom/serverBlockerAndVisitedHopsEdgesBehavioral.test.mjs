import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs) {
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
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/server/visitedHops.ts: fragment stripping, take-once, cap, visitedArrived validation, and TTL', async () => {
	const mod = await bundleAndImport(
		path.join(ROOT, 'src/server/visitedHops.ts'),
	);
	const { rememberVisitedHop, visitedArrived, takeVisitedHop } = mod;

	assert.equal(takeVisitedHop('https://missing.example/'), null);

	const withoutAt = (entry) => {
		assert.ok(entry && typeof entry.at === 'number');
		const rest = { ...entry };
		delete rest.at;
		return rest;
	};

	rememberVisitedHop('https://a.example/page#frag1', {
		context: { frame: 'f1', top: 't1' },
		directory: '/stomp/abc/',
		nested: 'n1',
		hops: 1,
		crossed: true,
	});
	const got = takeVisitedHop('https://a.example/page#frag2');
	assert.deepEqual(withoutAt(got), {
		context: { frame: 'f1', top: 't1' },
		directory: '/stomp/abc/',
		nested: 'n1',
		hops: 1,
		crossed: true,
	});
	assert.equal(takeVisitedHop('https://a.example/page'), null);

	// Re-remembering same URL overwrites old entry
	rememberVisitedHop('https://b.example/x', {
		context: { frame: 'f0', top: 't0' },
		hops: 0,
	});
	rememberVisitedHop('https://b.example/x#hash', {
		context: { frame: 'f2', top: 't2' },
		nested: false,
		hops: 2,
	});
	assert.deepEqual(withoutAt(takeVisitedHop('https://b.example/x')), {
		context: { frame: 'f2', top: 't2' },
		nested: false,
		hops: 2,
	});

	// visitedArrived ignores invalid payloads
	visitedArrived('https://bad.example/1', null);
	visitedArrived('https://bad.example/2', {});
	visitedArrived('https://bad.example/3', {
		hop: { context: { frame: 'f', top: 't' }, hops: -1 },
	});
	visitedArrived('https://bad.example/4', {
		hop: { context: { frame: 'f', top: 't' }, hops: 1.5 },
	});
	visitedArrived('https://bad.example/5', {
		hop: { context: { frame: 1, top: 't' }, hops: 0 },
	});
	assert.equal(takeVisitedHop('https://bad.example/1'), null);
	assert.equal(takeVisitedHop('https://bad.example/2'), null);
	assert.equal(takeVisitedHop('https://bad.example/3'), null);
	assert.equal(takeVisitedHop('https://bad.example/4'), null);
	assert.equal(takeVisitedHop('https://bad.example/5'), null);

	// visitedArrived accepts valid payload and strips unknown/wrong-typed optional fields
	visitedArrived('https://good.example/doc#s', {
		hop: {
			context: { frame: 'fr', top: 'tp' },
			directory: 123,
			nested: false,
			hops: 3,
			crossed: 'yes',
		},
	});
	assert.deepEqual(withoutAt(takeVisitedHop('https://good.example/doc')), {
		context: { frame: 'fr', top: 'tp' },
		nested: false,
		hops: 3,
	});

	// Eviction cap (KEPT = 256)
	for (let i = 0; i < 260; i++) {
		rememberVisitedHop(`https://cap.example/${i}`, {
			context: { frame: 'f', top: 't' },
			hops: i,
		});
	}
	assert.equal(takeVisitedHop('https://cap.example/0'), null);
	assert.equal(takeVisitedHop('https://cap.example/3'), null);
	assert.deepEqual(withoutAt(takeVisitedHop('https://cap.example/4')), {
		context: { frame: 'f', top: 't' },
		hops: 4,
	});
	assert.deepEqual(withoutAt(takeVisitedHop('https://cap.example/259')), {
		context: { frame: 'f', top: 't' },
		hops: 259,
	});

	// TTL expiry (> 10000ms)
	const origNow = performance.now;
	let fakeNow = 1000;
	performance.now = () => fakeNow;
	try {
		rememberVisitedHop('https://ttl.example/old', {
			context: { frame: 'f', top: 't' },
			hops: 1,
		});
		fakeNow = 12000;
		assert.equal(takeVisitedHop('https://ttl.example/old'), null);
	} finally {
		performance.now = origNow;
	}
});

test('src/server/blocker.ts: scriptletKey and registerBlocker route guards', async () => {
	const mod = await bundleAndImport(path.join(ROOT, 'src/server/blocker.ts'));
	const { scriptletKey, registerBlocker } = mod;

	assert.equal(scriptletKey(''), '');
	assert.equal(scriptletKey('single-line()'), 'single-line()');
	assert.equal(
		scriptletKey('z();\na();\nm();'),
		scriptletKey('m();\nz();\na();'),
	);
	assert.equal(scriptletKey('b\na\nc'), 'a\nb\nc');

	const routes = new Map();
	const router = { routes };
	const calls = [];
	const mockBlocker = {
		ready: true,
		failed: false,
		lastError: null,
		settled: async () => true,
		decide: () => null,
		socket: () => false,
		cosmetic: () => null,
		documentCsp: () => null,
		classIds: async (classes, ids, exceptions) => {
			calls.push({ classes, ids, exceptions });
			return ['.ad-box', '#banner'];
		},
	};

	let current = mockBlocker;
	registerBlocker(router, () => current);
	// Locate handler by iterating keys since RegExp objects compare by identity
	const entry = [...routes.entries()].find(
		([k]) => k instanceof RegExp && k.source === '^\\/adblock$',
	);
	assert.ok(entry, 'registerBlocker should register /^\\/adblock$/ route');
	const routeHandler = entry[1];

	// Valid request filters non-string entries
	const okRes = await routeHandler(
		new Request('https://host.example/adblock', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				classes: ['ad-box', 42, null, 'nav'],
				ids: ['banner', false],
				exceptions: ['keep', {}],
			}),
		}),
	);
	assert.equal(okRes.headers.get('content-type'), 'application/json');
	assert.equal(okRes.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await okRes.json(), ['.ad-box', '#banner']);
	assert.deepEqual(calls, [
		{
			classes: ['ad-box', 'nav'],
			ids: ['banner'],
			exceptions: ['keep'],
		},
	]);

	// Non-array fields become empty arrays
	calls.length = 0;
	const nonArrayRes = await routeHandler(
		new Request('https://host.example/adblock', {
			method: 'POST',
			body: JSON.stringify({ classes: 'nope', ids: 123, exceptions: null }),
		}),
	);
	assert.deepEqual(await nonArrayRes.json(), ['.ad-box', '#banner']);
	assert.deepEqual(calls, [{ classes: [], ids: [], exceptions: [] }]);

	// Invalid JSON returns [] without throwing
	calls.length = 0;
	const badJsonRes = await routeHandler(
		new Request('https://host.example/adblock', {
			method: 'POST',
			body: '{broken',
		}),
	);
	assert.deepEqual(await badJsonRes.json(), []);
	assert.equal(calls.length, 0);

	// Missing blocker returns []
	current = undefined;
	const noBlockerRes = await routeHandler(
		new Request('https://host.example/adblock', {
			method: 'POST',
			body: JSON.stringify({ classes: ['a'] }),
		}),
	);
	assert.deepEqual(await noBlockerRes.json(), []);
});
