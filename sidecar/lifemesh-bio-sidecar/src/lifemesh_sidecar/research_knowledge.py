"""Abridged, dated pharmacogenomic / ClinVar / PGS knowledge used by the research runners.

Shipped for prioritisation only. Refresh it through the literature radar
(pipeline 4) or replace it with the full PharmCAT / OpenCRAVAT / PGS Catalog
data before any clinical interpretation.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

SNAPSHOT_VERSION = "lifemesh-clinvar-snapshot@2026.06"
POPS = ("EUR", "EAS", "SAS", "AFR", "AMR")


def gene_phenotype(gene: str, functions: list[str], activity: float) -> tuple[str, str]:
    """Return (phenotype, lookup key) from the multiset of allele functions."""
    n_no = functions.count("no")
    n_dec = functions.count("decreased")
    n_inc = functions.count("increased")
    if gene == "CYP2D6":
        if activity == 0:
            return "Poor Metabolizer", "Poor Metabolizer"
        if activity <= 1.0:
            return "Intermediate Metabolizer", "Intermediate Metabolizer"
        if activity <= 2.25:
            return "Normal Metabolizer", "Normal Metabolizer"
        return "Ultrarapid Metabolizer", "Ultrarapid Metabolizer"
    if gene == "CYP2C19":
        if n_no >= 2:
            return "Poor Metabolizer", "Poor Metabolizer"
        if n_no == 1:
            return "Intermediate Metabolizer", "Intermediate Metabolizer"
        if n_inc == 1:
            return "Rapid Metabolizer", "Rapid Metabolizer"
        if n_inc >= 2:
            return "Ultrarapid Metabolizer", "Ultrarapid Metabolizer"
        return "Normal Metabolizer", "Normal Metabolizer"
    if gene in ("CYP2C9", "CYP2C8", "CYP3A5", "CYP2B6", "CYP3A4"):
        if n_no >= 2 or (gene == "CYP2C9" and n_no == 1 and n_dec >= 1):
            return "Poor Metabolizer", "Poor Metabolizer"
        if n_no >= 1 or n_dec >= 1:
            return "Intermediate Metabolizer", "Intermediate Metabolizer"
        return "Normal Metabolizer", "Normal Metabolizer"
    if gene == "SLCO1B1":
        if n_dec >= 2:
            return "Poor Function", "Poor Function"
        if n_dec == 1:
            return "Decreased Function", "Decreased Function"
        if n_inc >= 1:
            return "Increased Function", "Increased Function"
        return "Normal Function", "Normal Function"
    if gene == "VKORC1":
        if n_dec >= 2:
            return "High warfarin sensitivity (low dose requirement)", "High sensitivity"
        if n_dec == 1:
            return "Intermediate warfarin sensitivity", "Intermediate sensitivity"
        return "Normal warfarin sensitivity", "Normal sensitivity"
    if gene == "DPYD":
        score = 2.0 - n_no - 0.5 * n_dec
        if score <= 0.5:
            return "Poor Metabolizer", "Poor Metabolizer"
        if score < 2.0:
            return "Intermediate Metabolizer", "Intermediate Metabolizer"
        return "Normal Metabolizer", "Normal Metabolizer"
    if gene in ("TPMT", "NUDT15"):
        if n_no >= 2:
            return "Poor Metabolizer", "Poor Metabolizer"
        if n_no == 1 or n_dec >= 1:
            return "Intermediate Metabolizer", "Intermediate Metabolizer"
        return "Normal Metabolizer", "Normal Metabolizer"
    if gene == "UGT1A1":
        if n_no + n_dec >= 2:
            return "Poor Metabolizer", "Poor Metabolizer"
        if n_no + n_dec == 1:
            return "Intermediate Metabolizer", "Intermediate Metabolizer"
        return "Normal Metabolizer", "Normal Metabolizer"
    if gene == "CYP4F2":
        return ("Decreased Metabolizer", "Decreased Metabolizer") if n_dec else ("Normal Metabolizer", "Normal Metabolizer")
    if gene == "ABCG2":
        return ("Poor Function", "Poor Function") if n_dec >= 2 else ("Decreased Function", "Decreased Function") if n_dec == 1 else ("Normal Function", "Normal Function")
    if gene == "G6PD":
        if n_no >= 1:
            return "G6PD deficient", "Deficient"
        if n_dec >= 1:
            return "G6PD deficient (variant of variable severity)", "Deficient"
        return "Normal G6PD activity", "Normal"
    if gene == "IFNL3/4":
        return ("IFNL3/4 CC (favourable) genotype", "CC") if functions.count("uncertain") == 0 else ("IFNL3/4 CT/TT genotype", "CT/TT")
    return "Normal Metabolizer", "Normal Metabolizer"


# (gene, lookup key) -> [(drug, recommendation, classification, cpic level)]
CPIC_ABRIDGED: dict[tuple[str, str], list[tuple[str, str, str, str]]] = {
    ("CYP2D6", "Poor Metabolizer"): [
        ("codeine", "Avoid codeine because of the risk of respiratory depression and no analgesia; use morphine or a non-opioid analgesic instead.", "Strong", "1A"),
        ("tramadol", "Avoid tramadol because of the risk of reduced analgesia; use another analgesic if clinically appropriate.", "Strong", "1A"),
        ("tamoxifen", "Avoid tamoxifen if possible; the formation of endoxifen is strongly reduced. Consider alternative hormonal therapy.", "Strong", "1A"),
        ("atomoxetine", "Select an alternative drug or decrease the starting dose and titrate to effect.", "Moderate", "2A"),
        ("vortioxetine", "Select an alternative drug or decrease the starting dose; titrate to effect.", "Moderate", "2A"),
        ("aripiprazole", "Reduce the starting dose and titrate to effect, or select an alternative drug.", "Moderate", "2A"),
    ],
    ("CYP2D6", "Intermediate Metabolizer"): [
        ("codeine", "Use an alternative analgesic if clinically appropriate; if codeine is used, monitor closely for inadequate pain relief.", "Moderate", "2A"),
        ("tramadol", "Use an alternative analgesic if clinically appropriate.", "Moderate", "2A"),
        ("tamoxifen", "Consider alternative hormonal therapy for pre-menopausal women or when the CYP2D6 phenotype is uncertain; otherwise continue standard therapy.", "Optional", "2A"),
        ("aripiprazole", "Reduce the starting dose and titrate to effect.", "Moderate", "2A"),
    ],
    ("CYP2D6", "Normal Metabolizer"): [
        ("codeine", "Use the label-recommended dosage.", "Strong", "1A"),
    ],
    ("CYP2D6", "Rapid Metabolizer"): [
        ("codeine", "Avoid codeine because of the risk of morphine toxicity; use a non-opioid or morphine at a standard dose.", "Strong", "1A"),
        ("tramadol", "Avoid tramadol; reduced analgesia is likely.", "Strong", "1A"),
        ("tamoxifen", "Consider alternative hormonal therapy (reduced endoxifen exposure).", "Optional", "2A"),
    ],
    ("CYP2D6", "Ultrarapid Metabolizer"): [
        ("codeine", "Avoid codeine because of the risk of life-threatening respiratory depression from rapid morphine formation.", "Strong", "1A"),
        ("tramadol", "Avoid tramadol; reduced analgesia is likely.", "Strong", "1A"),
        ("tamoxifen", "Avoid tamoxifen if possible; consider alternative hormonal therapy.", "Optional", "2A"),
    ],
    ("CYP2C19", "Poor Metabolizer"): [
        ("clopidogrel", "Use another anti-platelet agent (prasugrel or ticagrelor) if not contraindicated; clopidogrel has reduced activation.", "Strong", "1A"),
        ("voriconazole", "Avoid voriconazole unless the patient has a confirmed invasive infection; use an alternative antifungal.", "Strong", "1A"),
        ("citalopram", "Reduce the starting dose by 50% (maximum 20 mg/day) and titrate to effect.", "Strong", "1A"),
        ("escitalopram", "Reduce the starting dose by 50% (maximum 10 mg/day) and titrate to effect.", "Strong", "1A"),
        ("sertraline", "Reduce the starting dose by 50% and titrate to effect.", "Moderate", "2A"),
        ("omeprazole", "Increase the dose by 50–100% for Helicobacter pylori eradication; monitor for therapeutic effect.", "Moderate", "2A"),
    ],
    ("CYP2C19", "Intermediate Metabolizer"): [
        ("clopidogrel", "Use another anti-platelet agent if not contraindicated, taking ischaemic and bleeding risk into account.", "Moderate", "2A"),
        ("voriconazole", "Continue the standard dosage and monitor for adverse effects.", "Optional", "2A"),
        ("citalopram", "Reduce the starting dose by 50% (maximum 20 mg/day) and titrate to effect.", "Moderate", "2A"),
        ("escitalopram", "Reduce the starting dose by 50% (maximum 10 mg/day) and titrate to effect.", "Moderate", "2A"),
    ],
    ("CYP2C19", "Normal Metabolizer"): [
        ("clopidogrel", "Use the label-recommended dosage.", "Strong", "1A"),
    ],
    ("CYP2C19", "Rapid Metabolizer"): [
        ("clopidogrel", "Use the label-recommended dosage; no change is recommended.", "Optional", "2A"),
        ("citalopram", "Consider an alternative drug; if started, titrate to effect.", "Moderate", "2A"),
        ("escitalopram", "Consider an alternative drug; if started, titrate to effect.", "Moderate", "2A"),
    ],
    ("CYP2C19", "Ultrarapid Metabolizer"): [
        ("clopidogrel", "Use another anti-platelet agent if not contraindicated.", "Strong", "1A"),
        ("voriconazole", "Avoid voriconazole unless the infection is confirmed and therapeutic drug monitoring is available; use an alternative antifungal.", "Strong", "1A"),
        ("citalopram", "Consider an alternative drug.", "Moderate", "2A"),
        ("escitalopram", "Consider an alternative drug.", "Moderate", "2A"),
    ],
    ("CYP2C9", "Poor Metabolizer"): [
        ("celecoxib", "Reduce the dose by 50% or use an alternative; start at the lowest dose.", "Moderate", "2A"),
        ("ibuprofen", "Reduce the dose or use an alternative NSAID.", "Moderate", "2A"),
        ("naproxen", "Reduce the dose or use an alternative NSAID.", "Moderate", "2A"),
        ("flurbiprofen", "Reduce the dose or use an alternative NSAID.", "Optional", "2A"),
        ("phenytoin", "Reduce the maintenance dose by 25–50% and monitor concentrations.", "Moderate", "2A"),
    ],
    ("CYP2C9", "Intermediate Metabolizer"): [
        ("celecoxib", "Start at the lowest recommended dose and titrate to effect.", "Moderate", "2A"),
        ("ibuprofen", "Start at the lowest effective dose.", "Moderate", "2A"),
        ("naproxen", "Start at the lowest effective dose.", "Moderate", "2A"),
        ("phenytoin", "Consider a 25% reduction of the maintenance dose and monitor concentrations.", "Moderate", "2A"),
    ],
    ("CYP3A5", "Intermediate Metabolizer"): [
        ("tacrolimus", "Increase the starting dose 1.5–2 times the label recommendation and follow with therapeutic drug monitoring.", "Strong", "1A"),
    ],
    ("CYP3A5", "Normal Metabolizer"): [
        ("tacrolimus", "Increase the starting dose 1.5–2 times the label recommendation and follow with therapeutic drug monitoring.", "Strong", "1A"),
    ],
    ("CYP3A5", "Poor Metabolizer"): [
        ("tacrolimus", "Use the label-recommended starting dose and therapeutic drug monitoring.", "Strong", "1A"),
    ],
    ("SLCO1B1", "Decreased Function"): [
        ("simvastatin", "Prescribe a lower dose or consider an alternative statin (e.g. rosuvastatin or pravastatin); consider the risk of myopathy.", "Strong", "1A"),
        ("atorvastatin", "Prescribe a lower dose or consider an alternative statin.", "Moderate", "2A"),
        ("rosuvastatin", "Prescribe a lower dose.", "Moderate", "2A"),
        ("pravastatin", "Prescribe a lower dose.", "Optional", "2A"),
    ],
    ("SLCO1B1", "Poor Function"): [
        ("simvastatin", "Prescribe a lower dose (≤20 mg/day) or an alternative statin; counsel about myopathy.", "Strong", "1A"),
        ("atorvastatin", "Prescribe a lower dose or an alternative statin.", "Moderate", "2A"),
        ("rosuvastatin", "Prescribe a lower dose and titrate.", "Moderate", "2A"),
    ],
    ("DPYD", "Intermediate Metabolizer"): [
        ("fluorouracil", "Reduce the starting dose by 50% and titrate; monitor for severe toxicity.", "Strong", "1A"),
        ("capecitabine", "Reduce the starting dose by 50% and titrate; monitor for severe toxicity.", "Strong", "1A"),
    ],
    ("DPYD", "Poor Metabolizer"): [
        ("fluorouracil", "Avoid fluorouracil because of the risk of severe, life-threatening toxicity; use an alternative.", "Strong", "1A"),
        ("capecitabine", "Avoid capecitabine because of the risk of severe, life-threatening toxicity; use an alternative.", "Strong", "1A"),
    ],
    ("TPMT", "Intermediate Metabolizer"): [
        ("azathioprine", "Reduce the dose by 30–80% and titrate; monitor blood counts.", "Strong", "1A"),
        ("mercaptopurine", "Reduce the dose by 30–80% and titrate; monitor blood counts.", "Strong", "1A"),
        ("thioguanine", "Reduce the dose and monitor blood counts.", "Strong", "1A"),
    ],
    ("TPMT", "Poor Metabolizer"): [
        ("azathioprine", "Reduce the dose by 90% and titrate, or choose an alternative therapy.", "Strong", "1A"),
        ("mercaptopurine", "Reduce the dose by 80–90% and titrate, or choose an alternative therapy.", "Strong", "1A"),
    ],
    ("NUDT15", "Intermediate Metabolizer"): [
        ("mercaptopurine", "Reduce the dose by 30–80% and titrate; monitor blood counts.", "Strong", "1A"),
        ("azathioprine", "Reduce the dose and titrate; monitor blood counts.", "Strong", "1A"),
        ("thioguanine", "Reduce the dose and titrate; monitor blood counts.", "Strong", "1A"),
    ],
    ("NUDT15", "Poor Metabolizer"): [
        ("mercaptopurine", "Reduce the dose by 80–90% and titrate, or choose an alternative therapy.", "Strong", "1A"),
        ("azathioprine", "Reduce the dose by 80–90% and titrate, or choose an alternative therapy.", "Strong", "1A"),
    ],
    ("UGT1A1", "Intermediate Metabolizer"): [
        ("atazanavir", "Continue the standard dose and monitor for hyperbilirubinaemia; a reduced dose is an alternative.", "Optional", "2A"),
        ("belinostat", "Reduce the starting dose to 750 mg/m² in patients with a bilirubin above the upper limit of normal.", "Moderate", "2A"),
        ("nilotinib", "Monitor for hyperbilirubinaemia; no routine dose change.", "Optional", "2A"),
    ],
    ("UGT1A1", "Poor Metabolizer"): [
        ("atazanavir", "Reduce the dose to 300 mg/day with ritonavir 100 mg/day, or choose an alternative.", "Moderate", "2A"),
        ("belinostat", "Reduce the starting dose to 500 mg/m².", "Moderate", "2A"),
        ("irinotecan", "Reduce the starting dose by one dose level for the UGT1A1*28/*28 genotype.", "Optional", "2A"),
    ],
    ("CYP2B6", "Intermediate Metabolizer"): [
        ("bupropion", "Titrate to effect; the plasma concentrations of the active metabolite are reduced.", "Moderate", "2A"),
        ("efavirenz", "Reduce the daily dose to 400 mg and monitor for adverse effects.", "Moderate", "2A"),
    ],
    ("CYP2B6", "Poor Metabolizer"): [
        ("bupropion", "Titrate to effect or choose an alternative antidepressant; exposure to the parent drug is higher.", "Moderate", "2A"),
        ("efavirenz", "Reduce the daily dose to 400 mg and monitor for adverse effects.", "Moderate", "2A"),
    ],
    ("CYP3A4", "Intermediate Metabolizer"): [
        ("simvastatin", "Prescribe a lower dose or an alternative statin; the risk of myopathy is increased.", "Optional", "2A"),
        ("lovastatin", "Prescribe a lower dose or an alternative statin.", "Optional", "2A"),
    ],
    ("ABCG2", "Decreased Function"): [
        ("rosuvastatin", "Prescribe a lower dose (≤20 mg/day) and titrate.", "Optional", "2A"),
        ("allopurinol", "Select an alternative anti-gout drug or titrate to effect.", "Optional", "2A"),
    ],
    ("G6PD", "Deficient"): [
        ("rasburicase", "Avoid rasburicase because of the risk of severe haemolysis and methaemoglobinaemia.", "Strong", "1A"),
        ("tafenoquine", "Avoid tafenoquine; the 8-aminoquinoline class causes severe haemolysis in G6PD deficiency.", "Strong", "1A"),
        ("primaquine", "Avoid primaquine unless G6PD activity is confirmed and the regimen is supervised (weekly regimen only).", "Strong", "1A"),
        ("dapsone", "Avoid dapsone because of the risk of haemolysis.", "Strong", "1A"),
        ("nitrofurantoin", "Avoid nitrofurantoin; the risk of haemolysis is increased.", "Strong", "1A"),
    ],
    ("HLA-B", "*15:02 positive"): [
        ("carbamazepine", "Avoid carbamazepine because of the risk of severe cutaneous adverse reactions (SJS/TEN).", "Strong", "1A"),
        ("oxcarbazepine", "Avoid oxcarbazepine; the risk of SJS/TEN is increased.", "Strong", "1A"),
        ("phenytoin", "Avoid phenytoin and fosphenytoin unless the benefits clearly outweigh the risk; consider alternative therapy.", "Strong", "1A"),
    ],
    ("HLA-B", "*58:01 positive"): [
        ("allopurinol", "Avoid allopurinol because of the risk of SJS/TEN and DRESS; use an alternative urate-lowering therapy.", "Strong", "1A"),
    ],
    ("HLA-A", "*31:01 positive"): [
        ("carbamazepine", "Avoid carbamazepine; consider an alternative anticonvulsant.", "Strong", "1A"),
    ],
}


@dataclass(frozen=True)
class ClinvarEntry:
    gene: str
    clinsig: str
    stars: int
    condition: str
    review_date: str


# Abridged ClinVar snapshot keyed by rsid or chrom:pos:ref:alt (GRCh38).
CLINVAR_SNAPSHOT: dict[str, ClinvarEntry] = {k: ClinvarEntry(*v) for k, v in {
    "rs334": ("HBB", "Pathogenic", 4, "Sickle cell anemia; sickle cell trait", "2025-11"),
    "chr11:5227002:T:A": ("HBB", "Pathogenic", 4, "Sickle cell anemia", "2025-11"),
    "rs113993960": ("CFTR", "Pathogenic", 4, "Cystic fibrosis (p.Phe508del)", "2025-09"),
    "chr7:230559272:AT:A": ("CFTR", "Pathogenic", 4, "Cystic fibrosis (p.Phe508del)", "2025-09"),
    "rs113993959": ("CFTR", "Pathogenic", 4, "Cystic fibrosis (p.Gly542Ter)", "2025-09"),
    "rs75527207": ("CFTR", "Pathogenic", 3, "Cystic fibrosis (p.Gly551Asp); ivacaftor responsive", "2025-09"),
    "chr17:43124027:ACT:A": ("BRCA1", "Pathogenic", 4, "Hereditary breast and ovarian cancer (c.68_69del)", "2025-08"),
    "chr17:43057062:T:TT": ("BRCA1", "Pathogenic", 4, "Hereditary breast and ovarian cancer (c.5266dup)", "2025-08"),
    "chr13:32340300:GT:G": ("BRCA2", "Pathogenic", 4, "Hereditary breast and ovarian cancer (c.5946del)", "2025-08"),
    "rs28929474": ("SERPINA1", "Pathogenic", 2, "Alpha-1-antitrypsin deficiency (PiZ)", "2025-03"),
    "rs17580": ("SERPINA1", "Pathogenic/Likely pathogenic", 2, "Alpha-1-antitrypsin deficiency (PiS)", "2025-03"),
    "rs77375493": ("JAK2", "Pathogenic", 2, "Polycythemia vera; essential thrombocythemia; myelofibrosis (V617F)", "2024-12"),
    "rs34637584": ("LRRK2", "Pathogenic", 2, "LRRK2-related Parkinson disease (G2019S; risk factor with incomplete penetrance)", "2025-02"),
    "rs1805124": ("KCNQ1", "Pathogenic", 1, "Long QT syndrome (p.Ala341Val)", "2024-06"),
    "rs1050828": ("G6PD", "Pathogenic", 2, "Glucose-6-phosphate dehydrogenase deficiency (Mediterranean)", "2025-01"),
    "rs116855232": ("NUDT15", "Pathogenic", 3, "Thiopurine intolerance (*3)", "2024-10"),
    "rs3918290": ("DPYD", "Pathogenic", 3, "DPYD deficiency; 5-fluorouracil toxicity (*2A)", "2025-01"),
    "rs1800462": ("TPMT", "Pathogenic", 3, "Thiopurine S-methyltransferase deficiency (*2)", "2024-10"),
    "rs4244285": ("CYP2C19", "Drug Response", 3, "CYP2C19 poor metabolizer (*2)", "2024-11"),
    "rs12248560": ("CYP2C19", "Drug Response", 3, "CYP2C19 rapid/ultrarapid metabolizer (*17)", "2024-11"),
    "rs3892097": ("CYP2D6", "Drug Response", 3, "Codeine poor metaboliser; CYP2D6 poor metabolizer (*4)", "2024-11"),
    "rs1065852": ("CYP2D6", "Drug Response", 3, "CYP2D6 decreased-function allele (*10)", "2024-11"),
    "rs1799852": ("CYP2C9", "Drug Response", 3, "CYP2C9 decreased-function allele (*2)", "2024-11"),
    "rs1057910": ("CYP2C9", "Drug Response", 3, "CYP2C9 no-function allele (*3)", "2024-11"),
    "rs776746": ("CYP3A5", "Drug Response", 3, "CYP3A5 no-function allele (*3)", "2024-11"),
    "rs4149056": ("SLCO1B1", "Drug Response", 3, "SLCO1B1 decreased function; simvastatin myopathy risk (*5)", "2024-11"),
    "rs9923231": ("VKORC1", "Drug Response", 3, "Warfarin sensitivity (VKORC1 -1639G>A)", "2024-11"),
    "rs2231142": ("ABCG2", "Risk Factor", 2, "Gout; rosuvastatin exposure (Q141K)", "2024-09"),
    "rs429358": ("APOE", "Pathogenic/Likely pathogenic", 1, "Alzheimer disease susceptibility; e4", "2025-05"),
    "rs7412": ("APOE", "Conflicting interpretations of pathogenicity", 1, "Alzheimer disease / hyperlipoproteinemia (e2)", "2025-05"),
    "rs11591147": ("PCSK9", "Likely benign", 1, "Low LDL cholesterol (p.Arg46Leu, loss of function)", "2025-04"),
    "rs1801133": ("MTHFR", "Likely benign", 1, "Methylenetetrahydrofolate reductase deficiency (thermolabile variant)", "2025-07"),
}.items()}

# Demo-grade PGS weights: pgs id -> (trait, unit, [(rsid, effect allele (plus strand), beta, {pop: af}]])
PGS_DEMO: dict[str, tuple[str, str, list[tuple[str, str, float, dict[str, float]]]]] = {
    "DEMO-LDL-C": ("LDL cholesterol", "mmol/L", [
        ("rs11591147", "C", -0.40, {"EUR": 0.02, "EAS": 0.01, "SAS": 0.02, "AFR": 0.01, "AMR": 0.02}),
        ("rs6511720", "T", -0.30, {"EUR": 0.11, "EAS": 0.03, "SAS": 0.08, "AFR": 0.02, "AMR": 0.08}),
        ("rs646776", "T", -0.15, {"EUR": 0.78, "EAS": 0.55, "SAS": 0.75, "AFR": 0.85, "AMR": 0.75}),
        ("rs429358", "C", 0.30, {"EUR": 0.15, "EAS": 0.20, "SAS": 0.12, "AFR": 0.25, "AMR": 0.18}),
        ("rs7412", "T", -0.40, {"EUR": 0.07, "EAS": 0.05, "SAS": 0.06, "AFR": 0.10, "AMR": 0.07}),
    ]),
    "DEMO-CAD": ("Coronary artery disease", "log-odds", [
        ("rs1333049", "C", 0.22, {"EUR": 0.50, "EAS": 0.30, "SAS": 0.45, "AFR": 0.20, "AMR": 0.35}),
        ("rs429358", "C", 0.22, {"EUR": 0.15, "EAS": 0.20, "SAS": 0.12, "AFR": 0.25, "AMR": 0.18}),
        ("rs11591147", "C", -0.21, {"EUR": 0.02, "EAS": 0.01, "SAS": 0.02, "AFR": 0.01, "AMR": 0.02}),
        ("rs6511720", "T", -0.22, {"EUR": 0.11, "EAS": 0.03, "SAS": 0.08, "AFR": 0.02, "AMR": 0.08}),
        ("rs11206510", "T", -0.16, {"EUR": 0.80, "EAS": 0.60, "SAS": 0.75, "AFR": 0.85, "AMR": 0.75}),
    ]),
    "DEMO-T2D": ("Type 2 diabetes", "log-odds", [
        ("rs7903146", "T", 0.31, {"EUR": 0.30, "EAS": 0.03, "SAS": 0.30, "AFR": 0.05, "AMR": 0.20}),
        ("rs1801282", "G", -0.22, {"EUR": 0.12, "EAS": 0.05, "SAS": 0.10, "AFR": 0.03, "AMR": 0.10}),
        ("rs5219", "T", 0.14, {"EUR": 0.35, "EAS": 0.50, "SAS": 0.35, "AFR": 0.20, "AMR": 0.35}),
        ("rs13266634", "C", 0.11, {"EUR": 0.70, "EAS": 0.60, "SAS": 0.65, "AFR": 0.60, "AMR": 0.65}),
        ("rs4402960", "G", 0.13, {"EUR": 0.30, "EAS": 0.30, "SAS": 0.35, "AFR": 0.25, "AMR": 0.30}),
        ("rs7754840", "C", 0.11, {"EUR": 0.30, "EAS": 0.45, "SAS": 0.35, "AFR": 0.35, "AMR": 0.35}),
        ("rs10811661", "T", 0.14, {"EUR": 0.50, "EAS": 0.30, "SAS": 0.45, "AFR": 0.30, "AMR": 0.40}),
    ]),
}

# Ancestry-informative markers (demo panel): rsid -> {pop: ALT (derived) allele frequency}.
AIM_PANEL: dict[str, dict[str, float]] = {
    "rs1426654": {"EUR": 0.99, "EAS": 0.02, "SAS": 0.45, "AFR": 0.03, "AMR": 0.85},
    "rs16891982": {"EUR": 0.98, "EAS": 0.00, "SAS": 0.20, "AFR": 0.00, "AMR": 0.10},
    "rs3827760": {"EUR": 0.01, "EAS": 0.93, "SAS": 0.20, "AFR": 0.01, "AMR": 0.40},
    "rs2814778": {"EUR": 0.00, "EAS": 0.00, "SAS": 0.00, "AFR": 0.95, "AMR": 0.00},
    "rs12913832": {"EUR": 0.70, "EAS": 0.00, "SAS": 0.20, "AFR": 0.00, "AMR": 0.10},
    "rs17822931": {"EUR": 0.05, "EAS": 0.90, "SAS": 0.30, "AFR": 0.00, "AMR": 0.60},
    "rs4988235": {"EUR": 0.50, "EAS": 0.00, "SAS": 0.30, "AFR": 0.10, "AMR": 0.05},
}


def normal_cdf(z: float) -> float:
    return 0.5 * (1 + math.erf(z / math.sqrt(2)))
