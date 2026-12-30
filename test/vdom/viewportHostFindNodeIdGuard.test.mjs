import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ViewportHost findNodeId rejects negative or unsafe parsed node IDs', () => {
	const src = fs.readFileSync('src/vdom/ViewportHost.ts', 'utf8');
	const m = src.match(
		/private findNodeId\(start: unknown\): number \{[\s\S]*?\n\t\}/,
	);
	assert.ok(m, 'findNodeId() method should exist');
	assert.match(m[0], /Number\.parseInt\(attr,\s*10\)/);
	assert.match(m[0], /Number\.isSafeInteger\(parsed\)\s*&&\s*parsed\s*>=\s*0/);
});
