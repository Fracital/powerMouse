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

test('createCDATASection validates XML mode and ]]> sequence', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const htmlDoc = new VirtualDocument();
	assert.throws(
		() => htmlDoc.createCDATASection('hello'),
		(err) => err?.name === 'NotSupportedError',
	);

	const xmlDoc = new VirtualDocument();
	xmlDoc._isXML = true;
	assert.throws(
		() => xmlDoc.createCDATASection('a]]>b'),
		(err) => err?.name === 'InvalidCharacterError',
	);

	const cdata = xmlDoc.createCDATASection('<a&b>');
	assert.equal(cdata.nodeType, 4);
	assert.equal(cdata.nodeName, '#cdata-section');
	assert.equal(cdata.data, '<a&b>');
	assert.equal(cdata.nodeValue, '<a&b>');
	assert.equal(cdata.textContent, '<a&b>');
	assert.equal(cdata.length, 5);
	assert.equal(cdata.ownerDocument, xmlDoc);

	cdata.nodeValue = 'updated';
	assert.equal(cdata.data, 'updated');
	assert.equal(cdata.length, 7);
});
