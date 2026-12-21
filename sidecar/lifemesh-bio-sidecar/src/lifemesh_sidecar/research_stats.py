"""Statistics for the Auto-Research pipelines (docs/02 §3.3 pipelines 2–3):
Bayesian interrupted time-series for N-of-1 experiments, power analysis, and
lagged cross-modal association with FDR control, confounder adjustment and
change-point detection. Pure functions over JSON payloads; nothing is written
to disk except the optional density plot returned as PNG bytes.
"""
from __future__ import annotations

import base64
import math
from datetime import datetime, timezone
from typing import Any

import numpy as np
from scipy import stats



def _iso(value: Any) -> str:
    """ISO-8601 text, or a numeric time (epoch seconds / milliseconds / days since the epoch)."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        magnitude = abs(float(value))
        if magnitude >= 1e11:  # epoch milliseconds
            return datetime.fromtimestamp(float(value) / 1000.0, tz=timezone.utc).isoformat()
        if magnitude >= 1e8:  # epoch seconds
            return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
        return datetime.fromtimestamp(float(value) * 86_400.0, tz=timezone.utc).isoformat()  # days
    text = str(value)
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _day(value: Any) -> float:
    return datetime.fromisoformat(_iso(value)).timestamp() / 86_400.0


def _hdi(samples: np.ndarray, mass: float = 0.95) -> tuple[float, float]:
    x = np.sort(np.asarray(samples, dtype=float))
    n = x.size
    k = int(math.floor((1.0 - mass) * n))
    if k <= 0 or n == 0:
        return (float(x[0]), float(x[-1])) if n else (0.0, 0.0)
    widths = x[n - k - 1 :] - x[: k + 1]
    i = int(np.argmin(widths))
    return (float(x[i]), float(x[i + n - k - 1]))


def split_rhat(chains: np.ndarray) -> float:
    """Split-R-hat over an array of shape (chains, draws)."""
    c, d = chains.shape
    if c < 2 or d < 4 or not np.isfinite(chains).all():
        return math.inf
    half = d // 2
    splits = np.concatenate([chains[:, :half], chains[:, half : 2 * half]], axis=0)
    m, n = splits.shape
    means = splits.mean(axis=1)
    variances = splits.var(axis=1, ddof=1)
    within = variances.mean()
    between = n * means.var(ddof=1)
    if within <= 0 or np.any(variances <= 0):
        return math.inf
    return float(math.sqrt(((n - 1) / n * within + between / n) / within))


def ess_bulk(samples: np.ndarray) -> float:
    """Effective sample size (chains, draws) from the autocorrelation sum (Geyer initial positive sequence)."""
    chains = np.asarray(samples, dtype=float)
    c, n = chains.shape
    if c < 2 or n < 4 or not np.isfinite(chains).all() or np.any(chains.var(axis=1) <= 0):
        return 0.0
    centred = chains - chains.mean(axis=1, keepdims=True)
    total = 0.0
    for chain in centred:
        acf = np.correlate(chain, chain, mode="full")[n - 1 :] / (np.arange(n, 0, -1) * chain.var() + 1e-12)
        pair_sums = []
        for k in range(1, n - 1, 2):
            pair = acf[k] + acf[k + 1] if k + 1 < n else acf[k]
            if pair < 0:
                break
            pair_sums.append(pair)
        tau = 1.0 + 2.0 * sum(pair_sums)
        total += n / max(tau, 1e-9)
    return float(total)


def _density_png(samples: np.ndarray, hdi: tuple[float, float], mcid: float | None, label: str) -> str | None:
    try:
        import pymupdf as fitz
    except Exception:  # pragma: no cover
        return None
    values = np.asarray(samples, dtype=float)
    lo, hi = float(np.quantile(values, 0.005)), float(np.quantile(values, 0.995))
    if hi <= lo:
        hi = lo + 1e-6
    counts, edges = np.histogram(values, bins=60, range=(lo, hi))
    width, height = 720, 320
    left, right, top, bottom = 60, 20, 30, 50
    doc = fitz.open()
    page = doc.new_page(width=width, height=height)
    maxc = max(1, int(counts.max()))
    x = lambda v: left + (v - lo) / (hi - lo) * (width - left - right)  # noqa: E731
    y = lambda c: height - bottom - c / maxc * (height - top - bottom)  # noqa: E731
    page.draw_line((left, height - bottom), (width - right, height - bottom), color=(0.3, 0.3, 0.3), width=1)
    for i, c in enumerate(counts):
        page.draw_rect(fitz.Rect(x(edges[i]), y(c), x(edges[i + 1]), y(0)), color=None, fill=(0.27, 0.51, 0.77))
    page.draw_rect(fitz.Rect(x(hdi[0]), top, x(hdi[1]), height - bottom), color=(0.9, 0.45, 0.1), width=1.5, fill=None)
    page.insert_text((x(hdi[0]), top - 8), f"95% HDI [{hdi[0]:+.2f}, {hdi[1]:+.2f}]", fontsize=10, color=(0.8, 0.4, 0.1))
    if lo < 0 < hi:
        page.draw_line((x(0), top), (x(0), height - bottom), color=(0.2, 0.2, 0.2), width=1)
    if mcid is not None and lo < mcid < hi:
        page.draw_line((x(mcid), top), (x(mcid), height - bottom), color=(0.6, 0.2, 0.6), width=1)
        page.insert_text((x(mcid) + 3, height - bottom - 6), f"MCID {mcid:+g}", fontsize=9, color=(0.6, 0.2, 0.6))
    page.insert_text((left, 16), label, fontsize=11, color=(0, 0, 0))
    for q in np.linspace(lo, hi, 7):
        page.insert_text((x(q) - 14, height - bottom + 14), f"{q:+.2f}", fontsize=8, color=(0.3, 0.3, 0.3))
    pix = page.get_pixmap(dpi=96)
    png = pix.tobytes("png")
    doc.close()
    return base64.b64encode(png).decode("ascii")


def _design(treat: np.ndarray) -> str:
    changes = int(np.sum(np.abs(np.diff(treat)) > 0))
    if treat.max() == 0:
        return "A-only"
    if treat.min() == 1:
        return "B-only"
    if changes > 3:
        return f"interrupted ({changes} switches)"
    return ("ABAB" if treat[0] == 0 else "BABA")[:changes + 1]


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def fit_bayesian_nof1(p: dict[str, Any]) -> dict[str, Any]:
    """Hierarchical-free Bayesian ITS with AR(1) errors (docs/02 §3.3 pipeline 3, step 3)."""
    rows = p.get("timeseries_records") or []

    def failed(reason: str) -> dict[str, Any]:
        return {"status": "error", "nObs": len(rows) if isinstance(rows, list) else 0, "message": reason}

    if not isinstance(rows, list) or len(rows) < 14:
        return failed("need at least 14 observations")
    if p.get("ar_order", 1) != 1:
        return failed("only AR(1) is supported")
    try:
        records = sorted(rows, key=lambda r: _day(r["t"]))
        # The likelihood assumes regular intervals. Never close gaps by renumbering observations.
        days = np.array([math.floor(_day(r["t"])) for r in records])
        gaps = np.diff(days)
        if np.any(gaps <= 0) or np.any(gaps != gaps[0]):
            return failed("AR(1) requires unique, equally spaced observation days")
        if any(not _number(r["y"]) for r in records):
            return failed("missing or invalid outcome")
        y = np.array([r["y"] for r in records], dtype=float)
        if not np.isfinite(y.std()) or y.std() <= 0:
            return failed("constant or invalid outcome")
        windows = p.get("intervention_windows", [])
        if not isinstance(windows, list):
            return failed("invalid intervention windows")
        treatment = np.zeros(len(records), dtype=float)
        previous = -math.inf
        for w in windows:
            start, end = _day(w["start"]), _day(w["end"])
            if not start.is_integer() or not end.is_integer() or start > end or start <= previous:
                return failed("intervention windows must be ordered, non-overlapping calendar days")
            treatment[(days >= start) & (days <= end)] = 1
            previous = end
        for i, r in enumerate(records):
            value = r.get("treat", treatment[i] if windows else None)
            if value not in (0, 1) or (windows and value != treatment[i]):
                return failed("missing or contradictory treatment indicator")
            treatment[i] = value
        treat = treatment
        if not np.any(treat == 1) or not np.any(treat == 0):
            return failed("need both treated and untreated observations")
        names = p.get("confounders")
        if names is None:
            names = sorted({k for r in records for k in (r.get("confounders") or {})})
        if not isinstance(names, list) or len(set(names)) != len(names) or any(not isinstance(k, str) or not k.strip() for k in names):
            return failed("invalid confounder names")
        if any(not _number((r.get("confounders") or {}).get(k)) for r in records for k in names):
            return failed("missing or invalid confounder observations")
        X = np.array([[r["confounders"][k] for k in names] for r in records], dtype=float)
        if names:
            scale = X.std(axis=0)
            if np.any(scale <= 0) or not np.isfinite(scale).all():
                return failed("constant or invalid confounder")
            X = (X - X.mean(axis=0)) / scale
        t = (days - days.mean()) / days.std()
        design = np.column_stack([np.ones_like(t), t, treat, X])
        if len(rows) <= design.shape[1] or np.linalg.matrix_rank(design) != design.shape[1]:
            return failed("rank-deficient design or no residual degrees of freedom")
        mcid = p.get("mcid_threshold")
        if mcid is not None and (not _number(mcid) or mcid <= 0):
            return failed("mcid_threshold must be positive")
        draws, tune, seed = p.get("draws", 1000), p.get("tune", 1000), p.get("seed", 20261220)
        if any(type(v) is not int or v <= 0 for v in (draws, tune)) or type(seed) is not int or seed < 0:
            return failed("invalid sampling parameters")
    except (KeyError, AttributeError, ValueError, TypeError, OverflowError, np.linalg.LinAlgError):
        return failed("invalid observations, calendar days or model settings")
    sd_y = float(y.std())
    message = None
    backend = "pymc"
    try:
        chains = _sample_pymc(y, treat, X, t, sd_y, draws, tune, seed)
        divergences = int(chains.pop("divergences"))
    except Exception as exc:  # PyMC missing or failed: fall back to a random-walk Metropolis sampler.
        backend = "metropolis"
        message = f"PyMC unavailable ({type(exc).__name__}); used the built-in Metropolis-within-Gibbs sampler"
        try:
            chains = _sample_metropolis(y, treat, X, t, sd_y, draws, seed)
        except (ValueError, ArithmeticError, np.linalg.LinAlgError):
            return failed("sampling unavailable")
        divergences = 0
    if not all(np.isfinite(v).all() for v in chains.values()):
        return failed("non-finite posterior draws")
    rhat = {k: split_rhat(v) for k, v in chains.items()}
    ess = {k: ess_bulk(v) for k, v in chains.items()}
    rhat_max = max(rhat.values())
    ess_min = min(ess.values())
    if not math.isfinite(rhat_max) or not math.isfinite(ess_min) or ess_min <= 0:
        return failed("unavailable convergence diagnostics")
    converged = backend == "pymc" and divergences == 0 and rhat_max < 1.05 and ess_min >= 100
    if not converged:
        message = (message + "; " if message else "") + "diagnostics, divergences or fallback sampler preclude confirmation; exploratory only"
    delta = chains["delta"].ravel()
    thin = max(1, delta.size // 2000)
    hdi = _hdi(delta)
    phi = chains["phi"].ravel()
    trend = chains["beta_trend"].ravel()
    sigma = chains["sigma"].ravel()
    label = f"Posterior of treatment effect δ ({backend}, {delta.size} draws)"
    plot = _density_png(delta[::thin], hdi, mcid, label)
    return {
        "status": "ok", "nObs": int(len(y)), "design": _design(treat),
        "convergence": {"rhatMax": round(rhat_max, 4), "essMin": round(ess_min, 1), "divergences": divergences, "converged": bool(converged), "backend": backend},
        "effect": {"deltaMean": round(float(delta.mean()), 6), "deltaSd": round(float(delta.std()), 6), "hdi95": [round(hdi[0], 6), round(hdi[1], 6)], "probPositive": round(float((delta > 0).mean()), 4), **({"probExceedsMcid": round(float((delta > mcid).mean()), 4), "mcid": mcid} if mcid is not None else {})},
        "trend": {"betaTrendMean": round(float(trend.mean()), 6), "hdi95": [round(v, 6) for v in _hdi(trend)]},
        "noise": {"sigmaMean": round(float(sigma.mean()), 6), "ar1PhiMean": round(float(phi.mean()), 4), "hdi95Phi": [round(v, 4) for v in _hdi(phi)]},
        "confounders": names,
        "confounderCoefficients": {k: round(float(chains[f"gamma[{j}]"].mean()), 6) for j, k in enumerate(names)} if names else {},
        "posteriorSamples": {"delta": [round(float(v), 6) for v in delta[::thin]]},
        **({"plotPngBase64": plot} if plot else {}),
        "message": message,
    }


def _sample_pymc(y, treat, X, t, sd_y, draws, tune, seed) -> dict[str, np.ndarray]:
    import pymc as pm
    import pytensor.tensor as pt

    def ar1_logp(value, mu, phi, sigma):
        resid = value - mu
        var0 = sigma**2 / (1.0 - phi**2)
        lp0 = pm.logp(pm.Normal.dist(mu=0.0, sigma=pt.sqrt(var0)), resid[0])
        lp = pm.logp(pm.Normal.dist(mu=phi * resid[:-1], sigma=sigma), resid[1:])
        return lp0 + pt.sum(lp)

    with pm.Model():
        alpha = pm.Normal("alpha", mu=float(y.mean()), sigma=2 * sd_y)
        beta_trend = pm.Normal("beta_trend", mu=0.0, sigma=sd_y)
        delta = pm.Normal("delta", mu=0.0, sigma=sd_y)
        gamma = pm.Normal("gamma", mu=0.0, sigma=sd_y, shape=X.shape[1]) if X.shape[1] else None
        phi = pm.Uniform("phi", lower=-0.99, upper=0.99)
        sigma = pm.HalfNormal("sigma", sigma=sd_y)
        mu = alpha + beta_trend * t + delta * treat
        if gamma is not None:
            mu = mu + pt.dot(X, gamma)
        pm.CustomDist("y", mu, phi, sigma, logp=ar1_logp, observed=y)
        # Autocorrelation near the stationary boundary needs smaller steps.
        # This tunes every fit once. Never retry seeds to discard a divergence.
        idata = pm.sample(
            draws=draws, tune=tune, chains=2, cores=1, random_seed=seed,
            progressbar=False, nuts={"target_accept": 0.95},
            compute_convergence_checks=False,
        )
    out: dict[str, np.ndarray] = {}
    for name in ("alpha", "beta_trend", "delta", "phi", "sigma"):
        out[name] = np.asarray(idata.posterior[name]).reshape(2, -1)
    if X.shape[1]:
        for j in range(X.shape[1]):
            out[f"gamma[{j}]"] = np.asarray(idata.posterior["gamma"])[:, :, j].reshape(2, -1)
    out["divergences"] = int(idata.sample_stats["diverging"].sum())
    return out


def _sample_metropolis(y, treat, X, t, sd_y, draws, seed) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    k = X.shape[1]
    n = len(y)

    def logpost(theta):
        alpha, beta_trend, delta, log_sigma, atanh_phi = theta[:5]
        gamma = theta[5:]
        phi = math.tanh(atanh_phi)
        if abs(phi) >= 0.99:
            return -math.inf
        sigma = math.exp(log_sigma)
        mu = alpha + beta_trend * t + delta * treat + (X @ gamma if k else 0.0)
        r = y - mu
        var0 = sigma**2 / (1.0 - phi**2)
        lp = -0.5 * (r[0] ** 2 / var0 + math.log(var0))
        e = r[1:] - phi * r[:-1]
        lp += -0.5 * float(np.sum(e**2)) / sigma**2 - (n - 1) * math.log(sigma)
        lp += -0.5 * ((alpha - y.mean()) / (2 * sd_y)) ** 2 - 0.5 * (beta_trend / sd_y) ** 2 - 0.5 * (delta / sd_y) ** 2
        lp += -0.5 * float(np.sum(gamma**2)) / sd_y**2 if k else 0.0
        # Same constrained priors as above, with Jacobians for exp and tanh.
        lp += -0.5 * (sigma / sd_y) ** 2 + log_sigma + math.log1p(-phi**2)
        return lp

    chains: dict[str, list[np.ndarray]] = {}
    for chain in range(2):
        theta = np.zeros(5 + k)
        theta[0] = y.mean()
        theta[3] = math.log(sd_y)
        step = np.concatenate([[0.3 * sd_y, 0.1 * sd_y, 0.3 * sd_y, 0.1, 0.1], np.full(k, 0.1 * sd_y)])
        lp = logpost(theta)
        kept: list[np.ndarray] = []
        total = 4000 + draws
        for i in range(total):
            proposal = theta + rng.normal(0, 1, size=theta.shape) * step
            lp_new = logpost(proposal)
            if math.log(rng.random() + 1e-300) < lp_new - lp:
                theta, lp = proposal, lp_new
            if i >= 4000 and (i - 4000) % max(1, draws // 500) == 0:
                kept.append(theta.copy())
        arr = np.array(kept)
        out = {
            "alpha": arr[:, 0], "beta_trend": arr[:, 1], "delta": arr[:, 2], "sigma": np.exp(arr[:, 3]), "phi": np.tanh(arr[:, 4]),
            **{f"gamma[{j}]": arr[:, 5 + j] for j in range(k)},
        }
        for key, val in out.items():
            chains.setdefault(key, []).append(val)
    return {key: np.vstack(vals) for key, vals in chains.items()}


def power_analysis(p: dict[str, Any]) -> dict[str, Any]:
    """Days per phase for an AB / ABA / ABAB / crossover design given baseline variance and the MCID."""
    sd, mcid = p["baseline_sd"], p["mcid"]
    if not all(_number(v) and v > 0 for v in (sd, mcid)) or not _number(p["baseline_mean"]):
        raise ValueError("baseline_sd and mcid must be finite and positive; mean must be finite")
    alpha, power, rho = p.get("alpha", 0.05), p.get("power", 0.8), p.get("within_subject_correlation", 0.5)
    if not all(_number(v) for v in (alpha, power, rho)) or not (0 < alpha < power < 1 and -1 < rho < 1):
        raise ValueError("invalid power, alpha or correlation")
    d = mcid / sd
    design = str(p.get("design", "AB"))
    if design not in {"AB", "ABA", "ABAB", "crossover"} or not math.isfinite(d) or d <= 0:
        raise ValueError("unsupported design or invalid effect size")
    z_a = stats.norm.ppf(1 - alpha / 2)
    z_b = stats.norm.ppf(power)
    pairs = {"AB": 1, "ABA": 2, "ABAB": 2, "crossover": 2}[design]
    days_estimate = 2 * ((z_a + z_b) / d) ** 2 * (1 - rho) / pairs
    if not math.isfinite(days_estimate) or days_estimate > (2**53 - 1) // 5:
        raise ValueError("duration out of range")
    per_phase = max(math.ceil(days_estimate), 7)
    half_life = p.get("intervention_half_life_days")
    if half_life is not None and (not _number(half_life) or half_life <= 0):
        raise ValueError("half life must be positive")
    washout = max(3, math.ceil(5 * half_life)) if half_life is not None else p.get("washout_days", 7)
    if type(washout) is not int or washout < 0 or washout > (2**53 - 1) // 5:
        raise ValueError("invalid washout days")
    if design != "crossover":
        washout = 0
    phases = {"AB": ["A", "B"], "ABA": ["A", "B", "A"], "ABAB": ["A", "B", "A", "B"], "crossover": ["A", "B", "washout", "B", "A"]}[design]
    plan = []
    offset = 0
    for phase in phases:
        days = washout if phase == "washout" else per_phase
        if days == 0:
            continue
        plan.append({"phase": phase, "startOffsetDay": offset, "endOffsetDay": offset + days - 1})
        offset += days
    return {"effectSize": d, "perPhaseDays": per_phase, "totalDays": offset, "washoutDays": washout, "plan": plan, "alpha": alpha, "power": power, "method": "two-sample normal approximation with within-subject correlation; confirm with simulation for final designs"}


def _bh_fdr(pvals: np.ndarray) -> np.ndarray:
    m = len(pvals)
    order = np.argsort(pvals)
    ranked = pvals[order] * m / (np.arange(m) + 1)
    adjusted = np.minimum.accumulate(ranked[::-1])[::-1]
    out = np.empty(m)
    out[order] = np.clip(adjusted, 0, 1)
    return out


def _partial_spearman(a: np.ndarray, b: np.ndarray, Z: np.ndarray) -> tuple[float, float]:
    ra, rb = stats.rankdata(a), stats.rankdata(b)
    if len(a) <= Z.shape[1] + 2 or ra.std() == 0 or rb.std() == 0:
        # A constant series has no correlation. Partialling out a varying confounder would otherwise manufacture one
        # from the regression residuals (a constant rank becomes a linear function of the confounder).
        return float("nan"), float("nan")
    if Z.shape[1]:
        R = np.column_stack([np.ones_like(ra), stats.rankdata(Z, axis=0)])
        if np.linalg.matrix_rank(R) != R.shape[1] or any(
            np.linalg.matrix_rank(np.column_stack([R, rank])) <= R.shape[1] for rank in (ra, rb)
        ):
            return math.nan, math.nan
        resid_a = ra - R @ np.linalg.lstsq(R, ra, rcond=None)[0]
        resid_b = rb - R @ np.linalg.lstsq(R, rb, rcond=None)[0]
        r = float(np.corrcoef(resid_a, resid_b)[0, 1]) if resid_a.std() > 0 and resid_b.std() > 0 else math.nan
        df = max(len(a) - 2 - Z.shape[1], 1)
    else:
        r = float(stats.spearmanr(a, b).statistic)
        df = max(len(a) - 2, 1)
    t = r * math.sqrt(df / max(1 - r * r, 1e-12))
    return r, float(2 * stats.t.sf(abs(t), df))


def _change_points(days: np.ndarray, values: np.ndarray, max_points: int = 3, min_segment: int = 8) -> list[tuple[int, float, float]]:
    found: list[tuple[int, float, float]] = []

    def segment(lo: int, hi: int, depth: int) -> None:
        if depth >= max_points or hi - lo < 2 * min_segment:
            return
        best = None
        for cut in range(lo + min_segment, hi - min_segment + 1):
            a, b = values[lo:cut], values[cut:hi]
            if a.std() == 0 and b.std() == 0:
                continue
            t = (a.mean() - b.mean()) / math.sqrt(a.var(ddof=1) / len(a) + b.var(ddof=1) / len(b) + 1e-12)
            if best is None or abs(t) > abs(best[1]):
                best = (cut, t, len(a) + len(b))
        if best is None:
            return
        cut, t, n = best
        df = n - 2
        p = 2 * stats.t.sf(abs(t), df) * (hi - lo - 2 * min_segment + 1)  # Bonferroni over the scanned cuts
        if p < 0.01:
            found.append((cut, t, p))
            segment(lo, cut, depth + 1)
            segment(cut, hi, depth + 1)

    segment(0, len(values), 0)
    return sorted(found)


def paired_ranks(p: dict[str, Any]) -> dict[str, Any]:
    """Descriptive correlations on an already aligned complete-case cohort.
    No interpolation, lag search, significance test or model selection here.
    """
    x = np.asarray(p["x"], dtype=float)
    y = np.asarray(p["y"], dtype=float)
    controls = p.get("controls") or []
    if x.ndim != 1 or y.shape != x.shape or not 20 <= x.size <= 100_000 or len(controls) > 2:
        raise ValueError("expected 20 to 100000 paired days and up to two controls")
    z = np.asarray(controls, dtype=float).T if controls else np.empty((len(x), 0))
    if z.shape != (x.size, len(controls)) or not all(np.isfinite(v).all() for v in (x, y, z)):
        raise ValueError("incompatible or non-finite paired series")
    ordinary, _ = _partial_spearman(x, y, np.empty((len(x), 0)))
    result: dict[str, Any] = {"n": int(x.size), "rho": None if not math.isfinite(ordinary) else round(ordinary, 4)}
    if not math.isfinite(ordinary):
        return result
    if controls:
        adjusted, _ = _partial_spearman(x, y, z)
        if math.isfinite(adjusted):
            result["partial"] = round(adjusted, 4)
    median = np.median(x)
    low, high = y[x < median], y[x > median]
    if min(len(low),len(high)) >= 10:
        result["aboveVsBelow"] = {"above": int(len(high)), "below": int(len(low)),
                                  "difference": round(float(np.median(high) - np.median(low)), 4)}
    return result


def cross_modal_association(p: dict[str, Any]) -> dict[str, Any]:
    """Lagged pairwise association across clinical / wearable / omics series with BH-FDR and confounder control."""
    series = p.get("series") or []
    lag_max, min_n = p.get("lag_days_max", 90), p.get("min_n", 20)
    fdr_alpha = p.get("fdr_alpha", 0.05)
    tol_days = p.get("match_tolerance_days", 3.0)
    correction = p.get("correction", "benjamini_hochberg_fdr")
    if (type(lag_max) is not int or not 0 <= lag_max <= 90 or type(min_n) is not int or min_n < 3
            or not _number(fdr_alpha) or not 0 < fdr_alpha < 1 or not _number(tol_days) or tol_days < 0
            or correction not in ("benjamini_hochberg_fdr", "bonferroni", "none")):
        raise ValueError("invalid association parameters")
    lags = range(0, lag_max + 1, 7)
    confounders = p.get("confounders", [])
    if not isinstance(confounders, list) or any(not isinstance(c, str) or not c for c in confounders) or len(set(confounders)) != len(confounders):
        raise ValueError("invalid confounders")
    parsed, by_name = [], {}
    for s in series:
        name = s["name"]
        if not isinstance(name, str) or not name.strip() or name in by_name:
            raise ValueError("missing or duplicate series name")
        if any(not _number(q.get("v")) for q in s["points"]):
            raise ValueError("missing or non-finite series value")
        pts = sorted((math.floor(_day(q["t"])), float(q["v"])) for q in s["points"])
        if len({day for day, _ in pts}) != len(pts):
            raise ValueError("ambiguous observation day")
        by_name[name] = dict(pts)
        if name not in confounders and len(pts) >= 3:
            parsed.append((name, s.get("domain", "clinical"), np.array([q[0] for q in pts]), np.array([q[1] for q in pts])))
    if any(not by_name.get(c) for c in confounders):
        raise ValueError("requested confounder unavailable")
    if len(parsed) < 2:
        raise ValueError("need at least two series with at least three points each, excluding controls")

    def nearest(days: np.ndarray, target: float) -> int | None:
        i = int(np.searchsorted(days, target))
        cands = [j for j in (i - 1, i) if 0 <= j < len(days)]
        if not cands:
            return None
        j = min(cands, key=lambda j: abs(days[j] - target))
        return j if abs(days[j] - target) <= tol_days else None

    raw: list[dict[str, Any]] = []
    excluded: list[dict[str, Any]] = []
    for i, (name_a, domain_a, days_a, values_a) in enumerate(parsed):
        for name_b, domain_b, days_b, values_b in parsed[i + 1 :]:
            for lag in lags:
                ia, ib, used = [], [], set()
                for j, day in enumerate(days_b):
                    # Match controls on the outcome day only, with no interpolation or extrapolation.
                    if any(day not in by_name[c] for c in confounders):
                        continue
                    k = nearest(days_a, day - lag)
                    if k is not None and k not in used:
                        ia.append(k)
                        ib.append(j)
                        used.add(k)
                scope = {"seriesA": name_a, "seriesB": name_b, "lagDays": lag, "n": len(ia)}
                if len(ia) < max(min_n, 4 + len(confounders)):
                    excluded.append({**scope, "reason": "insufficient_complete_pairs"})
                    continue
                a, b = values_a[ia], values_b[ib]
                Z = np.array([[by_name[c][days_b[j]] for c in confounders] for j in ib], dtype=float)
                r, pval = _partial_spearman(a, b, Z)
                if not (math.isfinite(r) and math.isfinite(pval)):
                    excluded.append({**scope, "reason": "constant_or_rank_deficient"})
                    continue
                # Outlier robustness: drop |standardised residual| > 3 from the linear fit and refit.
                slope, intercept = np.polyfit(a, b, 1)
                resid = b - (slope * a + intercept)
                keep = np.abs(resid - resid.mean()) <= 3 * (resid.std() + 1e-12)
                r_robust, _ = _partial_spearman(a[keep], b[keep], Z[keep]) if keep.sum() >= max(5, min_n) else (math.nan, math.nan)
                z = math.atanh(max(min(r, 0.999999), -0.999999))
                se = 1 / math.sqrt(max(len(a) - 3 - Z.shape[1], 1))
                crit = stats.norm.ppf(0.975)
                ci = (math.tanh(z - crit * se), math.tanh(z + crit * se))
                raw.append({
                    "seriesA": name_a, "seriesB": name_b, "lagDays": lag, "n": int(len(a)), "method": "spearman", "coefficient": round(r, 4), "effectSize": round(abs(r), 4),
                    "ci95": [round(ci[0], 4), round(ci[1], 4)], "pValue": float(pval), "pAdjusted": float(pval), "significant": False,
                    "confoundersControlled": confounders, "robustToOutlier": bool(np.sign(r_robust) == np.sign(r) and abs(r_robust - r) <= 0.1),
                    "outlierDroppedRate": round(1 - float(keep.mean()), 4), "domains": sorted([domain_a, domain_b]), "insufficientN": len(a) < min_n,
                })
    if raw:
        values = np.array([t["pValue"] for t in raw])
        if correction == "none":
            adjusted = values
        elif correction == "bonferroni":
            adjusted = np.minimum(1, values * len(raw))
        else:
            adjusted = _bh_fdr(values)
        for test, adj in zip(raw, adjusted):
            test["pAdjusted"] = float(adj)  # full precision: rounding tiny adjusted p-values to 0 would misstate them
            test["significant"] = bool(correction != "none" and test["pAdjusted"] < fdr_alpha and not test["insufficientN"])
    change_points = []
    trends = []
    autocorr = []
    for name, _domain, days, values in parsed:
        if np.ptp(values) == 0:
            continue
        if len(values) >= 2 * 8:
            for cut, t, pval in _change_points(days, values):
                change_points.append({"series": name, "at": datetime.fromtimestamp(float(days[cut]) * 86_400, tz=timezone.utc).date().isoformat(), "statistic": round(float(t), 3), "pValue": float(pval)})
        if len(values) >= 8:
            slope, intercept, r, pval, _se = stats.linregress(days - days[0], values)
            trends.append({"series": name, "slopePerDay": float(slope), "slopePerYear": round(float(slope) * 365.25, 6), "rSquared": round(float(r * r), 4), "pValue": float(pval), "nonStationary": bool(pval < 0.05)})
            v = values - values.mean()
            acf1 = float(np.sum(v[1:] * v[:-1]) / max(np.sum(v * v), 1e-12))
            autocorr.append({"series": name, "acf1": round(acf1, 4), "autocorrelated": abs(acf1) > 0.5})
    return {"tests": raw, "changePoints": change_points, "trends": trends, "autocorrelation": autocorr, "m": len(raw), "rejectedCount": sum(1 for t in raw if t["significant"]), "excluded": excluded, "fdrMethod": "benjamini_hochberg" if correction == "benjamini_hochberg_fdr" else correction, "fdrAlpha": fdr_alpha, "minN": min_n}
