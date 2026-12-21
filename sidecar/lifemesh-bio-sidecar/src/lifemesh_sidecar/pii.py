"""PII detection with Microsoft Presidio (docs/02 §1.2).

The sidecar only *detects*; the caller keeps the pseudonym map so that it can
stay in session RAM and be zeroed on lock. Ships Chinese and English medical
recognizers and runs on a blank spaCy pipeline when no NER model is installed
(it never downloads a model). Requests carry text only — no file paths — and
nothing is written to disk.
"""
from __future__ import annotations

import logging
import re
import threading
from typing import Any

from .rpc_server import InvalidParams, Unavailable, method

LOG = logging.getLogger("lifemesh.pii")

HAN = "\u4e00-\u9fff"
CJK = rf"[{HAN}]"
_FLAGS = re.DOTALL | re.MULTILINE

_lock = threading.Lock()
_engine: Any = None
_ner_model = "blank"
_engine_error: str | None = None

# Entity types the firewall maps onto pseudonym families. Anything else Presidio
# finds (URL, ORG, NRP, …) is ignored on purpose: clinical dates, measurements
# and generic organisations must survive so the answer stays useful.
WANTED = [
    "PERSON", "PATIENT_NAME", "DOCTOR", "HOSPITAL", "ADDRESS", "LOCATION",
    "PHONE_NUMBER", "EMAIL_ADDRESS", "CN_ID", "PASSPORT", "US_SSN", "US_PASSPORT",
    "MEDICAL_RECORD_NUMBER",
]

_CN_ID = r"(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-6]|1[0-2])(?:[0-2]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])"
_CN_PHONE = r"(?<!\d)1[3-9]\d{9}(?!\d)"
_CN_LANDLINE = r"(?<!\d)0\d{2,3}-\d{7,8}(?!\d)"
_PASSPORT = r"(?<![A-Za-z0-9])[EG]\d{8}(?![A-Za-z0-9])"
_MRN_LABEL = (
    r"(?:门诊号|住院号|病历号|病案号|报告单号|报告编号|体检号|样本号|标本号|条码号|条码|申请单号|就诊卡号|"
    r"医保号|医疗证号|MRN|Medical Record(?: Number| No\.?)|Accession(?: Number| No\.?)|"
    r"Report(?: No\.?| Number)|Specimen(?: No\.?| ID)|Patient(?: ID| No\.?))"
)
_HOSPITAL_SUFFIX = r"(?:医院|卫生院|医学中心|医疗中心|体检中心|检验中心|检验所|诊断中心|诊所|门诊部|疗养院|保健院|妇幼保健院)"
_DOCTOR_TITLE = r"(?:主任医师|副主任医师|主治医师|住院医师|医师|医生|大夫|教授|护士长|药师|博士)"
_ADDRESS_SUFFIX = r"(?:号|楼|室|栋|幢|单元|村|组(?!学))"

# Leading verbs / function words that greedy Han runs pick up in running text
# ("就诊于北京协和医院" → the hospital is "北京协和医院").
_CN_PREFIX_STRIP = {
    "HOSPITAL": ("就诊于", "就诊在", "就诊", "住院于", "来自", "去的", "到了", "住", "去", "到", "在", "转", "经", "由", "从", "向", "和", "与", "及", "或", "为", "是", "的", "了", "于", "被", "把", "给", "让", "看", "自"),
    "ADDRESS": ("现居住在", "现居住于", "现住在", "居住在", "居住于", "住在", "住址", "地址", "户籍地", "户籍", "家庭住址", "老家", "老宅", "现居", "居住", "住在", "位于", "来自", "住", "在", "于", "是", "为", "的"),
    "DOCTOR": ("看的", "看过", "请", "找", "给", "是", "和", "与", "及", "陪", "带", "跟", "向", "让", "经", "为", "的", "由", "看", "诊"),
}
# What looks like a one-character "name" but is really the rank word of a title ("主治医师").
_CN_NAME_STOPLIST = {"主", "主治", "副主", "副主任", "主任", "住", "住院", "执业", "助理", "首席", "见习", "医", "医师", "医生", "大夫", "教授", "博士", "药师", "护", "护士", "主任医"}


def _strip_cn_prefix(text: str, kind: str, minimum: int = 2) -> str:
    changed = True
    while changed and len(text) > minimum:
        changed = False
        if kind == "HOSPITAL" and text.startswith("去年"):
            break
        for prefix in _CN_PREFIX_STRIP.get(kind, ()):
            if text.startswith(prefix) and len(text) - len(prefix) >= minimum:
                text = text[len(prefix):]
                changed = True
                break
    return text


def _build_engine() -> tuple[Any, str]:
    try:
        import spacy
        from presidio_analyzer import AnalyzerEngine, Pattern, PatternRecognizer, RecognizerResult
        from presidio_analyzer.nlp_engine import SpacyNlpEngine
        from presidio_analyzer.recognizer_registry.recognizer_registry_provider import RecognizerRegistryProvider
    except ImportError as exc:  # pragma: no cover
        raise Unavailable(f"Presidio is not installed: {exc}") from exc
    from presidio_analyzer import EntityRecognizer

    class _LocalSpacyNlpEngine(SpacyNlpEngine):
        """Loads an installed model when there is one, else a blank pipeline; never downloads."""

        def load(self) -> None:
            self.nlp = {}
            model = "blank"
            for lang, candidates in (("en", ("en_core_web_sm", "en_core_web_md", "en_core_web_lg")), ("zh", ("zh_core_web_sm", "zh_core_web_md"))):
                for name in candidates:
                    try:
                        if spacy.util.is_package(name):
                            self.nlp[lang] = spacy.load(name)
                            model = name
                            break
                    except Exception as exc:  # pragma: no cover
                        LOG.warning("cannot load spaCy model %s: %s", name, exc)
                if lang not in self.nlp:
                    self.nlp[lang] = spacy.blank(lang)
            self._model = model

    class _GroupRecognizer(EntityRecognizer):
        """Reports a capture group instead of the whole match, so labels stay out of the entity text."""

        def __init__(self, supported_entity: str, name: str, language: str, specs: list[tuple[str, int, float]]):
            super().__init__(supported_entities=[supported_entity], name=name, supported_language=language)
            self._specs = [(re.compile(rx, _FLAGS), group, score) for rx, group, score in specs]

        def analyze(self, text: str, entities: list[str], nlp_artifacts: Any = None) -> list[Any]:
            entity = self.supported_entities[0]
            if entity not in entities:
                return []
            results = []
            for rx, group, score in self._specs:
                for match in rx.finditer(text):
                    start, end = match.span(group)
                    value = text[start:end]
                    if entity == "DOCTOR" and group == 1 and re.fullmatch(CJK + "+", value):
                        if value in _CN_NAME_STOPLIST or value.endswith("任"):
                            continue
                    if entity in _CN_PREFIX_STRIP and re.search(CJK, value):
                        stripped = _strip_cn_prefix(value, entity, minimum=1 if entity == "DOCTOR" else 2)
                        if entity == "DOCTOR" and stripped in _CN_NAME_STOPLIST:
                            continue
                        value = stripped
                        start = end - len(value)
                    minimum = 1 if entity == "DOCTOR" and re.fullmatch(CJK, value) else 2
                    if end - start >= minimum:
                        results.append(RecognizerResult(entity_type=entity, start=start, end=end, score=score, recognition_metadata={RecognizerResult.RECOGNIZER_NAME_KEY: self.name}))
            return results

    def custom_recognizers(language: str) -> list[Any]:
        return [
            _GroupRecognizer("PATIENT_NAME", "lifemesh.patient_name", language, [
                (rf"(?:患者姓名|病人姓名|被保险人姓名|姓名)\s*[:：]\s*([{HAN}]{{2,4}})", 1, 0.95),
                (r"\b(?:Patient Name|Name)\s*[:：]\s*([A-Z][a-z]+(?:\s+[A-Z][A-Za-z.'-]+){1,2})", 1, 0.9),
                (r"\bPatient\s+([A-Z][a-z]+\s+[A-Z][A-Za-z.'-]+)\b", 1, 0.7),
            ]),
            _GroupRecognizer("DOCTOR", "lifemesh.doctor", language, [
                (rf"([{HAN}]{{1,3}}){_DOCTOR_TITLE}", 1, 0.85),
                (rf"{_DOCTOR_TITLE}(?:签名|签字)?\s*[:：]\s*([{HAN}]{{2,3}})", 1, 0.85),
                (rf"(?:检验者|审核者|检查者|报告医师|开单医师|送检医师|操作者|采集者|录入者)\s*[:：]\s*([{HAN}]{{2,3}})", 1, 0.85),
                (r"\b(?:Dr|Dr\.|Doctor|Prof|Prof\.|Professor)\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})", 1, 0.85),
            ]),
            _GroupRecognizer("HOSPITAL", "lifemesh.hospital", language, [
                (rf"[{HAN}']{{2,16}}{_HOSPITAL_SUFFIX}", 0, 0.9),
                (r"\b((?:[A-Z][A-Za-z&.'-]*\s+){1,5}(?:Hospital|Medical Center|Medical Centre|Clinic|Medical Laboratory|Laboratory|Health System|Health Center|Health Centre|Polyclinic|Infirmary))\b", 1, 0.8),
            ]),
            _GroupRecognizer("MEDICAL_RECORD_NUMBER", "lifemesh.mrn", language, [(rf"{_MRN_LABEL}\s*[:：#]?\s*([A-Za-z0-9][A-Za-z0-9-]{{3,}})", 1, 0.9)]),
            _GroupRecognizer("ADDRESS", "lifemesh.address", language, [
                (rf"(?<![{HAN}0-9A-Za-z-])[{HAN}0-9A-Za-z-]{{6,40}}{_ADDRESS_SUFFIX}(?![0-9A-Za-z-])", 0, 0.75),
                (r"\b(\d{1,5}\s+[A-Z][A-Za-z.'-]+\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct|Place|Pl)\.?(?:\s+(?:Apt|Apartment|Suite|Ste|Unit)\s*[A-Za-z0-9]+)?(?:,\s*(?:[A-Z][A-Za-z.'-]+\s*){1,3}[A-Z]{2}\s*\d{5})?)", 1, 0.8),
            ]),
            PatternRecognizer(supported_entity="CN_ID", name="lifemesh.cn_id", supported_language=language, patterns=[Pattern(name="cn_id", regex=_CN_ID, score=0.95)]),
            PatternRecognizer(supported_entity="PHONE_NUMBER", name="lifemesh.cn_phone", supported_language=language, patterns=[Pattern(name="cn_mobile", regex=_CN_PHONE, score=0.9), Pattern(name="cn_landline", regex=_CN_LANDLINE, score=0.8)]),
            PatternRecognizer(supported_entity="PASSPORT", name="lifemesh.passport", supported_language=language, patterns=[Pattern(name="cn_passport", regex=_PASSPORT, score=0.8)]),
        ]

    nlp = _LocalSpacyNlpEngine(models=[{"lang_code": "en", "model_name": "en_core_web_lg"}, {"lang_code": "zh", "model_name": "zh_core_web_sm"}])
    try:
        registry = RecognizerRegistryProvider(registry_configuration={"supported_languages": ["en", "zh"]}).create_recognizer_registry()
    except Exception as exc:  # pragma: no cover
        raise Unavailable(f"Presidio registry is unavailable: {exc}") from exc
    for language in ("en", "zh"):
        for recognizer in custom_recognizers(language):
            registry.add_recognizer(recognizer)
    engine = AnalyzerEngine(registry=registry, nlp_engine=nlp, supported_languages=["en", "zh"], default_score_threshold=0.4)
    return engine, getattr(nlp, "_model", "blank")


def _get_engine() -> tuple[Any, str]:
    global _engine, _ner_model, _engine_error
    with _lock:
        if _engine is None and _engine_error is None:
            try:
                _engine, _ner_model = _build_engine()
            except Unavailable:
                raise
            except Exception as exc:
                _engine_error = f"{type(exc).__name__}: {exc}"
                raise Unavailable(f"Presidio could not start: {_engine_error}") from exc
        if _engine is None:
            raise Unavailable(f"Presidio is not available: {_engine_error}")
        return _engine, _ner_model


def _language(text: str, requested: str | None) -> str:
    if requested in ("zh", "en"):
        return requested
    han = len(re.findall(CJK, text))
    letters = len(re.findall(r"[A-Za-z]", text))
    return "zh" if han > letters // 4 else "en"


_MAX_CHUNK = 6000


def _chunks(text: str) -> list[tuple[int, str]]:
    """Presidio caps input length; split long prompts on paragraph / line boundaries."""
    if len(text) <= _MAX_CHUNK:
        return [(0, text)]
    out: list[tuple[int, str]] = []
    start = 0
    while start < len(text):
        end = min(len(text), start + _MAX_CHUNK)
        if end < len(text):
            cut = max(text.rfind("\n\n", start, end), text.rfind("\n", start, end), text.rfind("。", start, end), text.rfind(". ", start, end))
            if cut > start + _MAX_CHUNK // 2:
                end = cut + 1
        out.append((start, text[start:end]))
        start = end
    return out


def _known_terms(rules: dict[str, Any] | None) -> list[tuple[str, str]]:
    """Terms the caller already knows (profile names, hospitals in the vault, …) as ``(type, term)``.

    Matched by plain substring search instead of Presidio's deny list: ``\b`` does
    not exist between two Han characters, so a deny list never fires inside
    running Chinese text.
    """
    if not rules:
        return []
    terms: set[tuple[str, str]] = set()
    for kind, values in rules.items():
        for value in values or []:
            text = str(value).strip()
            if len(text) >= 2:
                terms.add((f"KNOWN_{str(kind).upper()}", text))
    return sorted(terms, key=lambda t: -len(t[1]))


def _find_known(text: str, known: list[tuple[str, str]], offset: int) -> list[dict[str, Any]]:
    lowered = text.lower()
    taken: list[tuple[int, int]] = []
    found: list[dict[str, Any]] = []
    for kind, term in known:
        needle = term.lower()
        start = 0
        while True:
            index = lowered.find(needle, start)
            if index < 0:
                break
            end = index + len(term)
            # A Latin term must sit on word boundaries ("Ann" must not match "annual").
            if re.fullmatch(r"[A-Za-z0-9 .'-]+", term):
                before = text[index - 1] if index > 0 else " "
                after = text[end] if end < len(text) else " "
                if (before.isalnum() and before.isascii()) or (after.isalnum() and after.isascii()):
                    start = end
                    continue
            if not any(index < b and end > a for a, b in taken):
                taken.append((index, end))
                found.append({"type": kind, "text": text[index:end], "start": offset + index, "end": offset + end, "score": 1.0})
            start = end
    return found


def _analyze_text(text: str, lang: str | None, known: list[tuple[str, str]], threshold: float) -> list[dict[str, Any]]:
    engine, _ = _get_engine()
    language = _language(text, lang)
    entities: dict[tuple[int, int], dict[str, Any]] = {}
    for offset, chunk in _chunks(text):
        for found in _find_known(chunk, known, offset):
            entities[(found["start"], found["end"])] = found
        for result in engine.analyze(text=chunk, language=language, entities=WANTED, score_threshold=threshold):
            if result.entity_type not in WANTED:
                continue
            key = (result.start + offset, result.end + offset)
            candidate = {"type": result.entity_type, "text": text[key[0]:key[1]], "start": key[0], "end": key[1], "score": round(float(result.score), 3)}
            current = entities.get(key)
            if current is None or (not current["type"].startswith("KNOWN_") and candidate["type"].startswith("KNOWN_")) or (candidate["score"] > current["score"]):
                entities[key] = candidate
    return _trim_around_known(sorted(entities.values(), key=lambda e: (e["start"], -e["end"])), text)


def _trim_around_known(entities: list[dict[str, Any]], text: str) -> list[dict[str, Any]]:
    """A greedy Han run ("患者张三在北京协和医院") may swallow a known term: keep the longer remainder."""
    known = [(e["start"], e["end"]) for e in entities if e["type"].startswith("KNOWN_")]
    if not known:
        return entities
    out: list[dict[str, Any]] = []
    for entity in entities:
        start, end = entity["start"], entity["end"]
        if not entity["type"].startswith("KNOWN_"):
            for ks, ke in known:
                if start >= ke or end <= ks:
                    continue
                start, end = (ke, end) if end - ke >= ks - start else (start, ks)
            value = text[start:end]
            kind = entity["type"]
            if kind in _CN_PREFIX_STRIP and re.search(CJK, value):
                stripped = _strip_cn_prefix(value, kind, minimum=1 if kind == "DOCTOR" else 2)
                start = end - len(stripped)
                value = stripped
            if len(value) < 2 or any(start < ke and end > ks for ks, ke in known):
                continue
            entity = {**entity, "text": value, "start": start, "end": end}
        out.append(entity)
    return sorted(out, key=lambda e: e["start"])


def _resolve_overlaps(entities: list[dict[str, Any]], text: str) -> list[dict[str, Any]]:
    """Longest span wins; known terms outrank patterns of the same length."""
    chosen: list[dict[str, Any]] = []
    for entity in sorted(entities, key=lambda e: (-(e["end"] - e["start"]), 0 if e["type"].startswith("KNOWN_") else 1, -e["score"])):
        if all(entity["end"] <= kept["start"] or entity["start"] >= kept["end"] for kept in chosen):
            entity["text"] = text[entity["start"]:entity["end"]]
            chosen.append(entity)
    return sorted(chosen, key=lambda e: e["start"])


def _replace(text: str, entities: list[dict[str, Any]], placeholder_for: Any) -> str:
    out: list[str] = []
    cursor = 0
    for entity in entities:
        out.append(text[cursor:entity["start"]])
        out.append(placeholder_for(entity))
        cursor = entity["end"]
    out.append(text[cursor:])
    return "".join(out)


def _params(p: dict[str, Any]) -> tuple[list[str], str | None, float, list[Any]]:
    texts = [str(t) for t in (p.get("texts") or [])]
    if not texts:
        raise InvalidParams("texts must be a non-empty list")
    lang = p.get("lang") if p.get("lang") in ("zh", "en") else None
    threshold = float(p.get("threshold") or 0.4)
    return texts, lang, threshold, _known_terms(p.get("custom_medical_rules"))


@method("pii.analyze")
def analyze(p: dict[str, Any]) -> dict[str, Any]:
    texts, lang, threshold, known = _params(p)
    results = [{"entities": _resolve_overlaps(_analyze_text(text, lang, known, threshold), text)} for text in texts]
    return {"results": results, "engine": "presidio", "nerModel": _ner_model}


@method("pii.redact_batch")
def redact_batch(p: dict[str, Any]) -> dict[str, Any]:
    texts, lang, threshold, known = _params(p)
    counters: dict[str, int] = {}

    def placeholder(entity: dict[str, Any]) -> str:
        kind = entity["type"].replace("KNOWN_", "")
        counters[kind] = counters.get(kind, 0) + 1
        entity["placeholder"] = f"[{kind}_{counters[kind]:02d}]"
        return entity["placeholder"]

    results = []
    for text in texts:
        found = _resolve_overlaps(_analyze_text(text, lang, known, threshold), text)
        redacted = _replace(text, found, placeholder)
        results.append({"redactedText": redacted, "entities": found, "entityCount": len(found), "entityTypesDetected": sorted({e["type"] for e in found})})
    return {"results": results, "engine": "presidio", "nerModel": _ner_model}


@method("pii.deidentify_text")
def deidentify_text(p: dict[str, Any]) -> dict[str, Any]:
    """Scenario B/C delivery: generic placeholders (``<PERSON>``) with no per-session numbering."""
    texts, lang, threshold, known = _params(p)
    generic = lambda e: f"<{e['type'].replace('KNOWN_', '')}>"  # noqa: E731
    redacted: list[str] = []
    replaced: list[list[dict[str, Any]]] = []
    for text in texts:
        found = _resolve_overlaps(_analyze_text(text, lang, known, threshold), text)
        redacted.append(_replace(text, found, generic))
        replaced.append([{"start": e["start"], "end": e["end"], "placeholder": generic(e), "type": e["type"]} for e in found])
    return {"redacted": redacted, "replaced": replaced, "engine": "presidio", "nerModel": _ner_model}


@method("pii.status")
def status(_p: dict[str, Any]) -> dict[str, Any]:
    try:
        _, model = _get_engine()
        return {"available": True, "engine": "presidio", "nerModel": model, "entities": WANTED}
    except Unavailable as exc:
        return {"available": False, "engine": "presidio", "reason": str(exc), "entities": WANTED}
