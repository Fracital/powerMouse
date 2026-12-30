import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('inject/rewriter.ts guards adoptHanded for..in and settle JSON.parse', async () => {
	const src = await readFile('src/inject/rewriter.ts', 'utf8');
	assert.match(
		src,
		/function adoptHanded[\s\S]*?Object\.prototype\.hasOwnProperty\.call\(modules,\s*name\)/,
	);
	assert.match(
		src,
		/function settle[\s\S]*?try\s*\{\s*entries\s*=\s*JSON\.parse\(logged\);\s*\}\s*catch/,
	);
	assert.match(src, /Array\.isArray\(entries\)/);
});
