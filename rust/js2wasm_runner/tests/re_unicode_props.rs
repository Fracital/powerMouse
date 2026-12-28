use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "re_unicode_props.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn path_to_regexp_id_start_and_continue() {
	let logs = run(r#"
		// Reproduces path-to-regexp v8 lexer used by Notion
		const ID_START = /^[$_\p{ID_Start}]$/u;
		const ID_CONTINUE = /^[$\p{ID_Continue}]$/u;
		const PARAM_RE = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;

		console.log([
			ID_START.test("a"),
			ID_START.test("Z"),
			ID_START.test("$"),
			ID_START.test("_"),
			ID_START.test("0"),
			ID_START.test("-"),
			ID_START.test("{"),
			ID_START.test("}"),
			ID_CONTINUE.test("a"),
			ID_CONTINUE.test("9"),
			ID_CONTINUE.test("_"),
			ID_CONTINUE.test("$"),
			ID_CONTINUE.test("-"),
			ID_CONTINUE.test(" "),
			PARAM_RE.test("pageId"),
			PARAM_RE.test("id_1"),
			PARAM_RE.test("$foo2"),
			PARAM_RE.test("1bad"),
			PARAM_RE.test("bad-name"),
		].join(","));
	"#);
	assert_eq!(
		logs,
		vec!["true,true,true,true,false,false,false,false,true,true,true,true,false,false,true,true,true,false,false"]
	);
}

#[test]
fn standalone_and_quantified_unicode_props() {
	let logs = run(r#"
		const reIdent = /^\p{ID_Start}\p{ID_Continue}*$/u;
		const reNonLetter = /^\P{L}+$/u;
		const reUpper = /^\p{Lu}+$/u;
		const reLower = /^\p{Ll}+$/u;
		const reNum = /^\p{N}+$/u;
		const reHex = /^\p{ASCII_Hex_Digit}+$/u;
		const reHexShort = /^\p{AHex}+$/u;
		const reSpace = /^\p{White_Space}+$/u;
		const rePunct = /^\p{P}+$/u;
		const reSym = /^\p{S}+$/u;
		const reAscii = /^\p{ASCII}+$/u;
		const reNonAscii = /^\P{ASCII}+$/u;

		console.log([
			reIdent.test("hello_123"),
			reIdent.test("123hello"),
			reNonLetter.test("123-!"),
			reNonLetter.test("12a3"),
			reUpper.test("ABC"),
			reUpper.test("ABc"),
			reLower.test("abc"),
			reLower.test("abC"),
			reNum.test("0123456789"),
			reNum.test("12a"),
			reHex.test("deadBEEF09"),
			reHex.test("deadG"),
			reHexShort.test("cafe01"),
			reSpace.test(" \t\n\r"),
			reSpace.test(" a "),
			rePunct.test("!.,;:-"),
			rePunct.test("a!"),
			reSym.test("$+<=>^`|~"),
			reSym.test("a$"),
			reAscii.test("Hello 123!"),
			reAscii.test("café"),
			reNonAscii.test("é"),
			reNonAscii.test("a"),
		].join(","));
	"#);
	assert_eq!(
		logs,
		vec!["true,false,true,false,true,false,true,false,true,false,true,false,true,true,false,true,false,true,false,true,false,true,false"]
	);
}

#[test]
fn prefixed_non_ascii_and_unknown_props() {
	let logs = run(r#"
		const gcLetter = /^\p{General_Category=Letter}+$/u;
		const gcShort = /^\p{gc=Nd}+$/u;
		const scLatin = /^\p{Script=Latin}+$/u;
		const scShort = /^\p{sc=Latin}+$/u;
		const negClass = /^[^\p{N}]+$/u;
		const negPropInClass = /^[\P{N}]+$/u;
		const nonAsciiId = /^\p{ID_Start}\p{ID_Continue}*$/u;
		const unknownProp = /^[\p{NoSuchProp}]$/u;
		const unknownStandalone = /^\p{NoSuchProp}$/u;

		console.log([
			gcLetter.test("abcXYZ"),
			gcLetter.test("abc1"),
			gcShort.test("9876"),
			gcShort.test("9a"),
			scLatin.test("Hello"),
			scLatin.test("Hello1"),
			scShort.test("World"),
			negClass.test("abc-!"),
			negClass.test("ab1"),
			negPropInClass.test("abc-!"),
			negPropInClass.test("ab1"),
			nonAsciiId.test("café_1"),
			// Unknown property must not match literal 'p' or '{'
			unknownProp.test("p"),
			unknownProp.test("{"),
			unknownProp.test("N"),
			unknownStandalone.test("p"),
			unknownStandalone.test("{"),
		].join(","));
	"#);
	assert_eq!(
		logs,
		vec!["true,false,true,false,true,false,true,true,false,true,false,true,false,false,false,false,false"]
	);
}
