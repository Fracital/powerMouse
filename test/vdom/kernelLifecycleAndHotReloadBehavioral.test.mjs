import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadKernel() {
	const outDir = join(
		tmpdir(),
		`stomp-kernel-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'Kernel.mjs');
	await esbuild.build({
		entryPoints: ['src/kernel/Kernel.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('kernel resolveKernelExecutionConfig, lifecycle, render delegates, and hot reload', async () => {
	const { mod, cleanup } = await loadKernel();
	try {
		// resolveKernelExecutionConfig
		assert.deepEqual(mod.resolveKernelExecutionConfig(), {
			aot: true,
			jit: true,
			executionMode: 'tiered',
			hotThreshold: 20,
			cachedData: true,
		});
		assert.equal(
			mod.resolveKernelExecutionConfig({ aot: true, jit: false }).executionMode,
			'bytecode',
		);
		assert.equal(
			mod.resolveKernelExecutionConfig({ aot: false, jit: true }).executionMode,
			'native',
		);
		assert.equal(
			mod.resolveKernelExecutionConfig({ executionMode: 'bytecode' })
				.executionMode,
			'bytecode',
		);

		// Web render delegate
		const webKernel = mod.createKernel({ mode: 'web' });
		assert.equal(webKernel.renderDelegate.kind, 'web-shadow-dom');
		const existing = { shadowRoot: { id: 'sr' } };
		assert.equal(
			webKernel.renderDelegate.attachShadow(existing),
			existing.shadowRoot,
		);
		const fresh = {
			attachShadow: (init) => ({ mode: init.mode }),
		};
		assert.deepEqual(webKernel.renderDelegate.attachShadow(fresh, 'closed'), {
			mode: 'closed',
		});
		assert.equal(webKernel.renderDelegate.getAttachedCount(), 1);
		assert.throws(() => webKernel.renderDelegate.attachShadow({}), TypeError);

		// Native render delegate + topological boot + hot reload + rollback + shutdown
		const trace = [];
		const events = [];
		const kernel = mod.createKernel({
			mode: 'native',
			shellName: 'test-shell',
			nativeRenderer: {
				name: 'r1',
				mount: () => trace.push('renderer:mount'),
				dispose: () => trace.push('renderer:dispose'),
			},
			onEvent: (ev) => events.push(ev.type),
		});
		assert.equal(kernel.renderDelegate.kind, 'native-shell');
		assert.equal(kernel.renderDelegate.isAttached(), true);

		assert.throws(() => kernel.registerSubsystem({ name: '' }), TypeError);
		kernel.registerSubsystem({
			name: 'app',
			dependencies: ['core'],
			version: '1.0',
			init: () => trace.push('app:init'),
			start: () => trace.push('app:start'),
			stop: () => trace.push('app:stop'),
			dispose: () => trace.push('app:dispose'),
			serializeState: () => ({ count: 42 }),
		});
		kernel.registerSubsystem({
			name: 'core',
			init: () => trace.push('core:init'),
			start: () => trace.push('core:start'),
			stop: () => trace.push('core:stop'),
			dispose: () => trace.push('core:dispose'),
		});
		kernel.registerSubsystem({
			name: 'web-only',
			modes: ['web'],
			init: () => trace.push('web-only:init'),
		});
		assert.throws(
			() => kernel.registerSubsystem({ name: 'core' }),
			/already registered/,
		);

		await kernel.boot();
		assert.equal(kernel.state, 'running');
		assert.deepEqual(trace, [
			'renderer:mount',
			'core:init',
			'core:start',
			'app:init',
			'app:start',
		]);

		// Hot reload preserves serialized state
		let restored = null;
		await kernel.hotReloadSubsystem('app', {
			name: 'app',
			version: '2.0',
			restoreState: (s) => {
				restored = s;
			},
			start: () => trace.push('app2:start'),
			stop: () => trace.push('app2:stop'),
			dispose: () => trace.push('app2:dispose'),
		});
		assert.deepEqual(restored, { count: 42 });
		assert.equal(kernel.getSubsystem('app')?.version, '2.0');

		// Failed hot reload rolls back and restarts previous subsystem
		await assert.rejects(
			() =>
				kernel.hotReloadSubsystem('app', {
					name: 'app',
					version: '3.0',
					init: () => {
						throw new Error('boom');
					},
				}),
			/boom/,
		);
		assert.equal(kernel.getSubsystem('app')?.version, '2.0');
		assert.ok(events.includes('hot-reload-rollback'));

		await kernel.shutdown();
		assert.equal(kernel.state, 'stopped');
		assert.equal(trace.at(-1), 'renderer:dispose');

		// Circular dependency rejected on boot
		const cyclic = mod.createKernel();
		cyclic.registerSubsystem({ name: 'a', dependencies: ['b'] });
		cyclic.registerSubsystem({ name: 'b', dependencies: ['a'] });
		await assert.rejects(() => cyclic.boot(), /Circular/);
		assert.equal(cyclic.state, 'stopped');

		// Failed boot rolls back already-started subsystems
		const rb = [];
		const failing = mod.createKernel();
		failing.registerSubsystem({
			name: 'first',
			start: () => rb.push('first:start'),
			stop: () => rb.push('first:stop'),
			dispose: () => rb.push('first:dispose'),
		});
		failing.registerSubsystem({
			name: 'second',
			dependencies: ['first'],
			init: () => {
				throw new Error('init-fail');
			},
		});
		await assert.rejects(() => failing.boot(), /init-fail/);
		assert.deepEqual(rb, ['first:start', 'first:stop', 'first:dispose']);
	} finally {
		cleanup();
	}
});
