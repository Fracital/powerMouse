import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('cache seconds() rejects non-finite digit-string overflow', () => {
	const src = fs.readFileSync('src/server/cache.ts', 'utf8');
	assert.match(
		src,
		/function seconds\(control: Map<string, string>, name: string\): number \| null \{\s*const value = control\.get\(name\);\s*if \(value === undefined \|\| !isAsciiDigits\(value\)\) return null;\s*const parsed = Number\(value\);\s*return Number\.isFinite\(parsed\) \? parsed : null;\s*\}/,
	);
});
