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

test('stray </p> creates an empty <p> element per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	// Stray </p> with no open <p> inserts an empty <p></p>.
	div.innerHTML = 'before</p>after';
	assert.equal(div.childNodes.length, 3);
	assert.equal(div.childNodes[0].nodeType, 3);
	assert.equal(div.childNodes[0].data, 'before');
	assert.equal(div.childNodes[1].localName, 'p');
	assert.equal(div.childNodes[1].childNodes.length, 0);
	assert.equal(div.childNodes[2].nodeType, 3);
	assert.equal(div.childNodes[2].data, 'after');

	// Normal <p>...</p> closes the open <p> without inserting an extra one.
	div.innerHTML = '<p>hi</p><span>next</span>';
	assert.equal(div.children.length, 2);
	assert.equal(div.children[0].localName, 'p');
	assert.equal(div.children[0].textContent, 'hi');
	assert.equal(div.children[1].localName, 'span');

	// Button scope stops </p> from closing an outer <p>.
	div.innerHTML = '<p><button>a</p>b</button></p>';
	assert.equal(div.children.length, 1);
	assert.equal(div.children[0].localName, 'p');
	const btn = div.children[0].querySelector('button');
	assert.equal(btn.children.length, 1);
	assert.equal(btn.children[0].localName, 'p');
});
