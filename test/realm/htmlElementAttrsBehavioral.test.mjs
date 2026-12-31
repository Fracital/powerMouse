import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLElement attrs behavioral', () => {
	test('reflects contentEditable/isContentEditable inheritance, spellcheck, inert, nonce, autofocus, and innerText', () => {
		const doc = new VirtualDocument();
		const parent = createHtmlElementForTag(doc, 'div');
		const child = createHtmlElementForTag(doc, 'span');
		parent.appendChild(child);

		assert.equal(parent.contentEditable, 'inherit');
		assert.equal(parent.isContentEditable, false);
		assert.equal(child.isContentEditable, false);

		parent.contentEditable = 'true';
		assert.equal(parent.isContentEditable, true);
		assert.equal(child.isContentEditable, true);

		child.contentEditable = 'false';
		assert.equal(child.isContentEditable, false);

		child.contentEditable = 'plaintext-only';
		assert.equal(child.isContentEditable, true);

		assert.throws(
			() => {
				child.contentEditable = 'bogus';
			},
			(err) => err.name === 'SyntaxError',
		);

		assert.equal(child.spellcheck, true);
		child.spellcheck = false;
		assert.equal(child.spellcheck, false);
		child.spellcheck = true;
		assert.equal(child.spellcheck, true);

		child.inert = true;
		child.autofocus = true;
		child.nonce = 'n123';
		child.innerText = 'hello';
		assert.equal(child.inert, true);
		assert.equal(child.autofocus, true);
		assert.equal(child.nonce, 'n123');
		assert.equal(child.innerText, 'hello');
	});
});
