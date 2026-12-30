import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerGraphicsMediaApis guards bitmap dimensions and uses null-prototype MSE codec map', () => {
	const src = fs.readFileSync('src/vdom/WorkerGraphicsMediaApis.ts', 'utf8');
	assert.match(
		src,
		/const rawW = Number\(b\.width\);\s*const rawH = Number\(b\.height\);[\s\S]*?width: Number\.isFinite\(rawW\) && rawW > 0 \? rawW : 0,\s*height: Number\.isFinite\(rawH\) && rawH > 0 \? rawH : 0,/,
	);
	assert.match(
		src,
		/const exact: Record<string, boolean> = Object\.create\(null\);/,
	);
});
