import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('serveTransport guards 1-byte gzip sniff and releases readers on close/error', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/serveTransport.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'if (!isGzip || !hasContentRange)', 2600);
	assert.match(body, /buffered\[1\]\?\.\[0\]/);
	assert.match(body, /releaseReader\(innerReader\)/);
	assert.match(body, /releaseReader\(reader\)/);
	assert.match(body, /releaseReader\(srcReader\)/);
});
