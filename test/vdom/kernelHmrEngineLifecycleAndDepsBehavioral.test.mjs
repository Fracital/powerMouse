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

const { HmrEngine, extractModuleDependencies } = await loadModule(
	'src/kernel/HmrEngine.ts',
);

describe('src/kernel/HmrEngine lifecycle, deps, and rollback behavioral', () => {
	test('extractModuleDependencies parses unique static require, import, and export specifiers', () => {
		const src = `
			import a from './a.js';
			import './side-effect.js';
			export { b } from "./b.js";
			const c = require('./c.js');
			const a2 = require('./a.js');
		`;
		assert.deepEqual(extractModuleDependencies(src), [
			'./c.js',
			'./a.js',
			'./side-effect.js',
			'./b.js',
		]);
	});

	test('HmrEngine handles load, hot-swap state preservation, rollback on compile/runtime errors, and dispose', () => {
		const swaps = [];
		const rollbacks = [];
		const engine = new HmrEngine({
			onHotSwap: (ev) => swaps.push(ev),
			onRollback: (ev) => rollbacks.push(ev),
		});

		const first = engine.loadModule(
			'counter',
			`
				var count = (hot.data.count || 0) + 1;
				hot.dispose(function(data) { data.count = count; });
				hot.accept(function() {});
				module.exports = { count: count, label: 'v1' };
			`,
		);
		assert.equal(first.ok, true);
		assert.equal(first.version, 1);
		assert.equal(first.exports.count, 1);
		assert.equal(first.exports.label, 'v1');

		const second = engine.updateModule(
			'counter',
			`
				var count = (hot.data.count || 0) + 1;
				hot.dispose(function(data) { data.count = count; });
				hot.accept(function() {});
				module.exports = { count: count, label: 'v2' };
			`,
		);
		assert.equal(second.ok, true);
		assert.equal(second.version, 2);
		assert.equal(second.exports.count, 2);
		assert.equal(second.exports.label, 'v2');
		assert.equal(swaps.length, 2);

		// Compile error rolls back without losing v2.
		const badCompile = engine.updateModule('counter', 'function ( {');
		assert.equal(badCompile.ok, false);
		assert.equal(badCompile.rolledBack, true);
		assert.equal(rollbacks[rollbacks.length - 1].phase, 'compile');

		// Runtime error rolls back without losing v2.
		const badRuntime = engine.updateModule(
			'counter',
			'throw new Error("runtime-fail");',
		);
		assert.equal(badRuntime.ok, false);
		assert.equal(badRuntime.rolledBack, true);
		assert.equal(rollbacks[rollbacks.length - 1].phase, 'runtime');

		engine.dispose();
		assert.equal(engine.isDisposed, true);
		assert.throws(() => engine.loadModule('after', 'module.exports = 1;'));
	});
});
