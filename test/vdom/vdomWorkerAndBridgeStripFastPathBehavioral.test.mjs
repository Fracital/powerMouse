import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const workerSrc = fs.readFileSync(
	path.resolve('src/vdom/vdomWorker.ts'),
	'utf8',
);
const ctrlStart = workerSrc.indexOf(
	'// eslint-disable-next-line no-control-regex\nconst ASCII_CTRL_TEST_RE =',
);
const ctrlEnd = workerSrc.indexOf('\nconst GLOBAL_ENV_ASSIGN_RE =');
assert.ok(
	ctrlStart >= 0 && ctrlEnd > ctrlStart,
	'stripAsciiControls not found',
);
const workerBuilt = esbuild.transformSync(
	`${workerSrc.slice(ctrlStart, ctrlEnd)}\nexport { stripAsciiControls };`,
	{ loader: 'ts', target: 'es2022' },
);
const { stripAsciiControls } = await import(
	`data:text/javascript;base64,${Buffer.from(workerBuilt.code).toString('base64')}`
);

const bridgeSrc = fs.readFileSync(
	path.resolve('src/vdom/WorkerDomBridge.ts'),
	'utf8',
);
const b64Start = bridgeSrc.indexOf('const ATOB_WS_STRIP_RE =');
const b64End = bridgeSrc.indexOf('\n\tif (cleaned.length % 4 === 1)');
assert.ok(b64Start >= 0 && b64End > b64Start, 'fallbackAtob strip not found');
const bridgeBuilt = esbuild.transformSync(
	`${bridgeSrc.slice(b64Start, b64End)}\n\treturn cleaned;\n}\nexport { fallbackAtob };`,
	{ loader: 'ts', target: 'es2022' },
);
const { fallbackAtob: stripAtobWs } = await import(
	`data:text/javascript;base64,${Buffer.from(bridgeBuilt.code).toString('base64')}`
);

test('vdomWorker stripAsciiControls removes ASCII controls and trims leading whitespace', () => {
	assert.equal(stripAsciiControls(''), '');
	assert.equal(
		stripAsciiControls('https://example.com/a?b=1'),
		'https://example.com/a?b=1',
	);
	assert.equal(
		stripAsciiControls('  \t\njava\x00script\x7f:alert(1)'),
		'javascript:alert(1)',
	);
	assert.equal(stripAsciiControls('\x00\x01\x1f\x7f  hi  '), 'hi  ');
});

test('WorkerDomBridge fallbackAtob strips only ASCII HTML whitespace', () => {
	assert.equal(stripAtobWs(''), '');
	assert.equal(stripAtobWs('YWJjZA=='), 'YWJjZA==');
	assert.equal(stripAtobWs(' a\tb\nc\fd\re\vf '), 'abcde\vf');
	assert.equal(stripAtobWs('QUJD\n  \t'.repeat(16)), 'QUJD'.repeat(16));
});
