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

describe('src/vdom/VirtualDOM.ts adoptNode nested template and shadow root behavioral', () => {
	test('adoptNode migrates nested template contents into inert owner doc and emits no template mutations', () => {
		const srcDoc = new VirtualDocument();
		const dstDoc = new VirtualDocument();

		const outerTpl = srcDoc.createElement('template');
		const tplWrap = srcDoc.createElement('div');
		tplWrap.id = 'tpl-wrap';
		const innerTpl = srcDoc.createElement('template');
		const innerSpan = srcDoc.createElement('span');
		innerSpan.id = 'deep-inner';
		innerTpl.content.appendChild(innerSpan);
		const srHost = srcDoc.createElement('section');
		const sr = srHost.attachShadow({ mode: 'open' });
		const srChild = srcDoc.createElement('em');
		sr.appendChild(srChild);
		tplWrap.append(innerTpl, srHost);
		outerTpl.content.appendChild(tplWrap);

		const emitted = [];
		dstDoc.mutationSink = (m) => emitted.push(m);

		const adopted = dstDoc.adoptNode(outerTpl);
		assert.equal(adopted, outerTpl);
		assert.equal(outerTpl.ownerDocument, dstDoc);

		const dstInert = dstDoc._getTemplateContentsOwnerDocument();
		assert.equal(outerTpl.content._ownerDocument, dstInert);
		assert.equal(tplWrap._ownerDocument, dstInert);
		assert.equal(innerTpl._ownerDocument, dstInert);
		assert.equal(innerTpl.content._ownerDocument, dstInert);
		assert.equal(innerSpan._ownerDocument, dstInert);
		assert.equal(sr._ownerDocument, dstInert);
		assert.equal(srChild._ownerDocument, dstInert);

		// No live-document mutations should have been emitted for inert template contents.
		assert.equal(
			emitted.some((m) => m.nodeId === innerSpan.nodeId),
			false,
		);
		assert.equal(dstDoc.getElementById('tpl-wrap'), null);
		assert.equal(dstDoc.getElementById('deep-inner'), null);
	});
});
