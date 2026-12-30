import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 700) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('carrierHost leave() teardown loop isolation', () => {
	it('isolates pool.cancel(), held.release(), pass.connected(), and pass.closed() errors', () => {
		const src = read('src/transport/carrierHost.ts');
		const body = sliceAfter(
			src,
			'function leave(client: Client, pool: SocketPool)',
			680,
		);
		assert.match(body, /try\s*\{\s*pool\.cancel\(id\);\s*\}\s*catch/);
		assert.match(body, /try\s*\{\s*held\.release\(\);\s*\}\s*catch/);
		assert.match(body, /try\s*\{\s*pass\.connected\(\);\s*\}\s*catch/);
		assert.match(body, /try\s*\{\s*pass\.closed\(\);\s*\}\s*catch/);
	});
});
