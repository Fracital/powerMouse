import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('holywisp, transport worker, and TransportWorker teardown guards', () => {
	it('holywisp.ts forwards close() to #inner', () => {
		const src = read('src/transport/holywisp.ts');
		assert.match(src, /this\.#inner\.close\(\);/);
	});

	it('transport/worker.ts removes listeners, aborts asked, and closes decorate port in cleanup()', () => {
		const src = read('src/transport/worker.ts');
		const body = sliceAfter(
			src,
			"decorate.removeEventListener('message', onDecorateMessage);",
			380,
		);
		assert.match(body, /decorate\.removeEventListener\('close',\s*cleanup\);/);
		assert.match(body, /port\.removeEventListener\('close',\s*cleanup\);/);
		assert.match(body, /asked\.abort\('Decorate port closed'\);/);
		assert.match(body, /decorate\.close\(\);/);
	});

	it('TransportWorker.ts closes ports when terminated and aborts rpc on terminate()', () => {
		const src = read('src/transport/TransportWorker.ts');
		const servePort = sliceAfter(src, 'servePort(port: MessagePort)', 120);
		assert.match(servePort, /if \(this\.#terminated\) \{\s*port\.close\(\);/);
		const terminate = sliceAfter(src, 'terminate() {', 200);
		assert.match(terminate, /this\.#terminated = true;/);
		assert.match(
			terminate,
			/this\.#rpc\.abort\('Transport worker terminated'\);/,
		);
		assert.match(terminate, /this\.#worker\.terminate\(\);/);
	});
});
