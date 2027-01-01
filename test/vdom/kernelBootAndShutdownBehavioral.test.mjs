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
		`stomp-kernel-boot-${process.pid}-${Date.now()}`,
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

test('resolveKernelExecutionConfig resolves tiered, bytecode, and native defaults (E1016)', async () => {
	const { mod, cleanup } = await loadKernel();
	try {
		const { resolveKernelExecutionConfig } = mod;
		assert.deepEqual(resolveKernelExecutionConfig(), {
			aot: true,
			jit: true,
			executionMode: 'tiered',
			hotThreshold: 20,
			cachedData: true,
		});
		assert.equal(
			resolveKernelExecutionConfig({ aot: true, jit: false }).executionMode,
			'bytecode',
		);
		assert.equal(
			resolveKernelExecutionConfig({ aot: false, jit: false }).executionMode,
			'native',
		);
		assert.equal(
			resolveKernelExecutionConfig({ executionMode: 'bytecode' }).executionMode,
			'bytecode',
		);
	} finally {
		cleanup();
	}
});

test('StompKernel boots dependencies topologically and shuts down in reverse order (E1016)', async () => {
	const { mod, cleanup } = await loadKernel();
	try {
		const { StompKernel } = mod;
		const log = [];
		const kernel = new StompKernel({ mode: 'web' });

		kernel.registerSubsystem({
			name: 'b',
			dependencies: ['a'],
			init: () => log.push('init:b'),
			start: () => log.push('start:b'),
			stop: () => log.push('stop:b'),
		});
		kernel.registerSubsystem({
			name: 'a',
			init: () => log.push('init:a'),
			start: () => log.push('start:a'),
			stop: () => log.push('stop:a'),
		});

		await kernel.boot();
		assert.equal(kernel.state, 'running');
		assert.deepEqual(log, ['init:a', 'start:a', 'init:b', 'start:b']);

		await kernel.shutdown();
		assert.equal(kernel.state, 'stopped');
		assert.deepEqual(log, [
			'init:a',
			'start:a',
			'init:b',
			'start:b',
			'stop:b',
			'stop:a',
		]);

		// Circular dependency rejects boot cleanly
		const cyclic = new StompKernel({ mode: 'web' });
		cyclic.registerSubsystem({ name: 'x', dependencies: ['y'] });
		cyclic.registerSubsystem({ name: 'y', dependencies: ['x'] });
		await assert.rejects(() => cyclic.boot(), /Circular/);
		assert.equal(cyclic.state, 'stopped');
	} finally {
		cleanup();
	}
});
