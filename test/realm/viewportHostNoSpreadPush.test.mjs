import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ViewportHost avoids spread push in resumeMediaList collection', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/ViewportHost.ts', import.meta.url),
		'utf8',
	);
	assert.doesNotMatch(src, /resumeMediaList\.push\(\.\.\.r\)/);
});
