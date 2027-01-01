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

const { callable } = await loadModule('src/server/called.ts');

describe('src/server/called callable pathname fast path', () => {
	test('matches new URL().pathname across standard, query, dot-segment, and invalid URLs', () => {
		const seen = [];
		const controllerFor = (pathname) => {
			seen.push(pathname);
			return pathname.startsWith('/stomp/k1/')
				? { config: { dialing: true } }
				: undefined;
		};

		assert.equal(
			callable(
				'https://proxy.example/stomp/k1/html/https://a.example/?q=1#h',
				controllerFor,
			),
			true,
		);
		assert.equal(
			callable('http://proxy.example:8080/stomp/k1/call?x=1', controllerFor),
			true,
		);
		assert.equal(callable('https://proxy.example', controllerFor), false);
		assert.equal(callable('https://proxy.example?q=1', controllerFor), false);
		assert.equal(
			callable('https://proxy.example/other/../stomp/k1/call', controllerFor),
			true,
		);
		assert.equal(
			callable('https://proxy.example/stomp/k1/./call', controllerFor),
			true,
		);
		assert.equal(callable('not a url', controllerFor), false);

		assert.deepEqual(seen, [
			'/stomp/k1/html/https://a.example/',
			'/stomp/k1/call',
			'/',
			'/',
			'/stomp/k1/call',
			'/stomp/k1/call',
		]);
	});
});
