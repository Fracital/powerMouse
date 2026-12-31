import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('legacyQuery skips ASCII/missing query and encodes legacy queries preserving fragment', async () => {
	const { legacyQuery } = await bundleAndImport(
		'src/inject/dom/legacyEncoding.ts',
	);
	const calls = [];
	const sjis = {
		encoding: 'Shift_JIS',
		encode(text, hasFragment) {
			calls.push({ text, hasFragment });
			return 'ENC';
		},
	};

	assert.equal(legacyQuery('https://a.test/path', sjis), null);
	assert.equal(legacyQuery('https://a.test/#?notquery=é', sjis), null);
	assert.equal(legacyQuery('https://a.test/?ascii=1#frag', sjis), null);

	assert.equal(
		legacyQuery('https://a.test/?q=日本語#top', sjis),
		'https://a.test/?ENC#top',
	);
	assert.deepEqual(calls[0], { text: 'q=日本語', hasFragment: true });

	assert.equal(legacyQuery('https://a.test/?q=é', sjis), 'https://a.test/?ENC');
	assert.deepEqual(calls[1], { text: 'q=é', hasFragment: false });

	// ISO-2022-JP treats ESC/SO/SI as non-ASCII legacy text.
	const iso = { encoding: 'ISO-2022-JP', encode: () => 'ISOENC' };
	assert.equal(
		legacyQuery('https://a.test/?q=\u001b', iso),
		'https://a.test/?ISOENC',
	);
});

test('formEncoding classifies accept-charset labels against document encoder', async () => {
	const { formEncoding } = await bundleAndImport(
		'src/inject/dom/legacyEncoding.ts',
	);
	const sjis = { encoding: 'Shift_JIS', encode: (t) => t };

	assert.equal(formEncoding(null, null), 'utf-8');
	assert.equal(formEncoding(null, sjis), 'document');
	assert.equal(formEncoding('not-an-encoding, shift_jis', sjis), 'document');
	assert.equal(formEncoding('utf-8', sjis), 'utf-8');
	assert.equal(formEncoding('utf-16le', sjis), 'utf-8');
	assert.equal(formEncoding('windows-1252', sjis), 'other');
});

test('legacyFormQuery serializes spaces, unreserved chars, escapes, and encoded bytes', async () => {
	const { legacyFormQuery } = await bundleAndImport(
		'src/inject/dom/legacyEncoding.ts',
	);
	const seen = [];
	const encoder = {
		encoding: 'Shift_JIS',
		encode(text, hasFragment) {
			seen.push({ text, hasFragment });
			return text.replace('あ', '%82%A0');
		},
	};

	const out = legacyFormQuery(
		[
			['a b', 'AZaz09*-._!'],
			['k', 'あ%#\t\n\r'],
		],
		encoder,
	);
	assert.equal(out, 'a+b=AZaz09*-._%21&k=%82%A0%25%23%09%0A%0D');
	assert.deepEqual(seen, [{ text: 'あ%25%23%09%0a%0d', hasFragment: true }]);
});
