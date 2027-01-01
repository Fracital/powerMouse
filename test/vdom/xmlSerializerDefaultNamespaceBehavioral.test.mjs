import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { VirtualXMLSerializer } from './src/vdom/mdnDomCore.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument, VirtualXMLSerializer } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('VirtualXMLSerializer emits default xmlns declarations for unprefixed createElementNS elements', () => {
	const doc = new VirtualDocument();
	const s = new VirtualXMLSerializer();

	const root = doc.createElementNS('urn:def', 'root');
	const same = doc.createElementNS('urn:def', 'same');
	const other = doc.createElementNS('urn:other', 'other');
	const none = doc.createElementNS(null, 'none');
	root.appendChild(same);
	root.appendChild(other);
	root.appendChild(none);

	assert.equal(
		s.serializeToString(root),
		'<root xmlns="urn:def"><same/><other xmlns="urn:other"/><none xmlns=""/></root>',
	);
});
