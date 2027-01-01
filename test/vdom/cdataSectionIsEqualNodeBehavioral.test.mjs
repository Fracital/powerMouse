import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('CDATASection.isEqualNode compares nodeType and data content', () => {
	const doc = new VirtualDocument();
	doc._isXML = true;
	const c1 = doc.createCDATASection('<raw>&data</raw>');
	const c2 = c1.cloneNode(true);
	const c3 = doc.createCDATASection('<raw>&data</raw>');
	const cDiff = doc.createCDATASection('different');
	const textSame = doc.createTextNode('<raw>&data</raw>');
	const commentSame = doc.createComment('<raw>&data</raw>');

	assert.equal(c1.isEqualNode(c2), true);
	assert.equal(c1.isEqualNode(c3), true);
	assert.equal(c1.isEqualNode(cDiff), false);
	assert.equal(c1.isEqualNode(textSame), false);
	assert.equal(c1.isEqualNode(commentSame), false);
	assert.equal(c1.isEqualNode(null), false);
});
