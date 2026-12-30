import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerPlatformApis removes revoked dynamic module blob URLs from cache on error', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/WorkerPlatformApis.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/} catch \(err\) \{\s*for \(const key of Object\.keys\(newBlobMap\)\) \{\s*if \(blobUrlsByModuleUrl\.get\(key\) === newBlobMap\[key\]\) \{\s*blobUrlsByModuleUrl\.delete\(key\);\s*\}\s*\}\s*for \(const u of createdBlobUrls\)/,
	);
});
