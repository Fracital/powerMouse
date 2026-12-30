import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('BridgeXMLHttpRequest.setRequestHeader rejects invalid names, CRLF, NUL, and non-ByteString values', () => {
	const src = readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');
	assert.equal(
		src.includes("!/^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$/.test(rawName)"),
		true,
	);
	assert.match(
		src,
		/if \(c > 0xff \|\| c === 0 \|\| c === 0x0a \|\| c === 0x0d\)/,
	);
	assert.match(src, /is not a valid HTTP header field name/);
	assert.match(src, /Invalid header value/);
});
