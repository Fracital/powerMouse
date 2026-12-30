import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { listenLocalhostDns } from '../../demo/localhostDns.js';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('runtime close/retire teardown guards', () => {
	it('localhostDns.js tolerates repeated close() calls without throwing', async () => {
		const dns = await listenLocalhostDns();
		assert.match(dns.address, /^127\.0\.0\.1:\d+$/);
		dns.close();
		assert.doesNotThrow(() => dns.close());
	});

	it('syncRelay.js destroys streams and removes abort listeners in finally', () => {
		const src = read('demo/syncRelay.js');
		assert.match(src, /stream\.destroy\(\);/);
		assert.match(
			src,
			/if\s*\(onAbort\)\s*signal\.removeEventListener\('abort',\s*onAbort\);/,
		);
	});

	it('controller/index.ts aborts #rpc and terminates workers on retire/stop', () => {
		const src = read('src/controller/index.ts');
		const retire = sliceAfter(src, '#retire()', 380);
		assert.match(retire, /#rpc\?\.abort\(/);
		const stop = sliceAfter(src, 'stopServiceWorker: async ({ id }) => {', 300);
		assert.match(stop, /terminate\(\)/);
	});
});
