import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('StompRealm appends pendingVarEdits without unbounded push spread', () => {
	const src = fs.readFileSync('src/realm/StompRealm.ts', 'utf8');
	assert.doesNotMatch(src, /edits\.push\(\.\.\.pendingVarEdits\)/);
	assert.match(src, /for \(const edit of pendingVarEdits\)/);
});
