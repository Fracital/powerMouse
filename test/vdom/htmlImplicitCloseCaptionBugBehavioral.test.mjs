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

test('innerHTML implicitly closes caption before tr and table section elements per HTML 13.2.6.4.11', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const d = doc.createElement('div');

	d.innerHTML = '<table><caption>Cap<tr><td>1</td></tr></table>';
	const tbl = d.querySelector('table');
	assert.equal(tbl.children[0].localName, 'caption');
	assert.equal(tbl.children[0].textContent, 'Cap');
	assert.equal(tbl.querySelectorAll('td').length, 1);
	assert.equal(tbl.querySelector('td').textContent, '1');

	d.innerHTML = '<table><caption>Cap<tbody><tr><td>B</td></tr></tbody></table>';
	const tbl2 = d.querySelector('table');
	assert.deepEqual(
		tbl2.children.map((c) => c.localName),
		['caption', 'tbody'],
	);
	assert.equal(tbl2.children[0].textContent, 'Cap');
});
