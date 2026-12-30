import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('server/blocker.ts guards JSON.parse results for objects and arrays', () => {
	const src = readFileSync('src/server/blocker.ts', 'utf8');
	assert.match(
		src,
		/const parsed: unknown = JSON\.parse\(answer\);\s*if \(!parsed \|\| typeof parsed !== 'object' \|\| Array\.isArray\(parsed\)\)\s*return null;/,
	);
	assert.match(
		src,
		/raw && typeof raw === 'object' && !Array\.isArray\(raw\)\s*\?\s*\(raw as CosmeticResources\)\s*:\s*null;/,
	);
	assert.match(
		src,
		/const parsed: unknown = JSON\.parse\(answer\);\s*return Array\.isArray\(parsed\) \? \(parsed as string\[\]\) : \[\];/,
	);
});
