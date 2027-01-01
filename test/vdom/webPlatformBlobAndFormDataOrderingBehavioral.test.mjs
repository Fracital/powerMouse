import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualBlob,
					VirtualFile,
					VirtualFormData,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualBlob and VirtualFile handle negative/OOB slices, type lowercasing, text, arrayBuffer, and bytes', async () => {
	const { VirtualBlob, VirtualFile } = await loadWebPlatform();
	const blob = new VirtualBlob(['0123456789'], {
		type: 'Application/X-Custom',
	});

	assert.equal(blob.type, 'application/x-custom');
	assert.equal(await blob.slice(-3).text(), '789');
	assert.equal(await blob.slice(-20, 3).text(), '012');
	assert.equal(await blob.slice(5, 50).text(), '56789');
	assert.equal(await blob.slice(7, 2).text(), '');
	assert.equal(await blob.slice(0, 4, 'Text/Plain').text(), '0123');
	assert.equal(blob.slice(0, 4, 'Text/Plain').type, 'text/plain');

	const buf = await blob.arrayBuffer();
	assert.equal(new TextDecoder().decode(new Uint8Array(buf)), '0123456789');
	assert.deepEqual(await blob.bytes(), new TextEncoder().encode('0123456789'));

	const file = new VirtualFile(['xy'], 'a.bin', { type: 'Application/PDF' });
	assert.equal(file.name, 'a.bin');
	assert.equal(file.type, 'application/pdf');
	assert.equal(file.size, 2);
});

test('VirtualFormData preserves insertion order across append, set, delete, and getAll', async () => {
	const { VirtualFormData, VirtualFile } = await loadWebPlatform();
	const fd = new VirtualFormData();

	fd.append('a', '1');
	fd.append('b', '2');
	fd.append('a', '3');
	fd.append('c', '4');

	assert.deepEqual(fd.getAll('a'), ['1', '3']);
	assert.equal(fd.get('a'), '1');
	assert.equal(fd.has('b'), true);
	assert.equal(fd.has('missing'), false);

	// set() replaces the first occurrence in place and removes later duplicates.
	fd.set('a', 'only');
	assert.deepEqual(
		[...fd.entries()],
		[
			['a', 'only'],
			['b', '2'],
			['c', '4'],
		],
	);

	// delete() removes all entries with that key.
	fd.append('b', '5');
	fd.delete('b');
	assert.equal(fd.get('b'), null);
	assert.deepEqual(fd.getAll('b'), []);

	const file = new VirtualFile(['hi'], 'hi.txt', { type: 'text/plain' });
	fd.append('upload', file);
	assert.equal(fd.get('upload'), file);
	assert.deepEqual([...fd.keys()], ['a', 'c', 'upload']);
});
