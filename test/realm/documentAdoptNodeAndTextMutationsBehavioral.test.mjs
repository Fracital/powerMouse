import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualDocument adoptNode and createTextNode behavioral', () => {
	test('adoptNode re-owns subtrees, shadow roots, and keeps <template>.content in the inert owner doc', () => {
		const srcDoc = new VirtualDocument({ url: 'https://src.test/' });
		const dstDoc = new VirtualDocument({ url: 'https://dst.test/' });

		const root = srcDoc.createElement('div');
		root.id = 'r1';
		const sr = root.attachShadow({ mode: 'open' });
		const srChild = srcDoc.createElement('span');
		srChild.appendChild(srcDoc.createTextNode('shadow'));
		sr.appendChild(srChild);

		const tpl = srcDoc.createElement('template');
		tpl.innerHTML = '<em id="tpl-em">inert</em>';
		root.appendChild(tpl);

		const dstMutations = [];
		dstDoc.mutationSink = (m) => dstMutations.push(m.kind);

		const adopted = dstDoc.adoptNode(root);
		assert.equal(adopted, root);
		assert.equal(root.ownerDocument, dstDoc);
		assert.equal(sr.ownerDocument, dstDoc);
		assert.equal(srChild.ownerDocument, dstDoc);
		assert.equal(tpl.ownerDocument, dstDoc);

		// Template contents stay in dstDoc's inert owner document, not dstDoc itself.
		assert.notEqual(tpl.content.ownerDocument, dstDoc);
		assert.equal(
			tpl.content.ownerDocument,
			dstDoc._getTemplateContentsOwnerDocument(),
		);
		assert.equal(
			tpl.content.firstChild.ownerDocument,
			dstDoc._getTemplateContentsOwnerDocument(),
		);
		assert.ok(dstMutations.includes('createElement'));
		assert.ok(dstMutations.includes('createText'));
		assert.ok(dstMutations.includes('append'));
	});

	test('createTextNode emits createText unless _suppressTextMutations is set', () => {
		const doc = new VirtualDocument();
		const kinds = [];
		doc.mutationSink = (m) => kinds.push(m.kind);

		const normal = doc.createTextNode(123);
		assert.equal(normal.data, '123');
		assert.deepEqual(kinds, ['createText']);

		doc._suppressTextMutations = true;
		const quiet = doc.createTextNode('hidden');
		assert.equal(quiet.data, 'hidden');
		assert.deepEqual(kinds, ['createText']);
	});
});
