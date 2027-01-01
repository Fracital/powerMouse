import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCompareIDBKeys() {
	const src = fs.readFileSync('src/storeDB.ts', 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${src}\nexport { compareIDBKeys };\n`,
			resolveDir: 'src',
			sourcefile: 'storeDB.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return (await import(url)).compareIDBKeys;
}

test('compareIDBKeys compares ArrayBuffer and typed array binary keys byte-by-byte', async () => {
	const compareIDBKeys = await loadCompareIDBKeys();

	// ArrayBuffer vs Uint8Array ordering (was +1 via "[object ArrayBuffer]" vs "1,3")
	assert.equal(
		compareIDBKeys(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 3])),
		-1,
	);
	assert.equal(
		compareIDBKeys(new Uint8Array([1, 3]).buffer, new Uint8Array([1, 2])),
		1,
	);
	assert.equal(
		compareIDBKeys(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2])),
		0,
	);

	// Numeric byte value ordering (was +1 via "1,2" vs "1,10")
	assert.equal(
		compareIDBKeys(new Uint8Array([1, 2]), new Uint8Array([1, 10])),
		-1,
	);
	assert.equal(
		compareIDBKeys(new Uint8Array([1, 10]), new Uint8Array([1, 2])),
		1,
	);

	// Prefix length ordering
	assert.equal(
		compareIDBKeys(new Uint8Array([1, 2]), new Uint8Array([1, 2, 0])),
		-1,
	);

	// Subarray views with byteOffset and other ArrayBufferView types
	const backing = new Uint8Array([99, 1, 2, 99]);
	assert.equal(
		compareIDBKeys(backing.subarray(1, 3), new Uint8Array([1, 2]).buffer),
		0,
	);
	const dv = new DataView(new Uint8Array([1, 3]).buffer);
	assert.equal(compareIDBKeys(new Uint8Array([1, 2]), dv), -1);

	// Rank ordering: string (2) < binary (3) < array (4)
	assert.ok(compareIDBKeys('z', new DataView(new ArrayBuffer(1))) < 0);
	assert.ok(compareIDBKeys(new DataView(new ArrayBuffer(1)), []) < 0);
});
