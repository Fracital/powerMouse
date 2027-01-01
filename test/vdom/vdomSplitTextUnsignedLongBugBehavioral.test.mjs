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

test('VirtualText.splitText converts offset as WebIDL unsigned long', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();

	// Negative offset wraps mod 2^32 (4294967295) in IndexSizeError message.
	const t1 = doc.createTextNode('hello');
	assert.throws(
		() => t1.splitText(-1),
		(err) =>
			err.name === 'IndexSizeError' && err.message.includes('4294967295'),
	);

	// Values above 2^32 wrap mod 2^32 instead of throwing IndexSizeError.
	const parent = doc.createElement('div');
	const t2 = doc.createTextNode('abcdef');
	parent.appendChild(t2);
	const tail = t2.splitText(0x100000002);
	assert.equal(t2.data, 'ab');
	assert.equal(tail.data, 'cdef');
	assert.equal(parent.childNodes.length, 2);

	// Fractional and non-finite offsets truncate / become 0.
	const tail2 = tail.splitText(1.9);
	assert.equal(tail.data, 'c');
	assert.equal(tail2.data, 'def');
	const tail3 = tail2.splitText(Number.NaN);
	assert.equal(tail2.data, '');
	assert.equal(tail3.data, 'def');
});
