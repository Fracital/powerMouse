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

test('Storage.ts clears PRIME_WAIT_MS timer when prime fetch settles', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/inject/dom/modules/Storage.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const timer = nativeSetTimeout(done,', 650);
	assert.match(body, /\.finally\(done\)/);

	const before = source.slice(
		source.indexOf('const done = () => {'),
		source.indexOf('const timer = nativeSetTimeout(done,'),
	);
	assert.match(before, /nativeClearTimeout\(timer\);/);
});
