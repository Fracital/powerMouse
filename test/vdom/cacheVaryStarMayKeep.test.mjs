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

test('cache.ts mayKeep rejects compound Vary headers containing *', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/cache.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'export function mayKeep(', 700);
	assert.match(body, /if\s*\(VARY_STAR_RE\.test\(vary\)\)\s*return false;/);
	assert.doesNotMatch(body, /if\s*\(vary === '\*'\)\s*return false;/);
});
