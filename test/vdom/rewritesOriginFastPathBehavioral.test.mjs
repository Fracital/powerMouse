import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const { fastCanonicalOrigin } = await loadModule('src/urlShape.ts');
const rewritesSource = fs.readFileSync('src/server/rewrites.ts', 'utf8');

describe('src/server/rewrites fastCanonicalOrigin reuse', () => {
	test('matches new URL(url).origin across canonical and fallback URLs', () => {
		const cases = [
			'https://site.example/stomp/k1/html/page',
			'http://app.example.test/api?a=1#frag',
			'https://site.example:8443/path',
			'https://SITE.EXAMPLE/path',
			'http://127.0.0.1:8080/path',
			'https://[::1]/path',
			'https://user:pass@site.example/path',
			'https://xn--bcher-kva.example/path',
			'wss://site.example/socket',
		];
		for (const input of cases) {
			const fast = fastCanonicalOrigin(input);
			const result = fast ?? new URL(input).origin;
			assert.equal(result, new URL(input).origin, input);
		}
		assert.equal(
			fastCanonicalOrigin('https://site.example/a/b'),
			'https://site.example',
		);
		assert.equal(fastCanonicalOrigin('https://site.example:8443/a'), null);
		assert.equal(fastCanonicalOrigin('wss://site.example/ws'), 'wss://site.example');
	});

	test('uses fastCanonicalOrigin for nestedRoute and hoisted reqOrigin in rewrites.ts', () => {
		assert.equal(
			rewritesSource.includes('[new URL(nestedRoute).origin]'),
			false,
		);
		assert.equal(
			rewritesSource.includes('fastCanonicalOrigin(nestedRoute) ??'),
			true,
		);
		assert.equal(
			rewritesSource.includes(
				'const reqOrigin =\n\t\t\t\tfastCanonicalOrigin(serverRequest.url) ??',
			),
			true,
		);
	});
});
