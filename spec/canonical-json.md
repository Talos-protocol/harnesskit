# Canonical JSON and hashing

All three implementations must produce **identical bytes** for identical values. We follow RFC 8785 (JCS):

1. **Objects:** keys sorted by their UTF-16 code units, ascending. No duplicate keys.
2. **Whitespace:** none.
3. **Strings:** UTF-8 output. Escape `"` as `\"`, `\` as `\\`, and code points below U+0020 as `\b \f \n \r \t` where those exist, else `\u00XX` with **lowercase** hex. Every other character is written literally (no `\u` escaping of non-ASCII).
4. **Numbers:** ECMAScript `Number.prototype.toString` form: integers without a decimal point; shortest round-trip digits; exponent form only when the decimal exponent is `>= 21` or `< -6`, written `1e+21` / `1e-7` (no leading zeros in the exponent). `-0` is written `0`. NaN and Infinity are invalid.
5. **Literals:** `true`, `false`, `null`.

`hash(value) = lowercase hex sha256 of canonical(value)`.

`spec/examples/jcs-vectors.json` holds test vectors every implementation runs in CI.
