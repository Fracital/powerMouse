import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualTreeWalker, VirtualNodeFilter } from './src/vdom/mdnDomCore.ts';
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
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualTreeWalker and VirtualNodeIterator traverse filtered elements accurately', async () => {
	const {
		VirtualDocument,
		VirtualTreeWalker,
		VirtualNodeFilter,
		VirtualNodeIterator,
	} = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const t1 = doc.createTextNode('skip');
	const a = doc.createElement('a');
	const b = doc.createElement('b');
	const c = doc.createElement('i');
	a.appendChild(b);
	root.append(t1, a, c);

	const tw = new VirtualTreeWalker(root, VirtualNodeFilter.SHOW_ELEMENT);
	const walked = [];
	let cur = tw.nextNode();
	while (cur) {
		walked.push(cur);
		cur = tw.nextNode();
	}
	assert.deepEqual(walked, [a, b, c]);

	const ni = new VirtualNodeIterator(root, VirtualNodeFilter.SHOW_ELEMENT);
	const iter = [];
	let n = ni.nextNode();
	while (n) {
		iter.push(n);
		n = ni.nextNode();
	}
	assert.deepEqual(iter, [root, a, b, c]);
	assert.equal(ni.previousNode(), c);
});
