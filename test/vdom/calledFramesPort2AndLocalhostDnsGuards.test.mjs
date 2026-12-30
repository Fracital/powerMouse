import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 600) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('calledFrames port2 and localhostDns close guards', () => {
	it('calledFrames.ts closes port2 when call aborts before or during postMessage transfer', () => {
		const src = read('src/inject/dom/calledFrames.ts');
		const early = sliceAfter(src, 'if (kid.calling !== port || !token)', 220);
		assert.match(early, /port\.close\(\);/);
		assert.match(early, /port2\.close\(\);/);
		const transferCatch = sliceAfter(
			src,
			'Reflect.apply(windowPost, win,',
			450,
		);
		assert.match(transferCatch, /port\.close\(\);/);
		assert.match(transferCatch, /port2\.close\(\);/);
	});

	it('localhostDns.js guards socket.close() against repeated close calls', () => {
		const src = read('demo/localhostDns.js');
		const body = sliceAfter(src, 'close: () => {', 180);
		assert.match(body, /try\s*\{\s*socket\.close\(\);\s*\}\s*catch/);
	});
});
