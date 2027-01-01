import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualKeyboardEvent } from './src/vdom/mdnEvents.ts';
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

test('form controls respect ancestor fieldset disabled and first legend exemption', async () => {
	const { VirtualDocument, VirtualKeyboardEvent, createHtmlElementForTag } =
		await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, nextId++);

	const form = el('form');
	const fs = el('fieldset');
	fs.setAttribute('disabled', '');

	const leg1 = el('legend');
	const inLeg1 = el('input');
	inLeg1.setAttribute('type', 'text');
	inLeg1.setAttribute('required', '');
	leg1.appendChild(inLeg1);

	const leg2 = el('legend');
	const inLeg2 = el('input');
	inLeg2.setAttribute('type', 'text');
	inLeg2.setAttribute('required', '');
	leg2.appendChild(inLeg2);

	const fsInput = el('input');
	fsInput.setAttribute('type', 'text');
	fsInput.setAttribute('required', '');

	const fsCheckbox = el('input');
	fsCheckbox.setAttribute('type', 'checkbox');

	const fsBtn = el('button');
	fsBtn.setAttribute('type', 'submit');

	const fsSel = el('select');
	fsSel.setAttribute('required', '');

	const fsTa = el('textarea');
	fsTa.setAttribute('required', '');

	fs.appendChild(leg1);
	fs.appendChild(leg2);
	fs.appendChild(fsInput);
	fs.appendChild(fsCheckbox);
	fs.appendChild(fsBtn);
	fs.appendChild(fsSel);
	fs.appendChild(fsTa);
	form.appendChild(fs);

	// First legend child stays enabled; second legend and direct children are disabled.
	assert.equal(inLeg1.willValidate, true);
	assert.equal(inLeg2.willValidate, false);
	assert.equal(fsInput.willValidate, false);
	assert.equal(fsBtn.willValidate, false);
	assert.equal(fsSel.willValidate, false);
	assert.equal(fsTa.willValidate, false);

	// Form validity ignores disabled fieldset controls, still checks first legend control.
	assert.equal(form.checkValidity(), false);
	inLeg1.value = 'ok';
	assert.equal(form.checkValidity(), true);

	// Clicks on checkbox and button inside disabled fieldset do nothing.
	let cbClicks = 0;
	fsCheckbox.addEventListener('click', () => {
		cbClicks++;
	});
	fsCheckbox.click();
	assert.equal(fsCheckbox.checked, false);
	assert.equal(cbClicks, 0);

	let btnClicks = 0;
	fsBtn.addEventListener('click', () => {
		btnClicks++;
	});
	fsBtn.click();
	assert.equal(btnClicks, 0);

	// Enter-key implicit submit is ignored when input is disabled by fieldset, allowed in first legend.
	let submits = 0;
	form.addEventListener('submit', (e) => {
		e.preventDefault();
		submits++;
	});
	const enterDisabled = new VirtualKeyboardEvent('keydown', { key: 'Enter' });
	fsInput._onDefaultEventAction(enterDisabled);
	assert.equal(submits, 0);

	const enabledSubmit = el('button');
	enabledSubmit.setAttribute('type', 'submit');
	form.appendChild(enabledSubmit);
	const enterEnabled = new VirtualKeyboardEvent('keydown', { key: 'Enter' });
	inLeg1._onDefaultEventAction(enterEnabled);
	assert.equal(submits, 1);
});
