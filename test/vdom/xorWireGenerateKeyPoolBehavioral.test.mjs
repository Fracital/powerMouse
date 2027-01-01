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

const { generateKey } = await loadModule('src/xorWire.ts');

describe('src/xorWire generateKey CSPRNG pool', () => {
	test('generates unique 16-char lowercase hex keys and refills after 128 keys', () => {
		const seen = new Set();
		const hexRe = /^[0-9a-f]{16}$/;
		for (let i = 0; i < 300; i++) {
			const key = generateKey();
			assert.match(key, hexRe);
			assert.equal(seen.has(key), false);
			seen.add(key);
		}
		assert.equal(seen.size, 300);
	});
});
