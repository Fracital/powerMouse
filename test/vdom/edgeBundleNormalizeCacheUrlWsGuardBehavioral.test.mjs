import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { normalizeCacheUrl } = await loadModule('src/server/edgeBundle.ts');

describe('src/server/edgeBundle normalizeCacheUrl ws/wss guard', () => {
	test('rejects ws:// and wss:// while normalizing http:// and https:// URLs', () => {
		assert.equal(normalizeCacheUrl('ws://example.com/socket'), null);
		assert.equal(normalizeCacheUrl('wss://ws.example.com/live#frag'), null);
		assert.equal(normalizeCacheUrl('WSS://EXAMPLE.COM/live'), null);
		assert.equal(normalizeCacheUrl(''), null);

		assert.deepEqual(normalizeCacheUrl('https://example.com/app.js#v1'), {
			key: 'https://example.com\0https://example.com/app.js',
			origin: 'https://example.com',
			href: 'https://example.com/app.js',
		});
		assert.deepEqual(normalizeCacheUrl('http://example.com/page'), {
			key: 'http://example.com\0http://example.com/page',
			origin: 'http://example.com',
			href: 'http://example.com/page',
		});
	});
});
