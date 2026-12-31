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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLInputElement constraints behavioral', () => {
	test('validates maxLength, minLength, size, and reflects constraint and form override attributes', () => {
		const doc = new VirtualDocument();
		const input = createHtmlElementForTag(doc, 'input');

		assert.equal(input.maxLength, -1);
		assert.equal(input.minLength, -1);
		assert.equal(input.size, 20);
		assert.equal(input.multiple, false);

		input.maxLength = 10;
		input.minLength = 2;
		input.size = 32;
		assert.equal(input.maxLength, 10);
		assert.equal(input.minLength, 2);
		assert.equal(input.size, 32);

		for (const bad of [
			() => {
				input.maxLength = -1;
			},
			() => {
				input.minLength = -1;
			},
			() => {
				input.size = 0;
			},
			() => {
				input.size = -4;
			},
		]) {
			assert.throws(bad, (err) => err.name === 'IndexSizeError');
		}

		input.pattern = '[a-z]+';
		input.multiple = true;
		input.accept = 'image/*';
		input.alt = 'Preview';
		input.autocomplete = 'email';
		input.src = 'https://example.test/btn.png';
		input.formAction = 'https://example.test/send';
		input.formMethod = 'POST';

		assert.equal(input.pattern, '[a-z]+');
		assert.equal(input.multiple, true);
		assert.equal(input.accept, 'image/*');
		assert.equal(input.alt, 'Preview');
		assert.equal(input.autocomplete, 'email');
		assert.equal(input.src, 'https://example.test/btn.png');
		assert.equal(input.formAction, 'https://example.test/send');
		assert.equal(input.formMethod, 'post');
		input.formMethod = 'invalid';
		assert.equal(input.formMethod, '');
	});
});
