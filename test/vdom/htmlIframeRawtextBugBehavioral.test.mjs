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

test('iframe parses contents as rawtext per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	div.innerHTML = '<iframe><b>not-el</b> &amp; raw</iframe><span>after</span>';
	const iframe = div.childNodes[0];
	assert.equal(iframe.localName, 'iframe');
	assert.equal(iframe.childNodes.length, 1);
	assert.equal(iframe.childNodes[0].nodeType, 3);
	assert.equal(iframe.childNodes[0].data, '<b>not-el</b> &amp; raw');
	assert.equal(iframe.querySelector('b'), null);
	assert.equal(div.childNodes[1].localName, 'span');
	assert.equal(div.childNodes[1].textContent, 'after');

	// Setting iframe.innerHTML directly also treats markup as rawtext.
	const direct = doc.createElement('iframe');
	direct.innerHTML = '<i>fallback</i>';
	assert.equal(direct.childNodes.length, 1);
	assert.equal(direct.childNodes[0].nodeType, 3);
	assert.equal(direct.childNodes[0].data, '<i>fallback</i>');
});
