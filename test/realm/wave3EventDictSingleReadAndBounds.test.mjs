import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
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

test('Wave3 Animation/Transition/SecurityPolicyViolation events single-read getters and clamp uint fields', async () => {
	const {
		VirtualAnimationEvent,
		VirtualTransitionEvent,
		VirtualSecurityPolicyViolationEvent,
	} = await loadModule();

	let animReads = 0;
	const anim = new VirtualAnimationEvent('animationstart', {
		get animationName() {
			animReads += 1;
			return 'fade';
		},
		get elapsedTime() {
			animReads += 1;
			return 1.5;
		},
		get pseudoElement() {
			animReads += 1;
			return '::before';
		},
	});
	assert.equal(animReads, 3);
	assert.equal(anim.animationName, 'fade');
	assert.equal(anim.elapsedTime, 1.5);
	assert.equal(anim.pseudoElement, '::before');

	let transReads = 0;
	const trans = new VirtualTransitionEvent('transitionend', {
		get propertyName() {
			transReads += 1;
			return 'opacity';
		},
		get elapsedTime() {
			transReads += 1;
			return 0.25;
		},
		get pseudoElement() {
			transReads += 1;
			return '';
		},
	});
	assert.equal(transReads, 3);
	assert.equal(trans.propertyName, 'opacity');
	assert.equal(trans.elapsedTime, 0.25);

	let cspReads = 0;
	const csp = new VirtualSecurityPolicyViolationEvent(
		'securitypolicyviolation',
		{
			get documentURI() {
				cspReads += 1;
				return 'https://example.com/';
			},
			get statusCode() {
				cspReads += 1;
				return Number.NaN;
			},
			get lineNumber() {
				cspReads += 1;
				return Number.POSITIVE_INFINITY;
			},
			get columnNumber() {
				cspReads += 1;
				return -5;
			},
		},
	);
	assert.equal(cspReads, 4);
	assert.equal(csp.documentURI, 'https://example.com/');
	assert.equal(csp.statusCode, 0);
	assert.equal(csp.lineNumber, 0);
	assert.equal(csp.columnNumber, 0);
});
