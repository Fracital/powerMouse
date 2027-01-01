import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('createProcessingInstruction returns a VirtualNode that can be appended to Document', async () => {
	const { VirtualDocument, VirtualNode, VirtualProcessingInstruction } =
		await loadVirtualDOM();
	const doc = new VirtualDocument();
	const pi = doc.createProcessingInstruction('xml-stylesheet', 'href="a.xsl"');

	assert.equal(pi instanceof VirtualNode, true);
	assert.equal(pi instanceof VirtualProcessingInstruction, true);
	assert.equal(pi.nodeType, 7);
	assert.equal(pi.target, 'xml-stylesheet');
	assert.equal(pi.nodeName, 'xml-stylesheet');
	assert.equal(pi.data, 'href="a.xsl"');
	assert.equal(pi.ownerDocument, doc);

	doc.appendChild(pi);
	assert.equal(doc.childNodes.length, 1);
	assert.equal(doc.firstChild, pi);
	assert.equal(pi.parentNode, doc);

	const cloned = pi.cloneNode();
	assert.equal(cloned instanceof VirtualProcessingInstruction, true);
	assert.equal(cloned.target, 'xml-stylesheet');
	assert.equal(cloned.data, 'href="a.xsl"');
	assert.notEqual(cloned, pi);
});
