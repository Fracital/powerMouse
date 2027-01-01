import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadTargetAllows() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const ctxSrc = readFileSync(
		`${rootDir}/src/inject/dom/modules/Context.ts`,
		'utf8',
	);
	const start = ctxSrc.indexOf('\ttargetAllows(args: unknown[]');
	assert.ok(start > 0, 'targetAllows not found');
	const end = ctxSrc.indexOf('\n\t}', start);
	assert.ok(end > start, 'end of targetAllows not found');
	const method = ctxSrc.slice(start, end + 3);
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const methodJs = ts.transpileModule(
		`class H { constructor(c) { this.client = c; }\n${method}\n}`,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function(
		'fastCanonicalOrigin',
		'withStack',
		'invalidTargetOrigin',
		`${methodJs}; return H;`,
	)(
		exports.fastCanonicalOrigin,
		(e) => e,
		(_g, target) => new SyntaxError(`Invalid target origin '${target}'`),
	);
}

test('Context.targetAllows reuses fastCanonicalOrigin for string and options targets with fallback and errors', () => {
	const H = loadTargetAllows();
	const clientKey = '$stomp$client';
	const h = new H({
		names: { client: clientKey },
		origin: 'https://sender.example',
		global: globalThis,
	});
	const receiver = {
		[clientKey]: {
			origin: 'https://target.example',
		},
	};

	// wildcard
	assert.equal(h.targetAllows(['hi', '*'], receiver), true);

	// canonical match & mismatch
	assert.equal(
		h.targetAllows(['hi', 'https://target.example'], receiver),
		true,
	);
	assert.equal(
		h.targetAllows(['hi', 'https://target.example/path'], receiver),
		true,
	);
	assert.equal(
		h.targetAllows(['hi', 'https://other.example'], receiver),
		false,
	);

	// options object form
	assert.equal(
		h.targetAllows(
			['hi', { targetOrigin: 'https://target.example' }],
			receiver,
		),
		true,
	);

	// non-canonical fallback through new URL(target).origin
	assert.equal(
		h.targetAllows(['hi', 'HTTPS://TARGET.EXAMPLE:443'], receiver),
		true,
	);

	// invalid targetOrigin throws SyntaxError
	assert.throws(
		() => h.targetAllows(['hi', 'not a url'], receiver),
		(err) => err instanceof SyntaxError && /not a url/.test(err.message),
	);
});

test('Context.canonicalOriginEnd rejects leading/trailing hyphens and xn-- punycode labels', () => {
	const ctxSrc = readFileSync(
		`${rootDir}/src/inject/dom/modules/Context.ts`,
		'utf8',
	);
	const start = ctxSrc.indexOf('function canonicalOriginEnd(');
	assert.ok(start > 0, 'canonicalOriginEnd not found');
	const end = ctxSrc.indexOf('\n}', start);
	assert.ok(end > start, 'end of canonicalOriginEnd not found');
	const fnJs = ts.transpileModule(ctxSrc.slice(start, end + 2), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const canonicalOriginEnd = new Function(
		`${fnJs}; return canonicalOriginEnd;`,
	)();

	assert.equal(canonicalOriginEnd('https://example.com/a'), 19);
	assert.equal(canonicalOriginEnd('https://sub-1.example.com/'), 25);
	assert.equal(canonicalOriginEnd('https://-bad.example.com/'), -1);
	assert.equal(canonicalOriginEnd('https://bad-.example.com/'), -1);
	assert.equal(canonicalOriginEnd('https://example.com-/'), -1);
	assert.equal(canonicalOriginEnd('https://xn--bcher-kva.example/'), -1);
	assert.equal(canonicalOriginEnd('https://sub.xn--bcher-kva.example/'), -1);
});
