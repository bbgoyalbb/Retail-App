"""
Unit tests for the settlement distribution logic in routers/settlements.py.

Only ``_distribute_by_pending`` is tested — it is a pure function with no
DB access, so these tests never touch MongoDB.
"""

import pytest

from routers.settlements import _distribute_by_pending


def test_full_settlement_mixed_signs_zeroes_everything():
    """The reported bug: order 01/141126 — two positive articles and a
    goods-return credit. Settling the exact net balance must give each item
    a share equal to its pending so every balance zeroes."""
    pendings = [2464.0, 979.2, -2201.25]
    total = sum(pendings)  # 1241.95
    shares = _distribute_by_pending(pendings, total)
    assert shares == pendings
    for p, s in zip(pendings, shares):
        assert round(p - s, 2) == 0


def test_reported_case_with_paise_overpay():
    """User typed 1242 against an exact balance of 1241.95. Pro-rata by
    pending scales every pending by ~1.00004, leaving only paise residuals
    and summing exactly to the allotment."""
    pendings = [2464.0, 979.2, -2201.25]
    shares = _distribute_by_pending(pendings, 1242.0)
    assert round(sum(shares), 2) == 1242.0
    for p, s in zip(pendings, shares):
        # residual pending stays paise-level (rounding dust lands on the
        # largest balance by design); credit item keeps its negative sign
        assert abs(p - s) < 0.15
        assert (s < 0) == (p < 0) or abs(s) < 0.15


def test_all_positive_full_settlement_unchanged():
    """Normal orders (no returns) must behave exactly as before."""
    pendings = [1000.0, 2000.0, 500.0]
    shares = _distribute_by_pending(pendings, 3500.0)
    assert shares == pendings


def test_all_positive_partial_payment():
    pendings = [1000.0, 2000.0]
    shares = _distribute_by_pending(pendings, 1500.0)
    assert round(sum(shares), 2) == 1500.0
    assert shares == [500.0, 1000.0]
    # proportional to pending
    assert shares[0] == pytest.approx(500.0)
    assert shares[1] == pytest.approx(1000.0)


def test_overpayment_pushes_pending_negative():
    """Over-payment is allowed: excess drives pending negative, pro-rata."""
    pendings = [100.0, 200.0]
    shares = _distribute_by_pending(pendings, 600.0)
    assert round(sum(shares), 2) == 600.0
    assert shares == [200.0, 400.0]


def test_mixed_signs_partial_payment():
    """Partial payment against a net balance consumes credit proportionally."""
    pendings = [1000.0, -500.0]
    shares = _distribute_by_pending(pendings, 250.0)
    assert round(sum(shares), 2) == 250.0
    # weights 1000 and -500 over total 500 -> shares 500 and -250
    assert shares == [500.0, -250.0]
    # residual pendings: 500 and -250 -> net 250 remaining
    assert [p - s for p, s in zip(pendings, shares)] == [500.0, -250.0]


def test_negative_allotment_scales_proportionally():
    """Payout (negative allotment) against a positive net balance increases
    what the customer owes — shares carry the target's sign."""
    pendings = [1000.0, -500.0]
    shares = _distribute_by_pending(pendings, -500.0)
    assert round(sum(shares), 2) == -500.0
    # weights 1000/-500 over total 500, target -500 -> shares -1000/+500
    assert shares == [-1000.0, 500.0]
    # residual pendings [2000, -1000] -> net 1000 still owed
    assert [round(p - s, 2) for p, s in zip(pendings, shares)] == [2000.0, -1000.0]


def test_zero_net_with_nonzero_pendings_falls_back_to_equal_split():
    pendings = [100.0, -100.0]
    shares = _distribute_by_pending(pendings, 50.0)
    assert round(sum(shares), 2) == 50.0
    assert shares == [25.0, 25.0]


def test_empty_pendings():
    assert _distribute_by_pending([], 100.0) == []


def test_single_item_partial_and_full():
    # Partial payout against a lone credit item consumes half the credit.
    assert _distribute_by_pending([-2201.25], -1100.0) == [-1100.0]
    # Full settlement (target == pending) zeroes it exactly via shortcut.
    assert _distribute_by_pending([-2201.25], -2201.25) == [-2201.25]


def test_shares_always_sum_to_target():
    """Invariant: for any input the shares must reconcile exactly to the
    allotment — no paise may be lost or invented."""
    cases = [
        ([2464.0, 979.2, -2201.25], 1242.0),
        ([100.0, 200.0, 300.0], 333.33),
        ([0.1, 0.2, -0.15], 0.15),
        ([50.0], 75.5),
        ([10.0, -10.0, 5.0], 3.33),
    ]
    for pendings, target in cases:
        shares = _distribute_by_pending(pendings, target)
        assert round(sum(shares), 2) == round(target, 2), (pendings, target, shares)
