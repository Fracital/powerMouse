import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAccess() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/access.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { createVirtualLocation } = await loadAccess();

describe('direct/access createVirtualLocation', () => {
	test('exposes URL getters and routes assign/replace/setters through navigate', () => {
		const calls = [];
		const ctx = {
			win: {},
			virtualUrl: new URL('https://app.example.com:8443/dir/page?q=1#top'),
			topWin: {},
			rawEval: globalThis.eval,
			rewriteScript: (c) => c,
			navigate: (url, replace) => calls.push([url, Boolean(replace)]),
			importDynamic: async () => ({}),
			apiName: '$s$j',
			windowLocations: new WeakMap(),
			windowEvals: new WeakMap(),
		};

		const loc = createVirtualLocation(ctx);
		assert.equal(loc.href, 'https://app.example.com:8443/dir/page?q=1#top');
		assert.equal(loc.origin, 'https://app.example.com:8443');
		assert.equal(loc.protocol, 'https:');
		assert.equal(loc.host, 'app.example.com:8443');
		assert.equal(loc.hostname, 'app.example.com');
		assert.equal(loc.port, '8443');
		assert.equal(loc.pathname, '/dir/page');
		assert.equal(loc.search, '?q=1');
		assert.equal(loc.hash, '#top');
		assert.equal(loc.toString(), loc.href);
		assert.equal(loc.valueOf(), loc);

		loc.assign('https://next.example.com/a');
		loc.replace('https://next.example.com/b');
		loc.href = 'https://next.example.com/c';
		loc.pathname = '/other';

		assert.deepEqual(calls, [
			['https://next.example.com/a', false],
			['https://next.example.com/b', true],
			['https://next.example.com/c', false],
			['https://app.example.com:8443/other?q=1#top', false],
		]);
	});
});
