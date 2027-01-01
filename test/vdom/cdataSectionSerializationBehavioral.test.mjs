import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { VirtualXMLSerializer } from './src/vdom/mdnDomCore.ts';",
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('CDATASection serializes in XMLSerializer, innerHTML, outerHTML, and textContent', async () => {
	const { VirtualDocument, VirtualXMLSerializer } = await loadModules();
	const xml = new VirtualDocument();
	xml._isXML = true;
	const root = xml.createElement('r');
	const cdata = xml.createCDATASection('<a&b>');
	root.appendChild(cdata);
	xml.appendChild(root);

	const serializer = new VirtualXMLSerializer();
	assert.equal(serializer.serializeToString(root), '<r><![CDATA[<a&b>]]></r>');
	assert.equal(root.textContent, '<a&b>');
	assert.equal(root.innerHTML, '<![CDATA[<a&b>]]>');
	assert.equal(root.outerHTML, '<r><![CDATA[<a&b>]]></r>');

	// Mixed children in textContent.
	root.appendChild(xml.createTextNode('!'));
	assert.equal(root.textContent, '<a&b>!');
});
