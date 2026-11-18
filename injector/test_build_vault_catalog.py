#!/usr/bin/env python3
"""Unit tests for the vault catalog (injector/build_vault_catalog.py): cutoff breakdown, agreements, compensation. No network."""

import datetime as dt
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_vault_catalog as bvc  # noqa: E402

ONE = 10**18
VAL = "0x" + "11" * 20


def policy(address, stage, reason="", treatment="issue"):
    return {"address": address, "migration_stage": stage, "stage_reason": reason, "issuance_treatment": treatment}


def stage_row(**atto):
    columns = ("initial", "exchange_manual", "next_stage", "manual_review", "not_issued", "qualified_deferred",
               "uncompiled_deferred")
    row = {f"{c}_assets_atto": str(atto.get(c, 0)) for c in columns}
    row["base_vault_assets_atto"] = str(sum(atto.values()))
    return row


class FakeInputs:
    def __init__(self, delegations, policy_rows, routing=None):
        self.delegations = [(VAL, d, a) for d, a in delegations]
        self.policy = {p["address"]: p for p in policy_rows}
        self.routing = routing or {}


def addr(n):
    return "0x" + f"{n:040x}"


class BreakdownTest(unittest.TestCase):
    def setUp(self):
        self.inputs = FakeInputs(
            [(addr(1), 5000 * ONE), (addr(2), 2000 * ONE), (addr(3), 300 * ONE), (addr(4), 900 * ONE),
             (addr(5), 7000 * ONE), (addr(6), 4000 * ONE), (addr(7), 0), (addr(8), 1500 * ONE)],
            [policy(addr(1), "initial", "wallet activity within 6 months"),
             policy(addr(2), "deferred", "wallet activity predates initial window"),
             policy(addr(4), "deferred", "below 1,000 ONE after incident deductions"),
             policy(addr(5), "next_stage", "reviewed contract allocation reserved for next stage"),
             policy(addr(6), "", "reviewed contract allocation retained in 2050 premint reserve", "not_issued"),
             policy(addr(8), "deferred", "no indexed wallet activity")],
            {(VAL, addr(8)): {"issuance_treatment": "not_issued", "migration_stage": "deferred",
                              "amount_atto": str(1000 * ONE)}},
        )

    def test_groups_each_positive_delegation_by_stage(self):
        got = bvc.merged(bvc.cutoff_breakdown(self.inputs)[VAL])
        self.assertEqual(got["initial"], {"count": 1, "atto": str(5000 * ONE)})
        # addr(2), plus the 500 ONE of addr(8) the routing exception leaves issued
        self.assertEqual(got["inactive"], {"count": 2, "atto": str(2500 * ONE)})
        # addr(3) is not in the policy (under 1,000 ONE in total); addr(4) fell under it after deductions
        self.assertEqual(got["below_threshold"], {"count": 2, "atto": str(1200 * ONE)})
        self.assertEqual(got["next_stage"], {"count": 1, "atto": str(7000 * ONE)})
        self.assertEqual(got["not_issued"], {"count": 1, "atto": str(5000 * ONE)})
        self.assertEqual(sum(v["count"] for v in got.values()), 7)

    def test_matches_the_stage_file_or_stops(self):
        breakdown = bvc.cutoff_breakdown(self.inputs)
        good = stage_row(initial=5000 * ONE, next_stage=7000 * ONE, not_issued=5000 * ONE,
                         qualified_deferred=3400 * ONE, uncompiled_deferred=300 * ONE)
        bvc.check_against_stages(breakdown, {VAL: good})
        bad = dict(good, initial_assets_atto=str(4999 * ONE))
        with self.assertRaises(SystemExit):
            bvc.check_against_stages(breakdown, {VAL: bad})

    def test_portal_confirmed_inactive_stake_is_confirmed(self):
        breakdown = bvc.cutoff_breakdown(self.inputs, {(VAL, addr(2))})
        got = bvc.merged(breakdown[VAL])
        self.assertEqual(got["confirmed"], {"count": 1, "atto": str(2000 * ONE)})
        self.assertEqual(got["inactive"], {"count": 1, "atto": str(500 * ONE)})
        bvc.check_against_stages(breakdown, {VAL: stage_row(initial=5000 * ONE, next_stage=7000 * ONE, not_issued=5000 * ONE,
                                                           qualified_deferred=3400 * ONE, uncompiled_deferred=300 * ONE)})
        with self.assertRaises(SystemExit):
            bvc.cutoff_breakdown(self.inputs, {(VAL, addr(1))})  # initial stage, not inactive
        with self.assertRaises(SystemExit):
            bvc.cutoff_breakdown(self.inputs, {(VAL, addr(99))})  # no delegation at the cutoff

    def test_exchange_and_manual_review_routes(self):
        inputs = FakeInputs([(addr(1), 10 * ONE), (addr(2), 20 * ONE)], [], {
            (VAL, addr(1)): {"issuance_treatment": "manual_from_reserve", "migration_stage": "exchange_manual",
                             "amount_atto": str(10 * ONE)},
            (VAL, addr(2)): {"issuance_treatment": "issue", "migration_stage": "manual_review",
                             "amount_atto": str(20 * ONE)},
        })
        got = bvc.merged(bvc.cutoff_breakdown(inputs)[VAL])
        self.assertEqual(got["exchange"], {"count": 1, "atto": str(10 * ONE)})
        self.assertEqual(got["manual_review"], {"count": 1, "atto": str(20 * ONE)})

    def test_commission_rate_text(self):
        self.assertEqual(bvc.rate_text("0.100000000000000000"), "0.1")
        self.assertEqual(bvc.rate_text("0"), "0")
        with self.assertRaises(SystemExit):
            bvc.rate_text("1.5")


def agreement_id(n):
    return "0x" + f"{n:064x}"


class RefreshAgreementsTest(unittest.TestCase):
    def setUp(self):
        self.a, self.b, self.c = "0x" + "aa" * 20, "0x" + "bb" * 20, "0x" + "cc" * 20
        self.catalog = {
            "format": bvc.FORMAT,
            "chain_id": 1,
            "governor_agreements": {"source": "old", "sha256": "0", "count": 2, "checked_utc": "2026-10-13T01:37:10Z"},
            "vaults": [
                {"validator": self.a.upper().replace("0X", "0x"), "name": "renewed", "vault": addr(1),
                 "agreement": {"id": agreement_id(1), "signed": False}},
                {"validator": self.b, "name": "unchanged", "vault": addr(2), "agreement": {"id": agreement_id(2), "signed": True}},
                {"validator": self.c, "name": "newly listed", "vault": addr(3)},
            ],
        }

    def refresh(self, listed, signed):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "agreements.json"
            source.write_text(json.dumps([{"address": a, "agreementId": i, "url": bvc.AGREEMENT_URL.format(i)}
                                          for a, i in listed]))
            with mock.patch.object(bvc, "agreements_signed", return_value=signed) as read:
                return bvc.refresh_agreements(self.catalog, str(source), ["rpc"]), read

    def test_takes_the_current_ids_and_their_status(self):
        got, read = self.refresh([(self.a, agreement_id(11)), (self.b, agreement_id(2)), (self.c, agreement_id(3))],
                                 {agreement_id(11): True, agreement_id(2): True, agreement_id(3): False})
        read.assert_called_once_with([agreement_id(2), agreement_id(3), agreement_id(11)], ["rpc"])
        self.assertEqual([v.get("agreement") for v in got["vaults"]],
                         [{"id": agreement_id(11), "signed": True}, {"id": agreement_id(2), "signed": True},
                          {"id": agreement_id(3), "signed": False}])
        self.assertEqual(got["governor_agreements"]["count"], 3)
        self.assertNotEqual(got["governor_agreements"]["checked_utc"], "2026-10-13T01:37:10Z")

    def test_changes_nothing_else(self):
        got, _ = self.refresh([(self.a, agreement_id(1))], {agreement_id(1): False})
        self.assertNotIn("agreement", got["vaults"][1])
        for before, after in zip(self.catalog["vaults"], got["vaults"]):
            self.assertEqual({k: v for k, v in before.items() if k != "agreement"},
                             {k: v for k, v in after.items() if k != "agreement"})
        self.assertEqual(list(got), list(self.catalog))
        self.assertEqual(self.catalog["vaults"][1]["agreement"], {"id": agreement_id(2), "signed": True})

    def test_refuses_another_format(self):
        with self.assertRaises(SystemExit):
            bvc.refresh_agreements({**self.catalog, "format": "other"}, "unused", ["rpc"])


def unix(text):
    return int(dt.datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())


class CompensationTest(unittest.TestCase):
    """Synthetic roster: on time, late, unsigned, an empty vault, and a catalog vault outside the roster."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        self.vals = ["0x" + f"{n:02x}" * 20 for n in (0xa1, 0xa2, 0xa3, 0xa4, 0xa5)]
        self.inputs = {"vaults": [
            {"vault": addr(1), "initial_deposit_atto": str(30 * ONE)},
            {"vault": addr(2), "initial_deposit_atto": str(20 * ONE)},
            {"vault": addr(3), "initial_deposit_atto": str(10 * ONE)},
            {"vault": addr(4), "initial_deposit_atto": "0"},
        ]}
        self.eligibility = {"chain_id": 8453, "snapshot_block": 123, "snapshot_utc": "2026-10-29T02:11:13Z", "vaults": [
            self.row(1, [agreement_id(1)], "2026-10-01T23:59:59Z", "2026-09-10T14:00:00Z"),
            self.row(2, [agreement_id(2), agreement_id(12)], "2026-10-02T00:00:00Z", "2026-10-02T00:00:00Z",
                     current=agreement_id(22)),
            self.row(3, [], None, None),
            self.row(4, [], None, None),
        ]}
        self.catalog = {"format": bvc.FORMAT, "chain_id": 1, "vaults": [
            {"validator": self.vals[i - 1], "vault": addr(i), "name": f"v{i}"} for i in range(1, 6)]}
        self.write()

    def tearDown(self):
        self.tmp.cleanup()

    def row(self, n, ids, first, start, current=None):
        return {"vault_address": addr(n), "validator_address": self.vals[n - 1], "name": f"v{n}",
                "accepted_agreement_ids": ids, "current_website_agreement_id": current or agreement_id(n),
                "earliest_accepted_signature_unix": unix(first) if first else None,
                "effective_start_unix": unix(start) if start else None, "effective_start_utc": start}

    def write(self, sums=True):
        for name, data in (("inputs.json", self.inputs), ("current-eligibility.json", self.eligibility)):
            (self.folder / name).write_text(json.dumps(data))
        if sums:
            lines = [f"{hashlib.sha256((self.folder / n).read_bytes()).hexdigest()}  {n}" for n in bvc.COMPENSATION_FILES]
            (self.folder / "SHA256SUMS").write_text("\n".join(lines) + "\n")

    def test_grace_boundary(self):
        self.assertEqual(bvc.earns_from(unix("2026-10-01T23:59:59Z")), bvc.PROGRAM_START)
        self.assertEqual(bvc.earns_from(unix("2026-09-01T00:00:00Z")), bvc.PROGRAM_START)
        self.assertEqual(bvc.earns_from(unix("2026-10-02T00:00:00Z")), unix("2026-10-02T00:00:00Z"))
        self.assertEqual(bvc.utc(bvc.PROGRAM_START), "2026-09-10T14:00:00Z")

    def test_writes_the_roster_and_eligibility(self):
        got = bvc.attach_compensation(self.catalog, self.folder)
        entries = [v.get("compensation") for v in got["vaults"]]
        self.assertEqual(entries[0], {"starting_deposit_atto": str(30 * ONE), "accepted": {
            "ids": [agreement_id(1)], "first_signed_utc": "2026-10-01T23:59:59Z", "earns_from_utc": "2026-09-10T14:00:00Z"}})
        self.assertEqual(entries[1]["accepted"], {"ids": [agreement_id(2), agreement_id(12)],
                                                  "first_signed_utc": "2026-10-02T00:00:00Z",
                                                  "earns_from_utc": "2026-10-02T00:00:00Z"})
        self.assertNotIn("watch_ids", entries[1])
        self.assertEqual(entries[2], {"starting_deposit_atto": str(10 * ONE), "watch_ids": [agreement_id(3)]})
        self.assertIsNone(entries[3])  # no starting deposit: not in the program
        self.assertIsNone(entries[4])  # not a migration vault
        self.assertEqual(got["compensation"]["vaults"], 3)
        self.assertEqual(got["compensation"]["signatures_as_of"], {"chain_id": 8453, "block": 123, "time_utc": "2026-10-29T02:11:13Z"})
        self.assertNotIn("inputs", got["compensation"])  # the catalog is published; input hashes stay local

    def test_changes_nothing_else_and_can_rerun(self):
        got = bvc.attach_compensation(self.catalog, self.folder)
        for before, after in zip(self.catalog["vaults"], got["vaults"]):
            self.assertEqual(before, {k: v for k, v in after.items() if k != "compensation"})
        self.assertEqual(bvc.attach_compensation(got, self.folder), got)

    def test_refuses_a_changed_or_unpinned_input(self):
        self.inputs["vaults"][0]["initial_deposit_atto"] = str(31 * ONE)
        self.write(sums=False)
        with self.assertRaises(SystemExit):
            bvc.attach_compensation(self.catalog, self.folder)
        (self.folder / "SHA256SUMS").unlink()
        with self.assertRaises(SystemExit):
            bvc.attach_compensation(self.catalog, self.folder)

    def test_refuses_a_start_that_breaks_the_grace_rule(self):
        self.eligibility["vaults"][1]["effective_start_unix"] = bvc.PROGRAM_START
        self.write()
        with self.assertRaises(SystemExit):
            bvc.attach_compensation(self.catalog, self.folder)

    def test_refuses_a_roster_vault_the_catalog_lacks_or_names_differently(self):
        with self.assertRaises(SystemExit):
            bvc.attach_compensation({**self.catalog, "vaults": self.catalog["vaults"][1:]}, self.folder)
        moved = [dict(v) for v in self.catalog["vaults"]]
        moved[0]["validator"] = self.vals[4]
        with self.assertRaises(SystemExit):
            bvc.attach_compensation({**self.catalog, "vaults": moved}, self.folder)


if __name__ == "__main__":
    unittest.main()
