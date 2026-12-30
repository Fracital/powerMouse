import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const vaultUi = fs.readFileSync('demo/public/pm/vault-ui.js', 'utf8');
const themeJs = fs.readFileSync('demo/public/pm/theme.js', 'utf8');

test('vault-ui guards TOTP ring arc fraction against zero period and NaN', () => {
	const idx = vaultUi.indexOf('const rawFrac =');
	assert.ok(idx !== -1, 'expected rawFrac guard in vault-ui.js');
	const slice = vaultUi.slice(idx, idx + 200);
	assert.ok(
		slice.includes('res.period > 0 ? res.remainingSeconds / res.period : 0') &&
			slice.includes('Number.isFinite(rawFrac)'),
		'expected finite and positive-period guard on TOTP arc fraction',
	);
});

test('theme.js round() guards NaN and non-finite inputs', () => {
	const idx = themeJs.indexOf('const round = (x) =>');
	assert.ok(idx !== -1, 'expected round helper in theme.js');
	const slice = themeJs.slice(idx, idx + 120);
	assert.ok(
		slice.includes('Number.isFinite(x)') &&
			slice.includes('Math.min(255, Math.max(0, Math.round(x))) : 0'),
		'expected finite guard in theme.js round()',
	);
});
