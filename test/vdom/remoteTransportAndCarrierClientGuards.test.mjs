import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('RemoteTransport messageerror and carrierClient pagehide guards', () => {
	it('RemoteTransport.ts ignores messageerror after the socket is already over', () => {
		const src = read('src/transport/RemoteTransport.ts');
		const body = sliceAfter(src, "onPort(port, 'messageerror',", 140);
		assert.match(body, /if\s*\(!over\)\s*onerror\(/);
	});

	it('carrierClient.ts removes its pagehide listener when the host link dies', () => {
		const src = read('src/transport/carrierClient.ts');
		const dead = sliceAfter(src, 'clearInterval(timer);', 120);
		assert.match(dead, /link\.unlisten\?\.\(\);/);
		const listen = sliceAfter(
			src,
			"addEventListener('pagehide', onPageHide)",
			160,
		);
		assert.match(
			listen,
			/link\.unlisten\s*=\s*\(\)\s*=>\s*removeEventListener\('pagehide', onPageHide\);/,
		);
	});
});
