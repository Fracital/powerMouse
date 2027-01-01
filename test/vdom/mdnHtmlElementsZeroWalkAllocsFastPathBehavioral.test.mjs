import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag, collectFormEntries } from './src/vdom/mdnHtmlElements.ts';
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

test('zero-alloc visitElements sites preserve select, radio, details, and slot behavior', async () => {
	const { VirtualDocument, createHtmlElementForTag, collectFormEntries } =
		await loadVdom();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1);

	// 1. select inside collectFormEntries (both single and optgroup)
	const sel = createHtmlElementForTag(doc, 'select', 2);
	sel.setAttribute('name', 'color');
	const grp = createHtmlElementForTag(doc, 'optgroup', 3);
	const o1 = createHtmlElementForTag(doc, 'option', 4);
	o1.setAttribute('value', 'red');
	const o2 = createHtmlElementForTag(doc, 'option', 5);
	o2.setAttribute('value', 'blue');
	o2.setAttribute('selected', '');
	grp.appendChild(o1);
	grp.appendChild(o2);
	sel.appendChild(grp);
	form.appendChild(sel);

	// 2. radio group mutual exclusion
	const r1 = createHtmlElementForTag(doc, 'input', 10);
	r1.setAttribute('type', 'radio');
	r1.setAttribute('name', 'grp');
	r1.setAttribute('value', '1');
	const r2 = createHtmlElementForTag(doc, 'input', 11);
	r2.setAttribute('type', 'radio');
	r2.setAttribute('name', 'grp');
	r2.setAttribute('value', '2');
	form.appendChild(r1);
	form.appendChild(r2);

	r1.checked = true;
	assert.equal(r1.checked, true);
	assert.equal(r2.checked, false);
	r2.checked = true;
	assert.equal(r1.checked, false);
	assert.equal(r2.checked, true);

	doc.appendChild(form);
	assert.deepEqual(collectFormEntries(form), [
		['color', 'blue'],
		['grp', '2'],
	]);

	// 3. named details exclusive group
	const d1 = createHtmlElementForTag(doc, 'details', 20);
	d1.setAttribute('name', 'acc');
	const d2 = createHtmlElementForTag(doc, 'details', 21);
	d2.setAttribute('name', 'acc');
	form.appendChild(d1);
	form.appendChild(d2);
	d1.open = true;
	assert.equal(d1.open, true);
	assert.equal(d2.open, false);
	d2.open = true;
	assert.equal(d1.open, false);
	assert.equal(d2.open, true);

	// 4. slot shadow-tree first-match rule
	const host = createHtmlElementForTag(doc, 'div', 30);
	const slotted = createHtmlElementForTag(doc, 'span', 31);
	slotted.setAttribute('slot', 'x');
	host.appendChild(slotted);
	const sr = host.attachShadow({ mode: 'open' });
	const s1 = createHtmlElementForTag(doc, 'slot', 32);
	s1.setAttribute('name', 'x');
	const s2 = createHtmlElementForTag(doc, 'slot', 33);
	s2.setAttribute('name', 'x');
	sr.appendChild(s1);
	sr.appendChild(s2);
	assert.deepEqual(
		s1.assignedNodes().map((n) => n.nodeId),
		[slotted.nodeId],
	);
	assert.deepEqual(s2.assignedNodes(), []);
});
