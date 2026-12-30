import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('justCallStomp.restore guards non-finite index and entry.document', () => {
	const src = fs.readFileSync('src/controller/justCallStomp.ts', 'utf8');
	assert.match(
		src,
		/const rawIndex = Number\(kept\.index\);[\s\S]*?Number\.isFinite\(rawIndex\)/,
	);
	assert.match(
		src,
		/const docId = Number\(entry\?\.document\);[\s\S]*?Number\.isFinite\(docId\)/,
	);
});

test('controller/geometry guards non-finite padding values from parseFloat', () => {
	const src = fs.readFileSync('src/controller/geometry.ts', 'utf8');
	assert.match(src, /const n = parseFloat\(value\);/);
	assert.match(src, /return Number\.isFinite\(n\) \? n : 0;/);
	assert.doesNotMatch(src, /parseFloat\(style\.padding/);
});
