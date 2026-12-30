import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualFileList } from './src/vdom/mdnHtmlElements.ts';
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

test('VirtualFileList supports length, item bounds, indexing, and iteration', async () => {
	const { VirtualFileList } = await loadModules();
	const f1 = { name: 'a.txt', size: 1, type: 'text/plain', lastModified: 100 };
	const f2 = { name: 'b.png', size: 2, type: 'image/png', lastModified: 200 };
	const list = new VirtualFileList([f1, f2]);

	assert.equal(list.length, 2);
	assert.equal(list.item(0), f1);
	assert.equal(list.item(1), f2);
	assert.equal(list.item(5), null);
	assert.equal(list.item(-1), null);
	assert.deepEqual(Array.from(list), [f1, f2]);
});
