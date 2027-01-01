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

async function bundleWithVirtualsExternal(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		external: ['stomp:*'],
		write: false,
	});
	return result.outputFiles[0].text;
}

describe('src/inject/dom/blobLoads', () => {
	test('tracks proxy blob URLs and opaque copy markers via LazyMap and LazySet', async () => {
		const { blobLoads, opaqueCopies } = await loadModule(
			'src/inject/dom/blobLoads.ts',
		);

		const blobKey = 'blob:https://proxy.example/1111';
		const pageUrl = 'https://origin.example/media/image.png';

		assert.equal(blobLoads.has(blobKey), false);
		blobLoads.set(blobKey, pageUrl);
		assert.equal(blobLoads.has(blobKey), true);
		assert.equal(blobLoads.get(blobKey), pageUrl);
		assert.equal(blobLoads.delete(blobKey), true);
		assert.equal(blobLoads.has(blobKey), false);

		assert.equal(opaqueCopies.has(blobKey), false);
		opaqueCopies.add(blobKey);
		assert.equal(opaqueCopies.has(blobKey), true);
		assert.equal(opaqueCopies.delete(blobKey), true);
		assert.equal(opaqueCopies.has(blobKey), false);
	});
});

describe('src/inject/dom/syncRelay and src/inject/dom/objectLoads', () => {
	test('syncRelay.ts bundles cleanly with stomp:* externals and guards sealed codecs', async () => {
		const code = await bundleWithVirtualsExternal(
			'src/inject/dom/syncRelay.ts',
		);
		assert.ok(code.includes('syncRelay'));
		assert.ok(code.includes('The synchronous request cannot be relayed'));
		assert.ok(code.includes('The response was refused by CORS'));
	});

	test('objectLoads.ts bundles cleanly with stomp:* externals and exposes lifecycle hooks', async () => {
		const code = await bundleWithVirtualsExternal(
			'src/inject/dom/objectLoads.ts',
		);
		assert.ok(code.includes('objectLoads'));
		assert.ok(code.includes('heldBlank'));
		assert.ok(code.includes('typeHook'));
		assert.ok(code.includes('unsettled'));
	});
});
