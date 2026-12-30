import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ShadowFrame and adSdkShims capture repeated dictionary getters once', () => {
	const sf = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');
	assert.match(
		sf,
		/const initHeaders = init\?\.headers;\s*this\.sendToWorker\(WIRE_OP\.CUSTOM,/,
	);
	assert.match(
		sf,
		/const rawBody = init\?\.body;\s*if \(rawBody !== undefined && method !== 'GET' && method !== 'HEAD'\)/,
	);

	const ad = fs.readFileSync('src/server/adSdkShims.ts', 'utf8');
	assert.match(
		ad,
		/var cb=cfg&&cfg\.bidsBackHandler;\s*if\(typeof cb==="function"\)/,
	);
});
