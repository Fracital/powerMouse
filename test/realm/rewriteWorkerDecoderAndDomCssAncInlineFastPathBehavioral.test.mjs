import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('rewriteWorker hoists shared TextDecoder and domCss avoids duplicate Object.keys + spread for inherited inlineStyle', () => {
	const rw = readFileSync('src/rewriteWorker.ts', 'utf8');
	assert.equal(
		rw.match(/new TextDecoder\(\)/g)?.length,
		1,
		'expected one shared module-level TextDecoder in rewriteWorker.ts',
	);
	assert.ok(rw.includes('UTF8_DECODER.decode(bytes)'));

	const domCss = readFileSync('src/devtools/domains/domCss.ts', 'utf8');
	assert.ok(
		domCss.includes('const hasAncInline = Object.keys(ancInline).length > 0;'),
	);
	assert.ok(domCss.includes('inlineStyle: toCDPStyle(ancInline),'));
	assert.ok(!domCss.includes('...(Object.keys(ancInline).length > 0'));
});

test('domCss inherited entry shape matches spread reference with and without inline styles', () => {
	const buildOld = (ancInline, ancMatched) => {
		if (Object.keys(ancInline).length > 0 || ancMatched.length > 0) {
			return {
				...(Object.keys(ancInline).length > 0
					? { inlineStyle: { cssProperties: Object.keys(ancInline) } }
					: {}),
				matchedCSSRules: ancMatched,
			};
		}
		return null;
	};
	const buildNew = (ancInline, ancMatched) => {
		const hasAncInline = Object.keys(ancInline).length > 0;
		if (hasAncInline || ancMatched.length > 0) {
			return hasAncInline
				? {
						inlineStyle: { cssProperties: Object.keys(ancInline) },
						matchedCSSRules: ancMatched,
					}
				: { matchedCSSRules: ancMatched };
		}
		return null;
	};

	const cases = [
		[{}, []],
		[{ color: 'red' }, []],
		[{}, [{ matchingSelectors: [0] }]],
		[{ color: 'red', margin: '0' }, [{ matchingSelectors: [0] }]],
	];
	for (const [inline, matched] of cases) {
		assert.deepEqual(buildNew(inline, matched), buildOld(inline, matched));
	}
});
