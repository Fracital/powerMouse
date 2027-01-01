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
const source = fs.readFileSync('src/controller/index.ts', 'utf8');

function extractRoutedOrigin(tsSource) {
	const match =
		/function routedOrigin\(routed: string\): string \{([\s\S]*?)\n\}/.exec(
			tsSource,
		);
	assert.ok(match, 'expected routedOrigin helper in src/controller/index.ts');
	return new Function('routed', 'location', 'fastCanonicalOrigin', match[1]);
}

describe('src/controller/index routedOrigin fast path', () => {
	test('matches new URL(routed, location.href).origin across relative, protocol-relative, and absolute inputs', () => {
		const routedOrigin = extractRoutedOrigin(source);
		const location = {
			href: 'https://host.example/app/page',
			origin: 'https://host.example',
		};
		const cases = [
			'/stomp/k1/html/abc',
			'/',
			'//other.example/path',
			'/\\other.example/path',
			'https://slot1.example/stomp/k1/html/abc',
			'http://slot2.example:8080/path',
			'https://xn--bcher-kva.example/path',
			'relative/path',
			'wss://ws.example/sock',
		];
		for (const input of cases) {
			assert.equal(
				routedOrigin(input, location, fastCanonicalOrigin),
				new URL(input, location.href).origin,
				input,
			);
		}
	});

	test('is used by stopNavigation, navigationSent, and callToken', () => {
		assert.equal(
			source.includes('new URL(routed, location.href).origin'),
			true,
		);
		const count =
			source.split('const origin = routedOrigin(routed);').length - 1;
		assert.equal(count, 3);
	});
});
