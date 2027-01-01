import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-sync-part-'));
	const out = join(tmpDir, 'encodeCookie.mjs');
	await esbuild.build({
		entryPoints: ['src/encodeCookie.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function actualCost(slice) {
	return mod.encodeCookie(JSON.stringify(slice)).length;
}

it('encodedJsonLengthPrefix matches exact encodeCookie(JSON.stringify()) length for ASCII, CJK, emoji, and all lone surrogates', () => {
	const samples = [
		'',
		'plain ascii text with cCwW and %;=",\\ spaces',
		'controls:\x00\x07\b\t\n\x0b\f\r\x1c\x1f',
		'latin1:\u0080\u00a0\u00e9\u00ff',
		'cjk:\u4e2d\u6587\u65e5\u672c\u8a9e'.repeat(20),
		'emoji:\uD83D\uDE00\uD83C\uDF89'.repeat(20),
	];
	for (const s of samples) {
		const exactLen = actualCost(s);
		assert.equal(
			mod.encodedJsonLengthPrefix(s, 0, exactLen),
			s.length,
			`exact fit failed for ${JSON.stringify(s.slice(0, 24))}`,
		);
		if (s.length > 0) {
			const end = mod.encodedJsonLengthPrefix(s, 0, Math.floor(exactLen / 2));
			assert.ok(actualCost(s.slice(0, end)) <= Math.floor(exactLen / 2));
			if (end < s.length) {
				const code = s.charCodeAt(end);
				const step =
					code >= 0xd800 &&
					code <= 0xdbff &&
					end + 1 < s.length &&
					s.charCodeAt(end + 1) >= 0xdc00 &&
					s.charCodeAt(end + 1) <= 0xdfff
						? 2
						: 1;
				assert.ok(
					actualCost(s.slice(0, end + step)) > Math.floor(exactLen / 2),
					`prefix stopped early at ${end} for ${JSON.stringify(s.slice(0, 24))}`,
				);
			}
		}
	}

	// Verify every lone surrogate code unit 0xD800..0xDFFF matches exactly.
	for (let cp = 0xd800; cp <= 0xdfff; cp++) {
		const ch = String.fromCharCode(cp);
		const cost = actualCost(ch);
		assert.equal(mod.encodedJsonLengthPrefix(ch, 0, cost), 1, `cp=${cp}`);
		assert.equal(mod.encodedJsonLengthPrefix(ch, 0, cost - 1), 0, `cp=${cp}`);
	}
});
