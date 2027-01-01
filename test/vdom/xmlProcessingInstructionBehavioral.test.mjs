import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnDomCore() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualDOMParser and VirtualXMLSerializer preserve XML processing instructions', async () => {
	const { VirtualDOMParser, VirtualXMLSerializer } = await loadMdnDomCore();
	const parser = new VirtualDOMParser();
	const serializer = new VirtualXMLSerializer();

	const doc = parser.parseFromString(
		'<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="a.xsl"?><root><?pi data?><?bare?></root><?after tail?>',
		'application/xml',
	);
	const out = serializer.serializeToString(doc);
	assert.equal(
		out,
		'<?xml-stylesheet type="text/xsl" href="a.xsl"?><root><?pi data?><?bare?></root><?after tail?>',
	);

	const root = doc.documentElement;
	assert.equal(root.childNodes.length, 2);
	assert.equal(root.childNodes[0].nodeType, 7);
	assert.equal(root.childNodes[0].target, 'pi');
	assert.equal(root.childNodes[0].data, 'data');
	assert.equal(root.childNodes[1].target, 'bare');
	assert.equal(root.childNodes[1].data, '');

	const manualPi = doc.createProcessingInstruction('custom', 'k=v');
	assert.equal(serializer.serializeToString(manualPi), '<?custom k=v?>');
});
