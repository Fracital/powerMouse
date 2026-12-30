import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('rpc and controller/apart abort/close teardown guards', () => {
	it('rpc.ts clears pending timers on reply and abort, and rejects later calls immediately', () => {
		const src = read('src/transport/rpc.ts');
		assert.match(
			src,
			/if \(this\.aborted !== undefined\)\s*return Promise\.reject\(new Error\(this\.aborted\)\);/,
		);
		const abort = sliceAfter(src, 'abort(reason: string)', 360);
		assert.match(abort, /this\.aborted = reason;/);
		assert.match(abort, /if \(timer !== undefined\) clearTimeout\(timer\);/);
	});

	it('controller/apart.ts clears timer, removes load listener, closes port1, and aborts currentRpc on timeout', () => {
		const src = read('src/controller/apart.ts');
		const fail = sliceAfter(src, 'clearTimeout(timer);', 520);
		assert.match(fail, /element\.removeEventListener\('load', onLoad\);/);
		assert.match(fail, /port1\.close\(\);/);
		assert.match(fail, /currentRpc\?\.abort\('apart agent timed out'\);/);
	});

	it('controller/apart.ts removes its window message listener on teardown', () => {
		const src = read('src/controller/apart.ts');
		assert.match(src, /removeEventListener\('message', listen\);/);
	});
});
