import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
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
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualHTMLSelectElement handles non-upgraded option elements without throwing', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');

	const s = createHtmlElementForTag(doc, 'select');
	s.innerHTML =
		'<option value="a" selected>A</option><option value="b" selected>B</option>';
	assert.equal(s.selectedIndex, 1);
	assert.equal(s.value, 'b');

	// Non-upgraded options inside a multiple select pick the first selected one.
	const multi = createHtmlElementForTag(doc, 'select');
	multi.multiple = true;
	multi.innerHTML =
		'<option value="x">X</option><option value="y" selected>Y</option>';
	assert.equal(multi.selectedIndex, 1);
	assert.equal(multi.value, 'y');

	// Upgraded options still honor _isImplicitlySelected fallback.
	const upgraded = createHtmlElementForTag(doc, 'select');
	const o1 = createHtmlElementForTag(doc, 'option');
	o1.setAttribute('value', 'first');
	const o2 = createHtmlElementForTag(doc, 'option');
	o2.setAttribute('value', 'second');
	o2.setAttribute('selected', '');
	upgraded.appendChild(o1);
	upgraded.appendChild(o2);
	assert.equal(upgraded.selectedIndex, 1);
	assert.equal(upgraded._isImplicitlySelected(o1), false);
});
