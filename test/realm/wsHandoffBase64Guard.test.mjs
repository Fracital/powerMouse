import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('wsHandoff decodeBase64ToArrayBuffer wraps atob() in try/catch with fallback', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/wsHandoff.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/if \(typeof atob === 'function'\) \{\s*try \{\s*const bin = atob\(b64\);[\s\S]*?return out\.buffer;\s*\} catch \{/,
	);
});
