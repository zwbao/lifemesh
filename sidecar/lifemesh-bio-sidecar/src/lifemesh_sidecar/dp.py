"""Differential-privacy noise for the anonymous counting line (docs/03 §5.3 step 3), through
OpenDP (`opendp/opendp`).

Each counting device contributes exactly one unit to exactly one of the six buckets, so the six
counts are neighbouring databases at sensitivity 1 and the per-bucket mechanisms compose *in
parallel*: the whole histogram is one (ε, 0)-DP release at ε = 0.5, with Laplace scale b = Δ/ε = 2
and standard deviation σ = √2·b ≈ 2.83 — the figure the PRD quotes. Noise is the *discrete* Laplace
mechanism OpenDP builds for i64 counts, so a noisy count is still a whole number.

The ε-aware gateway that enforces the annual budget lives in the DAP Leader
(`server/dap-aggregator/src/dp.ts`), which draws noise with the same OpenDP measurement through the
sidecar's Python interpreter; this module exposes it to the plugin for local sanity checks.
"""
from __future__ import annotations

import math
from typing import Any

from .rpc_server import InvalidParams, method

DEFAULT_EPSILON = 0.5
CONFIDENCE = 0.95


def _laplace_measurement(epsilon: float):
    """OpenDP's discrete Laplace on i64 counts at unit sensitivity: `make_laplace(i64, L1, scale)`."""
    import opendp.prelude as dp

    dp.enable_features("contrib")
    scale = 1.0 / epsilon
    measurement = dp.m.make_laplace(dp.atom_domain(T=dp.i64), dp.absolute_distance(T=dp.i64), scale=scale)
    accuracy = float(dp.laplacian_scale_to_accuracy(scale, 1.0 - CONFIDENCE))
    return measurement, scale, accuracy


def _histogram(counts: list[int], epsilon: float) -> dict[str, Any]:
    measurement, scale, accuracy = _laplace_measurement(epsilon)
    noisy = [int(measurement(count)) for count in counts]
    return {
        "noisyCounts": [max(0, value) for value in noisy],
        "rawNoisy": noisy,
        "epsilonSpent": float(measurement.map(1)),
        "scale": scale,
        "sigma": math.sqrt(2.0) * scale,
        "accuracy95": accuracy,
        "mechanism": "opendp-discrete-laplace",
    }


def _epsilon(p: dict[str, Any]) -> float:
    epsilon = float(p.get("epsilon") or DEFAULT_EPSILON)
    if epsilon <= 0:
        raise InvalidParams("epsilon must be positive")
    return epsilon


def _counts(p: dict[str, Any]) -> list[int]:
    counts = p.get("counts") or []
    if not isinstance(counts, list) or not counts:
        raise InvalidParams("counts must be a non-empty list of integers")
    return [max(0, int(count)) for count in counts]


@method("privacy.dp_histogram")
def dp_histogram(p: dict[str, Any]) -> dict[str, Any]:
    """One (ε, 0)-DP release of the six-bucket histogram: the noisy counts and their 95% accuracy."""
    return _histogram(_counts(p), _epsilon(p))


@method("privacy.dp_laplace")
def dp_laplace(p: dict[str, Any]) -> dict[str, Any]:
    """Compute-to-Data (docs/04 §1.5): clip each value to ±clip_bound, then Laplace noise at scale 1/ε.

    Floats use OpenDP's continuous Laplace measurement on `f64`; `integer: true` uses the discrete
    mechanism on `i64` so a whole-number statistic stays a whole number.
    """
    values = p.get("values") or []
    if not isinstance(values, list):
        raise InvalidParams("values must be a list of numbers")
    clip = float(p.get("clip_bound") or 1.0)
    if clip <= 0:
        raise InvalidParams("clip_bound must be positive")
    epsilon = _epsilon(p)
    as_integer = bool(p.get("integer"))
    import opendp.prelude as dp

    dp.enable_features("contrib")
    scale = 1.0 / epsilon
    clipped = [max(-clip, min(clip, float(value))) for value in values]
    if as_integer:
        measurement = dp.m.make_laplace(dp.atom_domain(T=dp.i64), dp.absolute_distance(T=dp.i64), scale=scale)
        noisy = [int(measurement(int(round(value)))) for value in clipped]
        mechanism = "opendp-discrete-laplace"
    else:
        # `nan=False`: the absolute-distance metric is only defined over real numbers.
        measurement = dp.m.make_laplace(dp.atom_domain(T=dp.f64, nan=False), dp.absolute_distance(T=dp.f64), scale=scale)
        noisy = [float(measurement(value)) for value in clipped]
        mechanism = "opendp-laplace-f64"
    accuracy = float(dp.laplacian_scale_to_accuracy(scale, 1.0 - CONFIDENCE))
    return {
        "noisy": noisy,
        "clipBound": clip,
        "epsilon": float(measurement.map(1)),
        "scale": scale,
        "sigma": math.sqrt(2.0) * scale,
        "accuracy95": accuracy,
        "mechanism": mechanism,
    }


@method("privacy.dp_release")
def dp_release(p: dict[str, Any]) -> dict[str, Any]:
    """The dashboard-shaped release: noisy counts, k-anonymity suppression and 95% intervals.

    Kept for callers of the original method name; the noise is the same OpenDP measurement.
    """
    counts = _counts(p)
    release = _histogram(counts, _epsilon(p))
    k = int(p.get("k_threshold") or 20)
    confidence = float(p.get("confidence") or CONFIDENCE)
    if abs(confidence - CONFIDENCE) > 1e-9:
        import opendp.prelude as dp

        accuracy = float(dp.laplacian_scale_to_accuracy(release["scale"], 1.0 - confidence))
    else:
        accuracy = release["accuracy95"]
    budget = p.get("budget_state") or {}
    if budget:
        spent = float(budget.get("spent", 0))
        cap = float(budget.get("cap", release["epsilonSpent"]))
        if spent + release["epsilonSpent"] > cap + 1e-9:
            raise InvalidParams(f"privacy budget exhausted: spent {spent}, cap {cap}, requested {release['epsilonSpent']}")
    noisy = release["rawNoisy"]
    return {
        "noisyCounts": release["noisyCounts"],
        "belowK": any(value < k for value in noisy),
        "epsilonSpent": release["epsilonSpent"],
        "budgetRemaining": (float(budget.get("cap", 0)) - float(budget.get("spent", 0)) - release["epsilonSpent"]) if budget else release["epsilonSpent"],
        "intervals": [[round(max(0.0, value - accuracy), 3), round(value + accuracy, 3)] for value in noisy],
        "suppressedBins": [index for index, value in enumerate(noisy) if value < k],
        "scale": release["scale"],
        "mechanism": release["mechanism"],
    }
