import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('JsToWasm unboxWasmValToJs bounds-checks TAG_HI_STR and caps TAG_HI_ARR allocation', () => {
	const src = fs.readFileSync('src/vdom/JsToWasm.ts', 'utf8');
	assert.match(
		src,
		/case TAG_HI_STR: \{[\s\S]*?if \(payload === 0 \|\| payload \+ 8 > dv\.byteLength\) return '';[\s\S]*?if \(payload \+ 8 \+ len > dv\.byteLength\) return '';/,
	);
	assert.match(
		src,
		/if \(itemsPtr >= dv\.byteLength\) return \[\];\s*const maxItems = Math\.floor\(\(dv\.byteLength - itemsPtr\) \/ 8\);\s*const safeLen = Math\.min\(len, maxItems\);\s*const arr: unknown\[\] = new Array\(safeLen\);/,
	);
});
