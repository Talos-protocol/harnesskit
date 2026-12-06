import json

import pytest

from harnesskit.conformance.runner import CONFORMANCE_DIR
from harnesskit.jcs import canonicalize, sha256_hex
from harnesskit.tool import truncate_code_points

VECTORS = json.loads((CONFORMANCE_DIR.parent / "spec/examples/jcs-vectors.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("v", VECTORS, ids=[v["name"] for v in VECTORS])
def test_jcs_vectors(v):
    c = canonicalize(json.loads(v["input"]))
    assert c == v["canonical"]
    assert sha256_hex(c) == v["sha256"]


def test_jcs_rejects_non_finite():
    with pytest.raises(ValueError):
        canonicalize({"x": float("nan")})


def test_truncation_counts_code_points():
    assert truncate_code_points("😀😀😀", 2) == "😀😀\n[truncated: 1 more characters]"
