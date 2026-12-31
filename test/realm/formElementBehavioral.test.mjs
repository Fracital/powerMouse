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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLFormElement behavioral', () => {
	test('validates method, enctype/encoding, autocomplete, and reflects form attributes', () => {
		const doc = new VirtualDocument();
		const form = createHtmlElementForTag(doc, 'form');

		assert.equal(form.method, 'get');
		assert.equal(form.enctype, 'application/x-www-form-urlencoded');
		assert.equal(form.encoding, 'application/x-www-form-urlencoded');
		assert.equal(form.autocomplete, 'on');
		assert.equal(form.noValidate, false);

		form.method = 'POST';
		assert.equal(form.method, 'post');
		form.method = 'dialog';
		assert.equal(form.method, 'dialog');
		form.method = 'patch';
		assert.equal(form.method, 'get');

		form.encoding = 'multipart/form-data';
		assert.equal(form.enctype, 'multipart/form-data');
		form.enctype = 'text/plain';
		assert.equal(form.encoding, 'text/plain');
		form.enctype = 'bogus';
		assert.equal(form.enctype, 'application/x-www-form-urlencoded');

		form.autocomplete = 'OFF';
		assert.equal(form.autocomplete, 'off');
		form.autocomplete = 'invalid';
		assert.equal(form.autocomplete, 'on');

		form.noValidate = true;
		form.name = 'login';
		form.target = '_top';
		form.acceptCharset = 'utf-8';
		form.rel = 'noopener external';
		form.action = 'https://example.test/login';

		assert.equal(form.noValidate, true);
		assert.equal(form.name, 'login');
		assert.equal(form.target, '_top');
		assert.equal(form.acceptCharset, 'utf-8');
		assert.equal(form.relList.contains('noopener'), true);
		assert.equal(form.action, 'https://example.test/login');
	});
});
