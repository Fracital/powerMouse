import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('runtime teardown and error-isolation guards', () => {
	it('serve.ts clears its timer and guards repeated close on extension WebSocket', () => {
		const src = read('src/server/extensions/serve.ts');
		const body = sliceAfter(src, 'if (extensionOfHost(url.hostname))', 420);
		assert.match(body, /let closed = false;/);
		assert.match(body, /if \(closed\) return;/);
		assert.match(body, /clearTimeout\(timer\);/);
	});

	it('webRequest.ts clears message handler and guards bus.close() on unregister', () => {
		const src = read('src/server/extensions/webRequest.ts');
		const body = sliceAfter(src, 'const busSuffix = `|${extensionId}`;', 260);
		assert.match(body, /bus\.onmessage = null;/);
		assert.match(body, /try\s*\{\s*bus\.close\(\);\s*\}\s*catch/);
	});

	it('fetchEvents.ts clears message handler and guards bus.close() on unregister', () => {
		const src = read('src/server/extensions/fetchEvents.ts');
		const body = sliceAfter(src, 'for (const [name, bus] of this.#buses)', 240);
		assert.match(body, /bus\.onmessage = null;/);
		assert.match(body, /try\s*\{\s*bus\.close\(\);\s*\}\s*catch/);
	});
});
