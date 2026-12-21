"""Provenance checks behind Tier 1/2 attestations (docs/01 §6): PDF digital
signatures (pyhanko) and VCF authenticity heuristics (Ti/Tv, het/hom, depth).
Both read the encrypted blob through the loopback range proxy.
"""
from __future__ import annotations

import io
from typing import Any

from .omics_engine import _Qc, iter_variants, read_header
from .remote import RangeFile
from .rpc_server import Unavailable, method


@method("provenance.verify_pdf_signature")
def verify_pdf_signature(p: dict[str, Any]) -> dict[str, Any]:
    try:
        from pyhanko_certvalidator import CertificateValidator, ValidationContext
        from pyhanko.sign import validation
    except ImportError as exc:  # pragma: no cover
        raise Unavailable("pyhanko is not installed") from exc

    with RangeFile(p["range_url"], p.get("token")) as rf:
        data = rf.read_all(256 * 1024 * 1024)
    if not data.startswith(b"%PDF"):
        return {"signed": False, "valid": False, "signatureCount": 0, "reason": "not a PDF document"}
    from pyhanko.pdf_utils.reader import PdfFileReader

    reader = PdfFileReader(io.BytesIO(data))
    try:
        signatures = validation.enumerate_sig_fields(reader, filled=True)
    except Exception as exc:
        return {"signed": False, "valid": False, "signatureCount": 0, "reason": f"signature enumeration failed: {exc}"}
    if not signatures:
        return {"signed": False, "valid": False, "signatureCount": 0, "reason": "no signature fields"}
    result: dict[str, Any] = {"signed": True, "valid": True, "signatureCount": len(signatures)}
    vc = ValidationContext(allow_fetching=True, allow_sha1=False)
    for field in signatures:
        try:
            status = validation.validate_pdf_signature(reader, field, validation_context=vc)
            trusted = status.trusted  # type: ignore[attr-defined]
            intact = status.intact  # type: ignore[attr-defined]
            result["valid"] = bool(result["valid"] and intact and trusted)
            result["digestMatches"] = bool(intact)
            result["chainTrusted"] = bool(trusted)
            cert = status.signing_cert  # type: ignore[attr-defined]
            if cert is not None:
                try:
                    from asn1crypto import x509

                    name = cert.subject.human_friendly
                except Exception:
                    name = None
                result["signerCn"] = name
                try:
                    result["issuerCn"] = cert.issuer.human_friendly
                except Exception:
                    pass
        except Exception as exc:
            result["valid"] = False
            result.setdefault("reason", f"validation error: {exc}")
    return result


@method("provenance.vcf_authenticity")
def vcf_authenticity(p: dict[str, Any]) -> dict[str, Any]:
    """Plausibility of a real germline call set: Ti/Tv ≈ 2.0 (WGS) / 2.8–3.3 (exome), het:hom ≈ 1.5–2, depth present."""
    max_variants = int(p.get("max_variants") or 300_000)
    qc = _Qc()
    reasons: list[str] = []
    with RangeFile(p["range_url"], p.get("token")) as rf:
        header, is_bcf = read_header(rf)
        for rec in iter_variants(rf):
            qc.add(rec)
            if qc.n >= max_variants:
                break
    metrics = qc.as_dict()
    plausible = True
    if qc.n < 50:
        plausible = False
        reasons.append(f"only {qc.n} variants — not a genome-wide call set")
    ti_tv = metrics["tiTv"]
    if ti_tv is not None and not (1.8 <= ti_tv <= 3.5):
        plausible = False
        reasons.append(f"Ti/Tv {ti_tv} outside the expected 1.8–3.5 range")
    hh = metrics["hetHomRatio"]
    if hh is not None and not (1.0 <= hh <= 3.0):
        plausible = False
        reasons.append(f"het/hom {hh} outside the expected 1.0–3.0 range")
    if metrics["meanDepth"] is None:
        reasons.append("no read depth in FORMAT — genotypes cannot be verified")
    elif metrics["meanDepth"] < 10:
        plausible = False
        reasons.append(f"mean depth {metrics['meanDepth']}× is below 10×")
    return {
        "plausible": plausible,
        "qc": {
            "tiTv": ti_tv,
            "hetHomRatio": hh,
            "meanDepth": metrics["meanDepth"],
            "snpCount": qc.snps,
            "indelCount": qc.indels,
            "meanQual": metrics["meanQual"],
            "reasons": reasons,
        },
    }
