import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualNodeIterator } from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualNodeIterator traverses forward and backward in WHATWG DOM tree order', async () => {
	const { VirtualDocument, VirtualNodeIterator } = await loadModules();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const div = doc.createElement('div');
	const span1 = doc.createElement('span');
	span1.setAttribute('id', 's1');
	const span2 = doc.createElement('span');
	span2.setAttribute('id', 's2');
	div.appendChild(span1);
	div.appendChild(span2);
	body.appendChild(div);
	html.appendChild(body);
	doc.appendChild(html);

	const SHOW_ELEMENT = 1;
	const it = new VirtualNodeIterator(body, SHOW_ELEMENT);

	const forward = [];
	let node;
	while ((node = it.nextNode())) forward.push(node.tagName);
	assert.deepEqual(forward, ['BODY', 'DIV', 'SPAN', 'SPAN']);

	const backward = [];
	while ((node = it.previousNode())) backward.push(node.tagName);
	assert.deepEqual(backward, ['SPAN', 'SPAN', 'DIV', 'BODY']);

	assert.equal(it.previousNode(), null);
});
