import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('decodeVdomHtmlTokens caps preallocated token and attr arrays to buffer length', () => {
	const src = readFileSync('src/vdom/vdomCoreWasm.ts', 'utf8');
	assert.match(
		src,
		/const tokens: VdomHtmlToken\[\] = new Array\(\s*Math\.min\(count, buf\.byteLength - 4\),\s*\);/,
	);
	assert.match(
		src,
		/const attrs: Array<\[string, string\]> = new Array\(\s*Math\.min\(tok\.attrCount, buf\.byteLength - 4\),\s*\);/,
	);
});
