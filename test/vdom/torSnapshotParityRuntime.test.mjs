import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { torSnapshot } from '../../demo/torSnapshot.js';

function makeRes() {
	const headers = {};
	const state = { status: 200, body: undefined, ended: false, headers };
	return {
		state,
		set(keyOrObj, val) {
			if (typeof keyOrObj === 'object') {
				for (const [k, v] of Object.entries(keyOrObj)) {
					headers[k.toLowerCase()] = v;
				}
			} else {
				headers[keyOrObj.toLowerCase()] = val;
			}
		},
		sendStatus(code) {
			state.status = code;
			state.ended = true;
			return this;
		},
		status(code) {
			state.status = code;
			return this;
		},
		end(body) {
			state.body = body;
			state.ended = true;
			return this;
		},
	};
}

test('torSnapshot returns 404 when missing, expired, or torn', () => {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-tor-snap-'));
	try {
		const handler = torSnapshot(dir, { now: () => 1000 });

		const rMissing = makeRes();
		handler({ method: 'GET', headers: {} }, rMissing);
		assert.equal(rMissing.state.status, 404);
		assert.equal(rMissing.state.headers['cache-control'], 'no-store');

		writeFileSync(
			join(dir, 'bootstrap.json'),
			JSON.stringify({
				bytes: 99,
				sha256: 'a'.repeat(64),
				validUntil: 5000,
			}),
		);
		writeFileSync(join(dir, 'bootstrap.zip'), Buffer.from('short'));
		const rTorn = makeRes();
		handler({ method: 'GET', headers: {} }, rTorn);
		assert.equal(rTorn.state.status, 404);

		const zip = Buffer.from('valid-zip-bytes');
		writeFileSync(join(dir, 'bootstrap.zip'), zip);
		writeFileSync(
			join(dir, 'bootstrap.json'),
			JSON.stringify({
				bytes: zip.length,
				sha256: 'b'.repeat(64),
				validUntil: 500,
			}),
		);
		const rExpired = makeRes();
		handler({ method: 'GET', headers: {} }, rExpired);
		assert.equal(rExpired.state.status, 404);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('torSnapshot serves valid snapshot, 304 ETag, and respects q=0 encoding', () => {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-tor-snap-'));
	try {
		const zip = Buffer.from('hello-zip');
		const gz = Buffer.from('hello-gz');
		writeFileSync(join(dir, 'bootstrap.zip'), zip);
		writeFileSync(join(dir, 'bootstrap.zip.gz'), gz);
		writeFileSync(
			join(dir, 'bootstrap.json'),
			JSON.stringify({
				bytes: zip.length,
				sha256: 'c'.repeat(64),
				validUntil: 9999,
			}),
		);
		const handler = torSnapshot(dir, { now: () => 1000 });

		const rOk = makeRes();
		handler({ method: 'GET', headers: { 'accept-encoding': 'gzip' } }, rOk);
		assert.equal(rOk.state.status, 200);
		assert.equal(rOk.state.headers['content-encoding'], 'gzip');
		assert.deepEqual(rOk.state.body, gz);

		const rRefused = makeRes();
		handler(
			{ method: 'GET', headers: { 'accept-encoding': 'gzip;q=0' } },
			rRefused,
		);
		assert.equal(rRefused.state.headers['content-encoding'], undefined);
		assert.deepEqual(rRefused.state.body, zip);

		const r304 = makeRes();
		handler(
			{
				method: 'GET',
				headers: { 'if-none-match': `"${'c'.repeat(32)}"` },
			},
			r304,
		);
		assert.equal(r304.state.status, 304);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
