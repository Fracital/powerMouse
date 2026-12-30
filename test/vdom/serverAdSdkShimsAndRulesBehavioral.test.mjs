import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-adshims-rules-entry.mjs`;
const bundle = `${outDir}server-adshims-rules.mjs`;

writeFileSync(
	entry,
	`export { matchAdSdkShim } from ${JSON.stringify(`${root}src/server/adSdkShims.ts`)};
export { compileRules, applyHeaderRule } from ${JSON.stringify(`${root}src/server/rules.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { matchAdSdkShim, compileRules, applyHeaderRule } = await import(
	pathToFileURL(bundle).href
);

test('matchAdSdkShim returns built-in shims for known SDK paths and null otherwise', () => {
	const dec = new TextDecoder();
	const gpt = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	assert.ok(gpt && dec.decode(gpt).includes('googletag'));
	assert.ok(
		matchAdSdkShim(
			new URL(
				'https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/m1',
			),
		),
	);
	assert.equal(
		matchAdSdkShim(new URL('https://securepubads.g.doubleclick.net/other.js')),
		null,
	);
	assert.ok(
		matchAdSdkShim(new URL('https://www.googletagservices.com/tag/js/gpt.js')),
	);
	const ads = matchAdSdkShim(
		new URL('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
	);
	assert.ok(ads && dec.decode(ads).includes('adsbygoogle'));
	const aps = matchAdSdkShim(
		new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
	);
	assert.ok(aps && dec.decode(aps).includes('apstag'));
	const pb = matchAdSdkShim(new URL('https://cdn.prebid.org/prebid.js'));
	assert.ok(pb && dec.decode(pb).includes('pbjs'));
	assert.equal(matchAdSdkShim(new URL('https://example.com/app.js')), null);
});

test('compileRules matches method/destination/site/pattern and applyHeaderRule handles invalid headers', () => {
	const rules = compileRules([
		{
			match: {
				method: ['post'],
				destination: ['empty'],
				site: ['Example.com'],
			},
			action: 'block',
		},
		{
			match: { url: ':::invalid[[[' },
			action: 'block',
		},
	]);
	assert.equal(rules.length, 1);
	assert.equal(rules[0].index, 0);
	assert.equal(
		rules[0].matches(
			new URL('https://example.com/api'),
			'POST',
			'empty',
			'example.com',
		),
		true,
	);
	assert.equal(
		rules[0].matches(
			new URL('https://example.com/api'),
			'GET',
			'empty',
			'example.com',
		),
		false,
	);
	assert.equal(
		rules[0].matches(
			new URL('https://example.com/api'),
			'POST',
			'script',
			'example.com',
		),
		false,
	);
	assert.equal(
		rules[0].matches(
			new URL('https://other.example/api'),
			'POST',
			'empty',
			'other.example',
		),
		false,
	);

	const headers = new Headers({ 'x-drop': '1', 'x-keep': '2' });
	applyHeaderRule(headers, {
		'x-drop': null,
		'x-add': 'ok',
		'bad\r\nname': 'x',
	});
	assert.equal(headers.get('x-drop'), null);
	assert.equal(headers.get('x-keep'), '2');
	assert.equal(headers.get('x-add'), 'ok');
});
