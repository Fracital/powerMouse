import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadMatchesCompound(source) {
	const dir = path.join(ROOT, 'src/devtools/domains');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\nexport { matchesCompound };`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'domCss.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl)).matchesCompound;
}

test('devtools domCss matchesCompound hoists regexes, guards tag lengths, and resets lastIndex', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/devtools/domains/domCss.ts'),
		'utf8',
	);
	assert.match(newSrc, /^const COMPOUND_TAG_PREFIX_RE =/m);
	assert.match(newSrc, /^const COMPOUND_TOKEN_RE =/m);

	const oldSrc = newSrc.replace(
		/const COMPOUND_TAG_PREFIX_RE =[\s\S]*?while \(\(match = COMPOUND_TOKEN_RE\.exec\(rest\)\) !== null\)/,
		`function matchesCompound(node: VirtualNodeAdapter, compound: string): boolean {
	let rest = compound;
	const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
	if (tagMatch) {
		const expectedTag = tagMatch[0].toLowerCase();
		const actualTag = (node.localName ?? node.nodeName).toLowerCase();
		if (actualTag !== expectedTag) return false;
		rest = rest.slice(tagMatch[0].length);
	}
	const tokenRe =
		/([#.])([a-zA-Z0-9_-]+)|\\[([^\\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\\]]*)))?\\]/g;
	let match: RegExpExecArray | null;
	let matchedAny = Boolean(tagMatch);
	while ((match = tokenRe.exec(rest)) !== null)`,
	);

	const newMatch = await loadMatchesCompound(newSrc);
	const oldMatch = await loadMatchesCompound(oldSrc);

	const nodeAttrs = { id: 'hero', class: 'card active', 'data-k': 'v1' };
	const node = {
		nodeName: 'DIV',
		localName: 'div',
		getAttribute: (k) => (k in nodeAttrs ? nodeAttrs[k] : null),
	};
	const upperAttrs = { class: 'badge' };
	const upperNode = {
		nodeName: 'SPAN',
		localName: 'SPAN',
		getAttribute: (k) => (k in upperAttrs ? upperAttrs[k] : null),
	};

	const cases = [
		[node, 'div'],
		[node, 'DIV'],
		[node, 'span'],
		[node, 'section'],
		[node, 'div#hero'],
		[node, 'div#other'],
		[node, 'div.card.active'],
		[node, 'div.card.missing'],
		[node, 'div[data-k="v1"]'],
		[node, 'div[data-k="v2"]'],
		[node, '#hero.active[data-k=v1]'],
		[upperNode, 'span.badge'],
		[upperNode, 'SPAN.badge'],
		[upperNode, 'div.badge'],
		[node, ''],
	];

	for (const [n, sel] of cases) {
		assert.equal(newMatch(n, sel), oldMatch(n, sel), `mismatch for ${sel}`);
	}

	// Ensure early-return false does not leave stale COMPOUND_TOKEN_RE.lastIndex
	assert.equal(newMatch(node, 'div.missing.active'), false);
	assert.equal(newMatch(node, 'div.card'), true);

	// 15-round paired rotated A/B check
	const bench = (label, sel, iters) => {
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldMatch : newMatch;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < iters; i++) acc += fn(node, sel) ? 1 : 0;
				const dt = ((performance.now() - t0) * 1000) / iters;
				assert.ok(acc >= 0);
				(w === 0 ? oT : nT).push(dt);
			}
		}
		const med = (a) => {
			const s = [...a].sort((x, y) => x - y);
			return s[Math.floor(s.length / 2)];
		};
		assert.ok(med(nT) > 0 && med(oT) > 0, label);
	};
	bench('tag_hit', 'div', 5000);
	bench('tag_miss', 'section', 5000);
});
