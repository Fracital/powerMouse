import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadElements() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					createHtmlElementForTag,
					isFormControlDisabled,
				} from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('single <select> implicitly selects the first non-disabled <option> and respects disabled <optgroup>', async () => {
	const { VirtualDocument, createHtmlElementForTag, isFormControlDisabled } =
		await loadElements();
	const doc = new VirtualDocument();
	const make = (tag) => createHtmlElementForTag(doc, tag);

	const sel = make('select');
	const o1 = make('option');
	o1.setAttribute('value', 'a');
	o1.textContent = 'A';
	const o2 = make('option');
	o2.setAttribute('value', 'b');
	o2.textContent = 'B';
	sel.appendChild(o1);
	sel.appendChild(o2);
	doc.appendChild(sel);

	// Fresh single select implicitly selects o1.
	assert.equal(sel.selectedIndex, 0);
	assert.equal(o1.selected, true);
	assert.equal(o2.selected, false);
	assert.deepEqual(
		Array.from(sel.querySelectorAll('option:checked')).map((o) => o.value),
		['a'],
	);

	// Disabled first option skips to o2.
	o1.setAttribute('disabled', '');
	assert.equal(sel.selectedIndex, 1);
	assert.equal(o1.selected, false);
	assert.equal(o2.selected, true);
	assert.deepEqual(
		Array.from(sel.querySelectorAll('option:checked')).map((o) => o.value),
		['b'],
	);

	// Explicit selection disables implicit fallback.
	o1.removeAttribute('disabled');
	o2.selected = true;
	assert.equal(sel.selectedIndex, 1);
	assert.equal(o1.selected, false);
	assert.equal(o2.selected, true);

	// selectedIndex = -1 clears selection explicitly.
	sel.selectedIndex = -1;
	assert.equal(sel.selectedIndex, -1);
	assert.equal(o1.selected, false);
	assert.equal(o2.selected, false);
	assert.equal(sel.querySelectorAll('option:checked').length, 0);

	// Multiple <select> does NOT implicitly select first option.
	sel.setAttribute('multiple', '');
	sel.selectedIndex = -1;
	assert.equal(o1.selected, false);
	assert.equal(o2.selected, false);
	assert.equal(sel.querySelectorAll('option:checked').length, 0);

	// E2106: <option> inside disabled <optgroup> reports disabled via isFormControlDisabled.
	const sel2 = make('select');
	const grp = make('optgroup');
	grp.setAttribute('disabled', '');
	const gOpt = make('option');
	gOpt.setAttribute('value', 'g');
	grp.appendChild(gOpt);
	const okOpt = make('option');
	okOpt.setAttribute('value', 'ok');
	sel2.appendChild(grp);
	sel2.appendChild(okOpt);
	assert.equal(isFormControlDisabled(gOpt), true);
	assert.equal(gOpt.matches(':disabled'), true);
	assert.equal(gOpt.disabled, false);
	assert.equal(isFormControlDisabled(okOpt), false);
	assert.equal(sel2.selectedIndex, 1);
	assert.equal(gOpt.selected, false);
	assert.equal(okOpt.selected, true);
});
