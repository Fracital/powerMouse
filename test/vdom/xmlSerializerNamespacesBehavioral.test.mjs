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

test('VirtualXMLSerializer emits undeclared xmlns prefix declarations and avoids duplicates', async () => {
	const { VirtualDocument, VirtualXMLSerializer } = await loadModules();
	const doc = new VirtualDocument();
	const s = new VirtualXMLSerializer();

	const el = doc.createElementNS('urn:x', 'x:item');
	assert.equal(s.serializeToString(el), '<x:item xmlns:x="urn:x"/>');

	// Nested child with same prefix/uri inherits declaration.
	const child = doc.createElementNS('urn:x', 'x:sub');
	el.appendChild(child);
	assert.equal(
		s.serializeToString(el),
		'<x:item xmlns:x="urn:x"><x:sub/></x:item>',
	);

	// Rebound prefix emits new declaration.
	const rebound = doc.createElementNS('urn:y', 'x:other');
	el.appendChild(rebound);
	assert.equal(
		s.serializeToString(el),
		'<x:item xmlns:x="urn:x"><x:sub/><x:other xmlns:x="urn:y"/></x:item>',
	);

	// Explicit xmlns:x is not duplicated.
	const explicit = doc.createElementNS('urn:x', 'x:item');
	explicit.setAttribute('xmlns:x', 'urn:x');
	assert.equal(s.serializeToString(explicit), '<x:item xmlns:x="urn:x"/>');
});
