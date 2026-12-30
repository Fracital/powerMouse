import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('controller/frame and server extensions listener/error teardown guards', () => {
	it('controller/frame.ts removes statechange listener on activated and redundant', () => {
		const src = read('src/controller/frame.ts');
		const body = sliceAfter(src, 'const onStateChange = () => {', 360);
		assert.match(body, /if \(worker\.state === 'activated'\) \{/);
		assert.match(body, /else if \(worker\.state === 'redundant'\) \{/);
		const matches = body.match(
			/worker\.removeEventListener\('statechange',\s*onStateChange\);/g,
		);
		assert.equal(matches?.length, 2);
	});

	it('server/extensions/serve.ts guards repeated close and clears timer', () => {
		const src = read('src/server/extensions/serve.ts');
		const body = sliceAfter(src, 'if (extensionOfHost(url.hostname))', 400);
		assert.match(body, /let closed = false;/);
		assert.match(body, /clearTimeout\(timer\);/);
	});

	it('server/extensions/webRequest.ts deletes waiting entry and clears timer on finish/timeout', () => {
		const src = read('src/server/extensions/webRequest.ts');
		const body = sliceAfter(
			src,
			'const finish = (verdict: WebRequestVerdict | null) => {',
			240,
		);
		assert.match(body, /if \(settled\) return;/);
		assert.match(body, /clearTimeout\(timer\);/);
		assert.match(body, /this\.#waiting\.delete\(id\);/);
	});
});
