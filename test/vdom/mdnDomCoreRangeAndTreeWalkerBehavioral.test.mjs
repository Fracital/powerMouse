import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualRange,
					VirtualTreeWalker,
				} from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualDocument, VirtualRange, VirtualTreeWalker } = await loadVdom();

function makeDoc(html) {
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	const body = doc.createElement('body');
	root.appendChild(body);
	doc.appendChild(root);
	body.innerHTML = html;
	return { doc, body };
}

describe('mdnDomCore VirtualRange and VirtualTreeWalker', () => {
	test('VirtualRange handles selection, cloning, collapsing, bounds errors, and content ops', () => {
		const { body } = makeDoc('<p id="p"><span>hello world</span></p>');
		const span = body.querySelector('span');
		const text = span.firstChild;

		const r = new VirtualRange();
		r.setStart(text, 0);
		r.setEnd(text, 5);
		assert.equal(r.toString(), 'hello');
		assert.equal(r.commonAncestorContainer, text);

		assert.throws(
			() => r.setEnd(text, 99),
			(err) => err.name === 'IndexSizeError',
		);

		const cloned = r.cloneRange();
		assert.equal(cloned.toString(), 'hello');
		cloned.collapse(true);
		assert.equal(cloned.collapsed, true);
		assert.equal(cloned.toString(), '');

		const copyFrag = r.cloneContents();
		assert.equal(copyFrag.textContent, 'hello');
		assert.equal(text.data, 'hello world');

		r.deleteContents();
		assert.equal(text.data, ' world');
		assert.equal(r.collapsed, true);

		r.selectNode(span);
		assert.equal(r.startContainer, body.querySelector('#p'));
		assert.equal(r.commonAncestorContainer, body.querySelector('#p'));
	});

	test('VirtualTreeWalker traverses nextNode/previousNode with NodeFilter ACCEPT and SKIP', () => {
		const { body } = makeDoc(
			'<div id="a"><span id="skip"><b id="b"></b></span><em id="e"></em></div>',
		);
		const SHOW_ELEMENT = 1;
		const FILTER_ACCEPT = 1;
		const FILTER_SKIP = 3;

		const walker = new VirtualTreeWalker(body, SHOW_ELEMENT, {
			acceptNode(node) {
				return node.id === 'skip' ? FILTER_SKIP : FILTER_ACCEPT;
			},
		});

		const forward = [];
		let cur;
		while ((cur = walker.nextNode())) {
			forward.push(cur.id);
		}
		assert.deepEqual(forward, ['a', 'b', 'e']);

		const back = [];
		while ((cur = walker.previousNode())) {
			back.push(cur.id || cur.localName);
		}
		assert.deepEqual(back, ['b', 'a', 'body']);
	});
});
