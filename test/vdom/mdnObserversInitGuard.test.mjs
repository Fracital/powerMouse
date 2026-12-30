import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

test('VirtualIntersectionObserverEntry rejects null or undefined init with TypeError', async () => {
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
});
