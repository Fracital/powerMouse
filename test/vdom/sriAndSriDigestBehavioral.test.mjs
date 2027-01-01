import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let sriMod;
let digestMod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-sri-'));
	const sriOut = join(tmpDir, 'sri.mjs');
	const digestOut = join(tmpDir, 'sriDigest.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/sri.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: sriOut,
		}),
		esbuild.build({
			entryPoints: ['src/sriDigest.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: digestOut,
		}),
	]);
	sriMod = await import(pathToFileURL(sriOut).href);
	digestMod = await import(pathToFileURL(digestOut).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function digest(alg, text) {
	return createHash(alg).update(text).digest('base64');
}

it('sri.ts parses, marks, splits, and selects strongest integrity algorithms', () => {
	assert.equal(sriMod.integrityMark(null), '');
	assert.equal(sriMod.integrityMark(undefined), '');
	assert.equal(
		sriMod.integrityMark('   '),
		sriMod.INTEGRITY_MARK + sriMod.NO_INTEGRITY,
	);
	assert.equal(sriMod.base64Standard('ab-_'), 'ab+/');
	assert.equal(sriMod.base64Standard('abc'), 'abc=');

	const d256 = digest('sha256', 'hello');
	const d384 = digest('sha384', 'hello');
	const mark = sriMod.integrityMark(`sha256-${d256} sha-384-${d384}?ct=text`);
	assert.ok(mark.startsWith(sriMod.INTEGRITY_MARK));
	const [kind, markValue] = sriMod.splitIntegrityMark(`script${mark}`);
	assert.equal(kind, 'script');
	assert.equal(sriMod.INTEGRITY_MARK + markValue, mark);

	const strongest = sriMod.strongestItems(`sha256-${d256} sha-384-${d384}`);
	assert.deepEqual(strongest, [{ algorithm: 'sha384', digest: d384 }]);
});

it('sriDigest.ts checks sync digests, refusalBytes, and data: URL integrity', () => {
	const enc = new TextEncoder();
	const body = 'console.log(1);';
	const bytes = enc.encode(body);
	const d256 = digest('sha256', body);
	const d384 = digest('sha384', body);
	const wrong384 = digest('sha384', 'other');

	assert.equal(digestMod.integrityHoldsSync(bytes, ''), true);
	assert.equal(digestMod.integrityHoldsSync(bytes, `sha256-${d256}`), true);
	// Strongest algorithm wins even if a weaker digest matches.
	assert.equal(
		digestMod.integrityHoldsSync(bytes, `sha256-${d256} sha384-${wrong384}`),
		false,
	);
	assert.equal(
		digestMod.integrityHoldsSync(bytes, `sha256-${d256} sha384-${d384}`),
		true,
	);

	assert.equal(digestMod.refusalBytes('invalid-token'), null);
	const refused = digestMod.refusalBytes(`sha256-${digest('sha256', '')}`);
	assert.ok(refused instanceof Uint8Array);
	assert.equal(
		digestMod.integrityHoldsSync(refused, `sha256-${digest('sha256', '')}`),
		false,
	);

	const b64 = Buffer.from(body).toString('base64');
	assert.equal(
		digestMod.dataIntegrity(
			`data:text/javascript;base64,${b64}#frag`,
			`sha256-${d256}`,
		),
		true,
	);
	assert.equal(
		digestMod.dataIntegrity(
			`data:text/javascript,${encodeURIComponent(body)}#frag`,
			`sha256-${d256}`,
		),
		true,
	);
	assert.equal(
		digestMod.dataIntegrity(
			`data:text/javascript;base64,${b64}`,
			`sha256-${digest('sha256', 'nope')}`,
		),
		false,
	);
	assert.equal(digestMod.dataIntegrity('https://example.test/a.js', ''), null);
});
