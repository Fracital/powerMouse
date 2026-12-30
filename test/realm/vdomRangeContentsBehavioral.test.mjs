import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualRange } from './src/vdom/mdnDomCore.ts';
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

test('VirtualRange selectNode, cloneContents, extractContents, and deleteContents behave accurately', async () => {
	const { VirtualDocument, VirtualRange } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const t = doc.createTextNode('hello world');
	root.appendChild(t);
	doc.appendChild(root);

	const r = new VirtualRange(doc);
	r.setStart(t, 0);
	r.setEnd(t, 5);
	assert.equal(r.toString(), 'hello');

	const cloned = r.cloneContents();
	assert.equal(cloned.textContent, 'hello');
	assert.equal(t.data, 'hello world');

	r.deleteContents();
	assert.equal(t.data, ' world');
	assert.equal(r.collapsed, true);

	r.selectNodeContents(root);
	const extracted = r.extractContents();
	assert.equal(extracted.textContent, ' world');
	assert.equal(root.childNodes.length, 0);
});
