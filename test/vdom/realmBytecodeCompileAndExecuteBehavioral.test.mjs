import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadBytecodeEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/BytecodeEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { compileToBytecode, BytecodeEngine } = await loadBytecodeEngine();

describe('realm/BytecodeEngine compileToBytecode and execute', () => {
	test('executes loops, closures, arithmetic, and host globals deterministically', () => {
		const mod = compileToBytecode(
			`
			let total = 0;
			for (let i = 0; i < 100; i++) {
				total = total + i;
			}
			total;
			`,
			'sum.js',
		);
		const engine = new BytecodeEngine(mod);
		assert.equal(engine.execute({}), 4950);

		const closureMod = compileToBytecode(
			`
			function makeAdder(x) {
				return function(y) {
					return x + y + offset;
				};
			}
			const add5 = makeAdder(5);
			add5(7);
			`,
			'closure.js',
		);
		const closureEngine = new BytecodeEngine(closureMod);
		assert.equal(closureEngine.execute({ offset: 10 }), 22);
	});
});
