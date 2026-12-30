import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Permissions validates parsed mirror JSON is a non-array object', () => {
	const src = readFileSync(
		new URL('../../src/inject/dom/modules/Permissions.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/const parsed = JSON\.parse\(raw\);\s*if \(parsed && typeof parsed === 'object' && !Array\.isArray\(parsed\)\)\s*known = parsed;/,
	);
});
