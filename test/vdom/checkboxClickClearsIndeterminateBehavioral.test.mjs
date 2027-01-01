import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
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
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('checkbox.click clears indeterminate and restores it on preventDefault', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const makeCheckbox = () => {
		const cb = createHtmlElementForTag(doc, 'input', nextId++);
		cb.setAttribute('type', 'checkbox');
		return cb;
	};

	// Uncanceled click toggles checked and clears indeterminate.
	const cb1 = makeCheckbox();
	cb1.indeterminate = true;
	let sawDuringClick = null;
	cb1.addEventListener('click', () => {
		sawDuringClick = cb1.indeterminate;
	});
	cb1.click();
	assert.equal(sawDuringClick, false);
	assert.equal(cb1.indeterminate, false);
	assert.equal(cb1.checked, true);

	// Canceled click restores both checked and indeterminate.
	const cb2 = makeCheckbox();
	cb2.indeterminate = true;
	cb2.addEventListener('click', (e) => {
		e.preventDefault();
	});
	cb2.click();
	assert.equal(cb2.indeterminate, true);
	assert.equal(cb2.checked, false);

	// Canceled click when indeterminate was false keeps it false.
	const cb3 = makeCheckbox();
	cb3.checked = true;
	cb3.indeterminate = false;
	cb3.addEventListener('click', (e) => {
		e.preventDefault();
	});
	cb3.click();
	assert.equal(cb3.indeterminate, false);
	assert.equal(cb3.checked, true);
});
