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

test('open <colgroup> implicitly closes before non-col start tags per HTML 13.2.6.4.12', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	// Omitted </colgroup> closes before <tr>, which then gets an implicit <tbody>.
	div.innerHTML =
		'<table><colgroup><col class="a"><col class="b"><tr><td>1</td></tr></table>';
	const table = div.children[0];
	assert.equal(table.children.length, 2);
	assert.equal(table.children[0].localName, 'colgroup');
	assert.equal(table.children[0].children.length, 2);
	assert.equal(table.children[1].localName, 'tbody');
	assert.equal(table.children[1].querySelector('td')?.textContent, '1');

	// Consecutive <colgroup> elements become siblings.
	div.innerHTML = '<table><colgroup><col><colgroup><col></table>';
	const table2 = div.children[0];
	assert.equal(table2.children.length, 2);
	assert.equal(table2.children[0].localName, 'colgroup');
	assert.equal(table2.children[1].localName, 'colgroup');
});
