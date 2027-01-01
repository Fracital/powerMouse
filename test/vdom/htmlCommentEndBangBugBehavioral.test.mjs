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

test('HTML comment parser closes comments on --!> per HTML 13.2.5.50', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	div.innerHTML = '<!--a--!><b>1</b><!--b--><i>2</i>';
	const nodes = Array.from(div.childNodes).map((n) => [
		n.nodeType,
		n.nodeType === 8 ? n.data : n.localName,
	]);
	assert.deepEqual(nodes, [
		[8, 'a'],
		[1, 'b'],
		[8, 'b'],
		[1, 'i'],
	]);
	assert.equal(div.querySelector('b').textContent, '1');
	assert.equal(div.querySelector('i').textContent, '2');

	// Earliest of --> and --!> closes the comment.
	div.innerHTML = '<!--x-->y<!--z--!>';
	assert.equal(div.childNodes.length, 3);
	assert.equal(div.childNodes[0].data, 'x');
	assert.equal(div.childNodes[1].data, 'y');
	assert.equal(div.childNodes[2].data, 'z');
});
