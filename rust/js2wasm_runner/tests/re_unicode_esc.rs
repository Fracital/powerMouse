use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "re_unicode_esc.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn surrogate_ranges_do_not_match_ascii_or_json() {
	let logs = run(r#"
		const illFormed = /[\uD800-\uDFFF]/g;
		const low = /^[\uD800-\uDBFF]$/;
		const hi = /^[\uDC00-\uDFFF]$/;
		const singleHigh = /\uD800/;
		const singleNonLatin = /\u0141/;

		const samples = ['{"a":1,"b":"x"}', '[1,2]', '"hello"'];
		const results = [];
		for (const s of samples) {
			results.push(s.match(illFormed) === null);
			results.push(illFormed.test(s));
			illFormed.lastIndex = 0;
		}
		results.push(low.test('{'), low.test('}'), low.test('A'), low.test('\x00'));
		results.push(hi.test('{'), hi.test('}'), hi.test('A'), hi.test('\x00'));
		results.push(singleHigh.test('\x00'), singleNonLatin.test('A'));
		console.log(results.join(','));
	"#);
	assert_eq!(
		logs,
		vec!["true,false,true,false,true,false,false,false,false,false,false,false,false,false,false,false"]
	);
}

#[test]
fn ascii_and_latin1_unicode_escapes_still_match() {
	let logs = run(r#"
		const reA = /\u0041/;
		const reLBrace = /\u007b/;
		const reUpper = /^[\u0041-\u005A]+$/;
		const reLatin1 = /[\u00E0-\u00FF]/;
		const reHighBytes = /^[\u0080-\u00FF]+$/;

		console.log([
			reA.test('A'),
			reA.test('B'),
			reLBrace.test('{'),
			reLBrace.test('}'),
			reUpper.test('AZ'),
			reUpper.test('HELLO'),
			reUpper.test('Hello'),
			reUpper.test('@'),
			reUpper.test('['),
			// UTF-8 byte-level regex: 0xE0..=0xFF matches lead bytes (e.g. 0xE0 in \u0800, 0xE2 in €)
			reLatin1.test('\u0800'),
			reLatin1.test('€'),
			reLatin1.test(String.fromCharCode(0xDF)),
			reLatin1.test('a'),
			reHighBytes.test(String.fromCharCode(0xE0, 0xE9, 0xFF)),
			reHighBytes.test('a'),
		].join(','));
	"#);
	assert_eq!(
		logs,
		vec!["true,false,true,false,true,true,false,false,false,true,true,false,false,true,false"]
	);
}

#[test]
fn core_js_fix_ill_formed_leaves_json_stringify_intact() {
	let logs = run(r#"
		const illFormed = /[\uD800-\uDFFF]/g;
		const low = /^[\uD800-\uDBFF]$/;
		const hi = /^[\uDC00-\uDFFF]$/;
		function fixIllFormed(match, offset, string) {
			const prev = string.charAt(offset - 1);
			const next = string.charAt(offset + 1);
			if ((low.test(match) && !hi.test(next)) || (hi.test(match) && !low.test(prev))) {
				return '\\u' + match.charCodeAt(0).toString(16);
			}
			return match;
		}

		const json = JSON.stringify({ a: 1, b: 'x' });
		const fixed = json.replace(illFormed, fixIllFormed);
		console.log(json);
		console.log(fixed);
		console.log(fixed === '{"a":1,"b":"x"}');
	"#);
	assert_eq!(
		logs,
		vec![r#"{"a":1,"b":"x"}"#, r#"{"a":1,"b":"x"}"#, "true"]
	);
}
