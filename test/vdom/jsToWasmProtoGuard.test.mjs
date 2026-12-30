import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('JsToWasm unboxWasmValToJs defines __proto__ as an own data property', () => {
	const src = fs.readFileSync('src/vdom/JsToWasm.ts', 'utf8');
	assert.match(
		src,
		/if \(key === '__proto__'\) \{\s*Object\.defineProperty\(obj, key, \{\s*value: unboxed,\s*writable: true,\s*enumerable: true,\s*configurable: true,\s*\}\);\s*\} else \{\s*obj\[key\] = unboxed;\s*\}/,
	);
});
