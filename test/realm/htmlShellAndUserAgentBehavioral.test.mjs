import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('htmlShell helpers escape </script>, preserve empty defaults, and gate optional statements', () => {
	const {
		gapView,
		keptFacts,
		leftKept,
		policyTexts,
		referred,
		reportEndpoints,
		scriptFacts,
		syncXHR,
	} = loadTs('src/htmlShell.ts');
	const { default: StompURL } = loadTs('src/StompURL.ts');
	const { default: GenericCodec } = loadTs('src/Codecs.ts');

	const gap = gapView(
		new URL('https://example.test/p?q=</script>#frag'),
		'https://ref.test/</script>',
	);
	assert.doesNotMatch(gap, /<\/script>/i);
	assert.match(gap, /\\u003c\/script>/i);
	assert.doesNotMatch(gap, /#frag/);

	const opaque = new StompURL(
		'data:text/html,hi',
		new GenericCodec(),
		'/stomp/',
	);
	assert.equal(leftKept('$s$c', opaque), '');

	const http = new StompURL(
		'https://example.test/',
		new GenericCodec(),
		'/stomp/',
	);
	assert.match(leftKept('$s$c', http), /leaveKept\(\)/);

	assert.equal(referred('$s$c', undefined), '');
	const refStmt = referred('$s$c', {
		url: 'https://ref.test/?a=</script>',
		policy: 'strict-origin-when-cross-origin',
	});
	assert.doesNotMatch(refStmt, /<\/script>/i);
	assert.match(refStmt, /\\u003c\/script>/);

	assert.equal(scriptFacts(undefined), '');
	const sf = scriptFacts({ directives: ['</script>'] });
	assert.doesNotMatch(sf, /<\/script>/i);
	assert.match(sf, /\\u003c\/script>/);

	assert.equal(reportEndpoints('$s$c', undefined), '');
	assert.match(
		reportEndpoints('$s$c', { reportTo: { g: 'https://r.test' } }),
		/\.reportTo = /,
	);

	assert.equal(keptFacts('$s$c', undefined), '');
	assert.match(keptFacts('$s$c', {}), /delete globalThis/);

	assert.equal(policyTexts('$s$c', undefined), '');
	assert.equal(policyTexts('$s$c', []), '');
	assert.doesNotMatch(
		policyTexts('$s$c', [{ text: '</script>' }]),
		/<\/script>/i,
	);

	assert.equal(syncXHR('$s$c', false), '');
	assert.match(syncXHR('$s$c', true), /syncXHRBlocked = true/);
});

test('userAgent normalizes HeadlessChrome and builds desktop/Android identities', () => {
	const { normalizeHeadlessBrand, normalizeHeadlessUA, userAgentIdentity } =
		loadTs('src/userAgent.ts');

	assert.equal(
		normalizeHeadlessUA('Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36'),
		'Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36',
	);
	assert.equal(normalizeHeadlessUA('Chrome/158.0.0.0'), 'Chrome/158.0.0.0');
	assert.equal(normalizeHeadlessBrand('HeadlessChrome'), 'Google Chrome');
	assert.equal(normalizeHeadlessBrand('Chromium'), 'Chromium');

	const desktop = userAgentIdentity(
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/158.0.1.2 Safari/537.36',
	);
	assert.equal(desktop.major, '158');
	assert.equal(desktop.fullVersion, '158.0.1.2');
	assert.equal(desktop.mobile, false);
	assert.equal(desktop.uaPlatform, 'Linux');
	assert.equal(desktop.platform, 'Linux x86_64');
	assert.deepEqual(desktop.formFactors, ['Desktop']);

	const android = userAgentIdentity(
		'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/158.0.1.2 Mobile Safari/537.36',
	);
	assert.equal(android.mobile, true);
	assert.equal(android.uaPlatform, 'Android');
	assert.equal(android.platform, 'Linux armv8l');
	assert.equal(android.platformVersion, '10.0.0');
	assert.deepEqual(android.formFactors, ['Mobile']);

	assert.throws(() => userAgentIdentity('Firefox/130.0'), TypeError);
});
