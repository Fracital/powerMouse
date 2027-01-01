import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test(':disabled and :enabled restrict to form elements and honor fieldset[disabled] with first-legend exemption', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');
	div.setAttribute('disabled', '');
	const plainSpan = doc.createElement('span');
	doc.appendChild(div);
	div.appendChild(plainSpan);

	// Non-form elements match neither :disabled nor :enabled.
	assert.equal(div.matches(':disabled'), false);
	assert.equal(div.matches(':enabled'), false);
	assert.equal(plainSpan.matches(':disabled'), false);
	assert.equal(plainSpan.matches(':enabled'), false);

	// Direct form elements respect the disabled attribute.
	const btn = doc.createElement('button');
	div.appendChild(btn);
	assert.equal(btn.matches(':enabled'), true);
	assert.equal(btn.matches(':disabled'), false);
	btn.setAttribute('disabled', '');
	assert.equal(btn.matches(':disabled'), true);
	assert.equal(btn.matches(':enabled'), false);

	// Disabled fieldset disables descendants except those in its first <legend>.
	const fs = doc.createElement('fieldset');
	fs.setAttribute('disabled', '');
	const legend1 = doc.createElement('legend');
	const legendInput = doc.createElement('input');
	legend1.appendChild(legendInput);
	const legend2 = doc.createElement('legend');
	const legend2Input = doc.createElement('input');
	legend2.appendChild(legend2Input);
	const bodyInput = doc.createElement('input');
	const nestedFs = doc.createElement('fieldset');
	const nestedSelect = doc.createElement('select');
	nestedFs.appendChild(nestedSelect);
	fs.appendChild(legend1);
	fs.appendChild(legend2);
	fs.appendChild(bodyInput);
	fs.appendChild(nestedFs);
	div.appendChild(fs);

	assert.equal(fs.matches(':disabled'), true);
	assert.equal(fs.matches(':enabled'), false);
	assert.equal(legendInput.matches(':enabled'), true);
	assert.equal(legendInput.matches(':disabled'), false);
	// Second legend is NOT exempt.
	assert.equal(legend2Input.matches(':disabled'), true);
	assert.equal(legend2Input.matches(':enabled'), false);
	assert.equal(bodyInput.matches(':disabled'), true);
	assert.equal(bodyInput.matches(':enabled'), false);
	assert.equal(nestedFs.matches(':disabled'), true);
	assert.equal(nestedSelect.matches(':disabled'), true);

	// option inside disabled optgroup is disabled.
	const select = doc.createElement('select');
	const group = doc.createElement('optgroup');
	group.setAttribute('disabled', '');
	const opt = doc.createElement('option');
	group.appendChild(opt);
	select.appendChild(group);
	div.appendChild(select);
	assert.equal(group.matches(':disabled'), true);
	assert.equal(opt.matches(':disabled'), true);
	assert.equal(opt.matches(':enabled'), false);

	// Direct outer disabled fieldset still disables inner fieldset's first legend input.
	const innerFs = doc.createElement('fieldset');
	const innerLegend = doc.createElement('legend');
	const innerLegendInput = doc.createElement('input');
	innerLegend.appendChild(innerLegendInput);
	innerFs.appendChild(innerLegend);
	fs.appendChild(innerFs);
	assert.equal(innerLegendInput.matches(':disabled'), true);
	assert.equal(innerLegendInput.matches(':enabled'), false);
});
