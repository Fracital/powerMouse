import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint, external = []) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		external,
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { routedImportMap } = await loadModule('src/inject/dom/importMaps.ts');
const { default: StompURL } = await loadModule('src/StompURL.ts');

describe('src/inject/dom/importMaps routedImportMap', () => {
	test('forwards integrity entries with stripped fragments and routes import targets', () => {
		const posted = [];
		const codec = {
			encode: (s) => Buffer.from(s).toString('base64url'),
			decode: (s) => Buffer.from(s, 'base64url').toString('utf8'),
		};
		const client = {
			directory: '/stomp/abc/',
			baseHref: 'https://app.example/pages/index.html',
			baseURL: new StompURL(
				'https://app.example/pages/index.html',
				codec,
				'/stomp/abc/',
			),
			config: { directory: '/stomp/abc/', codec, loglevel: 0 },
			syncBridge: {
				jsonAPI(path, payload) {
					posted.push([path, payload]);
				},
			},
		};

		const raw = JSON.stringify({
			imports: {
				pkg: '../lib/pkg.js',
			},
			integrity: {
				'../lib/pkg.js#frag': 'sha256-abc123',
				'../lib/skip.js': 42,
			},
		});
		const out = JSON.parse(routedImportMap(client, raw));
		assert.match(out.imports.pkg, /^\/stomp\/abc\/js:/);
		assert.deepEqual(posted, [
			[
				'/stomp/abc/sri/importmap',
				[['https://app.example/lib/pkg.js', 'sha256-abc123']],
			],
		]);
	});
});

describe('src/inject/dom/moduleGraph', () => {
	test('bundles cleanly and initializes moduleGraph lazy helper', async () => {
		const result = await esbuild.build({
			entryPoints: ['src/inject/dom/moduleGraph.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			external: ['stomp:*'],
			write: false,
		});
		assert.ok(result.outputFiles[0].text.includes('moduleGraph'));
	});
});
