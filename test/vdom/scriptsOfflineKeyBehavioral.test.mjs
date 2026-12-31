import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	keyOfOffline,
	OFFLINE_WISP,
	offlineKey,
} from '../../scripts/offline-key.mjs';

test('offlineKey is deterministic and sensitive to options and input files', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'stomp-offline-key-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	assert.equal(typeof OFFLINE_WISP, 'string');
	assert.ok(OFFLINE_WISP.startsWith('wss://'));

	const k1 = offlineKey(root, { wisp: 'wss://a.example/' });
	const k2 = offlineKey(root, { wisp: 'wss://a.example/' });
	assert.match(k1, /^[0-9a-f]{64}$/);
	assert.equal(k1, k2);

	assert.notEqual(offlineKey(root, { wisp: 'wss://b.example/' }), k1);
	assert.notEqual(
		offlineKey(root, { wisp: 'wss://a.example/', adblock: false }),
		k1,
	);
	assert.notEqual(
		offlineKey(root, { wisp: 'wss://a.example/', torStandIn: true }),
		k1,
	);

	// Adding and updating a file inside demo/public changes the key.
	const pub = join(root, 'demo/public');
	mkdirSync(pub, { recursive: true });
	writeFileSync(join(pub, 'b.txt'), 'two');
	writeFileSync(join(pub, 'a.txt'), 'one');
	const k3 = offlineKey(root, { wisp: 'wss://a.example/' });
	assert.notEqual(k3, k1);

	writeFileSync(join(pub, 'a.txt'), 'one-updated');
	const k4 = offlineKey(root, { wisp: 'wss://a.example/' });
	assert.notEqual(k4, k3);
});

test('keyOfOffline extracts 64-hex key from leading comment and returns null otherwise', () => {
	const hex = '0123456789abcdef'.repeat(4);
	assert.equal(
		keyOfOffline(`<!doctype html><!-- offline.html v1 key ${hex} -->`),
		hex,
	);
	assert.equal(keyOfOffline('<!doctype html><html></html>'), null);
	assert.equal(
		keyOfOffline(`<!-- offline.html key ${hex.slice(0, 63)} -->`),
		null,
	);
	assert.equal(
		keyOfOffline(`${'x'.repeat(2100)}<!-- offline.html key ${hex} -->`),
		null,
	);
});
