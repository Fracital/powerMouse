import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

test('mdnCssomObservers entry constructors guard null or undefined inputs', async () => {
	const out = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = out.outputFiles[0].text;
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
	assert.throws(
		() => new mod.VirtualIntersectionObserverEntry(null),
		(err) =>
			err instanceof TypeError &&
			/Failed to construct 'IntersectionObserverEntry'/.test(err.message),
	);
	assert.throws(
		() => new mod.VirtualIntersectionObserverEntry(undefined),
		(err) =>
			err instanceof TypeError &&
			/Failed to construct 'IntersectionObserverEntry'/.test(err.message),
	);
	assert.throws(
		() => new mod.VirtualResizeObserverEntry({}, null),
		(err) =>
			err instanceof TypeError &&
			/Failed to construct 'ResizeObserverEntry'/.test(err.message),
	);
	assert.throws(
		() => new mod.VirtualResizeObserverEntry({}, undefined),
		(err) =>
			err instanceof TypeError &&
			/Failed to construct 'ResizeObserverEntry'/.test(err.message),
	);
	const emptyFromNull = new mod.VirtualPerformanceObserverEntryList(null);
	assert.deepEqual(emptyFromNull.getEntries(), []);
	const emptyFromUndef = new mod.VirtualPerformanceObserverEntryList(undefined);
	assert.deepEqual(emptyFromUndef.getEntries(), []);
});
