import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	checkProfile,
	profileOfName,
	profileOfScript,
	profileScriptURL,
	profileStoreName,
	releaseProfile,
	storeName,
	useProfile,
} = await loadModule('src/profile.ts');
const { namedRefusal } = await loadModule('src/refusalName.ts');
const { refusalNamed } = await loadModule('src/csp.ts');

describe('src/profile validation, naming, and script URL helpers', () => {
	test('validates ids, tags/parses store names, guards active realm profile, and keeps bare query hashes', () => {
		assert.equal(checkProfile(undefined), '');
		assert.equal(checkProfile(''), '');
		assert.equal(checkProfile('work1'), 'work1');
		assert.throws(
			() => checkProfile('Bad-Profile'),
			(err) => err instanceof TypeError,
		);

		assert.equal(profileStoreName('cookies', ''), 'cookies');
		assert.equal(profileStoreName('cookies', 'work1'), 'cookies|work1');
		assert.equal(profileOfName('cookies'), '');
		assert.equal(profileOfName('cookies|work1'), 'work1');
		assert.equal(profileOfName('cookies|INVALID'), '');

		assert.equal(profileOfScript('?abc123&profile=work1'), 'work1');
		assert.equal(profileOfScript('?abc123'), '');
		assert.throws(
			() => profileOfScript('?profile=BAD'),
			(err) => err instanceof TypeError,
		);

		const script = new URL('https://proxy.example/transportWorker.js?v123hash');
		assert.equal(
			profileScriptURL(script, 'work1').href,
			'https://proxy.example/transportWorker.js?v123hash&profile=work1',
		);
		assert.equal(
			profileScriptURL(
				new URL('https://proxy.example/sw.js?v123&profile=old'),
				'',
			).href,
			'https://proxy.example/sw.js?v123',
		);

		releaseProfile();
		assert.equal(useProfile('alpha'), 'alpha');
		assert.equal(storeName('cache'), 'cache|alpha');
		assert.throws(() => useProfile('beta'));
		releaseProfile();
		assert.equal(useProfile('beta'), 'beta');
		releaseProfile();
	});
});

describe('src/refusalName namedRefusal roundtrip', () => {
	test('round-trips short URLs (stripping #hash) and falls back to origin for long URLs', () => {
		const url = 'https://blocked.example.com/path?a=1#frag';
		const refused = namedRefusal(url);
		assert.equal(
			refusalNamed(new URL(refused).hostname),
			'https://blocked.example.com/path?a=1',
		);

		const longUrl = `https://blocked.example.com/${'segment/'.repeat(40)}page`;
		const longRefused = namedRefusal(longUrl);
		assert.equal(
			refusalNamed(new URL(longRefused).hostname),
			'https://blocked.example.com/',
		);
	});
});
