import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('DirectXMLHttpRequest guards timeout against Infinity and clamps to 0x7fffffff', () => {
	const src = fs.readFileSync('src/direct/shim.ts', 'utf8');
	assert.match(
		src,
		/if \(Number\.isFinite\(this\.timeout\) && this\.timeout > 0\) \{\s*this\.timer = setTimeout\([\s\S]*?Math\.min\(this\.timeout, 0x7fffffff\),\s*\);/,
	);
});
