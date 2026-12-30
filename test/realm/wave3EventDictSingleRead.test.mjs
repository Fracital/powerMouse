import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWave3() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('wave3 event constructors read init dictionary getters once', async () => {
	const mod = await loadWave3();
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const anim = new mod.VirtualAnimationEvent(
		'animationstart',
		Object.defineProperties(
			{},
			{
				animationName: track('animationName', 'fade'),
				elapsedTime: track('elapsedTime', 1.5),
				pseudoElement: track('pseudoElement', '::before'),
			},
		),
	);
	assert.equal(anim.animationName, 'fade');
	assert.equal(anim.elapsedTime, 1.5);
	assert.equal(anim.pseudoElement, '::before');

	const trans = new mod.VirtualTransitionEvent(
		'transitionend',
		Object.defineProperties(
			{},
			{
				propertyName: track('propertyName', 'opacity'),
				elapsedTime: track('transElapsed', 0.25),
				pseudoElement: track('transPseudo', '::after'),
			},
		),
	);
	assert.equal(trans.propertyName, 'opacity');
	assert.equal(trans.elapsedTime, 0.25);
	assert.equal(trans.pseudoElement, '::after');

	const csp = new mod.VirtualSecurityPolicyViolationEvent(
		'securitypolicyviolation',
		Object.defineProperties(
			{},
			{
				documentURI: track('documentURI', 'https://a.test/'),
				statusCode: track('statusCode', 200),
				lineNumber: track('lineNumber', 12),
				columnNumber: track('columnNumber', 4),
			},
		),
	);
	assert.equal(csp.documentURI, 'https://a.test/');
	assert.equal(csp.statusCode, 200);
	assert.equal(csp.lineNumber, 12);
	assert.equal(csp.columnNumber, 4);

	for (const [key, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${key}`);
	}
});
