import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ViewportHost ResizeObserver callback rejects non-finite contentRect dimensions', () => {
	const src = fs.readFileSync('src/vdom/ViewportHost.ts', 'utf8');
	assert.match(
		src,
		/const ro = new ResizeObserver\(\(entries\) => \{[\s\S]*?if \(Number\.isFinite\(w\) && Number\.isFinite\(h\) && w > 0 && h > 0\)/,
	);
});
