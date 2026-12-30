import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('jarServer, carrierHost, and carrierClient close/abort guards', () => {
	it('jarServer.ts closes excess ports and closes ports that throw during broadcast', () => {
		const src = read('src/transport/jarServer.ts');
		const serve = sliceAfter(src, 'export function serveJar(', 220);
		assert.match(
			serve,
			/if \(ports\.length > MAX_PORTS\) ports\.shift\(\)!\.close\(\);/,
		);
		const drop = sliceAfter(src, 'ports.splice(i, 1);', 140);
		assert.match(drop, /try\s*\{\s*port\.close\(\);\s*\}\s*catch/);
	});

	it('carrierHost.ts aborts rpc and closes watch and port on client drop', () => {
		const src = read('src/transport/carrierHost.ts');
		const drop = sliceAfter(src, "rpc.abort('the page is gone');", 320);
		assert.match(drop, /client\.watch\?\.close\(\);/);
		assert.match(drop, /client\.port\.close\(\);/);
	});

	it('carrierClient.ts clears interval, removes pagehide listener, and aborts rpc when host dies', () => {
		const src = read('src/transport/carrierClient.ts');
		const dead = sliceAfter(src, 'clearInterval(timer);', 220);
		assert.match(dead, /link\.unlisten\?\.\(\);/);
		assert.match(dead, /rpc\.abort\('the carrier host is gone'\);/);
	});
});
