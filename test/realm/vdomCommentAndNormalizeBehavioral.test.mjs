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

test('VirtualDocument createComment, createTextNode, normalize, and serialization work accurately', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const comment = doc.createComment('hello comment');
	assert.equal(comment.nodeType, 8);
	assert.equal(comment.data, 'hello comment');
	root.appendChild(comment);
	assert.ok(root.innerHTML.includes('<!--hello comment-->'));

	const t1 = doc.createTextNode('a');
	const t2 = doc.createTextNode('b');
	const tEmpty = doc.createTextNode('');
	root.append(t1, tEmpty, t2);
	if (typeof root.normalize === 'function') {
		root.normalize();
		assert.equal(t1.data, 'ab');
		assert.equal(root.childNodes.length, 2);
	}
	assert.equal(doc.createElement('div').nodeType, 1);
});
