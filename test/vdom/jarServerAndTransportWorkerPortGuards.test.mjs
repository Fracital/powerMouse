import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 400) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('jarServer and TransportWorker port close guards', () => {
	it('jarServer.ts closes a port when postMessage throws during broadcast', () => {
		const src = read('src/transport/jarServer.ts');
		const body = sliceAfter(src, 'ports.splice(i, 1);', 160);
		assert.match(body, /try\s*\{\s*port\.close\(\);\s*\}\s*catch/);
	});

	it('TransportWorker.ts closes carrierHost port when already terminated', () => {
		const src = read('src/transport/TransportWorker.ts');
		const body = sliceAfter(src, 'carrierHost(port: MessagePort)', 220);
		assert.match(
			body,
			/if\s*\(this\.#terminated\)\s*\{\s*port\.close\(\);\s*return;\s*\}/,
		);
	});
});
