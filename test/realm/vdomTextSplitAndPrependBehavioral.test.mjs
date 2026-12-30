import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

test('VirtualElement append, prepend, contains, and sibling insertion work accurately', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const mid = doc.createElement('span');
	root.appendChild(mid);

	const head = doc.createElement('b');
	const end = doc.createElement('i');
	root.prepend(head, 'pre');
	root.append(end, 'post');

	assert.equal(root.firstChild, head);
	assert.equal(root.lastChild.data, 'post');
	assert.equal(root.childNodes.length, 5);
	assert.equal(root.contains(mid), true);
	assert.equal(root.contains(end), true);
	assert.equal(root.contains(doc.createElement('p')), false);
});
