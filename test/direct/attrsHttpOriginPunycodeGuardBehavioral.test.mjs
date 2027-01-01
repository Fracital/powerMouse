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

const { resolveMaybe } = await loadModule('src/direct/attrs.ts');

describe('src/direct/attrs resolveMaybe xn-- punycode guard', () => {
	test('falls back to URL ToASCII validation for invalid xn-- hosts', () => {
		assert.equal(resolveMaybe('/foo', 'https://xn--/a'), null);
		assert.equal(
			resolveMaybe('/foo', 'https://xn--9999999999999999999999999.com/'),
			null,
		);
		assert.equal(resolveMaybe('https://xn--/a', 'https://ok.example/'), null);
		assert.equal(
			resolveMaybe(
				'https://xn--9999999999999999999999999.com/a',
				'https://ok.example/',
			),
			null,
		);
		assert.equal(
			resolveMaybe('/foo', 'https://ok.example/xn--path'),
			'https://ok.example/foo',
		);
		assert.equal(
			resolveMaybe('/bar', 'https://xn--bcher-kva.example/'),
			'https://xn--bcher-kva.example/bar',
		);
	});
});
