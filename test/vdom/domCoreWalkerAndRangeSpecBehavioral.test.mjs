import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadDom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualTreeWalker,
					VirtualNodeFilter,
					VirtualRange,
				} from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualTreeWalker supports SHOW_ELEMENT, FILTER_SKIP, FILTER_REJECT, and previousNode', async () => {
	const { VirtualDocument, VirtualTreeWalker, VirtualNodeFilter } =
		await loadDom();
	const doc = new VirtualDocument('https://example.test/');
	const root = doc.createElement('div');
	root.innerHTML =
		'<p>hi</p><span class="skip"><em>keep</em></span><a class="rej"><em>drop</em></a><b>end</b>';

	const walker = new VirtualTreeWalker(
		root,
		VirtualNodeFilter.SHOW_ELEMENT,
		(node) => {
			if (node.tagName === 'SPAN') return VirtualNodeFilter.FILTER_SKIP;
			if (node.tagName === 'A') return VirtualNodeFilter.FILTER_REJECT;
			return VirtualNodeFilter.FILTER_ACCEPT;
		},
	);

	const forward = [];
	let cur = walker.nextNode();
	while (cur) {
		forward.push(cur.tagName);
		cur = walker.nextNode();
	}
	assert.deepEqual(forward, ['P', 'EM', 'B']);

	const backward = [];
	cur = walker.previousNode();
	while (cur) {
		backward.push(cur.tagName);
		cur = walker.previousNode();
	}
	assert.deepEqual(backward, ['EM', 'P']);
});

test('VirtualRange handles selection, OOB IndexSizeError, cloneRange, cloneContents, and deleteContents', async () => {
	const { VirtualDocument, VirtualRange } = await loadDom();
	const doc = new VirtualDocument('https://example.test/');
	const p = doc.createElement('p');
	const t = doc.createTextNode('hello world');
	p.appendChild(t);

	const range = new VirtualRange(doc);
	assert.equal(range.collapsed, true);

	range.setStart(t, 6);
	range.setEnd(t, 11);
	assert.equal(range.collapsed, false);
	assert.equal(range.toString(), 'world');

	assert.throws(
		() => range.setEnd(t, 99),
		(err) => err.name === 'IndexSizeError',
	);

	const cloned = range.cloneRange();
	cloned.setStart(t, 0);
	assert.equal(range.toString(), 'world');
	assert.equal(cloned.toString(), 'hello world');

	const frag = range.cloneContents();
	assert.equal(frag.textContent, 'world');
	assert.equal(p.textContent, 'hello world');

	range.deleteContents();
	assert.equal(p.textContent, 'hello ');

	range.selectNodeContents(p);
	assert.equal(range.toString(), 'hello ');
});
