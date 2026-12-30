import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('VirtualHTMLSlotElement.assignedNodesInternal appends flattened nodes without spreading', () => {
	const src = fs.readFileSync('src/vdom/mdnHtmlElements.ts', 'utf8');
	assert.doesNotMatch(src, /out\.push\(\.\.\.sub\);/);
	assert.match(
		src,
		/for \(let j = 0; j < sub\.length; j\+\+\) out\.push\(sub\[j\]\);/,
	);
});
