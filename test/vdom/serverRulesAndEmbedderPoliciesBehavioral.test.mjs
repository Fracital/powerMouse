import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('server rules: compileRules and applyHeaderRule', async () => {
	const { mod, cleanup } = await loadModule('src/server/rules.ts', 'rules');
	const prevPattern = globalThis.URLPattern;
	globalThis.URLPattern = class FakeURLPattern {
		constructor(input) {
			if (input === '[invalid') throw new Error('bad pattern');
			this.prefix = input.replace(/\*$/, '');
		}
		test(href) {
			return href.startsWith(this.prefix);
		}
	};
	try {
		const rules = mod.compileRules([
			{
				match: {
					url: 'https://api.example/*',
					method: ['post', 'put'],
					destination: [''],
					site: ['Cross-Site'],
				},
				action: 'block',
			},
			{
				match: { url: '[invalid' },
				action: 'block',
			},
			{
				match: { method: ['get'] },
				action: { requestHeaders: { 'x-a': '1' } },
			},
		]);
		assert.equal(rules.length, 2);
		assert.equal(rules[0].index, 0);
		assert.equal(
			rules[0].matches(
				new URL('https://api.example/v1'),
				'POST',
				'',
				'cross-site',
			),
			true,
		);
		assert.equal(
			rules[0].matches(
				new URL('https://api.example/v1'),
				'GET',
				'',
				'cross-site',
			),
			false,
		);
		assert.equal(
			rules[0].matches(
				new URL('https://other.example/v1'),
				'POST',
				'',
				'cross-site',
			),
			false,
		);
		assert.equal(rules[1].index, 2);
		assert.equal(
			rules[1].matches(
				new URL('https://any.example/'),
				'get',
				'document',
				'none',
			),
			true,
		);

		const headers = new Headers({ 'x-del': 'gone', 'x-keep': 'yes' });
		mod.applyHeaderRule(headers, {
			'x-del': null,
			'x-add': 'added',
			'x-bad': 'line1\r\nline2',
		});
		assert.equal(headers.get('x-del'), null);
		assert.equal(headers.get('x-keep'), 'yes');
		assert.equal(headers.get('x-add'), 'added');
		assert.equal(headers.get('x-bad'), null);
	} finally {
		globalThis.URLPattern = prevPattern;
		cleanup();
	}
});

test('server embedderPolicies: rememberEmbedderPolicy and embedderPolicyOf', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/embedderPolicies.ts',
		'embedderPolicies',
	);
	try {
		assert.equal(mod.embedderPolicyOf('c1', 'https://proxy.test/s/doc'), null);
		mod.rememberEmbedderPolicy('https://proxy.test/s/doc#hash', undefined, {
			policy: 'require-corp',
		});
		const found = mod.embedderPolicyOf('c1', 'https://proxy.test/s/doc');
		assert.deepEqual(found, { policy: 'require-corp' });
		// cached under clientId after URL lookup
		assert.deepEqual(mod.embedderPolicyOf('c1'), { policy: 'require-corp' });

		// null clears both URL and clientId entries
		mod.rememberEmbedderPolicy('https://proxy.test/s/doc', 'c1', null);
		assert.equal(mod.embedderPolicyOf('c1', 'https://proxy.test/s/doc'), null);
		assert.equal(mod.embedderPolicyOf('c1'), null);

		mod.rememberEmbedderPolicy('https://proxy.test/s/frame', 'c2', {
			policy: 'credentialless',
			frame: true,
		});
		assert.deepEqual(mod.embedderPolicyOf('c2'), {
			policy: 'credentialless',
			frame: true,
		});
	} finally {
		cleanup();
	}
});
