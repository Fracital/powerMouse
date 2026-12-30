import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 260) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('worker XMLHttpRequest content-length parsing', () => {
	it('uses radix 10 and rejects negative content-length values', () => {
		const src = read('src/inject/worker/modules/XMLHttpRequest.ts');
		const body = sliceAfter(src, 'const parsedLen = parseInt(', 200);
		assert.match(body, /,\s*10,\s*\);/);
		assert.match(
			body,
			/Number\.isFinite\(parsedLen\)\s*&&\s*parsedLen >= 0 \? parsedLen : 1000/,
		);
	});
});
