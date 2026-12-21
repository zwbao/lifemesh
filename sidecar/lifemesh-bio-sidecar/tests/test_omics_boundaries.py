"""Synthetic personal-omics boundary checks. No network, vault or patient records."""
import io
from types import SimpleNamespace

import pytest

from lifemesh_sidecar.genomics import VcfHeader, detect_reference_genome, merged_regions, parse_region, parse_vcf_line
from lifemesh_sidecar.omics_engine import _metadata_microbiome, _validate_source, query_tiledb
from lifemesh_sidecar.remote import RangeFile, RangeProxyError
from lifemesh_sidecar.rpc_server import InvalidParams, Unavailable


def test_reference_requires_consistent_evidence():
    assert detect_reference_genome({}, "##source=GRCh38")[0] == "unknown"
    assert detect_reference_genome({"1": 249250621}, "##reference=hg38")[0] == "unknown"
    assert detect_reference_genome({"chr2": 242193529}, "##reference=GRCh38")[0] == "GRCh38"
    columns = "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tA"
    with pytest.raises(InvalidParams):
        _validate_source(VcfHeader(["##reference=GRCh38", columns + "\tB"]), False, "GRCh38")
    for build in ("unknown", "GRCh37", "T2T-CHM13"):
        with pytest.raises(Unavailable):
            _validate_source(VcfHeader(["##reference=" + build, columns]), False, "GRCh38")


def test_one_sample_and_no_fabricated_depth():
    row = "1\t42\tprivate\tA\tG\t.\tPASS\tNAME=secret\tGT:DP\t1|0:."
    rec = parse_vcf_line(row)
    assert rec.read_depth is None and rec.genotype == "1|0" and rec.rsid is None
    for invalid in (row + "\t1/1", row.replace("\tG\t", "\tG,T\t")):
        with pytest.raises(ValueError):
            parse_vcf_line(invalid)
    with pytest.raises(InvalidParams, match="sample"):
        query_tiledb({"regions": ["1:1-2"]})


def test_bounded_intervals_and_overlaps():
    assert merged_regions(["chr1:2-5", "1:1-3", "M:9", "chrMT:9"]) == [("1", 1, 5), ("MT", 9, 9)]
    for region in ("chr10:0", "1:20-10", "chrX:-8", "xyz:10", "chr2:"):
        with pytest.raises(ValueError):
            parse_region(region)


def test_table_preserves_membership_and_refuses_incomplete_denominators():
    def read(body, extra=0):
        data = ("taxon\tcount\n" + body).encode()
        out = {"qc_metrics": {}, "quantitative_features": []}
        _metadata_microbiome(SimpleNamespace(size=len(data) + extra), out, "kraken_tsv", data)
        return out

    good = read("first\t1\nsecond\t3\n")
    assert [(r["feature_id"], r["numeric_value"]) for r in good["quantitative_features"]] == [("first", 0.25), ("second", 0.75)]
    assert good["qc_metrics"]["denominator"] == 4
    for incomplete in [read("A\t1\nB\tbad\nC\t3\n"), read("A\t1\n", 5), read("a\t0\n"), read("A\t1\nA\t2\n"), read("A\tinf\n")]:
        assert not incomplete["quantitative_features"] and "status" in incomplete["qc_metrics"]
        assert "shannon_diversity" not in incomplete["qc_metrics"]


def test_range_file_accepts_only_local_exact_ranges(monkeypatch):
    for address in ("file:///not-a-capability", "http://127.0.0.1:1/other", "http://127.0.0.1:1/blob/a/b?x"):
        with pytest.raises(RangeProxyError):
            RangeFile(address, "token")

    class Response(io.BytesIO):
        status = 206
        span = "bytes 0-0/1"

        def getheader(self, name, default=None):
            return {"Content-Range": self.span, "Content-Length": "1"}.get(name, default)

    class Connection:
        def __init__(self, host, port, **kwargs):
            assert (host, port) == ("127.0.0.1", 1)

        def request(self, method, path, headers):
            assert method == "GET" and path == "/blob/a/b" and headers["Range"] == "bytes=0-0"

        def getresponse(self):
            return Response(b"A")

        def close(self):
            pass

    monkeypatch.setattr("http.client.HTTPConnection", Connection)
    with RangeFile("http://127.0.0.1:1/blob/a/b", "secret") as rf:
        assert rf.read() == b"A" and rf.stats["bytes_fetched"] == 2
    for status, span in ((302, ""), (200, ""), (206, "bytes 1-1/2")):
        Response.status, Response.span = status, span
        with pytest.raises(RangeProxyError) as error:
            RangeFile("http://127.0.0.1:1/blob/a/b", "secret").read()
        assert "secret" not in str(error.value)

