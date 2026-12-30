import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('compartmentLowerer skips cache keys with malformed percent-encoding', () => {
	const src = readFileSync(`${root}src/realm/compartmentLowerer.ts`, 'utf8');
	assert.match(
		src,
		/try\s*\{\s*cacheKey\s*=\s*decodeURIComponent\(\s*req\.url\.slice\(LOWER_CACHE_ORIGIN\.length\),\s*\);\s*\}\s*catch\s*\{\s*return null;\s*\}/,
	);
});
