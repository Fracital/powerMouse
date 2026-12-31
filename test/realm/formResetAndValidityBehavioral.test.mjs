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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLFormElement reset and validity behavioral', () => {
	test('reset() honors cancel and restores input, checkbox, and textarea defaults', () => {
		const doc = new VirtualDocument();
		const form = createHtmlElementForTag(doc, 'form');

		const input = createHtmlElementForTag(doc, 'input');
		input.name = 'user';
		input.defaultValue = 'alice';
		input.value = 'bob';

		const cb = createHtmlElementForTag(doc, 'input');
		cb.type = 'checkbox';
		cb.defaultChecked = true;
		cb.checked = false;

		const ta = createHtmlElementForTag(doc, 'textarea');
		ta.defaultValue = 'orig';
		ta.value = 'edited';

		form.appendChild(input);
		form.appendChild(cb);
		form.appendChild(ta);

		assert.equal(form.length, 3);
		assert.equal(form.elements.namedItem('user'), input);

		const cancelOnce = (ev) => {
			ev.preventDefault();
			form.removeEventListener('reset', cancelOnce);
		};
		form.addEventListener('reset', cancelOnce);
		form.reset();
		assert.equal(input.value, 'bob');

		form.reset();
		assert.equal(input.value, 'alice');
		assert.equal(cb.checked, true);
		assert.equal(ta.value, 'orig');
	});

	test('checkValidity() returns false and fires invalid on every invalid control', () => {
		const doc = new VirtualDocument();
		const form = createHtmlElementForTag(doc, 'form');

		const a = createHtmlElementForTag(doc, 'input');
		a.required = true;
		const b = createHtmlElementForTag(doc, 'input');
		b.type = 'email';
		b.value = 'bad';

		let invalids = 0;
		a.addEventListener('invalid', () => {
			invalids += 1;
		});
		b.addEventListener('invalid', () => {
			invalids += 1;
		});

		form.appendChild(a);
		form.appendChild(b);

		assert.equal(form.checkValidity(), false);
		assert.equal(invalids, 2);

		a.value = 'ok';
		b.value = 'ok@example.test';
		assert.equal(form.checkValidity(), true);
	});
});
