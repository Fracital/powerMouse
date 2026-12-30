import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('workerReportLoad guards request.bodyUsed and body.locked before request.clone()', () => {
	const src = fs.readFileSync(
		new URL('../../src/server/rewrites.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/if \(!knowsPoliciesOf\(client\)\) await requestOwner\(client\);\s*if \(request\.bodyUsed \|\| request\.body\?\.locked\) return null;\s*return workerReportAllowed\(/,
	);
});
