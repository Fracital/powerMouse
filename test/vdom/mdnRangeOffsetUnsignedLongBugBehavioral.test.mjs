import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualRange } from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('VirtualRange setStart and setEnd convert offset as WebIDL unsigned long', async () => {
	const { VirtualDocument, VirtualRange } = await loadModules();
	const doc = new VirtualDocument();
	const text = doc.createTextNode('abcdef');
	const range = new VirtualRange(doc);

	// NaN and Infinity become 0 per WebIDL unsigned long conversion.
	range.setStart(text, Number.NaN);
	assert.equal(range.startOffset, 0);
	range.setEnd(text, Number.POSITIVE_INFINITY);
	assert.equal(range.endOffset, 0);

	// Values above 2^32 wrap mod 2^32 instead of throwing IndexSizeError.
	range.setEnd(text, 0x100000004);
	assert.equal(range.endOffset, 4);

	// Fractional offsets truncate toward zero.
	range.setStart(text, 1.9);
	assert.equal(range.startOffset, 1);

	// Negative offsets wrap mod 2^32 (4294967295) in IndexSizeError message.
	assert.throws(
		() => range.setStart(text, -1),
		(err) =>
			err.name === 'IndexSizeError' && err.message.includes('4294967295'),
	);
});
