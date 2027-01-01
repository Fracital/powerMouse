import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadStompVM() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/StompVM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { createContext, isContext, runInContext, runInNewContext, Script } =
	await loadStompVM();

describe('realm/StompVM contexts and Script reuse', () => {
	test('creates isolated contexts, syncs sandbox state, and reuses compiled Script', () => {
		const plain = { x: 1 };
		assert.equal(isContext(plain), false);

		const ctx = createContext(plain);
		assert.equal(isContext(ctx), true);
		assert.equal(runInContext('x += 5; x * 2', ctx), 12);
		assert.equal(plain.x, 6);

		assert.equal(runInNewContext('a + b', { a: 3, b: 4 }), 7);

		const script = new Script('x = x + 10; x');
		assert.equal(script.runInContext(ctx), 16);
		assert.equal(plain.x, 16);
		assert.equal(script.runInNewContext({ x: 2 }), 12);
	});
});
