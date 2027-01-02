//! `node:assert` implementation (loose + strict assertions).

use regex::Regex;

use crate::value::JsVal;

pub fn assertion_error(msg: &str) -> String {
	let mut out = String::with_capacity(32 + msg.len());
	out.push_str("AssertionError [ERR_ASSERTION]: ");
	out.push_str(msg);
	out
}

pub fn make_assertion_error(
	message: &str,
	actual: JsVal,
	expected: JsVal,
	operator: &str,
	generated: bool,
) -> JsVal {
	JsVal::obj_from_pairs([
		("name", JsVal::Str("AssertionError".to_owned())),
		("code", JsVal::Str("ERR_ASSERTION".to_owned())),
		("message", JsVal::Str(message.to_owned())),
		("generatedMessage", JsVal::Bool(generated)),
		("actual", actual),
		("expected", expected),
		("operator", JsVal::Str(operator.to_owned())),
	])
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	let a = args.first().unwrap_or(&JsVal::Undefined);
	let b = args.get(1).unwrap_or(&JsVal::Undefined);
	let msg = || args.get(2).map(JsVal::as_str_lossy);

	match method {
		"ok" | "assert" => {
			if !a.is_truthy() {
				let m = args.get(1).map(JsVal::as_str_lossy).unwrap_or_else(|| {
					let ai = a.inspect(2, 0);
					let mut out = String::with_capacity(43 + ai.len());
					out.push_str("The expression evaluated to a falsy value: ");
					out.push_str(&ai);
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"strictEqual" => {
			if !a.deep_strict_equal(b) {
				let m = msg().unwrap_or_else(|| {
					let ai = a.inspect(2, 0);
					let bi = b.inspect(2, 0);
					let mut out = String::with_capacity(48 + ai.len() + bi.len());
					out.push_str("Expected values to be strictly equal:\n+ ");
					out.push_str(&ai);
					out.push_str("\n- ");
					out.push_str(&bi);
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"notStrictEqual" => {
			if a.deep_strict_equal(b) {
				let m = msg().unwrap_or_else(|| {
					let bi = b.inspect(2, 0);
					let mut out = String::with_capacity(47 + bi.len());
					out.push_str("Expected \"actual\" not to be strictly equal to: ");
					out.push_str(&bi);
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"equal" => {
			if !a.loose_equal(b) {
				let m = msg().unwrap_or_else(|| {
					let ai = a.inspect(2, 0);
					let bi = b.inspect(2, 0);
					let mut out = String::with_capacity(4 + ai.len() + bi.len());
					out.push_str(&ai);
					out.push_str(" == ");
					out.push_str(&bi);
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"notEqual" => {
			if a.loose_equal(b) {
				let m = msg().unwrap_or_else(|| {
					let ai = a.inspect(2, 0);
					let bi = b.inspect(2, 0);
					let mut out = String::with_capacity(4 + ai.len() + bi.len());
					out.push_str(&ai);
					out.push_str(" != ");
					out.push_str(&bi);
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"deepStrictEqual" | "deepEqual" => {
			if !a.deep_strict_equal(b) {
				let m = msg().unwrap_or_else(|| {
					let ai = a.inspect(2, 0);
					let bi = b.inspect(2, 0);
					let mut out = String::with_capacity(53 + ai.len() + bi.len());
					out.push_str("Expected values to be strictly deep-equal:\n+ ");
					out.push_str(&ai);
					out.push_str("\n- ");
					out.push_str(&bi);
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"notDeepStrictEqual" | "notDeepEqual" => {
			if a.deep_strict_equal(b) {
				let m = msg().unwrap_or_else(|| "Expected \"actual\" not to be strictly deep-equal".to_owned());
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"match" => {
			let s = a.as_str_lossy();
			let pat = b.as_str_lossy();
			let re = Regex::new(&pat).map_err(|e| {
				let es = e.to_string();
				let mut msg = String::with_capacity(17 + es.len());
				msg.push_str("invalid pattern: ");
				msg.push_str(&es);
				assertion_error(&msg)
			})?;
			if !re.is_match(&s) {
				let m = msg().unwrap_or_else(|| {
					let mut out = String::with_capacity(49 + pat.len());
					out.push_str("The input did not match the regular expression /");
					out.push_str(&pat);
					out.push('/');
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"doesNotMatch" => {
			let s = a.as_str_lossy();
			let pat = b.as_str_lossy();
			let re = Regex::new(&pat).map_err(|e| {
				let es = e.to_string();
				let mut msg = String::with_capacity(17 + es.len());
				msg.push_str("invalid pattern: ");
				msg.push_str(&es);
				assertion_error(&msg)
			})?;
			if re.is_match(&s) {
				let m = msg().unwrap_or_else(|| {
					let mut out = String::with_capacity(38 + pat.len());
					out.push_str("The input was expected not to match /");
					out.push_str(&pat);
					out.push('/');
					out
				});
				return Err(assertion_error(&m));
			}
			Ok(JsVal::Undefined)
		}
		"fail" => {
			let m = if matches!(a, JsVal::Undefined) {
				"Failed".to_owned()
			} else {
				a.as_str_lossy()
			};
			Err(assertion_error(&m))
		}
		"ifError" => {
			if !matches!(a, JsVal::Null | JsVal::Undefined) {
				let ai = a.inspect(2, 0);
				let mut out = String::with_capacity(32 + ai.len());
				out.push_str("ifError got unwanted exception: ");
				out.push_str(&ai);
				return Err(out);
			}
			Ok(JsVal::Undefined)
		}
		other => Err(super::method_not_a_function("assert", other)),
	}
}
