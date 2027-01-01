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

test('radio canceled click restores previously checked sibling radio', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, nextId++);

	const form = el('form');
	const r1 = el('input');
	r1.setAttribute('type', 'radio');
	r1.setAttribute('name', 'grp');
	const r2 = el('input');
	r2.setAttribute('type', 'radio');
	r2.setAttribute('name', 'grp');
	form.appendChild(r1);
	form.appendChild(r2);

	// Canceled click restores previously checked sibling (dirty-checked).
	r1.checked = true;
	let sawDuringClick = null;
	const cancelOnce = (e) => {
		sawDuringClick = { r1: r1.checked, r2: r2.checked };
		e.preventDefault();
	};
	r2.addEventListener('click', cancelOnce);
	r2.click();
	assert.deepEqual(sawDuringClick, { r1: false, r2: true });
	assert.equal(r1.checked, true);
	assert.equal(r2.checked, false);

	// Non-canceled click switches selection cleanly.
	r2.removeEventListener('click', cancelOnce);
	r2.click();
	assert.equal(r1.checked, false);
	assert.equal(r2.checked, true);

	// Canceled click also preserves default-checked sibling state.
	const form2 = el('form');
	const d1 = el('input');
	d1.setAttribute('type', 'radio');
	d1.setAttribute('name', 'dgrp');
	d1.setAttribute('checked', '');
	const d2 = el('input');
	d2.setAttribute('type', 'radio');
	d2.setAttribute('name', 'dgrp');
	form2.appendChild(d1);
	form2.appendChild(d2);
	d2.addEventListener('click', (e) => {
		e.preventDefault();
	});
	d2.click();
	assert.equal(d1.checked, true);
	assert.equal(d2.checked, false);
});
