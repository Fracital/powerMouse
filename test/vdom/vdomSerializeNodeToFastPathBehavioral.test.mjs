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

test('serializeNode and serializeChildren preserve escaping, void elements, comments, script/style, and template contents', async () => {
	const { VirtualDocument, serializeNode, serializeChildren } =
		await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	root.setAttribute('data-a', '1"2&3');

	const empty = doc.createElement('span');
	empty.appendChild(doc.createTextNode('a < b & c'));
	const br = doc.createElement('br');
	const cmt = doc.createComment('x-->y');
	const script = doc.createElement('script');
	script.appendChild(doc.createTextNode('const s = "</script>";'));
	const style = doc.createElement('style');
	style.appendChild(doc.createTextNode('/*</style>*/'));

	root.appendChild(empty);
	root.appendChild(br);
	root.appendChild(cmt);
	root.appendChild(script);
	root.appendChild(style);

	const expectedChildren =
		'<span>a &lt; b &amp; c</span><br><!--x--&gt;y--><script>const s = "<\\/script>";</script><style>/*<\\/style>*/</style>';
	assert.equal(serializeChildren(root), expectedChildren);
	assert.equal(
		serializeNode(root),
		'<div data-a="1&quot;2&amp;3">' + expectedChildren + '</div>',
	);
	assert.equal(serializeChildren(br), '');
	assert.equal(empty.outerHTML, '<span>a &lt; b &amp; c</span>');
	assert.equal(root.innerHTML, expectedChildren);
});
