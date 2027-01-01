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

test('HTML parser handles abrupt closing of empty comments <!--> and <!--->', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	div.innerHTML = '<!--a--><!--><b>1</b><!---><i>2</i>';
	const nodes = Array.from(div.childNodes).map((n) => [
		n.nodeType,
		n.nodeType === 8 ? n.data : n.localName,
	]);
	assert.deepEqual(nodes, [
		[8, 'a'],
		[8, ''],
		[1, 'b'],
		[8, ''],
		[1, 'i'],
	]);
	assert.equal(div.querySelector('b').textContent, '1');
	assert.equal(div.querySelector('i').textContent, '2');

	// Normal empty comment <!----> still works.
	div.innerHTML = '<!----><p>ok</p>';
	assert.equal(div.childNodes.length, 2);
	assert.equal(div.childNodes[0].nodeType, 8);
	assert.equal(div.childNodes[0].data, '');
	assert.equal(div.childNodes[1].localName, 'p');
});
