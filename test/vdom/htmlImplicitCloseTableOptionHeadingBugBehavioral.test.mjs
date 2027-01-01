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

test('innerHTML implicitly closes option, optgroup, td, th, tr, thead, tbody, tfoot, and h1-h6 per HTML 13.2.6.4', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const d = doc.createElement('div');

	// E2569: option closes option; optgroup closes option and optgroup.
	d.innerHTML = '<select><option value="1">One<option value="2">Two</select>';
	const sel = d.querySelector('select');
	assert.deepEqual(
		sel.children.map((c) => c.localName),
		['option', 'option'],
	);
	assert.deepEqual(
		sel.children.map((c) => c.getAttribute('value')),
		['1', '2'],
	);
	assert.deepEqual(
		sel.children.map((c) => c.textContent),
		['One', 'Two'],
	);

	d.innerHTML =
		'<select><optgroup label="A"><option>1<optgroup label="B"><option>2</select>';
	const sel2 = d.querySelector('select');
	assert.deepEqual(
		sel2.children.map((c) => c.localName),
		['optgroup', 'optgroup'],
	);
	assert.deepEqual(
		sel2.querySelectorAll('option').map((o) => o.textContent),
		['1', '2'],
	);

	// E2570: td/th close td/th; tr closes td/th/tr.
	d.innerHTML = '<table><tr><td>1<td>2<tr><td>3<td>4</table>';
	assert.deepEqual(
		d.querySelectorAll('td').map((td) => td.textContent),
		['1', '2', '3', '4'],
	);
	assert.equal(d.querySelectorAll('tr').length, 2);

	// E2572: thead/tbody/tfoot close td/th/tr/thead/tbody/tfoot.
	d.innerHTML =
		'<table><thead><tr><th>H<tbody><tr><td>B<tfoot><tr><td>F</table>';
	const tbl = d.querySelector('table');
	assert.deepEqual(
		tbl.children.map((c) => c.localName),
		['thead', 'tbody', 'tfoot'],
	);
	assert.deepEqual(
		d.querySelectorAll('th').map((th) => th.textContent),
		['H'],
	);
	assert.deepEqual(
		d.querySelectorAll('td').map((td) => td.textContent),
		['B', 'F'],
	);

	// E2576: h1-h6 close open h1-h6.
	d.innerHTML = '<h1>One<h2>Two<h3>Three';
	assert.deepEqual(
		d.children.map((c) => c.localName),
		['h1', 'h2', 'h3'],
	);
	assert.deepEqual(
		d.children.map((c) => c.textContent),
		['One', 'Two', 'Three'],
	);
});
