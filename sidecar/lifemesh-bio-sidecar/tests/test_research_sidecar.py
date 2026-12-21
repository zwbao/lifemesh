"""The research sidecar's own unit tests: static audit, snapshot lookups, star
alleles, PGS, statistics and strict-JSON RPC output. Run with `pnpm sidecar:test`
or `.sidecar-venv/bin/python -m pytest -q` from the sidecar directory.
"""
from __future__ import annotations

import json
import math

import numpy as np
import pytest

from lifemesh_sidecar.genomics import ACMG_SF_GENES
from lifemesh_sidecar.research import audit_python
from lifemesh_sidecar.research_knowledge import CLINVAR_SNAPSHOT, CPIC_ABRIDGED, PGS_DEMO, ClinvarEntry
from lifemesh_sidecar.research_pgx import _defining_copies, _snapshot_entry, run_opencravat, run_pharmcat, run_pgs
from lifemesh_sidecar.research_stats import (
    _bh_fdr,
    _change_points,
    _design,
    _hdi,
    cross_modal_association,
    ess_bulk,
    fit_bayesian_nof1,
    power_analysis,
    split_rhat,
)
from lifemesh_sidecar.rpc_server import _json_safe

POPS = ("EUR", "EAS", "SAS", "AFR", "AMR")


def _variant(chrom: str, pos: int, ref: str, alt: str, genotype: str = "0/1", depth: int = 30, rsid: str | None = None, gene: str | None = None) -> dict:
    row = {"chrom": chrom, "pos": pos, "ref": ref, "alt": alt, "genotype": genotype, "readDepth": depth}
    if rsid:
        row["rsid"] = rsid
    if gene:
        row["geneSymbol"] = gene
    return row


# ---------------------------------------------------------------------------
# Static audit
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("code,ok,rules", [
    ("import json\nimport numpy as np\ndata = json.load(open('input/data.json'))\njson.dump({'x': 1}, open('out/result.json', 'w'))\n", True, set()),
    ("import os\nopen(os.path.join('out', 'plot.png'), 'wb')\n", True, set()),
    ("import socket\nsocket.create_connection(('127.0.0.1', 80))\n", False, {"forbidden:network"}),
    ("import urllib.request\nurllib.request.urlopen('http://127.0.0.1')\n", False, {"forbidden:network"}),
    ("import requests\nrequests.get('http://127.0.0.1', verify=False)\n", False, {"forbidden:network"}),
    ("import subprocess\nsubprocess.run(['curl', 'http://127.0.0.1'])\n", False, {"forbidden:process"}),
    ("import os\nos.system('say hello')\n", False, {"forbidden:process"}),
    ("eval('1 + 1')\n", False, {"forbidden:dynamic-code"}),
    ("exec(compile('x = 1', 's', 'exec'))\n", False, {"forbidden:dynamic-code"}),
    ("import os\nopen(os.path.expanduser('~/.ssh/id_ed25519')).read()\n", False, {"forbidden:path_escape", "read_outside_view"}),
    ("from pathlib import Path\nPath.home().joinpath('.zshrc').read_text()\n", False, {"forbidden:path_escape", "dynamic_path"}),
    ("open('/etc/passwd')\n", False, {"read_outside_view"}),
    ("open('input/../../etc/passwd')\n", False, {"read_outside_view"}),
    ("open('~/notes.txt')\n", False, {"read_outside_view"}),
    ("open('/Users/someone/Desktop/keys.txt', 'w')\n", False, {"write_outside_out_dir"}),
    ("def broken(:\n  pass\n", False, {"syntax_error"}),
    ("open(filename)\n", False, {"dynamic_path"}),
    ("open('input/data.json', mode='a')", False, {"write_outside_out_dir"}),
    ("open(file='input/sidecar.json', mode='w')", False, {"write_outside_out_dir"}),
    ("open('out/result.json')", False, {"read_outside_view"}),
    ("open('input/data.json', mode=mode)", False, {"dynamic_mode"}),
    ("Path('input/data.json').write_text('x')", False, {"write_outside_out_dir"}),
])
def test_audit_rules(code: str, ok: bool, rules: set[str]) -> None:
    result = audit_python(code)
    assert result["ok"] is ok, result
    assert {v["rule"] for v in result["violations"]} == rules, result["violations"]
    for violation in result["violations"]:
        assert violation["line"] >= 1 and violation["snippet"], violation


def test_audit_reports_imports_and_relative_imports() -> None:
    result = audit_python("import json, os\nfrom collections import OrderedDict\nfrom . import sibling\nx = 1\n")
    assert result["ok"] is False
    assert result["imports"] == ["collections", "json", "os"]
    assert [v["rule"] for v in result["violations"]] == ["relative_import"]


# ---------------------------------------------------------------------------
# Knowledge snapshots
# ---------------------------------------------------------------------------

def test_acmg_sf_list_is_the_v3_3_statement() -> None:
    assert len(ACMG_SF_GENES) == 84
    assert {"ABCD1", "CYP27A1", "PLN", "LDLR", "APOB", "PCSK9", "BRCA1", "BRCA2", "TTN", "FLNC", "RPE65", "TTR"} <= ACMG_SF_GENES
    assert not {"CFTR", "HBB", "CYP2C19", "APOE", "ATM", "CHEK2", "GCM2", "OTOP1"} & ACMG_SF_GENES


def test_clinvar_snapshot_is_well_formed_and_on_the_acmg_list_when_flagged() -> None:
    assert len(CLINVAR_SNAPSHOT) >= 30
    for key, entry in CLINVAR_SNAPSHOT.items():
        assert isinstance(entry, ClinvarEntry)
        assert 0 <= entry.stars <= 4
        assert entry.clinsig
        assert entry.review_date
        assert entry.gene.isupper() or entry.gene == "IFNL3"
    flagged = {e.gene for e in CLINVAR_SNAPSHOT.values() if "pathogenic" in e.clinsig.lower() and "likely benign" not in e.clinsig.lower()}
    assert flagged & ACMG_SF_GENES >= {"BRCA1", "BRCA2", "KCNQ1"}


def test_cpic_abridged_has_valid_levels_and_drug_names() -> None:
    assert len(CPIC_ABRIDGED) >= 20
    for (gene, phenotype), rows in CPIC_ABRIDGED.items():
        assert gene and phenotype, (gene, phenotype)
        for drug, text, classification, level in rows:
            assert drug and text and classification in {"Strong", "Moderate", "Optional"}, (gene, drug)
            assert level in {"1A", "1B", "2A"}, (gene, drug, level)


def test_pgs_demo_has_five_populations_per_marker() -> None:
    assert set(PGS_DEMO) == {"DEMO-LDL-C", "DEMO-CAD", "DEMO-T2D"}
    for trait, (label, unit, markers) in PGS_DEMO.items():
        assert label and unit
        assert len(markers) >= 5
        for rsid, allele, weight, freqs in markers:
            assert rsid.startswith("rs") and len(allele) == 1 and weight != 0
            assert set(freqs) == set(POPS)
            assert all(0 < f < 1 for f in freqs.values()), (trait, rsid, freqs)


# ---------------------------------------------------------------------------
# Genomic runners
# ---------------------------------------------------------------------------

def test_snapshot_requires_coordinate_and_alleles_with_or_without_chr() -> None:
    assert _snapshot_entry(_variant("chr10", 94781859, "G", "A", rsid="rs11591147")) is None
    brca1 = CLINVAR_SNAPSHOT["chr17:43124027:ACT:A"]
    assert _snapshot_entry(_variant("chr17", 43124027, "ACT", "A")) is brca1
    assert _snapshot_entry(_variant("17", 43124027, "ACT", "A")) is brca1
    assert _snapshot_entry(_variant("chr3", 1, "A", "T")) is None


def test_opencravat_filters_low_quality_calls_and_lists_acmg_hits() -> None:
    variants = [
        _variant("chr17", 43124027, "ACT", "A", depth=40, gene="BRCA1"),
        _variant("chr17", 43057062, "T", "TT", depth=4, gene="BRCA1"),  # P/LP but DP 4 → filtered
        _variant("chr11", 5227002, "T", "A", depth=22, gene="HBB"),  # P/LP, not an ACMG SF gene
        _variant("chr10", 94781859, "G", "A", depth=30, rsid="rs4244285", gene="CYP2C19"),  # not in snapshot
        _variant("chr7", 117559590, "ATCT", "A", depth=33, rsid="rs113993960", gene="CFTR"),  # CFTR is off the list
    ]
    result = run_opencravat({"variants": variants, "ref_genome": "GRCh38"})
    assert result["status"] == "ok"
    assert result["qcFilteredCount"] == 1
    assert result["acmgSfHits"] == ["BRCA1:chr17:43124027:ACT>A"]
    by_pos = {a["pos"]: a for a in result["annotations"]}
    assert by_pos[43124027]["isPathogenicOrLikely"] and by_pos[43124027]["acmgSfGene"] and by_pos[43124027]["qcFiltered"] is None
    assert by_pos[43057062]["qcFiltered"] == "low_depth" and not by_pos[43057062]["isPathogenicOrLikely"]
    assert by_pos[5227002]["isPathogenicOrLikely"] and not by_pos[5227002]["acmgSfGene"]
    assert by_pos[94781859]["clinvarClnsig"] == "not in local snapshot" and not by_pos[94781859]["isPathogenicOrLikely"]
    assert not by_pos[117559590]["isPathogenicOrLikely"] and not by_pos[117559590]["acmgSfGene"]
    assert "OpenCRAVAT" in result["message"]
    filtered = run_opencravat({"variants": variants, "ref_genome": "GRCh38", "genes": ["CYP2C19"]})
    assert [a["geneSymbol"] for a in filtered["annotations"]] == ["CYP2C19"]
    with pytest.raises(ValueError):
        run_opencravat({"variants": [], "ref_genome": "GRCh38"})


def test_pharmcat_calls_star_alleles_on_either_strand_and_from_vcf_text() -> None:
    variants = [
        _variant("chr10", 94781859, "G", "A", rsid="rs4244285", gene="CYP2C19"),  # *2 on the coding strand
        _variant("chr22", 42524847, "C", "T", rsid="rs3892097", gene="CYP2D6"),  # *4 reported on the opposite strand
        _variant("chr10", 94781859, "G", "A", genotype="0/0", rsid="rs12248560", gene="CYP2C19"),
    ]
    result = run_pharmcat({"variants": variants[:2], "ref_genome": "GRCh38"})
    assert result["status"] == "unavailable" and not result["geneCalls"] and not result["phenotypes"]
    assert _defining_copies(variants[0], "rs4244285") == _defining_copies(variants[1], "rs3892097") == 1
    marker = _variant("7", 99672916, "A", "G", genotype="1|1", rsid="rs776746")
    demo = run_pharmcat({"variants": [marker], "ref_genome": "GRCh38"})
    assert demo["status"] == "ok" and demo["geneCalls"][0]["diplotype"] == ["*3/*3"]
    assert not demo["geneCalls"][0]["recommendations"]
    for bad in ({"genotype": "0/."}, {"genotype": "0/0"}, {"readDepth": 1}, {"readDepth": None}):
        assert not run_pharmcat({"variants": [{**marker, **bad}], "ref_genome": "GRCh38"})["geneCalls"]
    assert not run_pharmcat({"variants": [marker, marker], "ref_genome": "GRCh38"})["geneCalls"]
    vcf = "\n".join([
        "##fileformat=VCFv4.2", "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSAMPLE",
        "chr10\t94781859\trs4244285\tG\tA\t.\tPASS\t.\tGT:DP\t0/1:30",
        "chr22\t42524847\trs3892097\tC\tT\t.\tPASS\t.\tGT:DP\t0/1:25",
    ])
    from_vcf = run_pharmcat({"vcf_text": vcf, "ref_genome": "GRCh38"})
    assert from_vcf["status"] == "unavailable" and not from_vcf["geneCalls"]
    only = run_pharmcat({"variants": variants[:1], "ref_genome": "GRCh38", "genes": ["CYP2D6"]})
    assert only["geneCalls"] == [] or all(c["gene"] == "CYP2D6" for c in only["geneCalls"])


def test_pgs_normalises_by_ancestry_and_honours_self_report() -> None:
    markers = PGS_DEMO["DEMO-LDL-C"][2]
    variants = [_variant("chr1", 55505647 + i * 1_000, "A", allele, rsid=rsid) for i, (rsid, allele, _weight, _freqs) in enumerate(markers)]
    variants += [_variant("chr2", 136608646, "T", "C", genotype="0/0", rsid="rs1426654"), _variant("chr5", 33951696, "C", "G", genotype="1/1", rsid="rs16891982")]
    result = run_pgs({"variants": variants, "ref_genome": "GRCh38", "pgs_ids": ["DEMO-LDL-C"]})
    assert result["status"] == "ok" and result["ancestry"]["nearestPopulation"] is None
    assert "ancestryNormalizedZ" not in result["scores"][0] and "percentile" not in result["scores"][0]
    result = run_pgs({"variants": variants, "ref_genome": "GRCh38", "pgs_ids": ["DEMO-LDL-C"], "ancestry_self_report": "EUR"})
    score = result["scores"][0]
    assert score["matchedVariants"] == len(markers) and score["weightSource"].startswith("lifemesh-demo")
    assert set(score["zByPopulation"]) == set(POPS)
    assert score["ancestryNormalizedZ"] == score["zByPopulation"][result["ancestry"]["nearestPopulation"]]
    assert math.isfinite(score["rawScore"]) and 0 <= score["percentile"] <= 100
    spread = max(score["zByPopulation"].values()) - min(score["zByPopulation"].values())
    assert spread > 0.05  # the same raw score is judged differently by ancestry
    self_reported = run_pgs({"variants": variants, "ref_genome": "GRCh38", "pgs_ids": ["DEMO-CAD"], "ancestry_self_report": "eas"})
    assert self_reported["ancestry"]["nearestPopulation"] == "EAS" and self_reported["ancestry"]["method"] == "self-reported"
    assert not self_reported["scores"] and self_reported["status"] == "unavailable"
    for bad in ({"genotype": "0/."}, {"genotype": "1/2"}, {"readDepth": None}, {"alt": "X"}):
        assert not run_pgs({"variants": [{**variants[0], **bad}, *variants[1:]], "ref_genome": "GRCh38"})["scores"]
    with pytest.raises(ValueError, match="external weight paths"):
        run_pgs({"pgs_weights_path": "disallowed"})
    for runner in (run_pharmcat, run_opencravat, run_pgs):
        with pytest.raises(ValueError, match="GRCh38"):
            runner({"variants": variants, "ref_genome": "GRCh37"})


# ---------------------------------------------------------------------------
# Statistics
# ---------------------------------------------------------------------------

def test_bh_fdr_is_monotone_and_never_below_p() -> None:
    rng = np.random.default_rng(3)
    p = rng.uniform(size=200) ** 3
    q = _bh_fdr(p)
    assert np.all(q >= p - 1e-12) and np.all(q <= 1)
    order = np.argsort(p)
    assert np.all(np.diff(q[order]) >= -1e-12)
    assert np.allclose(_bh_fdr(np.array([0.01, 0.02, 0.9])), [0.03, 0.03, 0.9])
    assert _bh_fdr(np.array([])).size == 0


def test_design_labels() -> None:
    assert _design(np.array([0.0] * 5 + [1.0] * 5)) == "AB"
    assert _design(np.array([0.0] * 5 + [1.0] * 5 + [0.0] * 5)) == "ABA"
    assert _design(np.array([0.0, 1.0, 0.0, 1.0])) == "ABAB"
    assert _design(np.zeros(4)) == "A-only" and _design(np.ones(4)) == "B-only"


def test_hdi_and_convergence_diagnostics() -> None:
    samples = np.random.default_rng(1).normal(size=20_000)
    lo, hi = _hdi(samples, 0.95)
    assert lo == pytest.approx(-1.96, abs=0.06) and hi == pytest.approx(1.96, abs=0.06)
    assert _hdi(np.array([])) == (0.0, 0.0) and _hdi(np.array([2.0])) == (2.0, 2.0)
    rng = np.random.default_rng(2)
    same = rng.normal(size=(4, 2_000))
    assert split_rhat(same) < 1.01 and ess_bulk(same) > 1_500
    shifted = same.copy()
    shifted[0] += 3.0
    assert split_rhat(shifted) > 1.5
    assert math.isinf(split_rhat(np.ones((2, 10))))
    assert ess_bulk(np.ones((2, 10))) == 0


def test_power_analysis_shapes() -> None:
    plan = power_analysis({"baseline_mean": 1.3, "baseline_sd": 0.12, "mcid": 0.1, "design": "ABAB"})
    assert [p["phase"] for p in plan["plan"]] == ["A", "B", "A", "B"]
    assert plan["perPhaseDays"] >= 7 and plan["washoutDays"] == 0
    assert plan["totalDays"] == plan["plan"][-1]["endOffsetDay"] + 1
    bigger = power_analysis({"baseline_mean": 1.3, "baseline_sd": 0.12, "mcid": 0.05, "design": "ABAB"})
    assert bigger["perPhaseDays"] > plan["perPhaseDays"]  # smaller effects need longer phases
    assert power_analysis({"baseline_mean": 1, "baseline_sd": 0.2, "mcid": 0.2, "design": "crossover"})["plan"]
    with pytest.raises(ValueError):
        power_analysis({"baseline_mean": 1, "baseline_sd": 0, "mcid": 0.1})


def _series(name: str, values: list[float], start_day: float = 20_000.0) -> dict:
    import datetime as dt
    points = [{"t": dt.datetime.fromtimestamp((start_day + i) * 86_400, tz=dt.timezone.utc).isoformat(), "v": v} for i, v in enumerate(values)]
    return {"name": name, "domain": "clinical", "points": points}


def test_cross_modal_association_lag_grid_confounders_and_degenerate_input() -> None:
    rng = np.random.default_rng(5)
    driver = rng.normal(size=90).cumsum()
    hdl = [1.2 + 0.01 * x for x in driver]
    weight = list(70 + 0.02 * driver + rng.normal(scale=.02, size=90))
    flat = [5.0] * 90
    result = cross_modal_association({
        "series": [_series("activity", list(driver), 20_000.0), _series("hdl", hdl, 20_000.0), _series("weight", weight, 20_000.0), _series("flat", flat, 20_000.0)],
        "lag_days_max": 21, "min_n": 20, "fdr_alpha": 0.05, "confounders": ["weight"], "match_tolerance_days": 3,
    })
    assert result["m"] == len(result["tests"]) == 4
    assert {t["lagDays"] for t in result["tests"]} == {0, 7, 14, 21}
    assert all(t["confoundersControlled"] == ["weight"] for t in result["tests"])
    assert all(t["n"] == 90 - t["lagDays"] for t in result["tests"])
    assert len(result["excluded"]) == 8
    assert all(t["reason"] == "constant_or_rank_deficient" and t["seriesB"] == "flat" for t in result["excluded"])
    assert all("weight" not in (t["seriesA"], t["seriesB"]) for t in result["tests"])
    # Adjusted p-values are BH-corrected: never below the raw p-value and monotone in it.
    ordered = sorted((t for t in result["tests"] if "flat" not in (t["seriesA"], t["seriesB"])), key=lambda t: t["pValue"])
    assert all(t["pAdjusted"] >= t["pValue"] - 1e-12 for t in ordered)
    assert all(b["pAdjusted"] >= a["pAdjusted"] - 1e-12 for a, b in zip(ordered, ordered[1:]))
    assert result["fdrMethod"] == "benjamini_hochberg" and result["rejectedCount"] == sum(1 for t in result["tests"] if t["significant"])
    # The drift makes every series autocorrelated; flat series have no trend.
    assert all(a["autocorrelated"] for a in result["autocorrelation"] if a["series"] != "flat")
    assert all(t["series"] not in ("flat", "weight") for t in result["trends"])
    with pytest.raises(ValueError):
        cross_modal_association({"series": [_series("a", [1.0, 2.0, 3.0])]})


def test_change_points_find_a_level_shift() -> None:
    days = np.arange(60, dtype=float)
    values = np.concatenate([np.zeros(30), np.ones(30)]) + np.random.default_rng(7).normal(scale=0.05, size=60)
    found = _change_points(days, values)
    assert len(found) == 1 and 27 <= found[0][0] <= 33
    flat = np.random.default_rng(8).normal(size=80)
    assert _change_points(np.arange(80.0), flat) == []


def test_bayesian_nof1_recovers_the_effect_and_reports_short_series() -> None:
    rng = np.random.default_rng(11)
    treat = np.array([0.0] * 30 + [1.0] * 30 + [0.0] * 30 + [1.0] * 30)
    y = 1.3 + 0.3 * treat + rng.normal(scale=0.05, size=120)
    import datetime as dt
    iso = [dt.datetime.fromtimestamp((20_000 + i) * 86_400, tz=dt.timezone.utc).isoformat() for i in range(120)]
    records = [{"t": t, "y": float(yi), "treat": int(ti)} for t, (yi, ti) in zip(iso, zip(y, treat))]
    fit = fit_bayesian_nof1({"timeseries_records": records, "mcid_threshold": 0.15, "draws": 400, "tune": 400})
    assert fit["status"] == "ok" and fit["nObs"] == 120 and fit["design"] == "ABAB"
    assert fit["convergence"]["converged"] is True and fit["convergence"]["divergences"] == 0
    assert fit["convergence"]["backend"] in {"pymc", "metropolis"}
    assert 0.2 < fit["effect"]["deltaMean"] < 0.4, fit["effect"]
    assert fit["effect"]["hdi95"][0] > 0.1 and fit["effect"]["probPositive"] > 0.99 and fit["effect"]["probExceedsMcid"] > 0.9
    assert fit["effect"]["mcid"] == 0.15 and len(fit["posteriorSamples"]["delta"]) > 100
    assert fit["plotPngBase64"].startswith("iVBOR")
    short = fit_bayesian_nof1({"timeseries_records": records[:10]})
    assert short["status"] == "error" and "14" in short["message"]
    # Numeric times (epoch seconds, milliseconds or day indices) are accepted as well as ISO text, and shuffle-invariant.
    by_days = fit_bayesian_nof1({"timeseries_records": [{"t": 20_000 + i, "y": float(yi), "treat": int(ti)} for i, (yi, ti) in enumerate(zip(y, treat))], "mcid_threshold": 0.15, "draws": 300, "tune": 300})
    assert by_days["status"] == "ok" and 0.2 < by_days["effect"]["deltaMean"] < 0.4
    shuffled = list(reversed(records))
    assert fit_bayesian_nof1({"timeseries_records": shuffled, "draws": 200, "tune": 200})["design"] == "ABAB"


# ---------------------------------------------------------------------------
# RPC output
# ---------------------------------------------------------------------------

def test_json_safe_emits_strict_json() -> None:
    payload = {"a": float("nan"), "b": float("inf"), "c": np.float64(1.5), "d": np.arange(3), "e": b"\x00\x01", "f": [float("-inf"), {"g": np.int64(3)}], "h": None, "i": "text"}
    text = json.dumps(_json_safe(payload), allow_nan=False)
    assert json.loads(text) == {"a": None, "b": None, "c": 1.5, "d": [0, 1, 2], "e": "0001", "f": [None, {"g": 3}], "h": None, "i": "text"}


def test_complete_cases_and_declared_test_family():
    from scipy.stats import false_discovery_control
    rng = np.random.default_rng(4)
    targets = [_series(k, list(rng.normal(size=50))) for k in ("x", "y", "z")]
    control = _series("c", list(rng.normal(size=25)), 20_015)
    request = {"series": [*targets, control], "confounders": ["c"], "lag_days_max": 7, "match_tolerance_days": 0}
    result = cross_modal_association(request)
    assert len(result["tests"]) == 6 and all(t["n"] == 25 for t in result["tests"])
    p = np.array([t["pValue"] for t in result["tests"]])
    assert [t["pAdjusted"] for t in result["tests"]] == pytest.approx(false_discovery_control(p))
    bonf = cross_modal_association(dict(request, correction="bonferroni"))
    assert [t["pAdjusted"] for t in bonf["tests"]] == pytest.approx(np.minimum(p * 6, 1))
    raw = cross_modal_association(dict(request, correction="none"))
    assert all(t["pAdjusted"] == t["pValue"] and not t["significant"] for t in raw["tests"])
    with pytest.raises(ValueError):
        cross_modal_association(dict(request, confounders=["unknown"]))
    same = dict(targets[0], name="c")
    rank_deficient = cross_modal_association(dict(request, series=[*targets[:2], same], lag_days_max=0))
    assert rank_deficient["tests"] == [] and rank_deficient["excluded"][0]["reason"] == "constant_or_rank_deficient"


def test_non_estimable_nof1_does_not_return_zero_effect(monkeypatch):
    from lifemesh_sidecar import research_stats as stats
    rows = [{"t": i, "treat": int(i >= 10), "y": i % 4, "confounders": {"x": i % 3}} for i in range(20)]
    def must_not_fit(*args):
        pytest.fail("invalid inputs reached the sampler")
    monkeypatch.setattr(stats, "_sample_pymc", must_not_fit)
    invalid = [rows[:12], rows[:10] + rows[11:], rows + [rows[-1]], [dict(r, treat=1) for r in rows],
               [dict(r, y=4) for r in rows], [dict(r, confounders={"x": r["treat"]}) for r in rows],
               [*rows[:-1], dict(rows[-1], confounders={})], [*rows[:-1], dict(rows[-1], y=float("nan"))]]
    for data in invalid:
        fit = fit_bayesian_nof1({"timeseries_records": data, "confounders": ["x"]})
        assert fit["status"] == "error" and "effect" not in fit and "convergence" not in fit
    fit = fit_bayesian_nof1({"timeseries_records": rows, "intervention_windows": [{"start": 2, "end": 8}]})
    assert fit["status"] == "error" and "effect" not in fit
    def divergent(*args):
        rng = np.random.default_rng(5)
        return {"divergences": 1, **{k: rng.normal(size=(2, 1000)) for k in ("delta", "phi", "sigma", "beta_trend", "gamma[0]")}}
    monkeypatch.setattr(stats, "_sample_pymc", divergent)
    fit = fit_bayesian_nof1({"timeseries_records": rows})
    assert not fit["convergence"]["converged"] and "probExceedsMcid" not in fit["effect"]


def test_power_duration_and_missing_conditions():
    params = {"baseline_mean": 0, "baseline_sd": 2, "mcid": 0.5, "within_subject_correlation": 0}
    for design in ("AB", "ABA", "ABAB", "crossover"):
        plan = power_analysis(dict(params, design=design))
        assert plan["washoutDays"] == (7 if design == "crossover" else 0)
        assert plan["totalDays"] == sum(row["endOffsetDay"] - row["startOffsetDay"] + 1 for row in plan["plan"])
    for changed in ({"mcid": 0}, {"mcid": -1}, {"baseline_sd": 0}, {"alpha": 0}, {"power": 1}, {"design": "other"}):
        with pytest.raises(ValueError):
            power_analysis(dict(params, **changed))
