import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualTreeWalker,
					VirtualNodeFilter,
				} from './src/vdom/mdnDomCore.ts';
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

test('VirtualTreeWalker honors custom filter callback and parent/first/last navigation', async () => {
	const { VirtualDocument, VirtualTreeWalker, VirtualNodeFilter } =
		await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const p1 = doc.createElement('p');
	p1.className = 'keep';
	const p2 = doc.createElement('p');
	p2.className = 'skip';
	const p3 = doc.createElement('p');
	p3.className = 'keep';
	root.append(p1, p2, p3);

	const tw = new VirtualTreeWalker(root, VirtualNodeFilter.SHOW_ELEMENT, (n) =>
		n === root || n.className === 'keep'
			? VirtualNodeFilter.FILTER_ACCEPT
			: VirtualNodeFilter.FILTER_SKIP,
	);
	assert.equal(tw.firstChild(), p1);
	assert.equal(tw.nextSibling(), p3);
	assert.equal(tw.previousSibling(), p1);
	// Per DOM spec, parentNode() never walks up to root itself and returns null.
	assert.equal(tw.parentNode(), null);
	tw.currentNode = root;
	assert.equal(tw.lastChild(), p3);
});
