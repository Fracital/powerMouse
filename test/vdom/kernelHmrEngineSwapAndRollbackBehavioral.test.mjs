import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadHmrEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/kernel/HmrEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { HmrEngine, extractModuleDependencies } = await loadHmrEngine();

describe('src/kernel/HmrEngine dependency extraction and rollback', () => {
	test('extracts import, export-from, and require specifiers', () => {
		const src = [
			"import a from './a.js';",
			"export { b } from './b.js';",
			"const c = require('./c.js');",
		].join('\n');
		assert.deepEqual(extractModuleDependencies(src).sort(), [
			'./a.js',
			'./b.js',
			'./c.js',
		]);
	});

	test('hot-swaps v1 -> v2 and rolls back cleanly on throwing update', () => {
		const engine = new HmrEngine({ executionMode: 'tiered' });
		const rollbacks = [];
		engine.onRollback((ev) => rollbacks.push(ev));

		try {
			const r1 = engine.loadModule('mod.js', 'module.exports = { v: 1 };');
			assert.equal(r1.ok, true);
			assert.equal(r1.version, 1);
			assert.equal(r1.exports.v, 1);

			const r2 = engine.updateModule('mod.js', 'module.exports = { v: 2 };');
			assert.equal(r2.ok, true);
			assert.equal(r2.version, 2);
			assert.equal(r2.exports.v, 2);

			const r3 = engine.updateModule('mod.js', 'throw new Error("boom");');
			assert.equal(r3.ok, false);
			assert.equal(r3.rolledBack, true);
			assert.equal(engine.getModule('mod.js')?.exports.v, 2);
			assert.equal(rollbacks.length, 1);
			assert.equal(rollbacks[0].phase, 'runtime');
		} finally {
			engine.dispose();
		}
	});
});
