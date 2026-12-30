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

test('realm/StompRealm.ts closeConn guards c.close against teardown errors', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/realm/StompRealm.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'closeConn: (id: number,', 260);
	assert.match(
		body,
		/try\s*\{\s*c\.close\(code,\s*reason\);\s*\}\s*catch\s*\{/,
	);
});
