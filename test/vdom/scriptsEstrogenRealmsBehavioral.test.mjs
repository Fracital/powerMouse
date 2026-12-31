import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	keepNativeRealms,
	keepNativeRealmsIn,
} from '../../scripts/estrogen-realms.mjs';

const VALID_CHUNK =
	'const tag="q7Xv0k2Lm9";function walk(win){if(!win)return;try{reg(win)}catch(e){}let x=1;return x;}';

test('keepNativeRealmsIn patches estrogen walker, skips non-VM chunks, and rejects collisions or bad shapes', () => {
	assert.equal(keepNativeRealmsIn('console.log("plain");', 'plain.js'), null);

	const patched = keepNativeRealmsIn(VALID_CHUNK, 'vm.js');
	assert.ok(patched !== null);
	assert.ok(patched.includes('const $nrA=Reflect.apply;'));
	assert.ok(patched.includes('data-native-realm'));
	assert.ok(patched.includes('if(win!==globalThis)'));
	assert.ok(patched.includes('let x=1;return x;'));

	// Missing walker throws.
	assert.throws(
		() => keepNativeRealmsIn('const tag="q7Xv0k2Lm9";', 'broken.js'),
		/Unrecognized estrogen realm walker/,
	);

	// Duplicate walker throws.
	assert.throws(
		() =>
			keepNativeRealmsIn(
				VALID_CHUNK +
					'function walk2(w){if(!w)return;try{reg(w)}catch(e){}let y=2;}',
				'dup.js',
			),
		/Unrecognized estrogen realm walker/,
	);

	// Reserved identifier collision throws.
	assert.throws(
		() => keepNativeRealmsIn(`${VALID_CHUNK}const $nrA=1;`, 'collision.js'),
		/already uses \$nrA/,
	);
});

test('keepNativeRealms patches VM chunks in a directory and throws when none exist', (t) => {
	const empty = mkdtempSync(join(tmpdir(), 'stomp-estrogen-empty-'));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	writeFileSync(join(empty, 'a.js'), 'export const x = 1;');
	assert.throws(
		() => keepNativeRealms(empty),
		/Missing estrogen VM realm walker/,
	);

	const site = mkdtempSync(join(tmpdir(), 'stomp-estrogen-site-'));
	t.after(() => rmSync(site, { recursive: true, force: true }));
	writeFileSync(join(site, 'plain.mjs'), 'export const ok = true;');
	writeFileSync(join(site, 'vm.mjs'), VALID_CHUNK);

	keepNativeRealms(site);
	assert.equal(
		readFileSync(join(site, 'plain.mjs'), 'utf8'),
		'export const ok = true;',
	);
	assert.ok(
		readFileSync(join(site, 'vm.mjs'), 'utf8').includes('data-native-realm'),
	);
});
