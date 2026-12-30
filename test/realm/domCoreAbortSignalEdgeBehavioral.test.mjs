import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualAbortSignal,
					VirtualAbortController,
				} from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualAbortSignal static abort, throwIfAborted, and any cleanup work accurately', async () => {
	const { VirtualDOMException, VirtualAbortSignal, VirtualAbortController } =
		await loadModules();

	const sig = VirtualAbortSignal.abort();
	assert.equal(sig.aborted, true);
	assert.ok(sig.reason instanceof VirtualDOMException);
	assert.equal(sig.reason.name, 'AbortError');
	assert.throws(() => sig.throwIfAborted(), { name: 'AbortError' });

	const c1 = new VirtualAbortController();
	const c2 = new VirtualAbortController();
	const anySig = VirtualAbortSignal.any([c1.signal, c2.signal]);
	assert.equal(anySig.aborted, false);
	c1.abort('first');
	c2.abort('second');
	assert.equal(anySig.aborted, true);
	assert.equal(anySig.reason, 'first');

	assert.throws(
		() => VirtualAbortSignal.any([sig, c1.signal]).throwIfAborted(),
		{
			name: 'AbortError',
		},
	);
});
