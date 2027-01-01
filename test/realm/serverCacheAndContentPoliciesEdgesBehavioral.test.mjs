import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-cache-cp-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { partitionedKey } from './src/server/cache.ts';
					export {
						directiveOf,
						integrityPolicyDestinations,
						knowsPoliciesOf,
						metaPolicies,
						policiesGovern,
						rememberPolicies,
						responsePolicies,
					} from './src/server/contentPolicies.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('cache partitionedKey isolates topSite, frameSite, and URL cleanly', async () => {
	const { mod, dir } = await loadModules();
	try {
		const same = mod.partitionedKey(
			'https://cdn.example/a.js?x=1',
			'https://a.example',
			'https://a.example',
		);
		const crossFrame = mod.partitionedKey(
			'https://cdn.example/a.js?x=1',
			'https://a.example',
			'https://b.example',
		);
		const crossTop = mod.partitionedKey(
			'https://cdn.example/a.js?x=1',
			'https://c.example',
			'https://a.example',
		);
		assert.ok(same.startsWith('https://partition.stomp.invalid/'));
		assert.notEqual(same, crossFrame);
		assert.notEqual(same, crossTop);
		assert.notEqual(crossFrame, crossTop);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('contentPolicies tracks remember/knows/govern, directiveOf, integrityPolicyDestinations, and metaPolicies', async () => {
	const { mod, dir } = await loadModules();
	try {
		const headers = new Headers({
			'Content-Security-Policy': "script-src 'self' https://cdn.example",
		});
		const parsed = mod.responsePolicies(headers);
		assert.equal(parsed.length, 1);

		const routed = 'https://host.example/stomp/id/html/page';
		mod.rememberPolicies(
			routed,
			'client-1',
			new URL('https://app.example/'),
			parsed,
		);
		assert.equal(mod.knowsPoliciesOf('client-1'), true);
		assert.equal(mod.knowsPoliciesOf('client-missing'), false);
		assert.equal(
			mod.policiesGovern('client-1', null, ['script-src-elem']),
			true,
		);
		assert.equal(
			mod.policiesGovern(undefined, `${routed}#frag`, ['script-src-elem']),
			true,
		);
		assert.equal(
			mod.policiesGovern('child-1', null, ['script-src-elem'], (id) =>
				id === 'child-1' ? 'client-1' : undefined,
			),
			true,
		);
		assert.equal(
			mod.policiesGovern('unknown', null, ['script-src-elem']),
			false,
		);

		assert.equal(mod.directiveOf('script'), 'script-src-elem');
		assert.equal(mod.directiveOf('style'), 'style-src-elem');
		assert.equal(mod.directiveOf('image'), 'img-src');
		assert.equal(mod.directiveOf('font'), 'font-src');
		assert.equal(mod.directiveOf('document'), null);

		assert.deepEqual(mod.integrityPolicyDestinations(null), []);
		assert.deepEqual(
			mod.integrityPolicyDestinations('blocked-destinations=(script style)'),
			['script'],
		);

		const fromMeta = mod.metaPolicies(
			'<html><head><meta http-equiv="Content-Security-Policy" content="img-src \'self\'"></head><body></body></html>',
		);
		assert.equal(fromMeta.length, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
