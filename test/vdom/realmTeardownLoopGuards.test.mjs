import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 320) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('SharedWorkerRegistry terminateAll() isolates worker termination errors', () => {
	const source = read('src/realm/mdnIndexedDbAndWorkers.ts');
	const body = sliceAfter(source, 'terminateAll(): void {', 260);
	assert.match(
		body,
		/for \(const inst of this\.#instances\.values\(\)\)\s*\{\s*try\s*\{\s*inst\.terminate\(\);\s*\}\s*catch[\s\S]*this\.#instances\.clear\(\);/,
	);
});

test('VirtualRTCPeerConnection close() isolates data channel close errors', () => {
	const source = read('src/realm/mdnWebAudioRtc.ts');
	const body = sliceAfter(
		source,
		'this.#signalingContext.unregister(this.#peerToken);',
		260,
	);
	assert.match(
		body,
		/for \(const dc of this\.#dataChannels\)\s*\{\s*try\s*\{\s*dc\.close\(\);\s*\}\s*catch[\s\S]*this\.#setSignalingState\('closed'\);/,
	);
});
