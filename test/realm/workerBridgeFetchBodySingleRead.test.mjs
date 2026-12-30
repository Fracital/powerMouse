import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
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

test('WorkerDomBridge fetch reads init.body getter once', async () => {
	const mod = await loadVdom();
	const doc = new mod.VirtualDocument({ url: 'https://example.com/' });
	const styleEngine = new mod.ScopedStyleEngine('fetch-body-single-read');
	const target = {};
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		styleEngine,
		url: 'https://example.com/',
		origin: 'https://example.com',
		binaryFetchFn: async () => ({
			ok: true,
			status: 200,
			statusText: 'OK',
			url: 'https://example.com/api',
			headers: { 'content-type': 'text/plain' },
			body: new TextEncoder().encode('ok'),
		}),
	});
	try {
		let bodyReads = 0;
		const init = Object.defineProperties(
			{ method: 'POST' },
			{
				body: {
					enumerable: true,
					get() {
						bodyReads++;
						return 'hello';
					},
				},
			},
		);
		const res = await target.fetch('https://example.com/api', init);
		assert.equal(await res.text(), 'ok');
		assert.equal(bodyReads, 1);
	} finally {
		handle.dispose();
	}
});
