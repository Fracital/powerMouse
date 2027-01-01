import assert from 'node:assert/strict';
import { test } from 'node:test';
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
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('form.reset restores defaultSelected on VirtualHTMLSelectElement single and multiple', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1);
	const sel = createHtmlElementForTag(doc, 'select', 2);
	const o1 = createHtmlElementForTag(doc, 'option', 3);
	o1.setAttribute('value', 'a');
	const o2 = createHtmlElementForTag(doc, 'option', 4);
	o2.setAttribute('value', 'b');
	o2.setAttribute('selected', '');
	const o3 = createHtmlElementForTag(doc, 'option', 5);
	o3.setAttribute('value', 'c');
	sel.appendChild(o1);
	sel.appendChild(o2);
	sel.appendChild(o3);
	form.appendChild(sel);

	const multi = createHtmlElementForTag(doc, 'select', 10);
	multi.setAttribute('multiple', '');
	const m1 = createHtmlElementForTag(doc, 'option', 11);
	m1.setAttribute('value', 'x');
	m1.setAttribute('selected', '');
	const m2 = createHtmlElementForTag(doc, 'option', 12);
	m2.setAttribute('value', 'y');
	const m3 = createHtmlElementForTag(doc, 'option', 13);
	m3.setAttribute('value', 'z');
	m3.setAttribute('selected', '');
	multi.appendChild(m1);
	multi.appendChild(m2);
	multi.appendChild(m3);
	form.appendChild(multi);
	doc.appendChild(form);

	assert.equal(sel.value, 'b');
	sel.value = 'c';
	assert.equal(sel.value, 'c');

	m1.selected = false;
	m2.selected = true;
	assert.deepEqual(
		multi.selectedOptions.map((o) => o.value),
		['y', 'z'],
	);

	form.reset();
	assert.equal(sel.value, 'b');
	assert.deepEqual(
		multi.selectedOptions.map((o) => o.value),
		['x', 'z'],
	);

	sel.selectedIndex = -1;
	assert.equal(sel.selectedIndex, -1);
	form.reset();
	assert.equal(sel.value, 'b');
});

test('form.reset restores defaultSelected on innerHTML-parsed plain VirtualElement select', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1);
	doc.appendChild(form);
	form.innerHTML =
		'<select name="s"><option value="a">A</option><option value="b" selected>B</option><option value="c">C</option></select>';
	const sel = form.querySelector('select');
	assert.equal(sel.value, 'b');
	sel.value = 'c';
	assert.equal(sel.value, 'c');
	form.reset();
	assert.equal(sel.value, 'b');
	assert.equal(sel.options[1].selected, true);
	assert.equal(sel.options[2].selected, false);
});

test('VirtualHTMLSelectElement._reset handles innerHTML-parsed plain VirtualElement options', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1);
	const sel = createHtmlElementForTag(doc, 'select', 2);
	form.appendChild(sel);
	doc.appendChild(form);
	sel.innerHTML =
		'<option value="a">A</option><option value="b" selected>B</option><option value="c">C</option>';
	assert.equal(sel.value, 'b');
	sel.value = 'c';
	assert.equal(sel.value, 'c');
	form.reset();
	assert.equal(sel.value, 'b');
});

test('form.reset respects preventDefault on reset event', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1);
	doc.appendChild(form);
	form.innerHTML =
		'<select name="s"><option value="a">A</option><option value="b" selected>B</option><option value="c">C</option></select>';
	const sel = form.querySelector('select');
	sel.value = 'c';
	form.addEventListener('reset', (ev) => ev.preventDefault());
	form.reset();
	assert.equal(sel.value, 'c');
});
