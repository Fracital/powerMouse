import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('vdomWorker guards non-finite viewport/image sizes and single-reads fetchResourceCallback body', () => {
	const src = fs.readFileSync('src/vdom/vdomWorker.ts', 'utf8');
	assert.doesNotMatch(
		src,
		/const width = Math\.round\(Number\(data\.width\) \|\| 0\);/,
	);
	assert.match(
		src,
		/const width = Number\.isFinite\(rawWidth\) \? Math\.round\(rawWidth\) : 0;/,
	);
	assert.doesNotMatch(
		src,
		/naturalWidth: Number\(data\.naturalWidth\) \|\| 0,/,
	);
	assert.match(
		src,
		/const rawBody = init\?\.body;\s*const text = await this\.fetchResourceCallback/,
	);
});
