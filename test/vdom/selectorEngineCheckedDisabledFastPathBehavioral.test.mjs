import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('SelectorEngine :checked, :disabled, and :enabled fast paths preserve E2072 and E2073 correctness', () => {
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	doc.appendChild(body);

	// Non-form elements match neither :disabled nor :enabled
	const div = doc.createElement('div');
	body.appendChild(div);
	assert.equal(div.matches(':disabled'), false);
	assert.equal(div.matches(':enabled'), false);

	// Fieldset disabled disables child controls except inside first <legend>
	const fs = doc.createElement('fieldset');
	fs.setAttribute('disabled', '');
	const legend = doc.createElement('legend');
	const legendInput = doc.createElement('input');
	legend.appendChild(legendInput);
	const fsInput = doc.createElement('input');
	fs.appendChild(legend);
	fs.appendChild(fsInput);
	body.appendChild(fs);
	assert.equal(legendInput.matches(':disabled'), false);
	assert.equal(legendInput.matches(':enabled'), true);
	assert.equal(fsInput.matches(':disabled'), true);
	assert.equal(fsInput.matches(':enabled'), false);

	// option inside disabled optgroup
	const select = doc.createElement('select');
	const og = doc.createElement('optgroup');
	og.setAttribute('disabled', '');
	const optInOg = doc.createElement('option');
	og.appendChild(optInOg);
	const optOk = doc.createElement('option');
	optOk.selected = true;
	select.appendChild(og);
	select.appendChild(optOk);
	body.appendChild(select);
	assert.equal(optInOg.matches(':disabled'), true);
	assert.equal(optOk.matches(':enabled'), true);
	assert.equal(optOk.matches(':checked'), true);
	assert.equal(optInOg.matches(':checked'), false);

	// input:checked checks checkbox/radio (case-insensitive) and ignores text
	const cb = doc.createElement('input');
	cb.setAttribute('type', 'CHECKBOX');
	cb.setAttribute('checked', '');
	const txt = doc.createElement('input');
	txt.setAttribute('type', 'text');
	txt.setAttribute('checked', '');
	const unchecked = doc.createElement('input');
	unchecked.setAttribute('type', 'checkbox');
	body.appendChild(cb);
	body.appendChild(txt);
	body.appendChild(unchecked);
	assert.equal(cb.matches(':checked'), true);
	assert.equal(txt.matches(':checked'), false);
	assert.equal(unchecked.matches(':checked'), false);
});
