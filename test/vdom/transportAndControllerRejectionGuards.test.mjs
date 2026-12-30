import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('Http3Transport, RevivingTransport, and controller prewarm catch fire-and-forget rejections', () => {
	const h3 = fs.readFileSync('src/transport/http3/Http3Transport.ts', 'utf8');
	assert.doesNotMatch(
		h3,
		/void pending\.finally\(\(\) => this\.#late\.delete\(origin\)\);/,
	);
	assert.match(
		h3,
		/void this\.#connectionFor\(key, after\)\.catch\(\(\) => \{\}\);/,
	);
	assert.match(
		h3,
		/if \(alt\) void this\.#connectionFor\(key, alt\)\.catch\(\(\) => \{\}\);/,
	);

	const rev = fs.readFileSync('src/transport/RevivingTransport.ts', 'utf8');
	assert.match(
		rev,
		/void this\.revive\(this\.#generation\)\.catch\(\(\) => \{\}\);/,
	);
	assert.match(rev, /void this\.revive\(generation\)\.catch\(\(\) => \{\}\);/);

	const ctrl = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		ctrl,
		/void prewarmVdomWasmModules\(this\.config\.scope\)\.catch\(\(\) => \{\}\);/,
	);
});
