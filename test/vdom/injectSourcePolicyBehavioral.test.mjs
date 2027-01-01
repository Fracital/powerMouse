import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadSourcePolicy() {
	const outDir = join(
		tmpdir(),
		`stomp-source-policy-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'sourcePolicy.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/dom/sourcePolicy.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeEl(nodeName, attrs = {}, form = null) {
	return {
		nodeName,
		form,
		getAttribute: (name) => attrs[name] ?? null,
	};
}

test('sourcePolicy resolves rel=noreferrer, referrerpolicy, form owner, and rejects partial/bogus tokens (E1187)', async () => {
	const { mod, cleanup } = await loadSourcePolicy();
	try {
		const { sourcePolicy } = mod;

		assert.equal(sourcePolicy(null), '');
		assert.equal(sourcePolicy(undefined), '');

		// A with rel=noopener noreferrer overrides referrerpolicy
		assert.equal(
			sourcePolicy(
				makeEl('A', {
					rel: 'noopener noreferrer',
					referrerpolicy: 'unsafe-url',
				}),
			),
			'no-referrer',
		);

		// AREA with uppercase ORIGIN referrerpolicy
		assert.equal(
			sourcePolicy(makeEl('AREA', { referrerpolicy: 'ORIGIN' })),
			'origin',
		);

		// Bogus policy and prototype key rejected
		assert.equal(sourcePolicy(makeEl('A', { referrerpolicy: 'bogus' })), '');
		assert.equal(sourcePolicy(makeEl('A', { referrerpolicy: 'toString' })), '');

		// Partial token 'notnoreferrer' does not match 'noreferrer'
		assert.equal(
			sourcePolicy(
				makeEl('A', { rel: 'notnoreferrer', referrerpolicy: 'same-origin' }),
			),
			'same-origin',
		);

		// BUTTON inherits FORM's rel=noreferrer
		const form = makeEl('FORM', { rel: 'NoReferrer' });
		assert.equal(sourcePolicy(makeEl('BUTTON', {}, form)), 'no-referrer');

		// BUTTON ignores referrerpolicy (links only)
		assert.equal(
			sourcePolicy(makeEl('BUTTON', { referrerpolicy: 'origin' })),
			'',
		);

		// Throwing element falls back to ''
		assert.equal(
			sourcePolicy({
				nodeName: 'A',
				getAttribute: () => {
					throw new Error('boom');
				},
			}),
			'',
		);
	} finally {
		cleanup();
	}
});
