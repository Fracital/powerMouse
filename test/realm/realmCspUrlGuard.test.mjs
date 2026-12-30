import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('RealmEnvironment CSP check guards malformed URLs instead of throwing', () => {
	const src = readFileSync(`${root}src/realm/environment.ts`, 'utf8');
	assert.match(
		src,
		/let resolvedUrl: URL \| null = null;\s*if \(req\.url\) \{\s*try \{\s*resolvedUrl = new URL\(req\.url, selfUrl\);\s*\} catch \{\s*return false;\s*\}\s*\}/,
	);
});
