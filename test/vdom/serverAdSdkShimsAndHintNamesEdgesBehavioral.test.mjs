import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { matchAdSdkShim } from './src/server/adSdkShims.ts';
		export {
			HINT_FEATURES,
			SENT_BY_DEFAULT,
			isSentByDefault,
			ENABLED_FOR_ALL,
			isEnabledForAll,
			NAVIGATION_HINT_ORDER,
			SUBRESOURCE_HINT_ORDER,
			isHintName,
			parseAcceptCH,
		} from './src/server/hintNames.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-adshims-hints.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});

	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('adSdkShims: matches GPT, AdSense, Apstag, Prebid URLs and returns null otherwise', async () => {
	const { matchAdSdkShim } = await loadModules();
	const dec = new TextDecoder();

	const gpt1 = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	const gpt2 = matchAdSdkShim(
		new URL(
			'https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/m202601/pubads_impl.js',
		),
	);
	const gpt3 = matchAdSdkShim(
		new URL('https://www.googletagservices.com/tag/js/gpt.js'),
	);
	const gpt4 = matchAdSdkShim(
		new URL('https://googletagservices.com/tag/js/gpt.js'),
	);
	assert.ok(gpt1 && gpt1 === gpt2 && gpt2 === gpt3 && gpt3 === gpt4);
	assert.ok(dec.decode(gpt1).includes('googletag'));
	assert.equal(
		matchAdSdkShim(new URL('https://securepubads.g.doubleclick.net/other.js')),
		null,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://www.googletagservices.com/other.js')),
		null,
	);

	const ads = matchAdSdkShim(
		new URL('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
	);
	assert.ok(ads);
	assert.ok(dec.decode(ads).includes('adsbygoogle'));
	assert.equal(
		matchAdSdkShim(
			new URL('https://pagead2.googlesyndication.com/pagead/other.js'),
		),
		null,
	);

	const aps1 = matchAdSdkShim(
		new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
	);
	const aps2 = matchAdSdkShim(
		new URL('https://amazon-adsystem.com/aax2/apstag.js'),
	);
	assert.ok(aps1 && aps1 === aps2);
	assert.ok(dec.decode(aps1).includes('apstag'));
	assert.equal(
		matchAdSdkShim(new URL('https://c.amazon-adsystem.com/other.js')),
		null,
	);

	const pb = matchAdSdkShim(new URL('https://cdn.prebid.org/prebid-8.js'));
	assert.ok(pb);
	assert.ok(dec.decode(pb).includes('pbjs'));

	assert.equal(
		matchAdSdkShim(new URL('https://example.com/tag/js/gpt.js')),
		null,
	);
});

test('hintNames: defaults, order tables, prototype safety, and parseAcceptCH', async () => {
	const {
		HINT_FEATURES,
		SENT_BY_DEFAULT,
		isSentByDefault,
		ENABLED_FOR_ALL,
		isEnabledForAll,
		NAVIGATION_HINT_ORDER,
		SUBRESOURCE_HINT_ORDER,
		isHintName,
		parseAcceptCH,
	} = await loadModules();

	// Default sets match predicate helpers
	for (const name of SENT_BY_DEFAULT) assert.equal(isSentByDefault(name), true);
	assert.equal(isSentByDefault('sec-ch-ua-arch'), false);
	for (const feat of ENABLED_FOR_ALL) assert.equal(isEnabledForAll(feat), true);
	assert.equal(isEnabledForAll('ch-ua-arch'), false);

	// HINT_FEATURES maps sec-ch-* without prefix
	assert.equal(HINT_FEATURES['sec-ch-ua-arch'], 'ch-ua-arch');
	assert.equal(HINT_FEATURES['device-memory'], 'ch-device-memory');

	// Prototype keys are not treated as hint names
	assert.equal(isHintName('sec-ch-ua'), true);
	assert.equal(isHintName('toString'), false);
	assert.equal(isHintName('constructor'), false);
	assert.equal(isHintName('__proto__'), false);

	// Every ordered hint is known
	for (const name of NAVIGATION_HINT_ORDER)
		assert.equal(isHintName(name), true);
	for (const name of SUBRESOURCE_HINT_ORDER)
		assert.equal(isHintName(name), true);

	// parseAcceptCH edge cases
	assert.deepEqual(parseAcceptCH('   '), []);
	assert.deepEqual(
		parseAcceptCH(
			'Sec-CH-UA-Arch; v=1, unknown-hint, sec-ch-ua-arch, DPR, Width',
		),
		['sec-ch-ua-arch', 'dpr', 'width'],
	);
	assert.equal(parseAcceptCH('sec-ch-ua, "quoted"'), null);
	assert.equal(parseAcceptCH('sec-ch-ua, , dpr'), null);
	assert.equal(parseAcceptCH('1bad-token'), null);
});
