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

test('stray </br> end tag in innerHTML inserts a <br> element per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const d = doc.createElement('div');

	d.innerHTML = 'a</br>b';
	assert.equal(d.innerHTML, 'a<br>b');
	assert.equal(d.querySelectorAll('br').length, 1);

	d.innerHTML = 'x</BR>y</br>z';
	assert.equal(d.querySelectorAll('br').length, 2);
	assert.equal(d.innerHTML, 'x<br>y<br>z');

	// Stray </br> inside <svg> foreign content does not insert an HTML <br>.
	d.innerHTML = '<svg></br></svg>';
	assert.equal(d.querySelectorAll('br').length, 0);
});
