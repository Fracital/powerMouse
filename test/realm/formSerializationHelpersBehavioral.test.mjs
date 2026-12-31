import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				isFormControlDisabled,
				collectFormEntries,
				serializeFormSubmission,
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
	isFormControlDisabled,
	collectFormEntries,
	serializeFormSubmission,
	createHtmlElementForTag,
} = mod;

describe('src/vdom/mdnHtmlElements.ts form serialization helpers behavioral', () => {
	test('isFormControlDisabled exempts controls inside first legend of disabled fieldset', () => {
		const doc = new VirtualDocument();
		const fs = createHtmlElementForTag(doc, 'fieldset');
		fs.setAttribute('disabled', '');
		const legend = createHtmlElementForTag(doc, 'legend');
		const inLegend = createHtmlElementForTag(doc, 'input');
		const outsideLegend = createHtmlElementForTag(doc, 'input');

		legend.appendChild(inLegend);
		fs.appendChild(legend);
		fs.appendChild(outsideLegend);

		assert.equal(isFormControlDisabled(inLegend), false);
		assert.equal(isFormControlDisabled(outsideLegend), true);
	});

	test('collectFormEntries and serializeFormSubmission handle checkboxes, submitters, and GET/POST overrides', () => {
		const doc = new VirtualDocument();
		const form = createHtmlElementForTag(doc, 'form');
		form.setAttribute('action', 'https://example.test/search');
		form.setAttribute('method', 'get');

		const q = createHtmlElementForTag(doc, 'input');
		q.name = 'q';
		q.value = 'cats';
		const cb = createHtmlElementForTag(doc, 'input');
		cb.type = 'checkbox';
		cb.name = 'agree';
		cb.checked = true;
		const unchecked = createHtmlElementForTag(doc, 'input');
		unchecked.type = 'checkbox';
		unchecked.name = 'skip';
		const submit = createHtmlElementForTag(doc, 'input');
		submit.type = 'submit';
		submit.name = 'go';
		submit.value = 'Search';
		submit.setAttribute('formtarget', '_blank');

		form.appendChild(q);
		form.appendChild(cb);
		form.appendChild(unchecked);
		form.appendChild(submit);

		assert.deepEqual(collectFormEntries(form, submit), [
			['q', 'cats'],
			['agree', 'on'],
			['go', 'Search'],
		]);

		const getSub = serializeFormSubmission(form, submit);
		assert.equal(getSub.method, 'get');
		assert.equal(getSub.target, '_blank');
		assert.equal(
			getSub.finalUrl,
			'https://example.test/search?q=cats&agree=on&go=Search',
		);

		submit.setAttribute('formmethod', 'POST');
		submit.setAttribute('formaction', '/save');
		const postSub = serializeFormSubmission(
			form,
			submit,
			'https://example.test/app/',
		);
		assert.equal(postSub.method, 'post');
		assert.equal(postSub.finalUrl, 'https://example.test/save');
	});
});
