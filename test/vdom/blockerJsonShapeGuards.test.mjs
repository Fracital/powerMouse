import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/blocker.ts', 'utf8');

test('blocker JSON.parse sites validate object and array shapes', () => {
	assert.ok(
		source.includes(
			"if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))\n\t\t\t\treturn null;",
		),
		'expected object shape guard in blocker check()',
	);
	assert.ok(
		source.includes("raw && typeof raw === 'object' && !Array.isArray(raw)"),
		'expected object shape guard in blocker cosmetic()',
	);
	assert.ok(
		source.includes(
			'return Array.isArray(parsed) ? (parsed as string[]) : [];',
		),
		'expected array shape guard in blocker classIds()',
	);
});
