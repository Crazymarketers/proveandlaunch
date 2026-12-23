"""Plain arithmetic for the Idea test: price acceptance, revenue, recommendation, retention and viability.

No LLM and no Concordia here, so every number in an Idea test result can be checked by hand from the panel's answers.
Kept in step with products/prove/research/models/idea-test/map.ts and result.ts (shares add up to 1, the recommended price is a
tested one, retention never rises).
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from typing import Iterable, Mapping, Optional, Sequence

PRICING_MODELS = ("subscription_monthly", "subscription_annual", "one_time", "usage_based", "per_seat", "freemium")
RECURRING = {"subscription_monthly", "subscription_annual", "usage_based", "per_seat", "freemium"}
MIN_RANGE_ANSWERS = 5

# Viability: weights and thresholds. Recorded in the result's confidence reasons.
VIABILITY_WEIGHTS = {"demand": 0.4, "price_fit": 0.2, "retention": 0.2, "fourth": 0.2}
VIABILITY_THRESHOLDS = (("strong", 75), ("promising", 60), ("needs_changes", 45), ("weak", 0))


def r2(v: float) -> float:
  """Rounds to two decimals, turning -0.0 into 0.0."""
  return round(float(v) + 0.0, 2)


def horizon_steps(h: int) -> list[int]:
  """Retention is checked at months 1, 3, 6 and 12, up to the horizon."""
  return [m for m in (1, 3, 6, 12) if m <= h]


@dataclass(frozen=True)
class PriceAnswers:
  """One persona's four price questions (Van Westendorp). Any may be None when the answer wasn't a number."""
  too_cheap: Optional[float]
  bargain: Optional[float]
  expensive: Optional[float]
  too_expensive: Optional[float]

  def usable(self) -> bool:
    v = (self.too_cheap, self.bargain, self.expensive, self.too_expensive)
    return all(x is not None and x > 0 for x in v) and self.too_cheap <= self.bargain <= self.expensive <= self.too_expensive  # type: ignore[operator]


def acceptable_range(answers: Sequence[PriceAnswers]) -> tuple[Optional[tuple[float, float]], Optional[float]]:
  """The acceptable price range (point of marginal cheapness to point of marginal expensiveness) and the optimal price.

  Returns (None, None) when fewer than MIN_RANGE_ANSWERS personas gave four consistent numbers, or the range comes out
  inverted, which happens on small panels.
  """
  ok = [a for a in answers if a.usable()]
  if len(ok) < MIN_RANGE_ANSWERS:
    return None, None
  n = len(ok)
  grid = sorted({x for a in ok for x in (a.too_cheap, a.bargain, a.expensive, a.too_expensive)})  # type: ignore[misc]
  share = lambda pred: sum(1 for a in ok if pred(a)) / n  # noqa: E731

  def first(cond) -> Optional[float]:
    for x in grid:
      if cond(x):
        return x
    return None

  too_cheap = lambda x: share(lambda a: a.too_cheap >= x)  # noqa: E731
  not_cheap = lambda x: 1 - share(lambda a: a.bargain >= x)  # noqa: E731
  too_exp = lambda x: share(lambda a: a.too_expensive <= x)  # noqa: E731
  not_exp = lambda x: 1 - share(lambda a: a.expensive <= x)  # noqa: E731
  pmc = first(lambda x: not_cheap(x) >= too_cheap(x))
  pme = first(lambda x: too_exp(x) >= not_exp(x))
  opp = first(lambda x: too_exp(x) >= too_cheap(x))
  if pmc is None or pme is None or pmc > pme:
    return None, None
  return (r2(pmc), r2(pme)), (r2(opp) if opp is not None else None)


def purchase_points(prices: Sequence[float], buys: Mapping[float, Sequence[bool]], proposed: float) -> list[dict]:
  """Purchase rate and revenue index at each tested price. Revenue index: price × rate, with the proposed price = 100."""
  rates = {p: (sum(1 for b in buys.get(p, []) if b) / len(buys[p])) if buys.get(p) else 0.0 for p in prices}
  base = proposed * max(rates.get(proposed, 0.0), 0.01)
  return [{"price": p, "purchase_rate": r2(rates[p]), "revenue_index": round(p * rates[p] / base * 100), "n": len(buys.get(p, []))} for p in prices]


def recommend(points: Sequence[dict], rng: Optional[tuple[float, float]], proposed: float) -> tuple[float, str]:
  """The tested price with the best revenue inside the acceptable range (ties go to the lower price).

  Falls back to the best revenue overall when no tested price is in the range or there is no range. Also says where the
  proposed price sits against the range.
  """
  inside = [p for p in points if rng and rng[0] <= p["price"] <= rng[1]]
  pool = inside or list(points)
  best = sorted(pool, key=lambda p: (-p["revenue_index"], p["price"]))[0]["price"]
  if rng is None or rng[0] <= proposed <= rng[1]:
    fit = "inside"
  else:
    fit = "below" if proposed < rng[0] else "above"
  return best, fit


def shares(counts: Mapping[str, int], keys: Iterable[str]) -> dict[str, float]:
  """Shares of each key, rounded to the cent, adding up to exactly 1 (the largest absorbs the rounding)."""
  keys = list(keys)
  total = sum(counts.get(k, 0) for k in keys)
  if total == 0:
    out = {k: 0.0 for k in keys}
    out[keys[0]] = 1.0
    return out
  out = {k: r2(counts.get(k, 0) / total) for k in keys}
  top = max(keys, key=lambda k: counts.get(k, 0))
  out[top] = r2(out[top] + 1 - sum(out.values()))
  return out


def retention_curve(steps: Sequence[int], left_at: Sequence[Optional[int]]) -> list[dict]:
  """Share still paying (or using) at each step. left_at holds each buyer's month of leaving, or None if they stayed."""
  n = len(left_at)
  if n == 0:
    return [{"month": m, "share": 0.0} for m in steps]
  curve, prev = [], 1.0
  for m in steps:
    share = min(prev, r2(sum(1 for x in left_at if x is None or x > m) / n))
    curve.append({"month": m, "share": share})
    prev = share
  return curve


def viability(demand: float, price_fit: str, retention_at_horizon: float, fourth: float) -> tuple[str, float]:
  """fourth: B2B sign-off rate, or B2C average interest (0 to 1)."""
  w = VIABILITY_WEIGHTS
  score = 100 * (w["demand"] * demand + w["price_fit"] * (1.0 if price_fit == "inside" else 0.4) + w["retention"] * retention_at_horizon + w["fourth"] * fourth)
  score = round(min(100.0, max(0.0, score)), 1)
  rating = next(name for name, floor in VIABILITY_THRESHOLDS if score >= floor)
  return rating, score


def elasticity_note(points: Sequence[dict], label) -> str:
  """Where demand drops most between neighbouring tested prices."""
  drops = [(points[i]["purchase_rate"] - points[i + 1]["purchase_rate"], i) for i in range(len(points) - 1)]
  d, i = max(drops)
  if d <= 0.05:
    return "Demand barely changes across the tested prices, so price is not what holds buyers back."
  return f"Demand drops most between {label(points[i]['price'])} and {label(points[i + 1]['price'])} ({round(d * 100)} points)."


def ranked(counter: Counter, n: int) -> list[tuple[str, int]]:
  """The n most common items, most frequent first, ties broken alphabetically."""
  return sorted(counter.items(), key=lambda kv: (-kv[1], kv[0]))[:n]
