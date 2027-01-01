import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

async function loadUnroute() {
	const res = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/inject/modules/Unroute.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-unroute-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/dom\/blobLoads$/ }, () => ({
						path: 'blobLoads',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export const blobLoads = new Set();',
						loader: 'js',
					}));
				},
			},
		],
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

function makeClient() {
	return {
		isDOM: true,
		directory: '/stomp/t1/',
		scope: '/stomp/',
		baseURI: 'https://proxy.test/stomp/t1/html/a',
		originOf: (u) => new URL(String(u)).origin,
		realOrigin: () => 'https://proxy.test',
		url: {
			url: new URL('https://site.test/page'),
			toString: () => 'https://site.test/page',
		},
		global: {
			location: { origin: 'https://proxy.test' },
		},
	};
}

test('Unroute computes routed/scope prefixes and restores routed CSS url() tokens', async () => {
	const api = await loadUnroute();
	const client = makeClient();

	assert.equal(api.routedPrefix(client), 'https://proxy.test/stomp/t1/');
	assert.equal(api.scopePrefix(client), 'https://proxy.test/stomp/');
	assert.equal(api.realmOrigin(client), 'https://proxy.test');

	const plain = '.a { color: red; }';
	assert.equal(api.unrouteCSS(client, plain), plain);

	const routed =
		'background: url("https://proxy.test/stomp/t1/binary/abc#url(./bg.png)")';
	assert.equal(api.unrouteCSS(client, routed), 'background: url(./bg.png)');
	assert.equal(
		api.unrouteCSS(client, routed, true),
		'background: url("./bg.png")',
	);

	const foreign = 'background: url("https://other.test/asset#url(./keep.png)")';
	assert.equal(api.unrouteCSS(client, foreign), foreign);

	const markup =
		'style="background: url(&quot;https://proxy.test/stomp/t1/binary/abc#url(a&amp;b)&quot;)"';
	assert.equal(
		api.unrouteCSS(client, markup),
		'style="background: url(&quot;a&amp;b&quot;)"',
	);
});
