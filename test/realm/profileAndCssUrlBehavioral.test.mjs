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

test('profile validates ids, preserves bare hashes, and guards realm profile changes', () => {
	const {
		PROFILE_MARK,
		checkProfile,
		profileOfName,
		profileOfScript,
		profileScriptURL,
		profileStoreName,
		releaseProfile,
		storeName,
		useProfile,
	} = loadTs('src/profile.ts');

	assert.equal(checkProfile(undefined), '');
	assert.equal(checkProfile(null), '');
	assert.equal(checkProfile(''), '');
	assert.equal(checkProfile('tor1'), 'tor1');
	assert.throws(() => checkProfile('BadName'), TypeError);
	assert.throws(() => checkProfile('1abc'), TypeError);
	assert.throws(() => checkProfile('a'.repeat(17)), TypeError);

	assert.equal(profileStoreName('db', ''), 'db');
	assert.equal(profileStoreName('db', 'tor1'), `db${PROFILE_MARK}tor1`);
	assert.equal(profileOfName('db'), '');
	assert.equal(profileOfName(`db${PROFILE_MARK}tor1`), 'tor1');
	assert.equal(profileOfName(`db${PROFILE_MARK}INVALID`), '');

	assert.equal(profileOfScript(''), '');
	assert.equal(profileOfScript('?abc123'), '');
	assert.equal(profileOfScript('?profile=work'), 'work');
	assert.equal(profileOfScript('?%70rofile=work'), 'work');
	assert.throws(() => profileOfScript('?profile=BAD!'), TypeError);

	assert.equal(
		profileScriptURL(new URL('https://host.test/sw.js?abc123'), 'tor').search,
		'?abc123&profile=tor',
	);
	assert.equal(
		profileScriptURL(
			new URL('https://host.test/sw.js?profile=old&abc123'),
			'new',
		).search,
		'?abc123&profile=new',
	);
	assert.equal(
		profileScriptURL(new URL('https://host.test/sw.js?%70rofile=old&v=1'), '')
			.search,
		'?v=1',
	);
	assert.equal(
		profileScriptURL(new URL('https://host.test/sw.js'), 'p1').search,
		'?profile=p1',
	);

	releaseProfile();
	assert.equal(useProfile('p1'), 'p1');
	assert.equal(storeName('cookies'), `cookies${PROFILE_MARK}p1`);
	assert.throws(() => useProfile('p2'), /already opened profile/);
	releaseProfile();
	assert.equal(useProfile('p2'), 'p2');
});

test('cssURL identifies local URLs and serializes url() tokens with escapes', () => {
	const { cssURLValue, isLocalURL, serializeCSSURL } = loadTs('src/cssURL.ts');

	assert.equal(isLocalURL('#grad'), true);
	assert.equal(isLocalURL('https://example.test/#grad'), false);

	assert.equal(cssURLValue('a.png'), 'url("a.png")');
	assert.equal(cssURLValue('a"b\\c\0\x07'), 'url("a\\"b\\\\c\ufffd\\7 ")');

	assert.equal(serializeCSSURL('url(a.png)'), 'url("a.png")');
	assert.equal(serializeCSSURL("url( 'a.png' )"), 'url("a.png")');
	assert.equal(serializeCSSURL('URL("a\\20 b.png")'), 'url("a b.png")');
	assert.equal(serializeCSSURL('url("\\0")'), 'url("\ufffd")');
	assert.equal(serializeCSSURL('url("\\110000")'), 'url("\ufffd")');
	assert.equal(serializeCSSURL('url("\\d800")'), 'url("\ufffd")');
	assert.equal(serializeCSSURL('not-a-url'), 'not-a-url');
});
