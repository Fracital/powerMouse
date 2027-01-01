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

test('createCDATASection returns a VirtualNode supporting appendChild and cloneNode(true)', async () => {
	const { VirtualDocument, VirtualNode, VirtualCDATASection } =
		await loadVirtualDOM();
	const doc = new VirtualDocument();
	doc._isXML = true;
	const root = doc.createElement('root');
	doc.appendChild(root);

	const cdata = doc.createCDATASection('<a&b>');
	assert.equal(cdata instanceof VirtualNode, true);
	assert.equal(cdata instanceof VirtualCDATASection, true);
	assert.equal(cdata.nodeType, 4);
	assert.equal(cdata.nodeName, '#cdata-section');
	assert.equal(cdata.data, '<a&b>');
	assert.equal(cdata.length, 5);
	assert.equal(cdata.ownerDocument, doc);

	root.appendChild(cdata);
	assert.equal(root.firstChild, cdata);

	const cloned = root.cloneNode(true);
	assert.equal(cloned.firstChild instanceof VirtualCDATASection, true);
	assert.equal(cloned.firstChild.data, '<a&b>');
	assert.notEqual(cloned.firstChild, cdata);
});
