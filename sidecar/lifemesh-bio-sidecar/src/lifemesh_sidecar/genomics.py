"""Genomics readers that work over the loopback range proxy: BGZF/gzip streams,
VCF text parsing, a tabix (.tbi) reader for O(1) region seeks, pipe-fed pysam
for BCF, reference-genome detection (docs/01 §4.2–4.3).

Nothing here writes to disk: decompressed bytes live in memory only and are
dropped as soon as the parser moves on.
"""
from __future__ import annotations

import gzip
import os
import struct
import threading
import math
import re
import zlib
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator

from .remote import RangeFile

# ---------------------------------------------------------------------------
# Reference genome detection (docs/01 §4.3)
# ---------------------------------------------------------------------------

# Chromosome lengths that differ between builds — read from ##contig lines.
CONTIG_LENGTHS: dict[str, dict[str, int]] = {
    "GRCh37": {"1": 249250621, "2": 243199373, "3": 198022430, "X": 155270560, "Y": 59373566},
    "GRCh38": {"1": 248956422, "2": 242193529, "3": 198295559, "X": 156040895, "Y": 57227415},
    "T2T-CHM13": {"1": 248387497, "2": 242696732, "3": 201641442, "X": 154259566, "Y": 57427828},
}
HEADER_MARKERS: tuple[tuple[str, str], ...] = (
    ("GRCh37", "hg19"), ("GRCh37", "grch37"), ("GRCh38", "hg38"), ("GRCh38", "grch38"), ("T2T-CHM13", "chm13"), ("T2T-CHM13", "t2t"),
)
# Sentinel sites whose coordinate differs between builds: (rsid, chrom, GRCh37 pos, GRCh38 pos).
SENTINELS: tuple[tuple[str, str, int, int], ...] = (
    ("rs4988235", "2", 136608646, 135851631),  # LCT -13910C>T
    ("rs429358", "19", 45411941, 44908684),  # APOE
    ("rs7412", "19", 45410042, 44906785),  # APOE
)


def normalise_chrom(chrom: str) -> str:
    c = chrom.strip()
    if c.lower().startswith("chr"):
        c = c[3:]
    return "MT" if c.upper() in ("M", "MT") else c.upper()


def detect_reference_genome(contigs: dict[str, int], header_text: str = "", seen_rsids: dict[str, tuple[str, int]] | None = None) -> tuple[str, dict[str, Any]]:
    """Require consistent build evidence. A command line or sample name is not a reference declaration."""
    declared = "\n".join(line.lower() for line in header_text.splitlines() if line.lower().startswith(("##reference=", "##assembly=")))
    hints = {build for build, marker in HEADER_MARKERS if re.search(r"(?<![a-z0-9])" + marker + r"(?![a-z0-9])", declared)}
    canonical = {normalise_chrom(c): n for c, n in contigs.items() if n}
    scores = {build: sum(canonical.get(c) == length for c, length in lengths.items()) for build, lengths in CONTIG_LENGTHS.items()}
    builds = hints | {build for build, score in scores.items() if score}
    evidence: dict[str, Any] = {"contig_matches": scores, "header_hint": next(iter(hints)) if len(hints) == 1 else None, "sentinel": None}
    for rsid, chrom, g37, g38 in SENTINELS:
        hit = (seen_rsids or {}).get(rsid)
        if hit and normalise_chrom(hit[0]) == chrom and hit[1] in (g37, g38) and g37 != g38:
            evidence["sentinel"] = {"rsid": rsid, "chrom": chrom, "pos": hit[1]}
            builds.add("GRCh37" if hit[1] == g37 else "GRCh38")
    if len(builds) == 1:
        build = next(iter(builds))
        if all(canonical.get(c, n) == n for c, n in CONTIG_LENGTHS[build].items()):
            return build, evidence
    evidence["conflict"] = bool(builds)
    return "unknown", evidence


# ---------------------------------------------------------------------------
# BGZF random-access reader over a RangeFile (virtual offsets, no disk)
# ---------------------------------------------------------------------------

BGZF_HEADER = 18


class BgzfReader:
    """Reads BGZF (bgzip) blocks from a seekable remote file with tabix-style virtual offsets.

    A virtual offset is ``(compressed block address << 16) | offset within the decompressed block``:
    it identifies the exact byte where a record starts, so a tabix index entry can be
    followed with a single small HTTP range request.
    """

    def __init__(self, rf: RangeFile):
        self.rf = rf
        self._pending = b""
        self._pos = 0
        self._cur_addr = 0  # address of the block to load next
        self._loaded = None  # address of the block currently in memory
        self._block = b""
        self._eof = False
        self._skip = 0

    def tell_virtual(self) -> int:
        return ((self._loaded or 0) << 16) | self._pos

    def seek_virtual(self, voffset: int) -> None:
        self._cur_addr = voffset >> 16
        self._skip = voffset & 0xFFFF
        self._pending = b""
        self._block = b""
        self._pos = 0
        self._loaded = None
        self._eof = False

    def _block_size(self, addr: int) -> int | None:
        self.rf.seek(addr)
        head = self.rf.read(12)
        if len(head) < 12 or head[0] != 31 or head[1] != 139:
            return None
        xlen = struct.unpack("<H", head[10:12])[0]
        extra = self.rf.read(xlen)
        i = 0
        while i + 4 <= len(extra):
            si1, si2, slen = extra[i], extra[i + 1], struct.unpack("<H", extra[i + 2 : i + 4])[0]
            if si1 == 66 and si2 == 67 and slen == 2:
                return struct.unpack("<H", extra[i + 4 : i + 6])[0] + 1
            i += 4 + slen
        return None

    def _advance(self) -> bool:
        """Move to the next block (or the one chosen by seek_virtual) and inflate it."""
        if self._loaded is not None:
            size = self._block_size(self._loaded)
            if size is None:
                self._eof = True
                return False
            self._cur_addr = self._loaded + size
        size = self._block_size(self._cur_addr)
        if size is None:
            self._eof = True
            return False
        self.rf.seek(self._cur_addr)
        body = self.rf.read(size)
        try:
            self._block = zlib.decompress(body[12 + struct.unpack("<H", body[10:12])[0] : -8], -15)
        except zlib.error:
            self._eof = True
            return False
        if not self._block:
            self._eof = True  # the empty EOF-marker block
            return False
        self._loaded = self._cur_addr
        self._pos = min(self._skip, len(self._block))
        self._skip = 0
        return True

    def readline(self) -> bytes:
        while True:
            if self._pos < len(self._block):
                idx = self._block.find(b"\n", self._pos)
                if idx >= 0:
                    line = self._pending + self._block[self._pos : idx + 1]
                    self._pending = b""
                    self._pos = idx + 1
                    return line
                self._pending += self._block[self._pos :]
                self._pos = len(self._block)
            if not self._advance():
                line, self._pending = self._pending, b""
                return line


def is_bgzf(head: bytes) -> bool:
    return len(head) >= 18 and head[0] == 31 and head[1] == 139 and bool(head[3] & 4) and head[12] == 66 and head[13] == 67


def is_gzip(head: bytes) -> bool:
    return len(head) >= 2 and head[0] == 31 and head[1] == 139


class TextSource:
    """Line reader over plain, gzip or BGZF data with virtual tell/seek when the format allows it."""

    def __init__(self, rf: RangeFile):
        self.rf = rf
        rf.seek(0)
        head = rf.read(18)
        rf.seek(0)
        self.random_access = False
        self._readline: Callable[[], bytes]
        if is_bgzf(head):
            reader = BgzfReader(rf)
            self._readline, self._tell, self._seek = reader.readline, reader.tell_virtual, reader.seek_virtual
            self.random_access = True
        elif is_gzip(head):
            gz = gzip.GzipFile(fileobj=rf)
            self._readline = gz.readline
            self._tell = rf.tell
            self._seek = None
        else:
            self._readline, self._tell, self._seek = rf.readline, rf.tell, rf.seek
            self.random_access = True

    def readline(self) -> bytes:
        return self._readline().rstrip(b"\r\n")

    def __iter__(self) -> Iterator[bytes]:
        while True:
            line = self.readline()
            if not line:
                return
            yield line

    def tell(self) -> int:
        return self._tell()

    def seek(self, voffset: int) -> None:
        if self._seek is None:
            raise RuntimeError("this source does not support random access")
        self._seek(voffset)


def pipe_from(rf: RangeFile):
    """Expose the remote file through a pipe so pysam (which needs a fileno) can read BCF/BAM/CRAM sequentially."""
    r, w = os.pipe()

    def feed() -> None:
        try:
            with os.fdopen(w, "wb", closefd=True) as out:
                while True:
                    chunk = rf.read(1 << 20)
                    if not chunk:
                        break
                    out.write(chunk)
        except (BrokenPipeError, OSError):
            pass

    threading.Thread(target=feed, daemon=True).start()
    return os.fdopen(r, "rb")


# ---------------------------------------------------------------------------
# VCF parsing
# ---------------------------------------------------------------------------


@dataclass
class VcfRecord:
    chrom: str
    pos: int
    ref: str
    alt: str
    genotype: str
    rsid: str | None = None
    qual: float | None = None
    filter: str | None = None
    info: dict[str, Any] = field(default_factory=dict)
    read_depth: int | None = None
    gq: float | None = None
    fields: list[str] = field(default_factory=list)
    line: str = ""


def parse_info(info_text: str) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if info_text in (".", ""):
        return out
    for item in info_text.split(";"):
        if not item:
            continue
        if "=" in item:
            k, v = item.split("=", 1)
            out[k] = v
        else:
            out[item] = True
    return out


def genotype_text(gt: str) -> str:
    return gt if re.fullmatch(r"[.01]([/|][.01])?", gt) else "."


def parse_vcf_line(line: str, sample_index: int = 0) -> VcfRecord:
    f = line.rstrip("\r\n").split("\t")
    if len(f) != 10 or sample_index != 0:
        raise ValueError("a single sample is required for personal variant analysis")
    if "," in f[4]:
        raise ValueError("multi-allelic records require allele-specific normalization")
    if int(f[1]) <= 0:
        raise ValueError("invalid VCF position")
    fmt_keys = f[8].split(":") if len(f) > 9 else []
    sample = f[9 + sample_index].split(":") if len(f) > 9 + sample_index else []
    gt = sample[fmt_keys.index("GT")] if "GT" in fmt_keys and fmt_keys.index("GT") < len(sample) else "."
    try:
        depth = int(sample[fmt_keys.index("DP")])
    except (ValueError, IndexError):
        depth = None
    try:
        gq = float(sample[fmt_keys.index("GQ")])
    except (ValueError, IndexError):
        gq = None
    return VcfRecord(
        chrom=normalise_chrom(f[0]),
        pos=int(f[1]),
        ref=f[3],
        alt=f[4],
        genotype=genotype_text(gt),
        rsid=f[2] if re.fullmatch(r"rs[0-9]+", f[2]) else None,
        qual=float(f[5]) if f[5] not in (".", "") else None,
        filter=f[6] if f[6] != "." else None,
        info=parse_info(f[7]),
        read_depth=depth if depth is not None and 0 <= depth < 2**31 else None,
        gq=gq,
        fields=f,
        line=line.rstrip("\r\n"),
    )


class VcfHeader:
    def __init__(self, lines: list[str]):
        self.lines = lines
        self.contigs: dict[str, int] = {}
        self.sample_count = 0
        self.sample_names: list[str] = []
        for text in lines:
            if text.startswith("##contig") and "ID=" in text:
                try:
                    cid = text.split("ID=", 1)[1].split(",", 1)[0].rstrip(">")
                    length = int(text.split("length=", 1)[1].split(",", 1)[0].rstrip(">")) if "length=" in text else 0
                    if cid in self.contigs and length != self.contigs[cid]:
                        raise RuntimeError("conflicting contig lengths")
                    self.contigs[cid] = length
                except (IndexError, ValueError):
                    pass
            if text.startswith("#CHROM"):
                cols = text.split("\t")
                self.sample_names = cols[9:]
                self.sample_count = len(self.sample_names)

    def sanitised(self, sample_name: str) -> str:
        if self.sample_count != 1 or not re.fullmatch(r"[A-Za-z0-9_.-]+", sample_name):
            raise ValueError("a single pseudonymous sample is required")
        lines = ["##fileformat=VCFv4.2", "##reference=GRCh38"]
        for chrom, length in self.contigs.items():
            if re.fullmatch(r"(?:chr)?(?:[1-9]|1[0-9]|2[0-2]|X|Y|MT?)", chrom, re.I) and length > 0:
                lines.append(f"##contig=<ID={chrom},length={length}>")
        lines += ['##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
                  '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
                  "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t" + sample_name]
        return "\n".join(lines) + "\n"


def read_vcf_header(source: TextSource) -> VcfHeader:
    lines: list[str] = []
    while True:
        line = source.readline()
        if not line:
            break
        text = line.decode("utf-8", errors="replace")
        lines.append(text)
        if text.startswith("#CHROM"):
            break
    if not lines or not lines[-1].startswith("#CHROM"):
        raise ValueError("not a VCF: no #CHROM header line")
    return VcfHeader(lines)


# ---------------------------------------------------------------------------
# Tabix (.tbi) index — lets a region query seek instead of scanning
# ---------------------------------------------------------------------------

TBI_MAGIC = b"TBI\x01"


@dataclass
class _TbiRef:
    bins: dict[int, list[tuple[int, int]]]
    linear: list[int]


class TabixIndex:
    def __init__(self, data: bytes | None):
        if not data or not data.startswith(TBI_MAGIC):
            raise ValueError("not a tabix index")
        # tbx_conf_t: n_ref, format, col_seq, col_beg, col_end, meta, skip, l_nm, then NUL-separated names.
        self.n_ref = struct.unpack("<i", data[4:8])[0]
        self.format = struct.unpack("<i", data[8:12])[0]
        self.col_seq, self.col_beg, self.col_end, self.meta, self.skip, l_nm = struct.unpack("<iiiiii", data[12:36])
        names = data[36 : 36 + l_nm].split(b"\x00")[:-1]
        off = 36 + l_nm
        self.refs: dict[str, _TbiRef] = {}
        for name in names:
            n_bin = struct.unpack("<i", data[off : off + 4])[0]
            off += 4
            bins: dict[int, list[tuple[int, int]]] = {}
            for _ in range(n_bin):
                bid, n_chunk = struct.unpack("<Ii", data[off : off + 8])
                off += 8
                if bid == 37450:
                    off += 16 * n_chunk
                    continue
                bins[bid] = [struct.unpack("<QQ", data[off + 16 * i : off + 16 * i + 16]) for i in range(n_chunk)]
                off += 16 * n_chunk
            n_intv = struct.unpack("<i", data[off : off + 4])[0]
            off += 4
            linear = [struct.unpack("<Q", data[off + 8 * i : off + 8 * i + 8])[0] for i in range(n_intv)]
            off += 8 * n_intv
            self.refs[normalise_chrom(name.decode())] = _TbiRef(bins, linear)

    def chunks_for(self, chrom: str, start: int, end: int) -> list[tuple[int, int]]:
        """Virtual-offset chunks that may contain records overlapping 1-based [start, end]."""
        ref = self.refs.get(normalise_chrom(chrom))
        if ref is None:
            return []
        beg = start - 1
        min_offset = ref.linear[beg >> 14] if (beg >> 14) < len(ref.linear) else 0
        chunks = sorted({(max(s, min_offset), e) for bid in _reg2bins(beg, end) for s, e in ref.bins.get(bid, []) if e > s})
        merged: list[tuple[int, int]] = []
        for s, e in chunks:
            if merged and s <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], e))
            else:
                merged.append((s, e))
        return merged


def _reg2bins(beg: int, end: int) -> list[int]:
    """UCSC binning-index bin ids covering 0-based half-open [beg, end)."""
    end -= 1
    return [0, *(1 + (beg >> 26) + i for i in range((end >> 26) - (beg >> 26) + 1)), *(9 + (beg >> 23) + i for i in range((end >> 23) - (beg >> 23) + 1)), *(73 + (beg >> 20) + i for i in range((end >> 20) - (beg >> 20) + 1)), *(585 + (beg >> 17) + i for i in range((end >> 17) - (beg >> 17) + 1)), *(4681 + (beg >> 14) + i for i in range((end >> 14) - (beg >> 14) + 1))]


def parse_region(region: str) -> tuple[str, int, int]:
    """'chr7:55019017-55211628' → ('7', 55019017, 55211628) (1-based inclusive)."""
    match = re.fullmatch(r"(?:chr)?([1-9]|1[0-9]|2[0-2]|X|Y|MT?):([0-9]+)(?:-([0-9]+))?", region, re.I)
    if not match:
        raise ValueError("invalid genomic region")
    start, end = int(match[2]), int(match[3] or match[2])
    if start <= 0 or end < start or end >= 2**31:
        raise ValueError("invalid genomic interval")
    return normalise_chrom(match[1]), start, end


def merged_regions(regions: list[str]) -> list[tuple[str, int, int]]:
    merged: list[tuple[str, int, int]] = []
    for chrom, start, end in sorted(parse_region(r) for r in regions):
        if merged and merged[-1][0] == chrom and start <= merged[-1][2]:
            merged[-1] = chrom, merged[-1][1], max(end, merged[-1][2])
        else:
            merged.append((chrom, start, end))
    return merged


# ---------------------------------------------------------------------------
# Annotation helpers and prioritisation gene lists
# ---------------------------------------------------------------------------

CPIC_GENES: set[str] = {
    "CYP2D6", "CYP2C19", "CYP2C9", "CYP2C8", "CYP3A5", "CYP3A4", "CYP2B6", "CYP4F2", "VKORC1", "TPMT", "NUDT15", "DPYD", "SLCO1B1", "UGT1A1",
    "HLA-A", "HLA-B", "G6PD", "ABCG2", "ACE", "CACNA1S", "RYR1", "CFTR", "IFNL3", "IFNL4",
}
# ACMG SF v3.3 secondary-findings gene list (Lee et al., Genet Med 2025, PMID 40568962; the 81
# v3.2 genes plus ABCD1, CYP27A1, PLN). Built-in snapshot for prioritisation only.
ACMG_SF_GENES: set[str] = {
    "APC", "RET", "BRCA1", "BRCA2", "PALB2", "SDHD", "SDHAF2", "SDHC", "SDHB",
    "MAX", "TMEM127", "BMPR1A", "SMAD4", "TP53", "MLH1", "MSH2", "MSH6", "PMS2",
    "MEN1", "MUTYH", "NF2", "STK11", "PTEN", "RB1", "TSC1", "TSC2", "VHL",
    "WT1", "FBN1", "TGFBR1", "TGFBR2", "SMAD3", "ACTA2", "MYH11", "PKP2", "DSP",
    "DSC2", "TMEM43", "DSG2", "RYR2", "CASQ2", "TRDN", "TNNT2", "LMNA", "FLNC",
    "TTN", "BAG3", "DES", "RBM20", "TNNC1", "PLN", "COL3A1", "LDLR", "APOB",
    "PCSK9", "MYH7", "MYBPC3", "TNNI3", "TPM1", "MYL3", "ACTC1", "PRKAG2", "MYL2",
    "KCNQ1", "KCNH2", "SCN5A", "CALM1", "CALM2", "CALM3", "BTD", "CYP27A1", "GLA",
    "HFE", "OTC", "GAA", "ABCD1", "ACVRL1", "ENG", "TTR", "RYR1", "CACNA1S",
    "HNF1A", "RPE65", "ATP7B",
}
# Key pharmacogenomic markers (CPIC / PharmGKB allele-defining sites) — rsid → (gene, HGVS.p or HGVS.c when protein-neutral).
PGX_MARKERS: dict[str, tuple[str, str]] = {
    "rs4244285": ("CYP2C19", "c.681G>A"),  # *2
    "rs4986894": ("CYP2C19", "p.Glu212Ter"),  # *3
    "rs12248560": ("CYP2C19", "c.-3402C>T"),  # *17
    "rs28608440": ("CYP2C19", "c.1A>G"),  # *4
    "rs1799852": ("CYP2C9", "p.Arg144Cys"),  # *2
    "rs1057910": ("CYP2C9", "p.Ile359Leu"),  # *3
    "rs776746": ("CYP3A5", "c.6986A>G"),  # *3
    "rs2108622": ("CYP4F2", "p.Val433Met"),  # *3
    "rs4149056": ("SLCO1B1", "p.Val174Ala"),  # *5
    "rs9923231": ("VKORC1", "c.-1639G>A"),
    "rs3892097": ("CYP2D6", "c.506-1G>A"),  # *4 (no function)
    "rs5030867": ("CYP2D6", "c.2549del"),  # *3 (no function)
    "rs5030655": ("CYP2D6", "c.1707del"),  # *6 (no function)
    "rs1065852": ("CYP2D6", "p.Pro34Ser"),  # *10 (decreased; tagged with rs1135840)
    "rs28371725": ("CYP2D6", "c.2988G>A"),  # *41 (decreased)
    "rs16947": ("CYP2D6", "p.Arg296Cys"),  # *2 haplotype tag
    "rs1135840": ("CYP2D6", "p.Ser486Thr"),  # *2 / *10 haplotype tag
    "rs1800462": ("TPMT", "p.Ala80Pro"),  # *2
    "rs116855232": ("NUDT15", "p.Arg139Cys"),  # *3
    "rs3918290": ("DPYD", "c.1905+1G>A"),  # *2A
    "rs55886062": ("DPYD", "p.Ile560Ser"),  # *13
    "rs67376798": ("DPYD", "p.Asp949Val"),
    "rs75017182": ("DPYD", "c.1129-5923C>G"),  # HapB3 (no function)
    "rs2306283": ("SLCO1B1", "p.Asn130Asp"),  # *2 (increased)
    "rs887829": ("UGT1A1", "c.-41_40dup"),  # *28
    "rs11572080": ("CYP2C8", "p.Ile269Phe"),  # *2
    "rs10509681": ("CYP2C8", "p.Arg232Gly"),  # *3
    "rs3745274": ("CYP2B6", "p.Gln172His"),  # *6
    "rs35599367": ("CYP3A4", "c.15389+1G>A"),  # *22
    "rs2231142": ("ABCG2", "p.Gln141Lys"),
    "rs1050828": ("G6PD", "p.Ser188Phe"),
    "rs1050829": ("G6PD", "p.Val68Met"),
    "rs113993960": ("CFTR", "p.Phe508del"),
    "rs113993959": ("CFTR", "p.Gly542Ter"),
    "rs75527207": ("CFTR", "p.Gly551Asp"),
    "rs12979860": ("IFNL3", "c.-3176C>T"),
}
HIGH_IMPACT = frozenset(
    {"missense_variant", "frameshift_variant", "stop_gained", "stop_lost", "start_lost", "splice_acceptor_variant", "splice_donor_variant", "inframe_deletion", "inframe_insertion", "transcript_ablation", "coding_sequence_variant", "disruptive_inframe_deletion", "disruptive_inframe_insertion"}
)
PATHOGENIC_TERMS = ("pathogenic", "likely_pathogenic", "drug_response", "risk_factor", "conflicting_interpretations")


def _float(value: Any) -> float | None:
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def annotate(info: dict[str, Any], rsid: str | None) -> dict[str, Any]:
    """Gene, HGVS, consequence, ClinVar, gnomAD and CADD out of INFO (VEP `ANN`/`CSQ`, ClinVar VCF, gnomAD, CADD) plus the PGx marker table."""
    out: dict[str, Any] = {"gene_symbol": None, "hgvs_c": None, "hgvs_p": None, "consequence": None, "clinvar_clnsig": None, "clinvar_review_stars": None, "gnomad_af_global": None, "gnomad_af_popmax": None, "cadd_phred": None, "pgx": False}
    marker = PGX_MARKERS.get(rsid) if rsid else None
    ann = info.get("ANN") or info.get("CSQ") or info.get("ANNOTATION")
    if isinstance(ann, str) and ann:
        # VEP ANN: Allele|Annotation|Impact|Gene_Name|Gene_ID|Feature_Type|Feature_ID|Biotype|Rank|HGVS.c|HGVS.p|...
        parts = ann.split(",")[0].split("|")
        if len(parts) >= 11:
            out["consequence"] = parts[1] or None
            out["gene_symbol"] = parts[3] or None
            out["hgvs_c"] = parts[9] or None
            out["hgvs_p"] = parts[10] or None
    gene = out["gene_symbol"]
    if not gene:
        for key in ("GENEINFO", "SYMBOL", "GENE", "GENE_NAME"):
            value = info.get(key)
            if isinstance(value, str) and value:
                gene = value.split("|")[0].split(";")[0].split(":")[0]
                break
    if gene and gene.startswith("Gene_ID:"):
        gene = gene.split(":", 1)[1]
    out["gene_symbol"] = gene or (marker[0] if marker else None)
    if marker:
        # The marker table is a prioritization hint, not an allele-specific HGVS annotation.
        out["pgx"] = True
    clnsig = info.get("CLNSIG")
    if isinstance(clnsig, str) and clnsig and (gene or not marker):
        out["clinvar_clnsig"] = clnsig.replace("_", " ").title() if ("_" in clnsig or clnsig.isupper()) else clnsig
    stars = info.get("CLNREVSTAT")
    if isinstance(stars, str):
        out["clinvar_review_stars"] = {"practiceGuideline": 4, "reviewed by expert panel": 3, "criteriaProvidedMultipleSubmittersNoConflicts": 2, "criterionProvidedSingleSubmitter": 1}.get(stars, 0 if stars else None)
    date = info.get("CLNVC") or info.get("CLNDAT")
    if isinstance(date, str) and date and date.count("-") == 2 and len(date) == 10:
        out["clinvar_version_date"] = date
    for key in ("gnomADAF", "gnomAD_AF"):
        if key in info and out["gnomad_af_global"] is None:
            out["gnomad_af_global"] = _float(str(info[key]).split(",")[0].split(":")[-1])
    if "gnomAD_POPMAX_AF" in info:
        out["gnomad_af_popmax"] = _float(info["gnomAD_POPMAX_AF"])
    if "CADD_phred" in info:
        out["cadd_phred"] = _float(info["CADD_phred"])
    if out["gene_symbol"]:
        out["pgx"] = out["pgx"] or out["gene_symbol"].upper() in CPIC_GENES
    return out


def is_high_value(ann: dict[str, Any], genotype: str) -> bool:
    if genotype_text(genotype) != genotype or "." in genotype or "1" not in genotype:
        return False
    if ann["pgx"]:
        return True
    clnsig = (ann.get("clinvar_clnsig") or "").lower()
    if clnsig and any(term in clnsig for term in PATHOGENIC_TERMS):
        return True
    if ann.get("gene_symbol") and ann["gene_symbol"].upper() in ACMG_SF_GENES and (ann.get("consequence") in HIGH_IMPACT or ann.get("hgvs_p")):
        return True
    return False


def qc_metrics(records: list[VcfRecord]) -> dict[str, Any]:
    ti = tv = snps = indels = 0
    het = hom = depth_sum = 0
    depths = 0
    quals: list[float] = []
    for r in records:
        if len(r.ref) == 1 and len(r.alt) == 1 and r.ref in "ACGT" and r.alt in "ACGT":
            snps += 1
            if (r.ref in "CT") != (r.alt in "CT"):
                tv += 1
            else:
                ti += 1
        else:
            indels += 1
        if r.genotype.startswith("0/1") or r.genotype.startswith("1/0"):
            het += 1
        elif r.genotype.startswith("1/1"):
            hom += 1
        if r.read_depth is not None:
            depth_sum += r.read_depth
            depths += 1
        if r.qual is not None:
            quals.append(r.qual)
    return {
        "tiTv": round(ti / tv, 4) if tv else None,
        "hetHomRatio": round(het / hom, 4) if hom else None,
        "snpCount": snps,
        "indelCount": indels,
        "hetCount": het,
        "homCount": hom,
        "meanDepth": round(depth_sum / depths, 2) if depths else None,
        "meanQual": round(sum(quals) / len(quals), 2) if quals else None,
        "evaluated": len(records),
    }
