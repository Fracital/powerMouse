import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualRadioNodeList,
				VirtualHTMLFormControlsCollection,
				createHtmlElementForTag,
			} from './src/vdom/mdnHtmlElements.ts';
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

const {
	VirtualDocument,
	VirtualRadioNodeList,
	VirtualHTMLFormControlsCollection,
	createHtmlElementForTag,
} = mod;

describe('src/vdom/mdnHtmlElements.ts form controls collection and radio node list behavioral', () => {
	test('form.elements returns single element or VirtualRadioNodeList with live value get/set', () => {
		const doc = new VirtualDocument();
		const form = createHtmlElementForTag(doc, 'form');

		const single = createHtmlElementForTag(doc, 'input');
		single.name = 'email';

		const r1 = createHtmlElementForTag(doc, 'input');
		r1.type = 'radio';
		r1.name = 'plan';
		r1.value = 'free';
		r1.checked = true;

		const r2 = createHtmlElementForTag(doc, 'input');
		r2.type = 'radio';
		r2.name = 'plan';
		r2.value = 'pro';

		form.appendChild(single);
		form.appendChild(r1);
		form.appendChild(r2);

		const elems = form.elements;
		assert.equal(elems instanceof VirtualHTMLFormControlsCollection, true);
		assert.equal(elems.length, 3);
		assert.equal(elems.namedItem('missing'), null);
		assert.equal(elems.namedItem('email'), single);

		const radios = elems.namedItem('plan');
		assert.equal(radios instanceof VirtualRadioNodeList, true);
		assert.equal(radios.length, 2);
		assert.equal(radios.value, 'free');

		radios.value = 'pro';
		assert.equal(r1.checked, false);
		assert.equal(r2.checked, true);
		assert.equal(radios.value, 'pro');
	});
});
