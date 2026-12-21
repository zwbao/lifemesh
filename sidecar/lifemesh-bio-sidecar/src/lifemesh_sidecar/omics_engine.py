"""Encrypted TileDB variant store and the ``omics.*`` RPC handlers (docs/05 §3).

Every handler receives a loopback range-proxy URL and a one-time bearer token
instead of a path: the encrypted ``.lmenc`` blob is read through
:class:`lifemesh_sidecar.remote.RangeFile`, decrypted chunk by chunk on the Node
side and parsed here in memory. Coordinates are normalised to GRCh38 on the way
into TileDB (docs/01 §4.3); the raw file is never modified.
"""
from __future__ import annotations

import csv
import io
import math
import re
from typing import Any, Iterator

import numpy as np

from .genomics import (
    PGX_MARKERS,
    TabixIndex,
    TextSource,
    VcfRecord,
    annotate,
    detect_reference_genome,
    merged_regions,
    genotype_text,
    VcfHeader,
    is_high_value,
    normalise_chrom,
    parse_region,
    parse_vcf_line,
    read_vcf_header,
)
from .remote import RangeFile, RangeProxyError, fetch_all
from .rpc_server import InvalidParams, Unavailable, emit_progress, method

ATTRS: dict[str, Any] = {
    "gt": np.bytes_,
    "dp": np.int32,
    "rsid": np.bytes_,
    "gene": np.bytes_,
    "hgvs_c": np.bytes_,
    "hgvs_p": np.bytes_,
    "consequence": np.bytes_,
    "clnsig": np.bytes_,
    "stars": np.int32,
    "gnomad_af": np.float32,
    "gnomad_popmax": np.float32,
    "cadd": np.float32,
    "somatic": np.uint8,
    "pgx": np.uint8,
    "ref": np.bytes_,
    "alt": np.bytes_,
    "qual": np.float32,
}
BATCH = 20_000
MAX_HIGH_VALUE = 5_000


def tiledb_ascii_key(hex_key: str) -> str:
    """TileDB takes a 32-character ASCII passphrase; derive it from the 32-byte vault key."""
    raw = bytes.fromhex(hex_key)
    if len(raw) != 32:
        raise InvalidParams("tiledb_key_hex must be exactly 32 bytes")
    return "".join(chr(33 + (b % 94)) for b in raw)


def _open_array(uri: str, hex_key: str, mode: str):
    import tiledb

    key = tiledb_ascii_key(hex_key)
    exists = False
    if mode == "w":
        try:
            with tiledb.open(uri, "r", key=key):
                exists = True
        except tiledb.TileDBError:
            exists = False
    if mode == "w" and not exists:
        import os

        if os.path.dirname(uri):
            os.makedirs(os.path.dirname(uri), mode=0o700, exist_ok=True)
        dom = tiledb.Domain(
            tiledb.Dim(name="sample", domain=(None, None), dtype=np.bytes_),
            tiledb.Dim(name="chrom", domain=(None, None), dtype=np.bytes_),
            tiledb.Dim(name="pos", domain=(0, 2**31 - 1), dtype=np.int64, tile=1000),
        )
        attrs = [tiledb.Attr(name=n, dtype=t, filters=[tiledb.ZstdFilter(level=5)]) for n, t in ATTRS.items()]
        schema = tiledb.ArraySchema(domain=dom, sparse=True, attrs=attrs, cell_order="row-major", tile_order="row-major", capacity=10_000)
        tiledb.Array.create(uri, schema, key=key)
    return tiledb.open(uri, mode, key=key)


# ---------------------------------------------------------------------------
# Reading variants from a remote file
# ---------------------------------------------------------------------------


def _from_pysam(rec: Any) -> VcfRecord:
    if len(rec.samples) != 1 or len(rec.alts or ()) != 1:
        raise InvalidParams("a single sample and biallelic BCF records are required")
    sample = rec.samples[0]
    gt = "./."
    depth = None
    if sample is not None:
        try:
            g = sample.get("GT")
            if g is not None:
                gt = ("|" if sample.phased else "/").join("." if a is None else str(a) for a in g)
        except Exception:
            pass
        try:
            depth = sample.get("DP")
        except Exception:
            depth = None
    info: dict[str, Any] = {}
    try:
        for k in rec.info.keys():
            v = rec.info[k]
            info[k] = ",".join(map(str, v)) if isinstance(v, (list, tuple)) else (v if isinstance(v, (str, int, float, bool)) else str(v))
    except Exception:
        pass
    alts = list(rec.alts) if rec.alts else None
    return VcfRecord(
        chrom=normalise_chrom(rec.chrom),
        pos=int(rec.pos),
        ref=rec.ref or ".",
        alt=alts[0] if alts else ".",
        genotype=genotype_text(gt),
        rsid=rec.id if rec.id and re.fullmatch(r"rs[0-9]+", rec.id) else None,
        qual=float(rec.qual) if rec.qual is not None else None,
        info=info,
        read_depth=int(depth) if depth is not None and 0 <= depth < 2**31 else None,
    )


def _bcf_variant_file(rf: RangeFile):
    import pysam

    from .genomics import pipe_from

    return pysam.VariantFile(pipe_from(rf))


def _iter_bcf(rf: RangeFile) -> Iterator[VcfRecord]:
    for rec in _bcf_variant_file(rf):
        yield _from_pysam(rec)


def iter_variants(rf: RangeFile, regions: list[str] | None = None, index_url: str | None = None, token: str | None = None) -> Iterator[VcfRecord]:
    """Yield records (optionally only those in `regions`), seeking through a tabix index when one is available."""
    rf.seek(0)
    head = rf.read(4)
    rf.seek(0)
    wanted = merged_regions(regions or [])
    if head == b"BCF\x02":
        if index_url:
            raise InvalidParams("unsupported BCF index")
        for rec in _iter_bcf(rf):
            if not wanted or any(rec.chrom == c and s <= rec.pos <= e for c, s, e in wanted):
                yield rec
        return
    source = TextSource(rf)
    header = read_vcf_header(source)
    if header.sample_count != 1:
        raise InvalidParams("a single-sample VCF is required")
    if wanted and index_url:
        if not source.random_access or not token:
            raise InvalidParams("a seekable VCF and an independent index token are required")
        limit = 512 * 1024 * 1024
        raw_index = fetch_all(index_url, token, max_bytes=limit)
        if raw_index[:2] == b"\x1f\x8b":
            import gzip
            with gzip.GzipFile(fileobj=io.BytesIO(raw_index)) as gz:
                raw_index = gz.read(limit + 1)
            if len(raw_index) > limit:
                raise InvalidParams("tabix index exceeds the in-memory limit")
        tbi = TabixIndex(raw_index)
        for chrom, start, end in wanted:
            for chunk_start, chunk_end in tbi.chunks_for(chrom, start, end):
                source.seek(chunk_start)
                while source.tell() < chunk_end:
                    line = source.readline()
                    if not line:
                        break
                    rec = parse_vcf_line(line.decode("utf-8", errors="replace"))
                    if rec.chrom != chrom:
                        raise InvalidParams("the tabix index does not match the requested chromosome")
                    if start <= rec.pos <= end:
                        yield rec
        return
    for line in source:
        if not line:
            continue
        rec = parse_vcf_line(line.decode("utf-8", errors="replace"))
        if not wanted or any(rec.chrom == c and s <= rec.pos <= e for c, s, e in wanted):
            yield rec


def read_header(rf: RangeFile) -> tuple[Any, bool]:
    """VcfHeader for VCF text; for BCF the pysam header object. Second value: is BCF."""
    rf.seek(0)
    head = rf.read(4)
    rf.seek(0)
    if head == b"BCF\x02":
        return _bcf_variant_file(rf).header, True
    source = TextSource(rf)
    return read_vcf_header(source), False


def _header_text(header: Any, is_bcf: bool) -> str:
    return str(header) if is_bcf else "\n".join(header.lines)


def _header_contigs(header: Any, is_bcf: bool) -> dict[str, int]:
    contigs: dict[str, int] = {}
    if is_bcf:
        for name, rec in dict(header.contigs).items():
            contigs[normalise_chrom(name)] = int(rec.length) if rec.length else 0
    else:
        for k, v in header.contigs.items():
            contigs[normalise_chrom(k)] = v
    return contigs


def _validate_source(header: Any, is_bcf: bool, requested: str | None) -> None:
    if (len(header.samples) if is_bcf else header.sample_count) != 1:
        raise InvalidParams("single-sample VCF or BCF required")
    genome, _ = detect_reference_genome(_header_contigs(header, is_bcf), _header_text(header, is_bcf))
    if genome != "GRCh38" or requested not in (None, "unknown", "GRCh38"):
        raise Unavailable("verified GRCh38 source required; no verified offline conversion is available")


def _validate_depth(depth: Any) -> None:
    if depth is not None and (type(depth) is not int or depth < 0):
        raise InvalidParams("read depth must be a nonnegative integer")


def _sliced(rec: VcfRecord, ann: dict[str, Any], depth: int | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "chrom": rec.chrom,
        "pos": rec.pos,
        "ref": rec.ref,
        "alt": rec.alt,
        "genotype": rec.genotype,
        "readDepth": rec.read_depth,
        "rsid": rec.rsid,
        "geneSymbol": ann.get("gene_symbol"),
        "hgvsC": ann.get("hgvs_c"),
        "hgvsP": ann.get("hgvs_p"),
        "consequence": ann.get("consequence"),
        "clinvarClnsig": ann.get("clinvar_clnsig"),
        "clinvarReviewStars": ann.get("clinvar_review_stars"),
        "clinvarVersionDate": ann.get("clinvar_version_date"),
        "gnomadAfGlobal": ann.get("gnomad_af_global"),
        "gnomadAfPopmax": ann.get("gnomad_af_popmax"),
        "caddPhred": ann.get("cadd_phred"),
        "isSomatic": bool(rec.info.get("SOMATIC")) or False,
    }
    if depth is not None:
        out["readDepth"] = depth
    return {k: v for k, v in out.items() if v is not None}


class _Qc:
    def __init__(self) -> None:
        self.ti = self.tv = self.snps = self.indels = self.het = self.hom = self.depth_n = 0
        self.depth_sum = 0.0
        self.qual_sum = 0.0
        self.qual_n = 0
        self.n = 0

    def add(self, r: VcfRecord) -> None:
        self.n += 1
        if len(r.ref) == 1 and len(r.alt) == 1 and r.ref in "ACGT" and r.alt in "ACGT":
            self.snps += 1
            if (r.ref in "CT") != (r.alt in "CT"):
                self.tv += 1
            else:
                self.ti += 1
        else:
            self.indels += 1
        if r.genotype in ("0/1", "1/0", "0|1", "1|0"):
            self.het += 1
        elif r.genotype in ("1/1", "1|1"):
            self.hom += 1
        if r.read_depth is not None:
            self.depth_sum += r.read_depth
            self.depth_n += 1
        if r.qual is not None:
            self.qual_sum += r.qual
            self.qual_n += 1

    def as_dict(self) -> dict[str, Any]:
        return {
            "tiTv": round(self.ti / self.tv, 4) if self.tv else None,
            "hetHomRatio": round(self.het / self.hom, 4) if self.hom else None,
            "snpCount": self.snps,
            "indelCount": self.indels,
            "hetCount": self.het,
            "homCount": self.hom,
            "meanDepth": round(self.depth_sum / self.depth_n, 2) if self.depth_n else None,
            "meanQual": round(self.qual_sum / self.qual_n, 2) if self.qual_n else None,
            "evaluated": self.n,
        }


def _write_batch(arr: Any, rows: list[dict[str, Any]]) -> None:
    if not rows:
        return
    sample = np.array([r["sample"] for r in rows], dtype=object)
    chrom = np.array([r["chrom"].encode() for r in rows], dtype=object)
    pos = np.array([r["pos"] for r in rows], dtype=np.int64)
    values = {}
    for name, dtype in ATTRS.items():
        vals = [r[name] for r in rows]
        if dtype is np.bytes_:
            values[name] = np.array([v.encode() if isinstance(v, str) else (v if v is not None else b"") for v in vals], dtype=object)
        elif dtype in (np.float32,):
            values[name] = np.array([np.nan if v is None else float(v) for v in vals], dtype=np.float32)
        elif dtype is np.uint8:
            values[name] = np.array([1 if v else 0 for v in vals], dtype=np.uint8)
        else:
            values[name] = np.array([-1 if v is None else int(v) for v in vals], dtype=np.int32)
    arr[sample, chrom, pos] = values


def _row(sample: str, rec: VcfRecord, ann: dict[str, Any], somatic: bool) -> dict[str, Any]:
    return {
        "sample": sample,
        "chrom": rec.chrom,
        "pos": rec.pos,
        "gt": rec.genotype,
        "dp": rec.read_depth,
        "rsid": rec.rsid or "",
        "gene": ann.get("gene_symbol") or "",
        "hgvs_c": ann.get("hgvs_c") or "",
        "hgvs_p": ann.get("hgvs_p") or "",
        "consequence": ann.get("consequence") or "",
        "clnsig": ann.get("clinvar_clnsig") or "",
        "stars": ann.get("clinvar_review_stars"),
        "gnomad_af": ann.get("gnomad_af_global"),
        "gnomad_popmax": ann.get("gnomad_af_popmax"),
        "cadd": ann.get("cadd_phred"),
        "somatic": somatic,
        "pgx": bool(ann.get("pgx")),
        "ref": rec.ref,
        "alt": rec.alt,
        "qual": rec.qual,
    }


def _decode(value: Any) -> Any:
    if isinstance(value, (bytes, np.bytes_)):
        return bytes(value).decode("utf-8", errors="replace")
    if isinstance(value, np.generic):
        value = value.item()
    return value


# ---------------------------------------------------------------------------
# Handlers
# ---------------------------------------------------------------------------


@method("omics.detect_format")
def detect_format(p: dict[str, Any]) -> dict[str, Any]:
    filename = str(p.get("filename", "")).lower()
    with RangeFile(p["range_url"], p.get("token")) as rf:
        head = rf.read(64 * 1024)
    return _detect_format(filename, head)


def _detect_format(filename: str, head: bytes) -> dict[str, Any]:
    text = head[:4096].decode("latin1")
    ev: dict[str, Any] = {"suffix": filename[filename.rfind(".") :] if "." in filename else ""}
    if head.startswith(b"BCF\x02\x02"):
        return {"format": "vcf", "modality": "wgs", "evidence": {**ev, "note": "BCF binary"}}
    if head.startswith(b"CRAM"):
        return {"format": "cram", "modality": "wgs", "evidence": ev}
    if head.startswith(b"\x89HDF\r\n\x1a\n"):
        fmt = "h5ad" if filename.endswith(".h5ad") or filename.endswith(".loom") else "idat"
        return {"format": fmt, "modality": "scrnaseq" if fmt == "h5ad" else "epigenetics_methylation", "evidence": ev}
    if head.startswith(b"PAR1") or filename.endswith(".parquet"):
        return {"format": "parquet", "modality": "proteomics_affinity", "evidence": ev}
    gzip = head[:2] == b"\x1f\x8b"
    if text.startswith("##fileformat=VCF") or filename.endswith((".vcf", ".vcf.gz", ".gvcf", ".gvcf.gz")):
        return {"format": "vcf", "modality": "wgs", "evidence": {**ev, "gzip": gzip}}
    if "This data file is provided by 23andMe" in text or filename.endswith((".bim", ".fam", ".bed", ".pgen", ".pvar")) or "23andme" in filename:
        return {"format": "23andme", "modality": "dtc_genotyping_array", "evidence": ev}
    if filename.endswith((".fq", ".fastq", ".fq.gz", ".fastq.gz")):
        return {"format": "fastq", "modality": "wgs", "evidence": ev}
    if filename.endswith((".mzml", ".mzxml", ".raw")):
        return {"format": "mzml", "modality": "proteomics_ms", "evidence": ev}
    if filename.endswith(".mztab"):
        return {"format": "mztab", "modality": "proteomics_ms", "evidence": ev}
    if filename.endswith(".idat"):
        return {"format": "idat", "modality": "epigenetics_methylation", "evidence": ev}
    if filename.endswith(".biom"):
        return {"format": "biom", "modality": "microbiome_metagenomics", "evidence": ev}
    if re.search(r"kraken|bracken|metaphlan|humann", filename):
        return {"format": "kraken_tsv", "modality": "microbiome_metagenomics", "evidence": ev}
    if filename.endswith((".bw", ".bigwig")):
        return {"format": "bigwig", "modality": "epigenetics_atac", "evidence": ev}
    if filename.endswith((".bedgraph", ".bdg")):
        return {"format": "bedgraph", "modality": "epigenetics_methylation", "evidence": ev}
    if re.search(r"airr|tcr|bcr|clonotype|vdj", filename) or "sequence_id\t" in text and "v_call" in text:
        return {"format": "airr_tsv", "modality": "immune_repertoire", "evidence": ev}
    return {"format": "csv" if filename.endswith((".csv", ".tsv", ".txt")) else "unknown", "modality": "unknown", "evidence": ev}


@method("omics.detect_reference_genome")
def detect_reference_genome_handler(p: dict[str, Any]) -> dict[str, Any]:
    with RangeFile(p["range_url"], p.get("token")) as rf:
        try:
            header, is_bcf = read_header(rf)
        except Exception as exc:
            raise InvalidParams(f"not a readable VCF/BCF: {exc}") from exc
        contigs = _header_contigs(header, is_bcf)
        text = _header_text(header, is_bcf)
        seen: dict[str, tuple[str, int]] = {}
        if not any(contigs.values()):
            rf.seek(0)
            for rec in iter_variants(rf):
                if rec.rsid in {s[0] for s in (("rs4988235",), ("rs429358",), ("rs7412",))}:
                    seen[rec.rsid] = (rec.chrom, rec.pos)
                if len(seen) >= 2:
                    break
        genome, evidence = detect_reference_genome({normalise_chrom(k): v for k, v in contigs.items()}, text[:200_000], seen)
    return {"reference_genome": genome, "evidence": evidence}


@method("omics.index_vcf_to_tiledb")
def index_vcf_to_tiledb(p: dict[str, Any]) -> dict[str, Any]:
    tiledb_uri = str(p["tiledb_uri"])
    sample = str(p["sample_pseudonym"])
    max_variants = int(p.get("max_variants") or 0) or None
    qc = _Qc()
    high: list[dict[str, Any]] = []
    if not sample.strip() or max_variants is not None:
        raise InvalidParams("a complete index and a sample pseudonym are required")
    with RangeFile(p["range_url"], p.get("token")) as rf:
        header, is_bcf = read_header(rf)
        _validate_source(header, is_bcf, p.get("ref_genome"))
        rows: list[dict[str, Any]] = []
        count = 0
        with _open_array(tiledb_uri, str(p["tiledb_key_hex"]), "w") as arr:
            try:
                arr[sample] = None  # drop a previous index of this dataset
            except Exception:
                pass
            for rec in iter_variants(rf):
                count += 1
                ann = annotate(rec.info, rec.rsid)
                qc.add(rec)
                somatic = bool(rec.info.get("SOMATIC"))
                rows.append(_row(sample, rec, ann, somatic))
                if len(rows) >= BATCH:
                    _write_batch(arr, rows)
                    rows = []
                    emit_progress(0.05, f"{count:,} variants")
                if len(high) < MAX_HIGH_VALUE and is_high_value(ann, rec.genotype):
                    high.append(_sliced(rec, ann))
            _write_batch(arr, rows)
        result = qc.as_dict()
        result.update({"source_genome": "GRCh38", "sample_count": 1, "liftover_applied": False, "unmapped_after_liftover": 0,
                       "indexed_into_tiledb": count, "tiledb_uri": tiledb_uri, "coverage_note": "depth at variant records only",
                       "high_value_limit_reached": len(high) >= MAX_HIGH_VALUE})
        return {"variant_count": count, "high_value_variants": high, "qc": result, "liftover_applied": False}


@method("omics.slice_regions")
def slice_regions(p: dict[str, Any]) -> dict[str, Any]:
    regions = [str(r) for r in p.get("regions") or []]
    if not regions:
        raise InvalidParams("regions is required")
    merged_regions(regions)
    pseudonym = str(p.get("pseudonym") or "SAMPLE")
    min_depth = p.get("min_read_depth")
    _validate_depth(min_depth)
    if p.get("index_url") and (not p.get("index_token") or p.get("index_token") == p.get("token")):
        raise InvalidParams("an independent index token is required")
    with RangeFile(p["range_url"], p.get("token")) as rf:
        header, is_bcf = read_header(rf)
        _validate_source(header, is_bcf, p.get("ref_genome"))
        if is_bcf:
            header = VcfHeader(str(header).splitlines())
        head = header.sanitised(pseudonym)
        names = {normalise_chrom(c): c for c in header.contigs}
        variants: list[dict[str, Any]] = []
        lines: list[str] = []
        for rec in iter_variants(rf, regions, p.get("index_url"), p.get("index_token")):
            if min_depth is not None and (rec.read_depth is None or rec.read_depth < min_depth):
                continue
            if not all(re.fullmatch("[ACGTNacgtn]+", x) for x in (rec.ref, rec.alt)):
                raise InvalidParams("unsupported allele representation for VCF export")
            ann = annotate(rec.info, rec.rsid)
            variants.append(_sliced(rec, ann))
            fmt, value = ("GT", rec.genotype) if rec.read_depth is None else ("GT:DP", f"{rec.genotype}:{rec.read_depth}")
            lines.append("\t".join([names.get(rec.chrom, rec.chrom), str(rec.pos), rec.rsid or ".", rec.ref, rec.alt,
                                     ".", ".", ".", fmt, value]))
        return {"vcf_text": head + "\n".join(lines) + ("\n" if lines else ""), "variants": variants,
                "source_genome": "GRCh38", "liftover_applied": False,
                "access": {"used_index": bool(p.get("index_url")), **rf.stats}}


@method("omics.query_tiledb")
def query_tiledb(p: dict[str, Any]) -> dict[str, Any]:
    regions = [str(r) for r in p.get("regions") or []]
    if not regions:
        raise InvalidParams("regions is required")
    min_depth = p.get("min_depth")
    sample = p.get("sample")
    if not isinstance(sample, str) or not sample.strip():
        raise InvalidParams("a sample pseudonym is required")
    _validate_depth(min_depth)
    intervals = merged_regions(regions)
    out: list[dict[str, Any]] = []
    with _open_array(str(p["tiledb_uri"]), str(p["tiledb_key_hex"]), "r") as arr:
        for chrom, start, end in intervals:
            # tiledb-python slices are stop-exclusive; regions are 1-based inclusive.
            span = slice(start, end + 1)
            sel = (sample, chrom, span)
            data = arr.query()[sel]
            for i in range(int(data["pos"].size)):
                if not start <= int(data["pos"][i]) <= end:
                    continue
                dp = _decode(data["dp"][i])
                if min_depth is not None and (dp is None or dp < 0 or dp < int(min_depth)):
                    continue
                stars = int(_decode(data["stars"][i]))
                f = lambda name: (lambda v: None if math.isnan(v) else v)(float(_decode(data[name][i])))  # noqa: E731
                out.append(
                    {
                        "chrom": _decode(data["chrom"][i]),
                        "pos": int(data["pos"][i]),
                        "ref": _decode(data["ref"][i]) or ".",
                        "alt": _decode(data["alt"][i]) or ".",
                        "genotype": _decode(data["gt"][i]) or "./.",
                        "readDepth": dp if dp is not None and dp >= 0 else None,
                        "rsid": _decode(data["rsid"][i]) or None,
                        "geneSymbol": _decode(data["gene"][i]) or None,
                        "hgvsC": _decode(data["hgvs_c"][i]) or None,
                        "hgvsP": _decode(data["hgvs_p"][i]) or None,
                        "consequence": _decode(data["consequence"][i]) or None,
                        "clinvarClnsig": _decode(data["clnsig"][i]) or None,
                        "clinvarReviewStars": stars if stars >= 0 else None,
                        "gnomadAfGlobal": f("gnomad_af"),
                        "gnomadAfPopmax": f("gnomad_popmax"),
                        "caddPhred": f("cadd"),
                        "isSomatic": bool(_decode(data["somatic"][i])),
                    }
                )
    return {"variants": [{k: v for k, v in row.items() if v is not None} for row in out]}


# ---------------------------------------------------------------------------
# Metadata and quantitative features for the other modalities
# ---------------------------------------------------------------------------


@method("omics.extract_metadata")
def extract_metadata(p: dict[str, Any]) -> dict[str, Any]:
    fmt = str(p.get("format") or "").lower()
    filename = str(p.get("filename") or "")
    out: dict[str, Any] = {"qc_metrics": {}, "quantitative_features": []}
    with RangeFile(p["range_url"], p.get("token")) as rf:
        head = rf.read(64 * 1024)
        rf.seek(0)
        fmt = fmt if fmt and fmt != "unknown" else _detect_format(filename, head)["format"]
        if fmt in ("vcf", "bcf", "23andme", "plink"):
            _metadata_variants(rf, out, fmt, head)
        elif fmt in ("bam", "cram", "fastq"):
            _metadata_reads(rf, out, fmt)
        elif fmt == "h5ad":
            _metadata_h5ad(rf, out)
        elif fmt in ("parquet", "csv", "mztab"):
            _metadata_table(rf, out, fmt, filename)
        elif fmt == "mzml":
            _metadata_mzml(rf, out)
        elif fmt == "kraken_tsv" or fmt == "biom":
            _metadata_microbiome(rf, out, fmt, head)
        elif fmt == "airr_tsv":
            _metadata_airr(rf, out)
        else:
            out["qc_metrics"]["status"] = f"{fmt}: metadata extraction not implemented for this format"
    return out


def _metadata_variants(rf: RangeFile, out: dict[str, Any], fmt: str, head: bytes) -> None:
    if fmt in ("23andme", "plink"):
        out["qc_metrics"]["status"] = "array metadata extraction unavailable"
        return
    try:
        header, is_bcf = read_header(rf)
    except Exception as exc:
        out["qc_metrics"]["status"] = "unreadable header"
        return
    contigs = _header_contigs(header, is_bcf)
    text = _header_text(header, is_bcf)
    genome, _ = detect_reference_genome(contigs, text)
    out["reference_genome"] = genome
    out["qc_metrics"]["sample_count"] = len(header.samples) if is_bcf else header.sample_count
    if out["qc_metrics"]["sample_count"] != 1:
        out["qc_metrics"]["status"] = "not a single-sample file"
        return
    m = re.search(r"(GATK|DeepVariant|Strelka|FreeBayes|dragen| Sentieon|bcftools|samtools)[^\n]*", text, re.I)
    if m:
        out["sequencing_platform"] = m.group(1).strip()
    m = re.search(r"##(?:GATKCommandLine|source|dragen|sentieon)[^\n]*?(illumina|pacbio|oxford ?nanopore|ion ?torrent|bgi|mgi)", text, re.I)
    if m:
        out["sequencing_platform"] = out.get("sequencing_platform", m.group(1)) + f" ({m.group(2)})"
    qc = _Qc()
    n = 0
    for rec in iter_variants(rf):
        qc.add(rec)
        n += 1
        if n >= 200_000:
            break
    out["qc_metrics"].update(qc.as_dict())
    out["qc_metrics"]["sample_count"] = getattr(header, "sample_count", None) if not is_bcf else len(header.samples)
    out["qc_metrics"]["coverage_note"] = "depth at variant records only"
    if n >= 200_000:
        out["qc_metrics"]["coverage_note"] = "estimated from the first 200,000 records"


def _metadata_reads(rf: RangeFile, out: dict[str, Any], fmt: str) -> None:
    try:
        import pysam

        from .genomics import pipe_from

        handle = pipe_from(rf)
        af = pysam.AlignmentFile(handle, "rb" if fmt != "fastq" else "r") if fmt == "bam" else None
        if af is None:
            out["qc_metrics"]["status"] = f"{fmt}: header-only metadata"
            return
        contigs = {normalise_chrom(k): int(v.length) for k, v in af.header.contigs.items() if v.length}
        genome, _ = detect_reference_genome(contigs, str(af.header))
        out["reference_genome"] = genome
        out["qc_metrics"]["contig_count"] = len(contigs)
    except Exception as exc:
        out["qc_metrics"]["status"] = "read-level metadata unavailable"


def _metadata_h5ad(rf: RangeFile, out: dict[str, Any]) -> None:
    try:
        import h5py
    except ImportError:
        out["qc_metrics"]["status"] = "h5py not installed"
        return
    try:
        with h5py.File(rf, "r") as h5:
            shape = tuple(h5["X"].shape) if "X" in h5 else (h5["n_obs"].shape[0] if "n_obs" in h5 else None)  # type: ignore[union-attr]
            out["qc_metrics"]["matrix_shape"] = list(shape) if shape else None
            out["sample_type"] = _h5_attr(h5, "obs/tissue") or _h5_attr(h5, "uns/tissue")
    except Exception as exc:
        out["qc_metrics"]["status"] = "h5ad metadata unavailable"


def _h5_attr(h5: Any, path: str) -> str | None:
    try:
        if path in h5:
            v = h5[path][()]
            if hasattr(v, "tolist"):
                v = v.tolist()
            return str(v) if not isinstance(v, list) else str(v[0])
    except Exception:
        return None
    return None


def _metadata_table(rf: RangeFile, out: dict[str, Any], fmt: str, filename: str) -> None:
    try:
        import pandas as pd

        if fmt == "parquet":
            df = pd.read_parquet(io.BytesIO(rf.read_all(512 * 1024 * 1024)))
        elif fmt == "mztab":
            lines = [ln for ln in rf.read(32 * 1024 * 1024).decode("utf-8", errors="replace").splitlines() if not ln.startswith("MTD")]
            df = pd.read_csv(io.StringIO("\n".join(lines)), sep="\t", comment="#", low_memory=False)
        else:
            sep = "\t" if filename.endswith((".tsv", ".txt")) or "\t" in rf.read(4096).decode("utf-8", errors="replace") else ","
            rf.seek(0)
            df = pd.read_csv(io.BytesIO(rf.read_all(512 * 1024 * 1024)), sep=sep, low_memory=False)
    except Exception as exc:
        out["qc_metrics"]["status"] = "table metadata unavailable"
        return
    out["qc_metrics"].update({"rows": int(len(df)), "columns": list(map(str, df.columns))[:50]})
    cols = {str(c).lower(): c for c in df.columns}
    id_col = next((cols[k] for k in cols if any(t in k for t in ("uniprot", "protein_id", "accession", "protein", "hmdb", "metabolite", "compound", "kegg", "chebi"))), None)
    val_col = next((cols[k] for k in cols if any(t in k for t in ("abundance", "npx", "concentration", "intensity", "value", "level", "area", "amount")) and pd.api.types.is_numeric_dtype(df[cols[k]])), None)
    if id_col and val_col:
        out["qc_metrics"].update({"feature_columns": [str(id_col), str(val_col)], "candidate_only": True,
                                  "rows_examined": min(len(df), 5000), "partial": len(df) > 5000 or (fmt == "mztab" and rf.size > 32 * 1024 * 1024)})
        domain = "metabolite" if any(t in str(id_col).lower() for t in ("hmdb", "metabolite", "compound", "kegg", "chebi")) else "protein_abundance"
        for _, row in df.head(5_000).iterrows():
            val = row[val_col]
            if pd.isna(val) or pd.isna(row[id_col]) or not math.isfinite(float(val)):
                continue
            out["quantitative_features"].append({"metadata": {"source": "inferred_columns", "candidate_only": True}, "feature_domain": domain, "feature_id": str(row[id_col]), "feature_label": str(row[id_col]), "numeric_value": float(val)})


def _metadata_mzml(rf: RangeFile, out: dict[str, Any]) -> None:
    text = rf.read(4 * 1024 * 1024).decode("utf-8", errors="replace")
    out["qc_metrics"]["spectra_estimate"] = text.count("<spectrum ")
    m = re.search(r"<cvParam[^>]*accession=\"MS:1000529\"[^>]*name=\"([^\"]+)\"", text)  # instrument model
    if m:
        out["sequencing_platform"] = m.group(1)


def _metadata_microbiome(rf: RangeFile, out: dict[str, Any], fmt: str, head: bytes) -> None:
    qc = out["qc_metrics"]
    if not head or len(head) != rf.size or fmt == "biom":
        qc.update({"status": "complete supported table required", "partial": len(head) < rf.size})
        return
    text = head.decode("utf-8", errors="strict")
    rows = list(csv.DictReader(io.StringIO(text), delimiter="\t" if "\t" in text.splitlines()[0] else ","))
    if not rows or len(rows) > 2000:
        qc.update({"status": "no complete table in the preview", "partial": True})
        return
    taxa = [c for c in rows[0] if c and c.lower() in ("taxon", "name", "clade_name", "organism")]
    values = [c for c in rows[0] if c and c.lower() in ("abundance", "relative_abundance", "fraction", "percentage", "count")]
    if len(taxa) != 1 or len(values) != 1:
        qc["status"] = "ambiguous taxon or abundance column"
        return
    pairs: list[tuple[str, float]] = []
    scales: set[bool] = set()
    for row in rows:
        label, text_value = (row.get(taxa[0]) or "").strip(), (row.get(values[0]) or "").strip()
        try:
            value = float(text_value.removesuffix("%"))
        except ValueError:
            continue
        if label and math.isfinite(value) and value >= 0:
            pairs.append((label, value))
            scales.add(text_value.endswith("%"))
    total = sum(value for _, value in pairs)
    qc.update({"rows": len(rows), "excluded": len(rows) - len(pairs)})
    if len(pairs) != len(rows) or len(scales) != 1 or total <= 0 or not math.isfinite(total) or len({t for t, _ in pairs}) != len(pairs):
        qc["status"] = "incomplete or inconsistent abundance data"
        return
    props = [(t, v / total) for t, v in pairs]
    qc.update({"shannon_diversity": round(-sum(p * math.log(p) for _, p in props if p > 0), 4), "denominator": total})
    for label, value in props:
        out["quantitative_features"].append({"feature_domain": "microbiome_taxon", "feature_id": label, "feature_label": label,
                                            "numeric_value": round(value, 6), "unit_or_scale": "relative_abundance"})


def _metadata_airr(rf: RangeFile, out: dict[str, Any]) -> None:
    if rf.size > 32 * 1024 * 1024:
        out["qc_metrics"].update({"status": "incomplete repertoire", "partial": True})
        return
    text = rf.read(32 * 1024 * 1024).decode("utf-8", errors="replace")
    rows = list(csv.DictReader(io.StringIO(text), delimiter="\t"))
    count_col = next((c for c in (rows[0] if rows else {}) if c in ("duplicate_count", "clone_count", "count", "template_count")), None)
    if rows and count_col:
        counts = []
        for r in rows:
            try:
                counts.append(float(r[count_col]))
            except (ValueError, TypeError):
                pass
        total = sum(counts)
        if len(counts) != len(rows) or any(n < 0 or not n.is_integer() for n in counts) or not math.isfinite(total) or total <= 0:
            out["qc_metrics"]["status"] = "incomplete or inconsistent counts"
            return
        props = [c / total for c in counts]
        out["qc_metrics"]["clonal_shannon"] = round(-sum(p * math.log(p) for p in props if p > 0), 4)
        out["qc_metrics"]["clones"] = len(counts)
