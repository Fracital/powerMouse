import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('serveTransport, h3Thread, and controller/site close/bus/abort guards', () => {
	it('serveTransport.ts clears decorateTimer and flushTimer cleanly', () => {
		const src = read('src/transport/serveTransport.ts');
		const decorate = sliceAfter(src, 'let decorateTimer:', 380);
		assert.match(decorate, /clearTimeout\(decorateTimer\)/);
		const flush = sliceAfter(src, 'let flushTimer:', 380);
		assert.match(flush, /clearTimeout\(flushTimer\)/);
	});

	it('h3Thread.ts closes port and clears watching interval on teardown', () => {
		const src = read('src/transport/http3/h3Thread.ts');
		assert.match(src, /clearInterval\(watching\);/);
		assert.match(src, /port\.close\(\);/);
		assert.match(src, /rpc\.abort\(reason\);/);
	});

	it('controller/site.ts removes listeners and closes port and buses in closeAll', () => {
		const src = read('src/controller/site.ts');
		const closeAll = sliceAfter(src, 'const closeAll = () => {', 520);
		assert.match(
			closeAll,
			/window\.removeEventListener\('pagehide',\s*closeAll\);/,
		);
		assert.match(
			closeAll,
			/port\.removeEventListener\('message',\s*onMessage\);/,
		);
		assert.match(closeAll, /port\.close\(\);/);
		assert.match(closeAll, /bus\.close\(\);/);
	});
});
