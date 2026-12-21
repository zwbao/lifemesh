# /// script
# requires-python = ">=3.12"
# dependencies = ["openapi-spec-validator==0.9.0"]
# ///
"""Independent conformance check for the public v1 test vectors. No credentials or live endpoints."""

import hashlib
import json
import unicodedata
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate

ROOT = Path(__file__).parent / "v1"
formats = FormatChecker()


@formats.checks("lifemesh-public-column")
def public_column(value):
    return not isinstance(value, str) or all(
        unicodedata.category(c)[0] in "LN" or c in "_ .%()[]/-" for c in value
    )


def digest(value):
    compact = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(compact.encode("utf-8")).hexdigest()


def check_identity(vector):
    signal = vector["signal"]
    marker, context, unit, source = (signal[k] for k in ("marker", "context", "unit", "source"))
    layout = signal.get("layout")
    if layout:
        roles = ("time", "column", "unitColumn", "methodColumn", "specimenColumn", "deviceColumn", "qualityColumn")
        mapping = {role: layout["mapping"][role] for role in roles if role in layout["mapping"]}
        layout = {"delimiter": layout["delimiter"], "decimal": layout["decimal"], "mapping": mapping}
        fields = sorted(mapping.values(), key=lambda name: name.encode("utf-16be"))
        demand = [marker, context, unit, source, layout["delimiter"], fields]
    else:
        demand = ["public", marker, context, source, unit]
    assert digest(demand) == vector["demand"]
    assert digest([marker, context, unit, source, layout]) == vector["recipe"]


def main():
    if not __debug__:
        raise RuntimeError("Run Python with assertions enabled")
    vectors = json.loads((ROOT / "vectors.json").read_text(encoding="utf-8"))
    document = json.loads((ROOT / "openapi.json").read_text(encoding="utf-8"))
    validate(document)
    schemas = document["components"]["schemas"]
    for schema in schemas.values():
        Draft202012Validator.check_schema(schema)
    problem = Draft202012Validator(schemas["TableProblem"], format_checker=formats)
    answer = Draft202012Validator(schemas["HostAnswer"], format_checker=formats)
    problem.validate(vectors["problem"])
    answer.validate(vectors["answer"])
    problem.validate({**vectors["problem"], "fields": ["计步数", "Größe", "計測時刻", "Model [2]", "Δvalue"]})
    assert not problem.is_valid({**vectors["problem"], "private": []})
    assert not problem.is_valid({**vectors["problem"], "fields": ["计步数", "时刻", "method", "owner@site"]})
    assert not answer.is_valid({**vectors["answer"], "js": "code"})
    for vector in vectors["examples"]:
        check_identity(vector)
    print(json.dumps({"pythonSchemas": len(schemas), "pythonExamples": len(vectors["examples"]),
                      "shapeTests": 6, "interop": True}))


if __name__ == "__main__":
    main()
