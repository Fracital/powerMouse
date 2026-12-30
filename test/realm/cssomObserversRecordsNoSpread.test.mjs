import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('VirtualIntersectionObserver and VirtualPerformanceObserver append records without spreading', () => {
	const src = fs.readFileSync('src/vdom/mdnCssomObservers.ts', 'utf8');
	assert.doesNotMatch(src, /this\._records\.push\(\.\.\.(entries|matched)\);/);
	assert.match(
		src,
		/for \(let i = 0; i < entries\.length; i\+\+\) \{\s*this\._records\.push\(entries\[i\]!\);\s*\}/,
	);
	assert.match(
		src,
		/for \(let i = 0; i < matched\.length; i\+\+\) \{\s*this\._records\.push\(matched\[i\]!\);\s*\}/,
	);
});
