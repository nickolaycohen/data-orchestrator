"""Unit tests for core media pipeline helpers refactored in Batches 1 & 2.

Compatible with both:
  .venv/bin/python -m unittest discover -s tests -v
  pytest tests/
"""

from __future__ import annotations

import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

import backend.routers.media  # noqa: F401 — initialize router graph before submodule imports
from backend.routers.media_modules.db_helpers import (
    get_schema_capabilities,
    load_asset_face_maps,
    load_shutterfly_url_maps,
)
from backend.routers.media_modules.photos_sync import _compute_expected_curated_stats
from backend.routers.media_modules.publishing import _moment_bypasses_log_rule
from backend.routers.media_modules.tag_helpers import _compute_people_rank_score
from backend.routers.media_modules.timeline_detail import (
    _build_chronological_clusters,
    _parse_timeline_period_spec,
)
from backend.routers.media_modules.top_rated_assets import _find_next_unfeatured_from_rows


class TestTimelinePeriodParser(unittest.TestCase):
    """Verify `_parse_timeline_period_spec` across single tokens, ranges, and invalid inputs."""

    def test_single_day(self) -> None:
        spec = _parse_timeline_period_spec("2026-10-15")
        self.assertIsNotNone(spec)
        assert spec is not None
        self.assertEqual(spec["granularity"], "day")
        self.assertEqual(spec["start"], "2026-10-15")
        self.assertEqual(spec["end"], "2026-10-15")
        self.assertEqual(spec["period"], "2026-10-15")
        self.assertEqual(spec["params"], ("2026-10", "2026-10", "2026-10-15", "2026-10-15"))
        self.assertTrue(spec["include_daily"])

    def test_day_range_swapped_and_cross_month(self) -> None:
        spec = _parse_timeline_period_spec("2026-11-05..2026-10-28")
        self.assertIsNotNone(spec)
        assert spec is not None
        self.assertEqual(spec["granularity"], "day_range")
        self.assertEqual(spec["start"], "2026-10-28")
        self.assertEqual(spec["end"], "2026-11-05")
        self.assertEqual(spec["params"], ("2026-10", "2026-11", "2026-10-28", "2026-11-05"))
        self.assertTrue(spec["include_daily"])

    def test_single_month(self) -> None:
        spec = _parse_timeline_period_spec("2026-10")
        self.assertIsNotNone(spec)
        assert spec is not None
        self.assertEqual(spec["granularity"], "month")
        self.assertEqual(spec["params"], ("2026-10",))
        self.assertTrue(spec["include_daily"])

    def test_month_range_include_daily_threshold(self) -> None:
        short = _parse_timeline_period_spec("2026-08..2026-10")
        long_r = _parse_timeline_period_spec("2026-07..2026-10")
        self.assertIsNotNone(short)
        self.assertIsNotNone(long_r)
        assert short is not None and long_r is not None
        self.assertEqual(short["granularity"], "month_range")
        self.assertTrue(short["include_daily"])  # 3 months <= 3
        self.assertFalse(long_r["include_daily"])  # 4 months > 3

    def test_year_and_year_range(self) -> None:
        single = _parse_timeline_period_spec("2026")
        rng = _parse_timeline_period_spec("2024..2026")
        self.assertIsNotNone(single)
        self.assertIsNotNone(rng)
        assert single is not None and rng is not None
        self.assertEqual(single["granularity"], "year")
        self.assertFalse(single["include_daily"])
        self.assertEqual(rng["granularity"], "year_range")
        self.assertEqual(rng["params"], ("2024-01", "2026-12"))

    def test_explicit_start_and_end_override(self) -> None:
        spec = _parse_timeline_period_spec("ignored", start="2026-09", end="2026-11")
        self.assertIsNotNone(spec)
        assert spec is not None
        self.assertEqual(spec["granularity"], "month_range")
        self.assertEqual(spec["start"], "2026-09")
        self.assertEqual(spec["end"], "2026-11")

    def test_invalid_inputs_return_none(self) -> None:
        for period in (
            "",
            "2026-13",
            "2026-02-30",
            "2026-11..2026-11-05",
            "2026-10..",
            "not-a-date",
        ):
            with self.subTest(period=period):
                self.assertIsNone(_parse_timeline_period_spec(period))


class TestChronologicalClusters(unittest.TestCase):
    """Verify `_build_chronological_clusters` gap splitting, assignment flags, and capping."""

    @staticmethod
    def _row(
        aid: str,
        fn: str,
        dt_utc: str,
        score: float,
        moment: str = "",
        enriched: int = 1,
        featured: int = 0,
        camera: str = "iPhone",
        face_cnt: int = 0,
        named_cnt: int = 0,
    ) -> tuple:
        return (aid, fn, dt_utc, score, moment, enriched, featured, camera, 1, face_cnt, named_cnt)

    def test_gap_splitting_and_assignment_flags(self) -> None:
        rows = [
            self._row("a1", "IMG_0001.HEIC", "2026-10-01 10:00:00", 0.5, moment="", face_cnt=1, named_cnt=1),
            self._row("a2", "IMG_0002.HEIC", "2026-10-01 11:30:00", 0.9, moment="", featured=1),
            # 10h gap -> splits when eff_gap_hours=6.0
            self._row("b1", "CLIP_0001.MOV", "2026-10-01 21:30:00", 0.7, moment="Dinner"),
            self._row("b2", "IMG_0003.HEIC", "2026-10-01 22:00:00", 0.6, moment=""),
            # fallback featured-only album mapping marks c1 as assigned
            self._row("c1", "IMG_0004.HEIC", "2026-10-03 09:00:00", 0.8, moment=""),
        ]
        clusters, total_count = _build_chronological_clusters(
            rows,
            asset_featured_only_albums={"c1": ["Sunrise"]},
            eff_gap_hours=6.0,
        )
        self.assertEqual(total_count, 3)
        self.assertEqual(len(clusters), 3)

        c1, c2, c3 = clusters
        self.assertTrue(c1["is_unassigned"])
        self.assertTrue(c1["has_unassigned"])
        self.assertEqual(c1["cover_asset_id"], "a2")
        self.assertEqual(c1["face_with_faces_assets"], 1)
        self.assertEqual(c1["face_named_assets"], 1)
        self.assertEqual(c1["featured_assets"], 1)

        self.assertFalse(c2["is_unassigned"])
        self.assertTrue(c2["has_unassigned"])
        self.assertEqual(c2["assigned_moments"], ["Dinner"])
        self.assertEqual(c2["sample_assets"][0]["media_type"], "video")

        self.assertFalse(c3["is_unassigned"])
        self.assertFalse(c3["has_unassigned"])
        self.assertEqual(c3["assigned_moments"], ["Sunrise"])

    def test_sample_assets_sorted_by_score_and_capped_at_8(self) -> None:
        rows = [
            self._row(f"a{i}", f"IMG_{i:04d}.HEIC", f"2026-10-01 10:{i:02d}:00", round(i * 0.05, 4))
            for i in range(12)
        ]
        clusters, total_count = _build_chronological_clusters(rows, {}, eff_gap_hours=6.0)
        self.assertEqual(total_count, 1)
        samples = clusters[0]["sample_assets"]
        self.assertEqual(len(samples), 8)
        scores = [s["score_normalized"] for s in samples]
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertEqual(samples[0]["asset_id"], "a11")

    def test_caps_at_60_clusters_sorted_chronologically(self) -> None:
        # 65 isolated single-asset days -> returns top 60 sorted chronologically
        rows = []
        for idx in range(65):
            month = 1 + (idx // 28)
            day = 1 + (idx % 28)
            rows.append(
                self._row(
                    f"x{idx}",
                    f"IMG_{idx:04d}.HEIC",
                    f"2026-{month:02d}-{day:02d} 12:00:00",
                    round(0.1 + idx * 0.01, 4),
                )
            )
        clusters, total_count = _build_chronological_clusters(rows, {}, eff_gap_hours=2.0, max_clusters=60)
        self.assertEqual(total_count, 65)
        self.assertEqual(len(clusters), 60)
        starts = [c["start_utc"] for c in clusters]
        self.assertEqual(starts, sorted(starts))
        # Lowest 5 single-asset scores (x0..x4) should be dropped
        returned_ids = {c["sample_assets"][0]["asset_id"] for c in clusters}
        for dropped in ("x0", "x1", "x2", "x3", "x4"):
            self.assertNotIn(dropped, returned_ids)
        self.assertIn("x64", returned_ids)


class TestLogRuleBypass(unittest.TestCase):
    """Verify `_moment_bypasses_log_rule` and `_compute_expected_curated_stats`."""

    def test_missing_bypass_column_returns_false(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute("CREATE TABLE curated_moments (moment_name TEXT)")
        conn.execute("INSERT INTO curated_moments VALUES ('Trip')")
        cur = conn.cursor()
        self.assertFalse(_moment_bypasses_log_rule(cur, "Trip"))

    def test_bypass_flag_values_and_case_insensitive_trim(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute("CREATE TABLE curated_moments (moment_name TEXT, bypass_log_rule INTEGER)")
        conn.executemany(
            "INSERT INTO curated_moments VALUES (?, ?)",
            [("Alpha", 0), ("Beta", 1), ("  Gamma  ", 1)],
        )
        cur = conn.cursor()
        self.assertFalse(_moment_bypasses_log_rule(cur, "Alpha"))
        self.assertTrue(_moment_bypasses_log_rule(cur, "  beta "))
        self.assertTrue(_moment_bypasses_log_rule(cur, "gamma"))
        self.assertFalse(_moment_bypasses_log_rule(cur, "Missing"))
        self.assertFalse(_moment_bypasses_log_rule(cur, ""))

    def test_expected_curated_log_rule_scale(self) -> None:
        cases = [
            (0, 0),
            (1, 1),
            (4, 1),
            (5, 2),
            (12, 2),
            (20, 3),
            (273, 6),
        ]
        for total, expected in cases:
            with self.subTest(total=total):
                cnt, _raw = _compute_expected_curated_stats(total)
                self.assertEqual(cnt, expected)


class TestPeopleRankScore(unittest.TestCase):
    """Verify `_compute_people_rank_score` monotonic boosts and closed-eyes penalty."""

    def test_none_and_zero_faces_return_base_score(self) -> None:
        self.assertEqual(_compute_people_rank_score(0.51234, None), 0.5123)
        self.assertEqual(
            _compute_people_rank_score(0.51234, {"face_count": 0, "named_face_count": 0}),
            0.5123,
        )

    def test_monotonic_boosts_and_closed_eyes_penalty(self) -> None:
        base = 0.5
        one_face = _compute_people_rank_score(
            base, {"face_count": 1, "named_face_count": 0, "avg_face_quality": 0.0}
        )
        two_faces = _compute_people_rank_score(
            base, {"face_count": 2, "named_face_count": 0, "avg_face_quality": 0.0}
        )
        two_named = _compute_people_rank_score(
            base, {"face_count": 2, "named_face_count": 2, "avg_face_quality": 0.0}
        )
        high_qual = _compute_people_rank_score(
            base, {"face_count": 2, "named_face_count": 2, "avg_face_quality": 0.9}
        )
        smiling = _compute_people_rank_score(
            base,
            {
                "face_count": 2,
                "named_face_count": 2,
                "avg_face_quality": 0.9,
                "smiling_face_count": 2,
            },
        )
        closed_eyes = _compute_people_rank_score(
            base,
            {
                "face_count": 2,
                "named_face_count": 2,
                "avg_face_quality": 0.9,
                "smiling_face_count": 2,
                "closed_eyes_count": 1,
            },
        )
        self.assertGreater(one_face, base)
        self.assertGreater(two_faces, one_face)
        self.assertGreater(two_named, two_faces)
        self.assertGreater(high_qual, two_named)
        self.assertGreater(smiling, high_qual)
        self.assertLess(closed_eyes, smiling)


class TestDbHelpers(unittest.TestCase):
    """Verify `load_shutterfly_url_maps` precedence and `get_schema_capabilities` caching."""

    def test_load_shutterfly_url_maps_precedence_and_fallback(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute("CREATE TABLE curated_moments (moment_name TEXT, shutterfly_url TEXT)")
        conn.execute(
            "CREATE TABLE publications (asset_uuid TEXT, moment_name TEXT, published_url TEXT, platform TEXT)"
        )
        conn.executemany(
            "INSERT INTO curated_moments VALUES (?, ?)",
            [
                ("CuratedMom", "https://shutterfly.com/from-curated"),
                ("BlankMom", ""),
            ],
        )
        conn.executemany(
            "INSERT INTO publications VALUES (?, ?, ?, ?)",
            [
                # Older publication for PubMom
                ("u-pub-old", "PubMom", "https://shutterfly.com/pub-old", "shutterfly"),
                # Newer publication for PubMom should win via ORDER BY rowid DESC
                ("u-pub-new", "PubMom", "https://shutterfly.com/pub-new", "shutterfly"),
                # Should NOT override curated_moments URL
                ("u-cur", "CuratedMom", "https://shutterfly.com/from-pub", "shutterfly"),
                # Asset with blank URL falls back to moment URL
                ("u-fallback", "CuratedMom", "", "shutterfly"),
                # Non-Shutterfly row ignored
                ("u-ig", "IgMom", "https://instagram.com/p/123", "instagram"),
            ],
        )

        moment_map, asset_map = load_shutterfly_url_maps(conn)
        self.assertEqual(moment_map["curatedmom"], ("https://shutterfly.com/from-curated", "CuratedMom"))
        self.assertEqual(moment_map["pubmom"], ("https://shutterfly.com/pub-new", "PubMom"))
        self.assertNotIn("igmom", moment_map)

        self.assertEqual(asset_map["u-pub-new"], ("https://shutterfly.com/pub-new", "PubMom"))
        self.assertEqual(asset_map["u-fallback"], ("https://shutterfly.com/from-curated", "CuratedMom"))
        self.assertNotIn("u-ig", asset_map)

    def test_get_schema_capabilities_cache_hit_and_invalidation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "schema_test.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY)")
                conn.commit()

                c1 = get_schema_capabilities(conn, db_path=db_path, table_names=("items",))
                c2 = get_schema_capabilities(conn, db_path=db_path, table_names=("items",))
                self.assertIs(c1, c2)
                self.assertEqual(c1["columns"]["items"], {"id"})

                # Modify schema and bump mtime so signature invalidates on filesystems with coarse mtime
                conn.execute("ALTER TABLE items ADD COLUMN label TEXT")
                conn.commit()
                st = db_path.stat()
                os.utime(db_path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))

                c3 = get_schema_capabilities(conn, db_path=db_path, table_names=("items",))
                self.assertIsNot(c1, c3)
                self.assertEqual(c3["columns"]["items"], {"id", "label"})
            finally:
                conn.close()


class TestAssetFaceMaps(unittest.TestCase):
    """Verify `load_asset_face_maps` and `_find_next_unfeatured_from_rows` sort modes."""

    def test_missing_face_tables_returns_empty_maps(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute("CREATE TABLE assets (asset_id TEXT)")
        scanned, faces = load_asset_face_maps(conn)
        self.assertEqual(scanned, {})
        self.assertEqual(faces, {})

    def test_quality_average_dedup_and_asset_people_merge(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute(
            "CREATE TABLE asset_face_scan_status (asset_id TEXT, face_count INTEGER, named_count INTEGER, scanned_at_utc TEXT)"
        )
        conn.execute(
            "CREATE TABLE asset_faces (asset_id TEXT, face_idx INTEGER, person_name TEXT, face_quality REAL, match_confidence REAL, manual_verified INTEGER)"
        )
        conn.execute("CREATE TABLE asset_people (asset_id TEXT, person_name TEXT)")
        conn.executemany(
            "INSERT INTO asset_face_scan_status VALUES (?, ?, ?, ?)",
            [
                ("a1", 2, 1, "2026-12-01 10:00:00"),
                ("a2", 0, 0, "2026-12-01 10:05:00"),
            ],
        )
        conn.executemany(
            "INSERT INTO asset_faces VALUES (?, ?, ?, ?, ?, ?)",
            [
                # Lower confidence unverified Alice
                ("a1", 0, "  Alice  ", 0.6, 0.72, 0),
                # Higher confidence verified Alice replaces earlier entry; qual avg = (0.6 + 0.8) / 2 = 0.7
                ("a1", 1, "alice", 0.8, 0.91, 1),
                # Quality 0 should not dilute qual_n
                ("a1", 2, "", 0.0, 0.0, 0),
            ],
        )
        conn.executemany(
            "INSERT INTO asset_people VALUES (?, ?)",
            [
                # Existing name should not overwrite verified InsightFace match
                ("a1", "Alice"),
                # New confirmed Apple Photos name merges into a1
                ("a1", "Bob"),
                # Scanned asset without asset_faces row still gets a bucket
                ("a2", "Carol"),
                # Unscanned asset is ignored
                ("unscanned", "Dave"),
            ],
        )

        scanned, faces = load_asset_face_maps(conn)
        self.assertEqual(set(scanned.keys()), {"a1", "a2"})
        self.assertEqual(scanned["a1"][0], 2)

        a1 = faces["a1"]
        self.assertEqual(a1["face_count"], 3)
        self.assertAlmostEqual(a1["qual_sum"] / a1["qual_n"], 0.7, places=4)
        self.assertEqual(set(a1["named_map"].keys()), {"alice", "bob"})
        self.assertTrue(a1["named_map"]["alice"]["manual_verified"])
        self.assertAlmostEqual(a1["named_map"]["alice"]["confidence"], 0.91, places=4)
        self.assertEqual(a1["named_map"]["bob"]["confidence"], 1.0)
        self.assertTrue(a1["named_map"]["bob"]["manual_verified"])

        self.assertIn("a2", faces)
        self.assertEqual(set(faces["a2"]["named_map"].keys()), {"carol"})
        self.assertNotIn("unscanned", faces)

    def test_find_next_unfeatured_respects_sort_by(self) -> None:
        rows = [
            {
                "rank": 1,
                "people_rank": 12,
                "asset_id": "v4_done",
                "original_filename": "DONE.HEIC",
                "score_normalized": 0.95,
                "people_rank_score": 1.1,
                "has_faces": True,
                "recognized_people": ["Alice"],
                "pipeline_version": "v4",
                "pipeline_label": "v4 · Featured DB",
            },
            {
                "rank": 2,
                "people_rank": 7,
                "asset_id": "next_one",
                "original_filename": "NEXT.HEIC",
                "score_normalized": 0.88,
                "people_rank_score": 1.02,
                "has_faces": True,
                "recognized_people": ["Bob"],
                "pipeline_version": "v3",
                "pipeline_label": "v3 · Media Organizer DB",
            },
        ]
        by_score = _find_next_unfeatured_from_rows(rows, sort_by="score")
        by_people = _find_next_unfeatured_from_rows(rows, sort_by="people")
        self.assertIsNotNone(by_score)
        self.assertIsNotNone(by_people)
        assert by_score is not None and by_people is not None
        self.assertEqual(by_score["asset_id"], "next_one")
        self.assertEqual(by_score["rank"], 2)
        self.assertEqual(by_people["rank"], 7)
        self.assertEqual(by_people["people_rank_score"], 1.02)
        self.assertEqual(by_people["recognized_people"], ["Bob"])


if __name__ == "__main__":
    unittest.main()
