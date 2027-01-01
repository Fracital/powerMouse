import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('Text and Comment implement CharacterData length and mutation methods', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();

	for (const node of [
		doc.createTextNode('hello'),
		doc.createComment('hello'),
	]) {
		assert.equal(node.length, 5);
		assert.equal(node.substringData(1, 3), 'ell');
		assert.equal(node.substringData(3, 99), 'lo');

		node.appendData('!');
		assert.equal(node.data, 'hello!');
		assert.equal(node.length, 6);

		node.insertData(5, ' world');
		assert.equal(node.data, 'hello world!');

		node.deleteData(5, 6);
		assert.equal(node.data, 'hello!');

		node.replaceData(0, 5, 'hi');
		assert.equal(node.data, 'hi!');

		assert.throws(
			() => node.substringData(99, 1),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => node.replaceData(99, 0, 'x'),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => node.insertData(99, 'x'),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => node.deleteData(99, 1),
			(err) => err && err.name === 'IndexSizeError',
		);
	}
});
