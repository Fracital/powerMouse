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

test('siteAcross clears both INITIATOR_WAIT_MS timers when settled early', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/inject/dom/siteAcross.ts'),
		'utf8',
	);
	const first = sliceAfter(source, 'const sendWithClear =', 800);
	assert.match(first, /voucher\.global\.clearTimeout\(timer\)/);
	assert.match(first, /const timer = voucher\.global\.setTimeout\(/);
	assert.match(first, /sendWithClear\(/);

	const second = sliceAfter(source, 'const goWithClear =', 650);
	assert.match(second, /global\.clearTimeout\(timer\)/);
	assert.match(second, /const timer = global\.setTimeout\(/);
	assert.match(second, /\.then\(goWithClear,\s*goWithClear\)/);
});
