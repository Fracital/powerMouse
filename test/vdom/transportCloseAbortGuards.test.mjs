import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('RemoteTransport, HandoffTransport, and ShardedTransport close/abort guards', () => {
	it('RemoteTransport.ts aborts rpc and resolves stalled socket sends on close/finish', () => {
		const src = read('src/transport/RemoteTransport.ts');
		const finish = sliceAfter(src, 'const finish = () => {', 360);
		assert.match(finish, /if \(over\) return false;/);
		assert.match(finish, /closePort\(port\);/);
		assert.match(finish, /stalled\[i\]\?\.\(\);/);
		const close = sliceAfter(src, 'this.rpc.abort(reason);', 120);
		assert.match(close, /closePort/);
	});

	it('HandoffTransport.ts forwards close(reason) to its remote transport', () => {
		const src = read('src/transport/HandoffTransport.ts');
		assert.match(src, /this\.remote\.close\(reason\);/);
	});

	it('ShardedTransport.ts clears #idle, aborts #rpc, and closes ports on connect failure', () => {
		const src = read('src/transport/ShardedTransport.ts');
		const drop = sliceAfter(
			src,
			"this.#rpc.abort('the transport shard closed');",
			120,
		);
		assert.ok(drop.length > 0);
		assert.match(src, /clearTimeout\(this\.#idle\);/);
		assert.match(src, /port\.close\(\);/);
	});
});
