import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					INTEGRITY_MARK,
					NO_INTEGRITY,
					base64Standard,
					integrityMark,
					markIntegrity,
					withIntegrityMark,
					splitIntegrityMark,
					strongestItems,
				} from './src/sri.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('base64Standard normalizes base64url alphabet and padding', async () => {
	const { base64Standard } = await loadModule();
	assert.equal(base64Standard('ab-_cd'), 'ab+/cd==');
	assert.equal(base64Standard('ab+/cd=='), 'ab+/cd==');
	assert.equal(base64Standard('abc'), 'abc=');
	assert.equal(base64Standard('abcd==='), 'abcd');
	assert.equal(base64Standard(''), '');
});

test('integrityMark enforces lowercase algorithms, strips ?opt, and maps empty/unknown to ;sri=none', async () => {
	const { integrityMark, INTEGRITY_MARK, NO_INTEGRITY } = await loadModule();
	assert.equal(integrityMark(null), '');
	assert.equal(integrityMark(undefined), '');
	assert.equal(integrityMark(''), INTEGRITY_MARK + NO_INTEGRITY);
	assert.equal(
		integrityMark('SHA256-aaaa md5-bbbb sha1-cccc'),
		INTEGRITY_MARK + NO_INTEGRITY,
	);
	assert.equal(
		integrityMark('sha-256-ab+/cd==?ct=text/js sha512-ef-_gh'),
		';sri=256-ab-_cd.512-ef-_gh',
	);
});

test('strongestItems selects only highest-rank valid algorithm items', async () => {
	const { strongestItems } = await loadModule();
	assert.deepEqual(
		strongestItems('sha256-aaaa sha-384-bbbb sha384-cccc?opt SHA512-ignored'),
		[
			{ algorithm: 'sha384', digest: 'bbbb' },
			{ algorithm: 'sha384', digest: 'cccc' },
		],
	);
	assert.deepEqual(strongestItems('unknown-xxxx'), []);
});

test('markIntegrity, withIntegrityMark, and splitIntegrityMark handle routed and non-routed URLs', async () => {
	const { markIntegrity, withIntegrityMark, splitIntegrityMark } =
		await loadModule();
	const dir = '/stomp/k1/';
	const routed = 'https://proxy.test/stomp/k1/js/abc';
	const marked = markIntegrity(routed, 'sha256-ab+/cd==', dir);
	assert.equal(marked, 'https://proxy.test/stomp/k1/js;sri=256-ab-_cd/abc');
	// Already marked URL is unchanged.
	assert.equal(markIntegrity(marked, 'sha512-zzzz', dir), marked);
	// Non-routed and data: URLs are unchanged.
	assert.equal(
		withIntegrityMark('data:text/javascript,1', ';sri=256-aa', dir),
		'data:text/javascript,1',
	);
	assert.equal(
		withIntegrityMark('https://other.test/foo/bar', ';sri=256-aa', dir),
		'https://other.test/foo/bar',
	);
	assert.deepEqual(splitIntegrityMark('js;sri=256-ab-_cd'), [
		'js',
		'256-ab-_cd',
	]);
	assert.deepEqual(splitIntegrityMark('js'), ['js', '']);
});
