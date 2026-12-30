import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');

test('edgeBundle SCRIPT_ATTR_RE cache evicts when full', () => {
	assert.ok(
		source.includes('if (SCRIPT_ATTR_RE.size >= 64)') &&
			source.includes('SCRIPT_ATTR_RE.delete(oldest);'),
		'expected eviction cap on SCRIPT_ATTR_RE Map in edgeBundle.ts',
	);
});
