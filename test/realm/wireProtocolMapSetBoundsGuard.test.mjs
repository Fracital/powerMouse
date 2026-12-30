import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('WireProtocol TAG.MAP and TAG.SET reject truncated lengths before looping', () => {
	const src = readFileSync('src/vdom/WireProtocol.ts', 'utf8');
	assert.match(
		src,
		/case TAG\.MAP: \{\s*const len = this\.readVarUint\(\);\s*if \(len > \(this\.buf\.length - this\.pos\) >>> 1\) \{\s*throw new RangeError\('WireProtocol: truncated map'\);/,
	);
	assert.match(
		src,
		/case TAG\.SET: \{\s*const len = this\.readVarUint\(\);\s*if \(len > this\.buf\.length - this\.pos\) \{\s*throw new RangeError\('WireProtocol: truncated set'\);/,
	);
});
