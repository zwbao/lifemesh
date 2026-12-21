"""Offline demonstrations using abridged marker tables.

Complete toy inputs can exercise the deterministic calculations. They cannot
establish a personal diagnosis, a prescribing recommendation or clinical risk.
The personal research workflow must not use this panel or persist its output.
"""
from __future__ import annotations

from datetime import date
import math
import re
from typing import Any

from .genomics import ACMG_SF_GENES, VcfHeader, detect_reference_genome, parse_vcf_line
from .remote import fetch_all
from .research_knowledge import AIM_PANEL, CLINVAR_SNAPSHOT, PGS_DEMO, POPS, SNAPSHOT_VERSION, ClinvarEntry, gene_phenotype, normal_cdf

# ---------------------------------------------------------------------------
# Star alleles: rsid -> (gene, allele, function, activity value)
# function: normal | decreased | no | increased | uncertain
# ---------------------------------------------------------------------------

STAR_ALLELES: dict[str, tuple[str, str, str, float]] = {
    "rs4244285": ("CYP2C19", "*2", "no", 0.0),
    "rs4986894": ("CYP2C19", "*3", "no", 0.0),
    "rs28608440": ("CYP2C19", "*4", "no", 0.0),
    "rs12248560": ("CYP2C19", "*17", "increased", 1.5),
    "rs3892097": ("CYP2D6", "*4", "no", 0.0),
    "rs5030867": ("CYP2D6", "*3", "no", 0.0),
    "rs5030655": ("CYP2D6", "*6", "no", 0.0),
    "rs1065852": ("CYP2D6", "*10", "decreased", 0.25),
    "rs28371725": ("CYP2D6", "*41", "decreased", 0.5),
    "rs16947": ("CYP2D6", "*2", "normal", 1.0),  # R296C; with S486T it tags *2, with *10 markers it is subsumed
    "rs1799852": ("CYP2C9", "*2", "decreased", 0.5),
    "rs1057910": ("CYP2C9", "*3", "no", 0.0),
    "rs776746": ("CYP3A5", "*3", "no", 0.0),
    "rs4149056": ("SLCO1B1", "*5", "decreased", 0.5),
    "rs2306283": ("SLCO1B1", "*2", "increased", 1.5),
    "rs9923231": ("VKORC1", "-1639A", "decreased", 0.5),
    "rs3918290": ("DPYD", "*2A", "no", 0.0),
    "rs55886062": ("DPYD", "*13", "no", 0.0),
    "rs67376798": ("DPYD", "*5", "decreased", 0.5),
    "rs75017182": ("DPYD", "HapB3", "no", 0.0),
    "rs1800462": ("TPMT", "*2", "no", 0.0),
    "rs1142345": ("TPMT", "*3C", "no", 0.0),
    "rs1800460": ("TPMT", "*3B", "decreased", 0.5),
    "rs116855232": ("NUDT15", "*3", "no", 0.0),
    "rs887829": ("UGT1A1", "*28", "decreased", 0.5),  # proxy for the TA7 repeat
    "rs4148323": ("UGT1A1", "*6", "no", 0.0),
    "rs3745274": ("CYP2B6", "*6", "decreased", 0.5),
    "rs28399499": ("CYP2B6", "*18", "no", 0.0),
    "rs2108622": ("CYP4F2", "*3", "decreased", 0.5),
    "rs35599367": ("CYP3A4", "*22", "decreased", 0.5),
    "rs11572080": ("CYP2C8", "*2", "decreased", 0.5),
    "rs10509681": ("CYP2C8", "*3", "no", 0.0),
    "rs2231142": ("ABCG2", "Q141K", "decreased", 0.5),
    "rs1050828": ("G6PD", "Mediterranean", "no", 0.0),
    "rs1050829": ("G6PD", "Seattle", "decreased", 0.5),
    "rs12979860": ("IFNL3/4", "rs12979860-T", "uncertain", 0.0),
}

# The coding-strand allele that defines each variant (CPIC / PharmCAT allele
# definition table, abridged). VCF rows are plus-strand and genes sit on either
# strand, so a row is matched against the allele or its complement; the
# palindromic markers (A/T, C/G) carry an explicit plus-strand answer.
VARIANT_ALLELE: dict[str, str] = {
    "rs4244285": "A", "rs4986894": "A", "rs28608440": "G", "rs12248560": "T",
    "rs3892097": "A", "rs5030867": "del", "rs5030655": "del", "rs1065852": "C", "rs28371725": "A", "rs16947": "T",
    "rs1799852": "T", "rs1057910": "C", "rs776746": "G", "rs4149056": "C", "rs2306283": "G", "rs9923231": "A",
    "rs3918290": "A", "rs55886062": "T", "rs67376798": "G", "rs75017182": "G",
    "rs1800462": "C", "rs1142345": "G", "rs1800460": "A", "rs116855232": "G",
    "rs887829": "A", "rs4148323": "A", "rs3745274": "T", "rs28399499": "C", "rs2108622": "C", "rs35599367": "T",
    "rs11572080": "T", "rs10509681": "G", "rs2231142": "A", "rs1050828": "T", "rs1050829": "A", "rs12979860": "T",
}
# Palindromic markers: the VCF ALT allele is the defining variant on the plus strand.
VCF_ALT_DEFINES = {"rs1065852", "rs116855232", "rs55886062", "rs75017182"}
_COMPLEMENT = str.maketrans("ACGT", "TGCA")


def _defining_copies(v: dict[str, Any], rsid: str) -> int | None:
    """How many copies of the allele-defining variant the genotype carries (None when the row cannot tell)."""
    if not re.fullmatch(r"[01][/|][01]", str(v.get("genotype"))):
        return None
    alt = _alt_copies(v.get("genotype", ""))
    ref = str(v.get("ref") or "").upper()
    alt_allele = str(v.get("alt") or "").upper()
    defining = VARIANT_ALLELE.get(rsid, "?")
    if defining == "del":
        return alt if len(ref) > len(alt_allele) else (2 - alt if len(alt_allele) > len(ref) else None)
    if rsid in VCF_ALT_DEFINES:
        return alt if alt_allele == defining else None
    complement = defining.translate(_COMPLEMENT)
    alt_matches = alt_allele in (defining, complement)
    ref_matches = ref in (defining, complement)
    if alt_matches and not ref_matches:
        return alt
    if ref_matches and not alt_matches:
        return 2 - alt
    return None


def _variant_key(v: dict[str, Any]) -> str:
    chrom = re.sub(r"^(chr|CHR)", "", str(v.get("chrom", "")))
    return f"{chrom}:{int(v['pos'])}:{v['ref']}:{v['alt']}"


# Snapshot keys are looked up without the `chr` prefix so `chr17:…` and `17:…` both resolve.
_SNAPSHOT_BY_NORMALISED_KEY: dict[str, str] = {re.sub(r"^(chr|CHR)", "", key): key for key in CLINVAR_SNAPSHOT if ":" in key}


def _snapshot_entry(v: dict[str, Any]) -> ClinvarEntry | None:
    """An rsID alone is not an allele-specific match. Require the complete coordinate key."""
    key = _SNAPSHOT_BY_NORMALISED_KEY.get(_variant_key(v))
    entry = CLINVAR_SNAPSHOT.get(key) if key else None
    if entry and v.get("geneSymbol") and str(v["geneSymbol"]).upper() != entry.gene:
        return None
    if entry and v.get("rsid") in CLINVAR_SNAPSHOT and CLINVAR_SNAPSHOT[v["rsid"]] != entry:
        return None
    return entry


def _row_key(a: dict[str, Any]) -> str:
    """`chrom:pos:ref>alt` as the row was given (the `chr` prefix kept), for reports and hit lists."""
    return f"{a['chrom']}:{a['pos']}:{a['ref']}>{a['alt']}"


def _alt_copies(genotype: str) -> int:
    gt = str(genotype or "").replace("|", "/").split("/")
    return sum(1 for a in gt if a == "1")


def _load_variants(p: dict[str, Any]) -> list[dict[str, Any]]:
    """Variants arrive as rows, as VCF text, or through the loopback range proxy."""
    if p.get("ref_genome") != "GRCh38" or p.get("sample_index", 0) != 0:
        raise ValueError("a single GRCh38 sample is required")
    if sum(bool(p.get(k)) for k in ("variants", "vcf_text", "vcf_range_url")) != 1:
        raise ValueError("provide one variant source")
    if p.get("variants"):
        return [dict(v) for v in p["variants"]]
    text = p.get("vcf_text")
    if not text and p.get("vcf_range_url"):
        text = fetch_all(p["vcf_range_url"], p.get("token"), max_bytes=64 * 1024 * 1024).decode("utf-8", "replace")
    if not text:
        raise ValueError("research runner needs 'variants', 'vcf_text' or 'vcf_range_url'")
    header = VcfHeader([line for line in text.splitlines() if line.startswith("#")])
    build, evidence = detect_reference_genome(header.contigs, text)
    if header.sample_count != 1 or evidence.get("conflict") or build not in ("unknown", "GRCh38"):
        raise ValueError("inconsistent VCF assembly or sample count")
    out: list[dict[str, Any]] = []
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        try:
            rec = parse_vcf_line(line, int(p.get("sample_index") or 0))
        except (ValueError, IndexError):
            raise ValueError("invalid single-sample VCF") from None
        ann = rec.info or {}
        out.append({
            "chrom": rec.chrom, "pos": rec.pos, "ref": rec.ref, "alt": rec.alt, "genotype": rec.genotype, "rsid": rec.rsid,
            "readDepth": rec.read_depth, "genotypeQuality": rec.gq, "gnomadAfGlobal": _first_float(ann, ("gnomAD_AF", "gnomadAF")),
        })
    return out


def _first_float(info: dict[str, Any], keys: tuple[str, ...]) -> float | None:
    for key in keys:
        value = info.get(key)
        if value is None or value is True:
            continue
        try:
            return float(str(value).split(",")[0])
        except ValueError:
            continue
    return None


def _qc_pass(v: dict[str, Any]) -> tuple[bool, str | None]:
    """PRD filter: drop common low-confidence calls (DP < 10 or GQ < 20)."""
    dp = v.get("readDepth")
    gq = v.get("genotypeQuality")
    if not re.fullmatch(r"[01][/|][01]", str(v.get("genotype"))) or v.get("ref") == v.get("alt") or not all(
            re.fullmatch("[ACGT]+", str(v.get(field))) for field in ("ref", "alt")):
        return False, "incomplete_call"
    if type(dp) is not int or dp < 0:
        return False, "missing_depth"
    if dp < 10:
        return False, "low_depth"
    if gq is not None and (type(gq) not in (int, float) or not math.isfinite(gq) or gq < 20):
        return False, "low_gq"
    return True, None


def run_pharmcat(p: dict[str, Any]) -> dict[str, Any]:
    """Only demonstrate complete, unambiguous two-copy calls. No imputation or drug advice."""
    variants = _load_variants(p)
    wanted = {str(g).upper() for g in (p.get("genes") or [])}
    rows: dict[str, dict[str, Any]] = {}
    invalid: set[str] = set()
    for row in variants:
        rsid = row.get("rsid")
        if rsid not in STAR_ALLELES:
            continue
        gene = STAR_ALLELES[rsid][0]
        if wanted and gene not in wanted:
            continue
        if rsid in rows or not _qc_pass(row)[0] or (row.get("geneSymbol") and row["geneSymbol"] != gene):
            invalid.add(gene)
        rows[rsid] = row
    limitations = ["Abridged demonstration only. No copy-number, haplotype or prescribing assessment."]
    calls: list[dict[str, Any]] = []
    for gene in sorted({STAR_ALLELES[rs][0] for rs in rows}):
        panel = [rs for rs, spec in STAR_ALLELES.items() if spec[0] == gene]
        copies = {rs: _defining_copies(rows[rs], rs) if rs in rows else None for rs in panel}
        if gene in invalid or gene == "CYP2D6" or any(value is None for value in copies.values()):
            limitations.append(f"{gene}: incomplete, uncertain or unsupported marker data")
            continue
        defining = [rs for rs in panel if copies[rs]]
        if len(defining) != 1 or copies[defining[0]] != 2:
            limitations.append(f"{gene}: the data do not identify both alleles")
            continue
        _, allele, function, activity = STAR_ALLELES[defining[0]]
        phenotype, _ = gene_phenotype(gene, [function, function], 2 * activity)
        calls.append({"gene": gene, "diplotype": [f"{allele}/{allele}"], "phenotype": phenotype,
                      "cpicLevel": "none", "recommendations": []})
    return {"status": "ok" if calls else "unavailable", "geneCalls": calls,
            "phenotypes": [{"gene": c["gene"], "phenotype": c["phenotype"]} for c in calls],
            "version": "abridged marker demo", "limitations": limitations, "message": limitations[0]}


def run_opencravat(p: dict[str, Any]) -> dict[str, Any]:
    """Local annotation snapshot: ClinVar classification + stars, ACMG SF flag, QC filter."""
    variants = _load_variants(p)
    genes_wanted = {str(g).upper() for g in (p.get("genes") or [])}
    annotations: list[dict[str, Any]] = []
    filtered = 0
    for v in variants:
        entry = _snapshot_entry(v)
        gene = (str(v.get("geneSymbol") or "").upper() or (entry.gene if entry else ""))
        if genes_wanted and gene not in genes_wanted:
            continue
        ok, reason = _qc_pass(v)
        acmg_sf = gene in ACMG_SF_GENES
        pathogenic = bool(ok and _alt_copies(v.get("genotype", "")) and entry and
                          entry.clinsig.lower().replace("_", " ") in ("pathogenic", "likely pathogenic", "pathogenic/likely pathogenic"))
        if not ok:
            filtered += 1
        annotations.append({
            "chrom": v["chrom"], "pos": v["pos"], "ref": v["ref"], "alt": v["alt"], "rsid": v.get("rsid"), "geneSymbol": gene or None,
            "hgvsC": v.get("hgvsC"), "hgvsP": v.get("hgvsP"), "consequence": v.get("consequence"),
            "clinvarClnsig": entry.clinsig if entry else "not in local snapshot", "clinvarReviewStars": entry.stars if entry else None, "clinvarId": None,
            "clinvarReviewDate": entry.review_date if entry else None, "condition": entry.condition if entry else None,
            "gnomadAfGlobal": v.get("gnomadAfGlobal"), "gnomadAfPopmax": v.get("gnomadAfPopmax"), "caddPhred": v.get("caddPhred"), "revelScore": None, "spliceAiScore": None,
            "acmgSfGene": acmg_sf, "isPathogenicOrLikely": pathogenic, "qcFiltered": reason if not ok else None, "snapshot": SNAPSHOT_VERSION,
        })
    hits = sorted({f"{a['geneSymbol']}:{a['rsid'] or _row_key(a)}" for a in annotations if a["acmgSfGene"] and a.get("isPathogenicOrLikely") and not a.get("qcFiltered")})
    return {"status": "ok", "annotations": annotations, "annotatorsRun": ["lifemesh.clinvar_snapshot", "lifemesh.acmg_sf_v3.3", "lifemesh.qc_filter(dp>=10,reported_gq>=20)"], "acmgSfHits": hits, "version": SNAPSHOT_VERSION, "qcFilteredCount": filtered, "message": "Abridged demo snapshot only. GQ is checked when reported. Full OpenCRAVAT, CADD, REVEL and SpliceAI were not run."}


def run_pgs(p: dict[str, Any]) -> dict[str, Any]:
    """Demonstration scores require complete panels. Never load caller-supplied filesystem paths."""
    if p.get("pgs_weights_path") is not None:
        raise ValueError("external weight paths are unsupported")
    variants = _load_variants(p)
    by_rsid: dict[str, dict[str, Any]] = {}
    excluded: set[str] = set()
    for v in variants:
        rsid = v.get("rsid")
        if not rsid:
            continue
        if rsid in by_rsid or not _qc_pass(v)[0]:
            excluded.add(rsid)
        by_rsid[rsid] = v
    for rsid in excluded:
        by_rsid.pop(rsid, None)
    panels = PGS_DEMO
    source = "lifemesh-demo-weights (illustrative only)"
    wanted = [str(x).upper() for x in (p.get("pgs_ids") or [])] or list(panels)
    reference = str(p.get("ancestry_self_report") or "").upper()
    ancestry = estimate_ancestry(by_rsid, reference) if reference in POPS else {
        "method": "no validated ancestry reference", "nearestPopulation": None, "projection": None}

    scores: list[dict[str, Any]] = []
    for pgs_id in wanted:
        match = next((k for k in panels if k.upper() == pgs_id), None)
        if not match:
            continue
        trait, unit, weights = panels[match]
        raw = 0.0
        matched = 0
        missing_effectAlleles: list[str] = []
        for rsid, effect, beta, _af in weights:
            v = by_rsid.get(rsid)
            if not v or effect not in (v.get("ref"), v.get("alt")):
                missing_effectAlleles.append(rsid)
                continue
            copies = _alt_copies(v.get("genotype", "")) if v.get("alt") == effect else (2 - _alt_copies(v.get("genotype", "")) if v.get("ref") == effect else 0)
            raw += copies * beta
            matched += 1
        if missing_effectAlleles or not matched:
            continue
        # Ancestry-normalised z: compare with the HWE-expected distribution of the same score in each reference population.
        zs: dict[str, float] = {}
        for pop in POPS:
            mean = sum(2 * w[3].get(pop, 0.1) * w[2] for w in weights)
            var = sum(2 * w[3].get(pop, 0.1) * (1 - w[3].get(pop, 0.1)) * w[2] ** 2 for w in weights)
            zs[pop] = (raw - mean) / math.sqrt(var) if var > 0 else 0.0
        scores.append({
            "pgsId": match, "trait": trait, "rawScore": round(raw, 4), "matchedVariants": matched, "totalVariants": len(weights), "missingRate": round(1 - matched / len(weights), 4) if weights else 1.0,
            **({"ancestryNormalizedZ": round(zs[reference], 3), "percentile": round(100 * normal_cdf(zs[reference]), 1),
                "referencePopulation": reference, "zByPopulation": {k: round(val, 3) for k, val in zs.items()}} if reference in POPS else {}), "unit": unit, "missingEffectAlleles": missing_effectAlleles, "weightSource": source,
        })
    return {"status": "ok" if scores else "unavailable", "ancestry": ancestry, "scores": scores,
            "message": "Demo weights only. No personal risk estimate. Incomplete panels are omitted. Standardization requires an explicit reference."}


def estimate_ancestry(by_rsid: dict[str, dict[str, Any]], self_report: str | None) -> dict[str, Any]:
    """Nearest super-population by a demo AIM panel (HWE likelihood); self-report wins when given."""
    if self_report:
        return {"projection": None, "nearestPopulation": str(self_report).upper(), "method": "self-reported"}
    logliks: dict[str, float] = {}
    used = sum(1 for rsid in AIM_PANEL if rsid in by_rsid)
    for pop in POPS:
        total = 0.0
        for rsid, freqs in AIM_PANEL.items():
            v = by_rsid.get(rsid)
            if not v:
                continue
            f = min(max(freqs.get(pop, 0.1), 1e-3), 1 - 1e-3)
            # The panel frequencies refer to the *derived* allele; genotype rows carry the alt allele,
            # which is the derived allele for every marker in this panel.
            copies = _alt_copies(v.get("genotype", ""))
            total += math.log(f ** copies * (1 - f) ** (2 - copies) * math.comb(2, copies))
        logliks[pop] = total
    if not used:
        return {"projection": None, "nearestPopulation": None, "method": "aim-panel-likelihood (demo panel)", "markersUsed": 0, "logLikelihood": {k: None for k in POPS}}
    best = max(logliks, key=logliks.get)
    ranked = sorted(logliks.items(), key=lambda kv: -kv[1])
    second = ranked[1]
    gap = logliks[best] - second[1]
    return {"projection": [round(math.exp(l - max(logliks.values())), 4) for l in (logliks[k] for k in POPS)], "nearestPopulation": best, "method": "aim-panel-likelihood (demo panel)", "markersUsed": used, "logLikelihood": {k: round(val, 3) for k, val in logliks.items()}, "confidence": "high" if gap > 2 else "low"}


def snapshot_date() -> str:
    return date(2026, 6, 30).isoformat()
