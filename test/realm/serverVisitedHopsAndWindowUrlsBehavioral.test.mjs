import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadModule(rel) {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, rel)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

test('visitedHops strips fragments, consumes hops once, and validates visitedArrived', () => {
	const api = loadModule('src/server/visitedHops.ts');
	assert.equal(api.takeVisitedHop('https://proxy.test/a'), null);

	api.rememberVisitedHop('https://proxy.test/a#frag', {
		context: { frame: 'https://a.test', top: 'https://top.test' },
		hops: 2,
		crossed: true,
	});
	const got = api.takeVisitedHop('https://proxy.test/a#other');
	assert.equal(got.hops, 2);
	assert.equal(got.crossed, true);
	assert.equal(api.takeVisitedHop('https://proxy.test/a'), null);

	api.visitedArrived('https://proxy.test/b', {
		hop: {
			context: { frame: 'https://b.test', top: 'https://top.test' },
			hops: -1,
		},
	});
	assert.equal(api.takeVisitedHop('https://proxy.test/b'), null);

	api.visitedArrived('https://proxy.test/c', {
		hop: {
			context: { frame: 'https://c.test', top: 'https://top.test' },
			directory: '/stomp/t1/',
			nested: false,
			hops: 1,
		},
	});
	const arrived = api.takeVisitedHop('https://proxy.test/c');
	assert.equal(arrived.directory, '/stomp/t1/');
	assert.equal(arrived.nested, false);
	assert.equal(arrived.hops, 1);
});

test('windowURL resolves routed URLs, skips about:/blob:, and invalidates cache on route registration', () => {
	const api = loadModule('src/server/windowURLs.ts');
	assert.equal(api.windowURL('https://proxy.test/stomp/t1/html/a'), null);
	assert.equal(api.windowURL('about:srcdoc'), null);
	assert.equal(api.windowURL('blob:https://proxy.test/123'), null);

	api.addWindowRoutes('/stomp/t1/', (u) =>
		u.startsWith('https://proxy.test/stomp/t1/')
			? 'https://site.test/page'
			: undefined,
	);
	const resolved = api.windowURL('https://proxy.test/stomp/t1/html/a');
	assert.equal(resolved.href, 'https://site.test/page');
	assert.equal(api.windowURL('https://proxy.test/stomp/t1/html/a'), resolved);
	assert.equal(api.windowURL('https://proxy.test/other'), null);

	api.addWindowRoutes('/stomp/t1/', () => 'https://updated.test/page');
	assert.equal(
		api.windowURL('https://proxy.test/stomp/t1/html/a').href,
		'https://updated.test/page',
	);
});
