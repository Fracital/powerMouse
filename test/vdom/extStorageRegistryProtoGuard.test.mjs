import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('extension storage registry maps use Object.create(null)', () => {
	const src = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');
	assert.match(
		src,
		/const out: Record<string, unknown> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const changes: Record<string, \{ oldValue\?: unknown; newValue\?: unknown \}> =\s*Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const written: Record<string, unknown> = Object\.create\(null\);/,
	);
});
