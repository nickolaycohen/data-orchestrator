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

from backend.routers.media_modules.db_helpers import (
    get_schema_capabilities,
    load_asset_face_maps,
    load_shutterfly_url_maps,
)
from backend.routers.media_modules.media_metrics import compute_timeline_db_version
from backend.routers.media_modules.photos_library import _verify_all_media_active_only
from backend.routers.media_modules.photos_sync import _compute_expected_curated_stats
from backend.routers.media_modules.publishing import _moment_bypasses_log_rule
from backend.routers.media_modules.tag_helpers import _compute_people_rank_score
from backend.routers.media_modules.timeline_detail import (
    _build_chronological_clusters,
    _parse_timeline_period_spec,
)
from backend.routers.media_modules.top_rated_assets import _find_next_unfeatured_from_rows
from backend.routers.media_modules.v5_stories import (
    compute_season_label,
    ensure_v5_story_tables,
    load_v5_bound_asset_ids,
    load_v5_monthly_event_counts,
    load_v5_ongoing_stories,
    load_v5_stories_for_period,
    load_v5_story_badges_for_assets,
    load_v5_timeline_events,
    normalize_utc_timestamp,
    render_v5_story_text,
    resolve_v5_story_candidates,
)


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
                "people_rank": 5,
                "asset_id": "pers_one",
                "original_filename": "PERS.HEIC",
                "score_normalized": 0.91,
                "people_rank_score": 1.06,
                "has_faces": True,
                "recognized_people": ["Eve"],
                "pipeline_version": "personal",
                "pipeline_label": "🔒 Personal",
            },
            {
                "rank": 3,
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
        self.assertEqual(by_score["rank"], 3)
        self.assertEqual(by_people["rank"], 7)
        self.assertEqual(by_people["people_rank_score"], 1.02)
        self.assertEqual(by_people["recognized_people"], ["Bob"])

        # With hide_personal=False, the personal row is returned
        by_score_inc = _find_next_unfeatured_from_rows(rows, sort_by="score", hide_personal=False)
        by_people_inc = _find_next_unfeatured_from_rows(rows, sort_by="people", hide_personal=False)
        assert by_score_inc is not None and by_people_inc is not None
        self.assertEqual(by_score_inc["asset_id"], "pers_one")
        self.assertEqual(by_score_inc["rank"], 2)
        self.assertEqual(by_people_inc["asset_id"], "pers_one")
        self.assertEqual(by_people_inc["rank"], 5)

    def test_collapse_exact_duplicates(self) -> None:
        from backend.routers.media_modules.top_rated_assets import _collapse_exact_duplicates

        rows = [
            {"asset_id": "d1", "original_filename": "P069.jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 3072, "height": 2048, "score_normalized": 0.6712},
            {"asset_id": "d2", "original_filename": "P069 (2).jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 3072, "height": 2048, "score_normalized": 0.6712},
            {"asset_id": "d3", "original_filename": "P069 (3).jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 3072, "height": 2048, "score_normalized": 0.6712},
            {"asset_id": "d4", "original_filename": "P069 (4).jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 3072, "height": 2048, "score_normalized": 0.6712},
            # Different score in same second -> NOT collapsed
            {"asset_id": "b1", "original_filename": "BURST.jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 3072, "height": 2048, "score_normalized": 0.6800},
            # Missing dimensions -> NOT collapsed
            {"asset_id": "m1", "original_filename": "NODIM1.jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 0, "height": 0, "score_normalized": 0.5000},
            {"asset_id": "m2", "original_filename": "NODIM2.jpg", "date_created_utc": "2006-02-22 07:18:38", "width": 0, "height": 0, "score_normalized": 0.5000},
        ]
        collapsed, count = _collapse_exact_duplicates(rows, v5_bound_aids={"d3"})
        self.assertEqual(count, 3)
        self.assertEqual(len(collapsed), 4)
        self.assertEqual(collapsed[0]["asset_id"], "d3")  # prefers v5-bound representative
        self.assertEqual(collapsed[0]["duplicate_count"], 4)
        self.assertEqual(collapsed[0]["duplicate_asset_ids"], ["d1", "d2", "d3", "d4"])
        self.assertEqual(collapsed[1]["asset_id"], "b1")
        self.assertEqual(collapsed[2]["asset_id"], "m1")
        self.assertEqual(collapsed[3]["asset_id"], "m2")


class TestV5Stories(unittest.TestCase):
    """Verify v5 schema creation, UTC normalization, story rendering, and parallel-event device filtering."""

    def test_utc_normalization_and_season_labels(self) -> None:
        self.assertEqual(normalize_utc_timestamp("2026-07-04"), "2026-07-04 00:00:00")
        self.assertEqual(normalize_utc_timestamp("2026-07-04", end_of_day=True), "2026-07-04 23:59:59")
        self.assertEqual(normalize_utc_timestamp("2022-08-14T15:30:00Z"), "2022-08-14 15:30:00")
        self.assertEqual(normalize_utc_timestamp("2022-08-14 15:30"), "2022-08-14 15:30:00")
        self.assertIsNone(normalize_utc_timestamp(""))
        self.assertIsNone(normalize_utc_timestamp("2026-13-01"))

        self.assertEqual(compute_season_label("2026-07-15 12:00:00"), "Summer 2026")
        self.assertEqual(compute_season_label("2023-10-05 09:00:00"), "Fall 2023")
        self.assertEqual(compute_season_label("2022-01-20 00:00:00"), "Winter 2022")
        self.assertEqual(compute_season_label("2024-04-01 00:00:00"), "Spring 2024")

    def test_render_three_story_archetypes_and_override(self) -> None:
        # 1. Ongoing Theme (Benny + live flowers)
        benny = {
            "story_kind": "theme",
            "timeline_significance": "low",
            "title": "Benny's Live Flowers",
            "narrative_template": "[Benny] loves live flowers [all the time]. Since {since}, she loved to [plant flowers] in [our Garden].",
        }
        plain, marked = render_v5_story_text(
            benny,
            binding={"asset_when_label": "Summer 2026", "asset_detail": "this love"},
            asset_filename="IMG_7327.HEIC",
            since_milestone={"title": "after we bought the house"},
        )
        self.assertIn("[after we bought the house]", marked)
        self.assertIn("IMG_7327.HEIC is an example from [Summer 2026]", marked)
        self.assertNotIn("[", plain)
        self.assertIn("after we bought the house", plain)

        # 2. Ongoing Passion (Roberto + fishing)
        roberto = {
            "story_kind": "theme",
            "timeline_significance": "low",
            "title": "Roberto's Fishing",
            "narrative_template": "[Roberto] is passionate about [fishing] in [lakes and oceans] [all the time].",
        }
        plain2, marked2 = render_v5_story_text(
            roberto,
            binding={"asset_when_label": "Fall 2023"},
            asset_filename="IMG_0226.HEIC",
        )
        self.assertIn("IMG_0226.HEIC is an example from [Fall 2023].", marked2)
        self.assertNotIn("[", plain2)

        # 3. High-significance Timeline Event (Niagara Falls)
        niagara = {
            "story_kind": "event",
            "timeline_significance": "high",
            "title": "Canadian Niagara Falls",
            "narrative_template": "In the [Summer of 2022] when [Nicol] was [visiting USA], [four of us] travelled to [Canadian Niagara Falls].",
        }
        plain3, marked3 = render_v5_story_text(
            niagara,
            binding={"asset_when_label": "Summer 2022", "asset_detail": "Horseshoe Falls"},
            asset_filename="IMG_1382.JPG",
        )
        self.assertIn("IMG_1382.JPG captures [Horseshoe Falls]", marked3)
        self.assertIn("Horseshoe Falls", plain3)

        # Per-asset override wins
        plain4, marked4 = render_v5_story_text(
            niagara,
            binding={"rendered_story_override": "Custom [caption] for sharing."},
            asset_filename="IMG_1382.JPG",
        )
        self.assertEqual(marked4, "Custom [caption] for sharing.")
        self.assertEqual(plain4, "Custom caption for sharing.")

    def test_parallel_event_device_filter_and_overrides(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute(
            "CREATE TABLE assets (asset_id TEXT PRIMARY KEY, original_filename TEXT, date_created_utc TEXT, resolved_camera_model TEXT, carrier_device TEXT, aesthetic_score REAL, removed_from_source INTEGER DEFAULT 0)"
        )
        conn.execute(
            "CREATE TABLE device_owners (camera_model TEXT, owner_name TEXT, start_date TEXT, end_date TEXT)"
        )
        conn.executemany(
            "INSERT INTO device_owners VALUES (?, ?, ?, ?)",
            [
                ("iPhone 15 Pro", "Nickolay", "2023-01-01", "2030-01-01"),
                ("iPhone 14", "Milena", "2023-01-01", "2030-01-01"),
            ],
        )
        conn.executemany(
            "INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?, 0)",
            [
                ("n1", "IMG_001.HEIC", "2026-07-10 14:00:00", "iPhone 15 Pro", "", 0.85),
                ("m1", "IMG_002.HEIC", "2026-07-10 14:10:00", "iPhone 14", "", 0.80),
                ("n2", "IMG_003.HEIC", "2026-07-10 15:00:00", "iPhone 15 Pro", "", 0.40),
                ("late", "IMG_004.HEIC", "2026-07-20 12:00:00", "iPhone 15 Pro", "", 0.90),
            ],
        )
        ensure_v5_story_tables(conn)

        # Default (empty device_filter_json): all in-window devices appear
        cur = conn.execute(
            """
            INSERT INTO v5_stories (story_kind, timeline_significance, title, start_utc, end_utc, device_filter_json)
            VALUES ('event', 'high', 'Parallel Day', '2026-07-10 00:00:00', '2026-07-10 23:59:59', '[]')
            """
        )
        sid = int(cur.lastrowid)
        res_all = resolve_v5_story_candidates(conn, sid)
        self.assertTrue(res_all["ok"])
        self.assertEqual(res_all["window_total"], 3)
        self.assertEqual(res_all["effective_total"], 3)
        self.assertEqual(res_all["filtered_out_by_device"], 0)
        self.assertEqual(len(res_all["devices_in_window"]), 2)

        # Narrow to Nickolay's device, explicitly exclude n2, explicitly include out-of-window 'late'
        conn.execute(
            "UPDATE v5_stories SET device_filter_json = ? WHERE story_id = ?",
            ('[{"owner_name": "Nickolay", "camera_model": "iPhone 15 Pro"}]', sid),
        )
        conn.executemany(
            "INSERT INTO v5_story_assets (story_id, asset_id, binding_role, asset_when_label) VALUES (?, ?, ?, ?)",
            [
                (sid, "n2", "exclude", "Summer 2026"),
                (sid, "late", "include", "Summer 2026"),
            ],
        )
        res_f = resolve_v5_story_candidates(conn, sid)
        eff_ids = {c["asset_id"] for c in res_f["candidates"]}
        excl_ids = {c["asset_id"] for c in res_f["excluded_assets"]}
        self.assertEqual(res_f["filtered_out_by_device"], 1)  # m1 filtered out
        self.assertEqual(eff_ids, {"n1", "late"})
        self.assertEqual(excl_ids, {"n2"})

        badges = load_v5_story_badges_for_assets(conn, ["late"])
        self.assertEqual(badges["late"][0]["title"], "Parallel Day")
        self.assertEqual(load_v5_bound_asset_ids(conn), {"late"})
        period_stories = load_v5_stories_for_period(conn, "2026-07-01", "2026-07-31")
        self.assertEqual(len(period_stories), 1)
        self.assertEqual(period_stories[0]["bound_assets_count"], 1)

    def test_load_v5_matching_events_for_assets(self) -> None:
        from backend.routers.media_modules.v5_story_queries import load_v5_matching_events_for_assets

        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        ensure_v5_story_tables(conn)
        # 35-day parent event, 2-day child event, and an umbrella (should never match)
        conn.execute(
            """
            INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
            VALUES (1, 'Vacation Summer 2026', 'event', 'high', '2026-06-17 00:00:00', '2026-07-22 23:59:59')
            """
        )
        conn.execute(
            """
            INSERT INTO v5_stories (story_id, parent_story_id, title, story_kind, timeline_significance, start_utc, end_utc)
            VALUES (2, 1, 'Flying Back Home', 'event', 'high', '2026-07-21 00:00:00', '2026-07-22 23:59:59')
            """
        )
        conn.execute(
            """
            INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
            VALUES (3, 'Some Umbrella', 'umbrella', 'high', '2026-06-01 00:00:00', '2026-08-01 23:59:59')
            """
        )
        res = load_v5_matching_events_for_assets(
            conn,
            [
                ("a_both", "2026-07-21 12:00:00"),
                ("a_child_bound", "2026-07-21 14:00:00"),
                ("a_outside", "2026-09-01 10:00:00"),
            ],
            bound_badges_by_aid={
                "a_child_bound": [{"story_id": 2, "binding_role": "featured"}],
            },
        )
        self.assertEqual([e["story_id"] for e in res["a_both"]], [2, 1])
        self.assertEqual([e["story_id"] for e in res["a_child_bound"]], [1])
        self.assertNotIn("a_outside", res)

    def test_load_v5_monthly_event_counts(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute(
            "CREATE TABLE assets (asset_id TEXT PRIMARY KEY, month TEXT, removed_from_source INTEGER DEFAULT 0)"
        )
        conn.execute("INSERT INTO assets VALUES ('a1', '2026-06', 0)")
        ensure_v5_story_tables(conn)

        # Multi-month high-sig event spanning 2026-06..2026-07 (2026-07 has 0 assets)
        cur = conn.execute(
            """
            INSERT INTO v5_stories (story_kind, timeline_significance, title, start_utc, end_utc)
            VALUES ('event', 'high', 'Summer Trip', '2026-06-28 00:00:00', '2026-07-05 23:59:59')
            """
        )
        ev_id = int(cur.lastrowid)
        conn.execute(
            "INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (?, 'a1', 'featured')",
            (ev_id,),
        )
        # Milestone in 2026-09 (anchor only)
        conn.execute(
            """
            INSERT INTO v5_stories (story_kind, timeline_significance, title, anchor_utc)
            VALUES ('milestone', 'high', 'Bought the House', '2026-09-12 00:00:00')
            """
        )
        # Ongoing low-sig theme must be excluded from the event-bar lane
        conn.execute(
            """
            INSERT INTO v5_stories (story_kind, timeline_significance, title, start_utc, end_utc)
            VALUES ('theme', 'low', 'Garden Flowers', '2026-06-01 00:00:00', '2026-08-31 23:59:59')
            """
        )

        counts = load_v5_monthly_event_counts(conn)
        self.assertEqual(set(counts.keys()), {"2026-06", "2026-07", "2026-09"})
        self.assertEqual(counts["2026-06"]["v5_events"], 1)
        self.assertEqual(counts["2026-06"]["v5_assets"], 1)
        self.assertEqual(counts["2026-06"]["v5_titles"], ["Summer Trip"])
        self.assertEqual(counts["2026-07"]["v5_events"], 1)
        self.assertEqual(counts["2026-07"]["v5_assets"], 0)
        self.assertEqual(counts["2026-09"]["v5_titles"], ["Bought the House"])

        events = load_v5_timeline_events(conn)
        self.assertEqual([e["title"] for e in events], ["Summer Trip", "Bought the House"])
        trip = events[0]
        self.assertEqual(trip["months"], ["2026-06", "2026-07"])
        self.assertEqual(trip["date_min"], "2026-06-28")
        self.assertEqual(trip["date_max"], "2026-07-05")
        self.assertEqual(trip["bound_assets_count"], 1)
        self.assertEqual(trip["featured_count"], 1)
        self.assertEqual(trip["cover_asset_id"], "a1")
        self.assertEqual(trip["rendered_story"], "Summer Trip")
        house = events[1]
        self.assertEqual(house["story_kind"], "milestone")
        self.assertEqual(house["months"], ["2026-09"])
        self.assertEqual(house["bound_assets_count"], 0)
        self.assertEqual(house["cover_asset_id"], "")

    def test_v5_candidates_sorting_faces_and_pagination(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute(
            "CREATE TABLE assets (asset_id TEXT PRIMARY KEY, original_filename TEXT, date_created_utc TEXT, resolved_camera_model TEXT, carrier_device TEXT, aesthetic_score REAL, removed_from_source INTEGER DEFAULT 0)"
        )
        conn.execute(
            "CREATE TABLE device_owners (camera_model TEXT, owner_name TEXT, start_date TEXT, end_date TEXT)"
        )
        conn.execute(
            "CREATE TABLE asset_faces (asset_id TEXT, face_idx INTEGER, person_name TEXT, face_quality REAL)"
        )
        conn.executemany(
            "INSERT INTO device_owners VALUES (?, ?, ?, ?)",
            [("iPhone 15", "Nickolay", "2020-01-01", "2030-01-01"), ("iPhone 14", "Milena", "2020-01-01", "2030-01-01")],
        )
        conn.executemany(
            "INSERT INTO assets VALUES (?, ?, ?, ?, '', ?, 0)",
            [
                ("a_high_sc", "SCENERY.HEIC", "2026-07-01 10:00:00", "iPhone 15", 0.90),
                ("a_face", "FAMILY.HEIC", "2026-07-01 11:00:00", "iPhone 14", 0.72),
                ("a_vid", "CLIP.MOV", "2026-07-01 09:00:00", "iPhone 15", 0.60),
                ("a_excl", "BLUR.HEIC", "2026-07-01 12:00:00", "iPhone 15", 0.30),
            ],
        )
        conn.execute("INSERT INTO asset_faces VALUES ('a_face', 0, 'Milena', 0.85)")
        ensure_v5_story_tables(conn)
        cur = conn.execute(
            """
            INSERT INTO v5_stories (story_kind, timeline_significance, title, start_utc, end_utc)
            VALUES ('event', 'high', 'Vacation', '2026-07-01 00:00:00', '2026-07-01 23:59:59')
            """
        )
        sid = int(cur.lastrowid)
        conn.execute(
            "INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (?, 'a_excl', 'exclude')",
            (sid,),
        )

        # People sort puts a_face first despite lower AI score
        res_ppl = resolve_v5_story_candidates(conn, sid, sort_by="people", limit=2, offset=0)
        self.assertEqual(res_ppl["effective_total"], 3)
        self.assertEqual(res_ppl["excluded_count"], 1)
        self.assertEqual(res_ppl["faces_count"], 1)
        self.assertEqual(res_ppl["named_count"], 1)
        self.assertEqual(res_ppl["recommended_count"], 1)
        self.assertEqual(res_ppl["candidates"][0]["asset_id"], "a_face")
        self.assertGreater(res_ppl["candidates"][0]["people_rank_score"], res_ppl["candidates"][0]["score_normalized"])
        self.assertEqual(len(res_ppl["candidates"]), 2)

        # Date sort puts a_vid first and marks media_type='video'
        res_dt = resolve_v5_story_candidates(conn, sid, sort_by="date")
        self.assertEqual(res_dt["candidates"][0]["asset_id"], "a_vid")
        self.assertEqual(res_dt["candidates"][0]["media_type"], "video")

        # Faces & excluded filters + device_key filter
        self.assertEqual([c["asset_id"] for c in resolve_v5_story_candidates(conn, sid, filter_mode="faces")["candidates"]], ["a_face"])
        self.assertEqual([c["asset_id"] for c in resolve_v5_story_candidates(conn, sid, filter_mode="excluded")["candidates"]], ["a_excl"])
        res_dev = resolve_v5_story_candidates(conn, sid, device_key="Milena||iPhone 14")
        self.assertEqual([c["asset_id"] for c in res_dev["candidates"]], ["a_face"])

    def test_load_v5_ongoing_stories(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.execute(
            "CREATE TABLE assets (asset_id TEXT PRIMARY KEY, original_filename TEXT, date_created_utc TEXT, month TEXT, resolved_camera_model TEXT, carrier_device TEXT, aesthetic_score REAL, removed_from_source INTEGER DEFAULT 0)"
        )
        conn.executemany(
            "INSERT INTO assets VALUES (?, ?, ?, ?, 'iPhone 15', '', ?, 0)",
            [
                ("g1", "GARDEN1.HEIC", "2026-06-15 20:19:57", "2026-06", 0.88),
                ("g_excl", "GARDEN_BAD.HEIC", "2026-07-01 10:00:00", "2026-07", 0.20),
                ("f1", "FISH1.HEIC", "2023-09-01 23:22:21", "2023-09", 0.82),
                ("f2", "FISH2.HEIC", "2025-05-10 12:00:00", "2025-05", 0.79),
                ("other", "OTHER.HEIC", "2024-01-01 00:00:00", "2024-01", 0.90),
            ],
        )
        ensure_v5_story_tables(conn)

        # Milestone anchor
        m_id = int(
            conn.execute(
                """
                INSERT INTO v5_stories (story_kind, timeline_significance, title, anchor_utc)
                VALUES ('milestone', 'high', 'Bought House', '2009-09-30 00:00:00')
                """
            ).lastrowid
        )
        # Theme anchored to milestone
        t1_id = int(
            conn.execute(
                """
                INSERT INTO v5_stories (story_kind, timeline_significance, title, since_milestone_id, narrative_template)
                VALUES ('theme', 'low', 'Home Garden', ?, 'Since {since}, we plant flowers.')
                """,
                (m_id,),
            ).lastrowid
        )
        # Standalone theme with no milestone (falls back to earliest bound asset)
        t2_id = int(
            conn.execute(
                """
                INSERT INTO v5_stories (story_kind, timeline_significance, title)
                VALUES ('theme', 'low', 'Fishing')
                """
            ).lastrowid
        )
        # Bounded high-significance event (must NOT appear in ongoing stories)
        conn.execute(
            """
            INSERT INTO v5_stories (story_kind, timeline_significance, title, start_utc, end_utc)
            VALUES ('event', 'high', 'Vacation', '2026-06-17 00:00:00', '2026-07-22 23:59:59')
            """
        )
        conn.executemany(
            "INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (?, ?, ?)",
            [
                (t1_id, "g1", "featured"),
                (t1_id, "g_excl", "exclude"),
                (t2_id, "f1", "example"),
                (t2_id, "f2", "curated"),
            ],
        )

        ongoing = load_v5_ongoing_stories(conn)
        self.assertEqual([s["story_id"] for s in ongoing], [t1_id, t2_id])

        garden = ongoing[0]
        self.assertEqual(garden["start_month"], "2009-09")
        self.assertEqual(garden["since_milestone_title"], "Bought House")
        self.assertEqual(garden["bound_assets_count"], 1)
        self.assertEqual(garden["featured_count"], 1)
        self.assertEqual(garden["asset_months"], ["2026-06"])
        self.assertIn("Bought House", garden["rendered_story"])

        fishing = ongoing[1]
        self.assertEqual(fishing["start_month"], "2023-09")
        self.assertEqual(fishing["bound_assets_count"], 2)
        self.assertEqual(fishing["featured_count"], 1)
        self.assertEqual(fishing["asset_months"], ["2023-09", "2025-05"])

        # Candidate resolver for ongoing theme returns ONLY bound assets (not 'other')
        cands = resolve_v5_story_candidates(conn, t1_id)
        self.assertTrue(cands["ok"])
        self.assertEqual([c["asset_id"] for c in cands["candidates"]], ["g1"])
        self.assertEqual(cands["candidates"][0]["asset_id"], "g1")
        self.assertIn("GARDEN1.HEIC", cands["candidates"][0]["rendered_story"])
        self.assertEqual([b["title"] for b in cands["candidates"][0]["v5_stories"]], ["Home Garden"])

    def test_compute_timeline_db_version_detects_v5_and_base_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "media_test.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE assets (asset_id TEXT PRIMARY KEY)")
                conn.execute("CREATE TABLE curated_moments (moment_name TEXT PRIMARY KEY, last_pipeline_sync TEXT)")
                ensure_v5_story_tables(conn)
                conn.commit()
            finally:
                conn.close()

            v0 = compute_timeline_db_version(db_path)
            self.assertTrue(v0["ok"])
            self.assertEqual(v0["v5_stories_count"], 0)
            self.assertEqual(v0["v5_bindings_count"], 0)

            # Untouched DB returns identical cached fingerprint
            v0_cached = compute_timeline_db_version(db_path)
            self.assertEqual(v0_cached["fingerprint"], v0["fingerprint"])

            # Mutating v5_stories updates v5_fingerprint while keeping base_fingerprint stable
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute(
                    "INSERT INTO v5_stories (story_kind, timeline_significance, title, start_utc) VALUES ('event', 'high', 'Trip', '2026-07-01 00:00:00')"
                )
                conn.commit()
            finally:
                conn.close()
            # Ensure mtime_ns differs on fast filesystems
            st_ns = db_path.stat().st_mtime_ns + 10_000_000
            os.utime(db_path, ns=(st_ns, st_ns))

            v1 = compute_timeline_db_version(db_path)
            self.assertTrue(v1["ok"])
            self.assertEqual(v1["v5_stories_count"], 1)
            self.assertNotEqual(v1["v5_fingerprint"], v0["v5_fingerprint"])
            self.assertEqual(v1["base_fingerprint"], v0["base_fingerprint"])
            self.assertNotEqual(v1["fingerprint"], v0["fingerprint"])

            # Mutating base table updates base_fingerprint while keeping v5_fingerprint stable
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("INSERT INTO assets VALUES ('a1')")
                conn.commit()
            finally:
                conn.close()
            st_ns2 = db_path.stat().st_mtime_ns + 10_000_000
            os.utime(db_path, ns=(st_ns2, st_ns2))

            v2 = compute_timeline_db_version(db_path)
            self.assertTrue(v2["ok"])
            self.assertNotEqual(v2["base_fingerprint"], v1["base_fingerprint"])
            self.assertEqual(v2["v5_fingerprint"], v1["v5_fingerprint"])
            self.assertNotEqual(v2["fingerprint"], v1["fingerprint"])

    def test_load_v5_range_preview_assets(self) -> None:
        from backend.routers.media_modules.v5_story_queries import load_v5_range_preview_assets

        conn = sqlite3.connect(":memory:")
        try:
            ensure_v5_story_tables(conn)
            conn.execute(
                """
                CREATE TABLE assets (
                    asset_id TEXT PRIMARY KEY,
                    original_filename TEXT,
                    date_created_utc TEXT,
                    resolved_camera_model TEXT,
                    carrier_device TEXT,
                    aesthetic_score REAL,
                    removed_from_source INTEGER DEFAULT 0
                )
                """
            )
            conn.executemany(
                "INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    ("R1", "IMG_0001.JPG", "2014-01-05 08:10:00", "DSC-T300", "", 0.80, 0),
                    ("R2", "IMG_0002.MOV", "2014-01-05 14:20:00", "DSC-T300", "", 0.70, 0),
                    ("R3", "IMG_0003.JPG", "2014-01-05 19:30:00", "DSC-T300", "", 0.90, 0),
                    ("R4", "IMG_0004.JPG", "2014-01-05 20:00:00", "DSC-T300", "", 0.60, 1),
                    ("R5", "IMG_0005.JPG", "2014-01-06 09:00:00", "DSC-T300", "", 0.75, 0),
                ],
            )

            # Empty/invalid timestamps return ok=True with empty list
            empty = load_v5_range_preview_assets(conn, "", "", "")
            self.assertTrue(empty["ok"])
            self.assertEqual(empty["total"], 0)
            self.assertEqual(empty["assets"], [])

            # Standard range excludes removed asset and respects chronological order + media_type
            day = load_v5_range_preview_assets(conn, "2014-01-05 00:00:00", "2014-01-05 23:59:59")
            self.assertTrue(day["ok"])
            self.assertEqual(day["total"], 3)
            self.assertEqual(day["shown"], 3)
            self.assertFalse(day["truncated"])
            self.assertEqual([a["asset_id"] for a in day["assets"]], ["R1", "R2", "R3"])
            self.assertEqual(day["assets"][1]["media_type"], "video")

            # Single anchor_utc expands to full UTC day
            anc = load_v5_range_preview_assets(conn, anchor_utc="2014-01-06 09:00:00")
            self.assertEqual(anc["total"], 1)
            self.assertEqual(anc["assets"][0]["asset_id"], "R5")

            # Single start_utc expands to full UTC day & limit/offset paginate accurately
            trunc = load_v5_range_preview_assets(conn, start_utc="2014-01-05", limit=2, offset=0)
            self.assertEqual(trunc["total"], 3)
            self.assertEqual(trunc["shown"], 2)
            self.assertEqual(trunc["offset"], 0)
            self.assertTrue(trunc["has_more"])
            self.assertTrue(trunc["truncated"])
            self.assertEqual([a["asset_id"] for a in trunc["assets"]], ["R1", "R2"])

            page2 = load_v5_range_preview_assets(conn, start_utc="2014-01-05", limit=2, offset=2)
            self.assertEqual(page2["shown"], 1)
            self.assertFalse(page2["has_more"])
            self.assertEqual([a["asset_id"] for a in page2["assets"]], ["R3"])

            # limit=0 loads all assets across multiple days with accurate day_counts
            multi = load_v5_range_preview_assets(conn, "2014-01-05", "2014-01-06", limit=0)
            self.assertEqual(multi["total"], 4)
            self.assertEqual(multi["shown"], 4)
            self.assertFalse(multi["truncated"])
            self.assertEqual(
                multi["day_counts"],
                [
                    {"day": "2014-01-05", "count": 3, "first_offset": 0},
                    {"day": "2014-01-06", "count": 1, "first_offset": 3},
                ],
            )
        finally:
            conn.close()

    def test_find_duplicate_v5_story(self) -> None:
        from backend.routers.media_modules.v5_story_queries import find_duplicate_v5_story

        conn = sqlite3.connect(":memory:")
        try:
            ensure_v5_story_tables(conn)
            conn.executemany(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc, anchor_utc)
                VALUES (?, ?, ?, 'high', ?, ?, ?)
                """,
                [
                    (1, "Sokolovi at Vienna", "event", "2008-12-11 00:00:00", "2008-12-11 23:59:59", None),
                    (2, "Vacation", "event", "2020-07-03 00:00:00", "2020-08-02 23:59:59", None),
                    (3, "Roberto Fishing", "theme", None, None, None),
                ],
            )

            # Case-insensitive overlapping same-day event is flagged
            dup = find_duplicate_v5_story(
                conn, "  sokolovi at vienna  ", "event", "2008-12-11 09:00:00", "2008-12-11 18:00:00"
            )
            self.assertIsNotNone(dup)
            assert dup is not None
            self.assertEqual(dup["story_id"], 1)

            # exclude_story_id ignores self when updating
            self.assertIsNone(
                find_duplicate_v5_story(
                    conn,
                    "Sokolovi at Vienna",
                    "event",
                    "2008-12-11 00:00:00",
                    "2008-12-11 23:59:59",
                    exclude_story_id=1,
                )
            )

            # Same title on non-overlapping dates is allowed
            self.assertIsNone(
                find_duplicate_v5_story(
                    conn, "Vacation", "event", "2026-06-17 00:00:00", "2026-07-22 23:59:59"
                )
            )

            # Overlapping range with same title is flagged
            self.assertIsNotNone(
                find_duplicate_v5_story(
                    conn, "Vacation", "event", "2020-07-30 00:00:00", "2020-08-10 23:59:59"
                )
            )

            # Ongoing theme with same title is always flagged
            dup_theme = find_duplicate_v5_story(conn, "roberto fishing", "theme")
            self.assertIsNotNone(dup_theme)
            assert dup_theme is not None
            self.assertEqual(dup_theme["story_id"], 3)
        finally:
            conn.close()


class TestAllMediaLibraryGuard(unittest.TestCase):
    """Verify `_verify_all_media_active_only` library safety checks."""

    def test_verify_all_media_active_only_cases(self) -> None:
        src = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary")
        org = Path("/Users/nick/Pictures/Media Organizer.photoslibrary")

        self.assertEqual(_verify_all_media_active_only([str(src)], src, org), (True, False))
        self.assertEqual(
            _verify_all_media_active_only([str(src).lower() + "/"], src, org),
            (True, False),
        )
        self.assertEqual(_verify_all_media_active_only([str(org)], src, org), (False, True))
        self.assertEqual(_verify_all_media_active_only([str(src), str(org)], src, org), (True, True))
        self.assertEqual(_verify_all_media_active_only([], src, org), (False, False))


class TestStandaloneModuleImports(unittest.TestCase):
    """Verify cycle-free `media_core` helpers work standalone without importing `backend.routers.media`."""

    def test_media_core_pure_helpers(self) -> None:
        from backend.routers.media_modules.media_core import (
            _extract_file_num,
            _haversine_meters,
            _is_dated_moment_album,
            _iter_id_chunks,
            _parse_utc_dt,
        )

        self.assertEqual(list(_iter_id_chunks(["a", "b", "c", "d", "e"], size=2)), [["a", "b"], ["c", "d"], ["e"]])
        dt = _parse_utc_dt("2026-07-15 14:30:00")
        self.assertIsNotNone(dt)
        assert dt is not None
        self.assertEqual((dt.year, dt.month, dt.day, dt.hour, dt.minute), (2026, 7, 15, 14, 30))
        self.assertAlmostEqual(_haversine_meters(40.0, -74.0, 40.0, -74.0), 0.0, places=5)
        self.assertGreater(_haversine_meters(40.0, -74.0, 41.0, -74.0), 100_000.0)
        self.assertEqual(_extract_file_num("IMG_7327.HEIC"), 7327)
        self.assertIsNone(_extract_file_num("no_digits.jpg"))
        self.assertTrue(_is_dated_moment_album("Vacation - Summer 2026"))
        self.assertFalse(_is_dated_moment_album("Unassigned"))


class TestVisionSimilarityClustering(unittest.TestCase):
    """Verify leader-anchored Vision FeaturePrint clustering and `/candidates` stack integration."""

    @staticmethod
    def _unit_vec_from_angle(theta: float, dim: int = 8) -> tuple[float, ...]:
        import math

        raw = [math.cos(theta), math.sin(theta)] + [0.0] * (dim - 2)
        return tuple(raw)

    @staticmethod
    def _angle_for_dist(dist: float) -> float:
        import math

        cos_v = max(-1.0, min(1.0, 1.0 - (dist * dist) / 2.0))
        return math.acos(cos_v)

    def test_thresholds_and_non_chaining(self) -> None:
        from backend.routers.media_modules.v5_similarity import (
            cluster_candidates_by_vision_similarity,
        )

        # A at angle 0, B at dist=0.48 from A, C at dist=0.48 from B (~0.94 from A)
        a_step = self._angle_for_dist(0.48)
        vectors = {
            "A": (2, 8, self._unit_vec_from_angle(0.0)),
            "B": (2, 8, self._unit_vec_from_angle(a_step)),
            "C": (2, 8, self._unit_vec_from_angle(2.0 * a_step)),
        }
        cands = [
            {
                "asset_id": "A",
                "original_filename": "A.HEIC",
                "date_created_utc": "2022-08-28 17:16:00",
                "recognized_people": ["Nicol"],
                "binding_role": None,
            },
            {
                "asset_id": "B",
                "original_filename": "B.HEIC",
                "date_created_utc": "2022-08-28 17:16:10",
                "recognized_people": ["Nicol"],
                "binding_role": "featured",
            },
            {
                "asset_id": "C",
                "original_filename": "C.HEIC",
                "date_created_utc": "2022-08-28 17:16:20",
                "recognized_people": ["Nicol"],
                "binding_role": None,
            },
        ]

        # Tight (max_dist=0.46, people_time=0.50): A+B match via people+time; C does NOT chain onto A
        tight_decks = cluster_candidates_by_vision_similarity(cands, vectors, sensitivity="tight")
        self.assertEqual([d["asset_id"] for d in tight_decks], ["A", "C"])
        self.assertEqual(tight_decks[0]["stack_size"], 2)
        self.assertEqual(tight_decks[0]["stack_bound_count"], 1)
        self.assertEqual(tight_decks[0]["stack_featured_count"], 1)
        self.assertEqual([m["asset_id"] for m in tight_decks[0]["stack_members"]], ["A", "B"])
        self.assertEqual(tight_decks[1]["stack_size"], 1)
        self.assertEqual(tight_decks[1]["stack_members"], [])

        # Confirm strict leader without shared people rejects dist=0.48 under tight
        cands_no_people = [{**c, "recognized_people": []} for c in cands]
        tight_no_ppl = cluster_candidates_by_vision_similarity(
            cands_no_people, vectors, sensitivity="tight"
        )
        self.assertEqual([d["asset_id"] for d in tight_no_ppl], ["A", "B", "C"])

        # Loose (max_dist=0.68): A pulls B, still does NOT pull C (~0.94)
        loose_decks = cluster_candidates_by_vision_similarity(cands, vectors, sensitivity="loose")
        self.assertEqual([d["asset_id"] for d in loose_decks], ["A", "C"])

    def test_cross_device_people_time_rule_balanced(self) -> None:
        from backend.routers.media_modules.v5_similarity import (
            cluster_candidates_by_vision_similarity,
        )

        # dist = 0.60 (between max_dist=0.56 and people_time_dist=0.64)
        ang = self._angle_for_dist(0.60)
        vectors = {
            "N1": (2, 8, self._unit_vec_from_angle(0.0)),
            "B1": (2, 8, self._unit_vec_from_angle(ang)),
        }

        # Shared person within 10 min -> stacks
        close_shared = [
            {"asset_id": "N1", "date_created_utc": "2022-08-28 16:48:00", "recognized_people": ["Roberto"]},
            {"asset_id": "B1", "date_created_utc": "2022-08-28 16:58:00", "recognized_people": ["roberto", "Nicol"]},
        ]
        decks_hit = cluster_candidates_by_vision_similarity(close_shared, vectors, sensitivity="balanced")
        self.assertEqual(len(decks_hit), 1)
        self.assertEqual(decks_hit[0]["stack_size"], 2)

        # No shared person -> stays separate
        close_diff_ppl = [
            {"asset_id": "N1", "date_created_utc": "2022-08-28 16:48:00", "recognized_people": ["Roberto"]},
            {"asset_id": "B1", "date_created_utc": "2022-08-28 16:58:00", "recognized_people": ["Milena"]},
        ]
        self.assertEqual(len(cluster_candidates_by_vision_similarity(close_diff_ppl, vectors, "balanced")), 2)

        # Shared person but 2 hours apart -> stays separate
        far_shared = [
            {"asset_id": "N1", "date_created_utc": "2022-08-28 16:48:00", "recognized_people": ["Roberto"]},
            {"asset_id": "B1", "date_created_utc": "2022-08-28 18:48:00", "recognized_people": ["Roberto"]},
        ]
        self.assertEqual(len(cluster_candidates_by_vision_similarity(far_shared, vectors, "balanced")), 2)

    def test_resolve_candidates_with_cached_vision_stacks_and_member_badges(self) -> None:
        import struct

        from backend.routers.media_modules.v5_similarity import ensure_vision_featureprints_table

        conn = sqlite3.connect(":memory:")
        try:
            ensure_v5_story_tables(conn)
            ensure_vision_featureprints_table(conn)
            conn.execute(
                """
                CREATE TABLE assets (
                    asset_id TEXT PRIMARY KEY,
                    original_filename TEXT,
                    date_created_utc TEXT,
                    resolved_camera_model TEXT,
                    carrier_device TEXT,
                    aesthetic_score REAL,
                    removed_from_source INTEGER DEFAULT 0
                )
                """
            )
            conn.executemany(
                "INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?, 0)",
                [
                    ("S1", "IMG_7400.HEIC", "2022-08-28 17:16:00", "iPhone 16 Pro", "", 0.90),
                    ("S2", "IMG_7401.HEIC", "2022-08-28 17:16:02", "iPhone 16 Pro", "", 0.85),
                    ("S3", "IMG_7500.HEIC", "2022-08-28 18:19:00", "iPhone 16 Pro", "", 0.70),
                ],
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (1, 'Visit to NYC', 'event', 'high', '2022-08-28 00:00:00', '2022-08-28 23:59:59')
                """
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance)
                VALUES (2, 'Oculus Theme', 'theme', 'low')
                """
            )
            conn.execute(
                """
                INSERT INTO v5_story_assets (story_id, asset_id, binding_role)
                VALUES (2, 'S2', 'example')
                """
            )

            v_same = self._unit_vec_from_angle(0.0)
            v_near = self._unit_vec_from_angle(self._angle_for_dist(0.15))
            v_diff = self._unit_vec_from_angle(self._angle_for_dist(1.10))
            blob = lambda v: struct.pack(f"<{len(v)}f", *v)
            conn.executemany(
                "INSERT INTO asset_vision_featureprints VALUES (?, 2, 8, ?, '', '2026-12-21 00:00:00')",
                [("S1", blob(v_same)), ("S2", blob(v_near)), ("S3", blob(v_diff))],
            )

            res = resolve_v5_story_candidates(
                conn,
                1,
                sort_by="score",
                stack_similar=True,
                similarity_level="balanced",
                compute_missing_vision=False,
            )
            self.assertTrue(res["ok"])
            self.assertTrue(res["stack_similar"])
            self.assertEqual(res["filtered_total"], 3)
            self.assertEqual(res["stacks_total"], 2)
            self.assertEqual(res["collapsed_duplicates_count"], 1)
            self.assertEqual(res["vision_cached_count"], 3)
            self.assertEqual(len(res["candidates"]), 2)
            top = res["candidates"][0]
            self.assertEqual(top["asset_id"], "S1")
            self.assertEqual(top["stack_size"], 2)
            self.assertEqual(len(top["stack_members"]), 2)
            # Member S2 carries its v5_stories badge from story #2
            s2_mem = top["stack_members"][1]
            self.assertEqual(s2_mem["asset_id"], "S2")
            self.assertEqual([b["story_id"] for b in s2_mem["v5_stories"]], [2])
            self.assertGreater(s2_mem["similarity_pct"], 95.0)
        finally:
            conn.close()


class TestBadDateQuarantine(unittest.TestCase):
    """Verify `v5_asset_date_overrides` quarantine, spike detection, and range/candidate filtering."""

    def test_mark_load_clear_and_spike_detection(self) -> None:
        from backend.routers.media_modules.v5_story_queries import (
            clear_assets_date_override,
            detect_timestamp_spikes_in_range,
            load_bad_date_overrides_map,
            load_v5_range_preview_assets,
            mark_assets_date_override,
        )

        conn = sqlite3.connect(":memory:")
        try:
            ensure_v5_story_tables(conn)
            conn.execute(
                """
                CREATE TABLE assets (
                    asset_id TEXT PRIMARY KEY,
                    original_filename TEXT,
                    date_created_utc TEXT,
                    resolved_camera_model TEXT,
                    carrier_device TEXT,
                    aesthetic_score REAL,
                    removed_from_source INTEGER DEFAULT 0
                )
                """
            )
            # 16 assets sharing exact second 2014-01-05 00:15:10 + 18 normal burst assets (3/sec across 6s) + 1 normal asset
            rows = [
                (f"SP{i:02d}", f"Scan_{i:02d}.jpg", "2014-01-05 00:15:10", "NIKON 1 J1" if i % 2 else "DSC-T300", "", 0.80, 0)
                for i in range(16)
            ]
            for sec in range(6):
                for j in range(3):
                    rows.append((f"BR{sec}_{j}", f"Burst_{sec}_{j}.heic", f"2014-01-05 14:20:{sec:02d}", "iPhone", "", 0.72, 0))
            rows.append(("OK1", "Real.jpg", "2014-01-05 12:00:00", "iPhone", "", 0.75, 0))
            conn.executemany("INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (1, 'Jan 2014 Test', 'event', 'high', '2014-01-05 00:00:00', '2014-01-05 23:59:59')
                """
            )
            # Explicitly bind SP00 to verify explicit bindings survive bad-date filtering in candidates
            conn.execute(
                "INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (1, 'SP00', 'featured')"
            )

            spikes = detect_timestamp_spikes_in_range(conn, "2014-01-05 00:00:00", "2014-01-05 23:59:59", min_count=15)
            self.assertEqual(len(spikes), 1)
            self.assertEqual(spikes[0]["minute_utc"], "2014-01-05 00:15:10")
            self.assertEqual(spikes[0]["asset_count"], 16)
            self.assertEqual(spikes[0]["camera_count"], 2)

            # Mark all 16 spike assets as incorrect_unknown
            m_res = mark_assets_date_override(
                conn,
                spikes[0]["asset_ids"],
                date_status="incorrect_unknown",
                reason="Timestamp spike 2014-01-05 00:15:10",
            )
            self.assertTrue(m_res["ok"])
            self.assertEqual(m_res["updated_count"], 16)
            self.assertEqual(len(load_bad_date_overrides_map(conn)), 16)

            # Spike disappears, range preview shows OK1 + 18 burst assets (total=19) + bad_date_in_range_count=16
            self.assertEqual(
                detect_timestamp_spikes_in_range(conn, "2014-01-05 00:00:00", "2014-01-05 23:59:59", min_count=15),
                [],
            )
            prev = load_v5_range_preview_assets(conn, "2014-01-05 00:00:00", "2014-01-05 23:59:59")
            self.assertEqual(prev["total"], 19)
            self.assertEqual(prev["bad_date_in_range_count"], 16)
            self.assertIn("OK1", [a["asset_id"] for a in prev["assets"]])
            self.assertNotIn("SP01", [a["asset_id"] for a in prev["assets"]])

            # v5 event candidates hide SP01..SP15 but keep explicitly bound SP00 + OK1 + 18 burst assets
            cands = resolve_v5_story_candidates(conn, 1, sort_by="score")
            cand_ids = {c["asset_id"] for c in cands["candidates"]}
            self.assertIn("OK1", cand_ids)
            self.assertIn("SP00", cand_ids)
            self.assertNotIn("SP01", cand_ids)
            self.assertEqual(len(cand_ids), 20)

            # Clear 1 override restores it
            c_res = clear_assets_date_override(conn, ["SP01"])
            self.assertEqual(c_res["cleared_count"], 1)
            self.assertEqual(len(load_bad_date_overrides_map(conn)), 15)
            prev2 = load_v5_range_preview_assets(conn, "2014-01-05 00:00:00", "2014-01-05 23:59:59")
            self.assertEqual(prev2["total"], 20)
            self.assertEqual(prev2["bad_date_in_range_count"], 15)
        finally:
            conn.close()

    def test_v5_umbrella_timeline_and_candidate_rollup(self) -> None:
        from backend.routers.media_modules.v5_story_queries import mark_assets_date_override

        conn = sqlite3.connect(":memory:")
        try:
            ensure_v5_story_tables(conn)
            conn.execute(
                """
                CREATE TABLE assets (
                    asset_id TEXT PRIMARY KEY,
                    original_filename TEXT,
                    date_created_utc TEXT,
                    resolved_camera_model TEXT,
                    carrier_device TEXT,
                    aesthetic_score REAL,
                    removed_from_source INTEGER DEFAULT 0
                )
                """
            )
            conn.executemany(
                "INSERT INTO assets VALUES (?, ?, ?, ?, '', ?, 0)",
                [
                    ("a_feb", "FEB.HEIC", "2026-02-14 15:00:00", "iPhone", 0.85),
                    ("a_mar", "MAR.HEIC", "2026-03-21 12:00:00", "iPhone", 0.80),
                    ("a_bad", "BAD.HEIC", "2026-02-15 09:00:00", "iPhone", 0.75),
                    ("a_out", "OUT.HEIC", "2026-05-01 10:00:00", "iPhone", 0.90),
                    ("a_par", "PAR.HEIC", "2026-07-10 10:00:00", "iPhone", 0.88),
                ],
            )
            # Mark a_bad as incorrect_unknown so candidate rollup excludes it
            mark_assets_date_override(conn, ["a_bad"], date_status="incorrect_unknown", reason="Wrong date")

            # Undated umbrella with 2 child events across 2026-02 and 2026-03
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (10, 'Canada 2026', 'umbrella', 'high', NULL, NULL)
                """
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, parent_story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (11, 10, 'Mont Tremblant Feb', 'event', 'high', '2026-02-14 00:00:00', '2026-02-15 23:59:59')
                """
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, parent_story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (12, 10, 'Mont Tremblant Mar', 'event', 'high', '2026-03-20 00:00:00', '2026-03-21 23:59:59')
                """
            )
            conn.execute("INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (11, 'a_feb', 'featured')")
            conn.execute("INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (12, 'a_mar', 'featured')")
            # Also bind an out-of-window asset directly to child 12 to verify child-binding rollup
            conn.execute("INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (12, 'a_out', 'curated')")

            # Undated empty umbrella with no children and no bound assets -> must be omitted
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (13, 'Empty Umbrella', 'umbrella', 'high', NULL, NULL)
                """
            )

            # Dated parent event with a child event
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (20, 'Summer 2026', 'event', 'high', '2026-06-17 00:00:00', '2026-07-22 23:59:59')
                """
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, parent_story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (21, 20, 'Flight Home', 'event', 'high', '2026-07-21 00:00:00', '2026-07-22 23:59:59')
                """
            )
            conn.execute("INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (21, 'a_par', 'featured')")

            events = load_v5_timeline_events(conn)
            by_id = {e["story_id"]: e for e in events}

            # Empty undated umbrella omitted
            self.assertNotIn(13, by_id)

            # Canada 2026 derived dates & child metadata
            can = by_id[10]
            self.assertFalse(can["has_explicit_dates"])
            self.assertEqual(can["date_min"], "2026-02-14")
            self.assertEqual(can["date_max"], "2026-03-21")
            self.assertEqual(can["months"], ["2026-02", "2026-03"])
            self.assertEqual(can["child_count"], 2)
            self.assertEqual(can["child_story_ids"], [11, 12])
            self.assertEqual(can["child_months"], ["2026-02", "2026-03"])
            self.assertEqual(can["child_bound_assets_count"], 3)
            self.assertEqual(can["cover_asset_id"], "a_feb")

            # Dated parent event preserves explicit dates & counts child
            par = by_id[20]
            self.assertTrue(par["has_explicit_dates"])
            self.assertEqual(par["date_min"], "2026-06-17")
            self.assertEqual(par["date_max"], "2026-07-22")
            self.assertEqual(par["child_count"], 1)
            self.assertEqual(par["child_story_ids"], [21])
            self.assertEqual(par["cover_asset_id"], "a_par")

            # Candidate rollup on undated umbrella includes child windows + child bindings, excludes bad-date asset
            cands = resolve_v5_story_candidates(conn, 10, sort_by="score")
            self.assertTrue(cands["ok"])
            cand_ids = {c["asset_id"] for c in cands["candidates"]}
            self.assertEqual(cand_ids, {"a_feb", "a_mar", "a_out"})
            self.assertNotIn("a_bad", cand_ids)

            # Ongoing theme with a dated child event must NOT roll up child window assets
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (30, 'Fishing Theme', 'theme', 'low', NULL, NULL)
                """
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, parent_story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (31, 30, 'Inlet Trip', 'event', 'high', '2026-05-01 00:00:00', '2026-05-01 23:59:59')
                """
            )
            conn.execute("INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (30, 'a_par', 'featured')")
            theme_cands = resolve_v5_story_candidates(conn, 30, sort_by="score")
            self.assertTrue(theme_cands["ok"])
            self.assertEqual({c["asset_id"] for c in theme_cands["candidates"]}, {"a_par"})

            # Undated event with 1 bound asset falls back to bound asset date; empty undated event is omitted
            conn.execute("INSERT INTO assets VALUES ('a_nh', 'IMG_8970.HEIC', '2023-05-07 00:08:41', 'iPhone', '', 0.77, 0)")
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (40, 'New Hope', 'event', 'high', NULL, NULL)
                """
            )
            conn.execute("INSERT INTO v5_story_assets (story_id, asset_id, binding_role) VALUES (40, 'a_nh', 'example')")
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (41, 'Empty Undated Event', 'event', 'high', NULL, NULL)
                """
            )

            events2 = {e["story_id"]: e for e in load_v5_timeline_events(conn)}
            self.assertNotIn(41, events2)
            nh = events2[40]
            self.assertFalse(nh["has_explicit_dates"])
            self.assertEqual(nh["date_min"], "2023-05-07")
            self.assertEqual(nh["date_max"], "2023-05-07")
            self.assertEqual(nh["months"], ["2023-05"])
            self.assertEqual(nh["bound_assets_count"], 1)

            monthly2 = load_v5_monthly_event_counts(conn)
            self.assertIn("2023-05", monthly2)
            self.assertEqual(monthly2["2023-05"]["v5_events"], 1)
            self.assertIn("New Hope", monthly2["2023-05"]["v5_titles"])

            # Nested umbrella (Skiing -> Canada 2026 -> Feb/Mar + Jan 2024 trip) with explicit wide dates & gap asset
            conn.executemany(
                "INSERT INTO assets VALUES (?, ?, ?, ?, '', ?, 0)",
                [
                    ("a_2024_ski", "SKI24.HEIC", "2024-01-14 11:00:00", "iPhone", 0.82),
                    ("a_gap", "GAP.HEIC", "2025-06-15 10:00:00", "iPhone", 0.91),
                    ("a_mid_vac", "MIDVAC.HEIC", "2026-06-25 14:00:00", "iPhone", 0.86),
                ],
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (50, 'Skiing Nested', 'umbrella', 'high', '2024-01-01 00:00:00', '2026-04-01 23:59:59')
                """
            )
            conn.execute(
                """
                INSERT INTO v5_stories (story_id, parent_story_id, title, story_kind, timeline_significance, start_utc, end_utc)
                VALUES (51, 50, 'Blue Mountain 2024', 'event', 'high', '2024-01-14 00:00:00', '2024-01-14 23:59:59')
                """
            )
            # Reparent Canada 2026 (#10) under Skiing Nested (#50)
            conn.execute("UPDATE v5_stories SET parent_story_id = 50 WHERE story_id = 10")

            events3 = {e["story_id"]: e for e in load_v5_timeline_events(conn)}
            ski = events3[50]
            self.assertEqual(ski["months"], ["2024-01", "2026-02", "2026-03"])
            self.assertEqual(ski["child_months"], ["2024-01", "2026-02", "2026-03"])
            self.assertEqual(ski["included_event_count"], 3)

            ski_cands = resolve_v5_story_candidates(conn, 50, sort_by="score")
            self.assertTrue(ski_cands["ok"])
            ski_ids = {c["asset_id"] for c in ski_cands["candidates"]}
            self.assertEqual(ski_ids, {"a_2024_ski", "a_feb", "a_mar", "a_out"})
            self.assertNotIn("a_gap", ski_ids)
            self.assertEqual(len(ski_cands["included_events"]), 3)

            # Dated Parent Event (#20 Summer 2026) keeps FULL continuous span including a_mid_vac
            par_cands = resolve_v5_story_candidates(conn, 20, sort_by="score")
            self.assertTrue(par_cands["ok"])
            self.assertEqual({c["asset_id"] for c in par_cands["candidates"]}, {"a_mid_vac", "a_par"})
            self.assertEqual(par_cands["included_events"], [])
        finally:
            conn.close()


class TestV5GisLookup(unittest.TestCase):
    """Verify offline Apple reverse-location plist decoding and GPS clustering."""

    def test_decode_apple_reverse_location_and_macro_filter(self) -> None:
        import plistlib
        from backend.routers.media_modules.v5_gis import decode_apple_reverse_location

        objs: list = [
            "$null",
            {
                "isHome": False,
                "addressString": plistlib.UID(2),
                "countryCode": plistlib.UID(3),
                "postalAddress": plistlib.UID(4),
                "mapItem": plistlib.UID(10),
            },
            "Woodland Ave, Smyrna, DE  19977, United States",
            "US",
            {
                "_street": plistlib.UID(5),
                "_city": plistlib.UID(6),
                "_state": plistlib.UID(7),
                "_postalCode": plistlib.UID(8),
                "_country": plistlib.UID(9),
                "_ISOCountryCode": plistlib.UID(3),
                "_subAdministrativeArea": plistlib.UID(15),
                "_subLocality": plistlib.UID(0),
            },
            "Woodland Ave",
            "Smyrna",
            "DE",
            "19977",
            "United States",
            {"sortedPlaceInfos": plistlib.UID(11), "finalPlaceInfos": plistlib.UID(12)},
            {"NS.objects": [plistlib.UID(13), plistlib.UID(14)]},
            {"NS.objects": []},
            {"name": plistlib.UID(16), "placeType": 2, "area": 2685452032.0},
            {"name": plistlib.UID(17), "placeType": 2, "area": 999999999999.0},
            "Kent County",
            "Delaware Bay",
            "Eastern United States",
        ]
        blob = plistlib.dumps({"$version": 100000, "$archiver": "NSKeyedArchiver", "$top": {"root": plistlib.UID(1)}, "$objects": objs}, fmt=plistlib.FMT_BINARY)
        dec = decode_apple_reverse_location(blob)
        self.assertTrue(dec["has_reverse_geo"])
        self.assertFalse(dec["is_home"])
        self.assertEqual(dec["city"], "Smyrna")
        self.assertEqual(dec["state"], "DE")
        self.assertIn("Delaware Bay", dec["pois"])
        self.assertNotIn("Eastern United States", dec["pois"])
        self.assertIn("Delaware Bay", dec["place_suggestions"])
        self.assertIn("Smyrna, DE", dec["place_suggestions"])

    def test_lookup_v5_assets_gis_clustering_and_filters(self) -> None:
        from backend.routers.media_modules.v5_gis import is_valid_gps, lookup_v5_assets_gis
        from backend.routers.media_modules.v5_story_queries import mark_assets_date_override

        self.assertFalse(is_valid_gps(-180.0, -180.0))
        self.assertFalse(is_valid_gps(0.0, 0.0))
        self.assertFalse(is_valid_gps(None, -75.0))
        self.assertTrue(is_valid_gps(39.332, -75.472))

        conn = sqlite3.connect(":memory:")
        try:
            ensure_v5_story_tables(conn)
            conn.execute(
                "CREATE TABLE assets (asset_id TEXT PRIMARY KEY, original_filename TEXT, date_created_utc TEXT, removed_from_source INTEGER DEFAULT 0)"
            )
            conn.execute(
                "CREATE TABLE ZASSET (ZUUID TEXT PRIMARY KEY, ZLATITUDE REAL, ZLONGITUDE REAL, ZADDITIONALATTRIBUTES INTEGER)"
            )
            conn.execute(
                "CREATE TABLE ZADDITIONALASSETATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZREVERSELOCATIONDATA BLOB)"
            )
            conn.executemany(
                "INSERT INTO assets VALUES (?, ?, ?, 0)",
                [
                    ("a1", "P1.HEIC", "2026-05-23 21:19:00"),
                    ("a2", "P2.HEIC", "2026-05-23 21:22:00"),
                    ("a3", "P3.HEIC", "2026-05-23 22:10:00"),
                    ("a_nogps", "NO.HEIC", "2026-05-23 22:15:00"),
                    ("a_zero", "ZERO.HEIC", "2026-05-23 22:16:00"),
                    ("a_bad", "BAD.HEIC", "2026-05-23 22:17:00"),
                ],
            )
            conn.executemany(
                "INSERT INTO ZASSET VALUES (?, ?, ?, NULL)",
                [
                    ("a1", 39.3318, -75.4720),
                    ("a2", 39.3321, -75.4719),
                    ("a3", 40.7131, -74.0131),
                    ("a_nogps", -180.0, -180.0),
                    ("a_zero", 0.0, 0.0),
                    ("a_bad", 38.0, -76.0),
                ],
            )
            mark_assets_date_override(conn, ["a_bad"], date_status="incorrect_unknown", reason="Bad date")

            # Range mode excludes bad-date asset a_bad and groups a1+a2 together, a3 separate
            res = lookup_v5_assets_gis(conn, start_utc="2026-05-23 21:00:00", end_utc="2026-05-23 23:59:59")
            self.assertTrue(res["ok"])
            self.assertEqual(res["scope"], "range")
            self.assertEqual(res["total_assets"], 5)
            self.assertEqual(res["with_gps_count"], 3)
            self.assertEqual(res["without_gps_count"], 2)
            self.assertEqual(len(res["clusters"]), 2)
            self.assertEqual(res["clusters"][0]["asset_count"], 2)
            self.assertEqual(res["clusters"][1]["asset_count"], 1)

            # Selection mode queries strictly specified asset_ids
            sel = lookup_v5_assets_gis(conn, asset_ids=["a3"])
            self.assertTrue(sel["ok"])
            self.assertEqual(sel["scope"], "selection")
            self.assertEqual(sel["total_assets"], 1)
            self.assertEqual(sel["with_gps_count"], 1)
            self.assertEqual(len(sel["clusters"]), 1)
            self.assertAlmostEqual(sel["clusters"][0]["lat"], 40.7131, places=3)
        finally:
            conn.close()


    def test_v5_module_split_reexports(self) -> None:
        from backend.routers.media_modules import v5_candidates, v5_date_overrides, v5_story_queries

        for name in (
            "VALID_DATE_OVERRIDE_STATUSES",
            "clear_assets_date_override",
            "detect_timestamp_spikes_in_range",
            "load_bad_date_overrides_map",
            "load_v5_range_preview_assets",
            "mark_assets_date_override",
        ):
            self.assertIs(getattr(v5_story_queries, name), getattr(v5_date_overrides, name))
        for name in ("_load_candidate_face_metrics", "resolve_v5_story_candidates"):
            self.assertIs(getattr(v5_story_queries, name), getattr(v5_candidates, name))


class TestPersonalBranchResilience(unittest.TestCase):
    def test_resolve_outbox_root_prefers_lacie_canonical(self) -> None:
        import os
        from pathlib import Path
        from unittest import mock

        from backend.routers.media_modules import personal_branch

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PERSONAL_OUTBOX_ROOT", None)
            self.assertEqual(personal_branch._resolve_outbox_root(), personal_branch.LACIE_OUTBOX_ROOT)

        with mock.patch.dict(os.environ, {"PERSONAL_OUTBOX_ROOT": "/tmp/custom-outbox"}, clear=False):
            self.assertEqual(personal_branch._resolve_outbox_root(), Path("/tmp/custom-outbox"))

    def test_stranded_scan_and_verified_local_archive(self) -> None:
        import tempfile
        from pathlib import Path

        from backend.routers.media_modules.personal_branch import (
            _archive_verified_local_files,
            _ensure_personal_routing_schema,
            _find_stranded_outbox_files,
            _scan_outbox_disk_files,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home_dir = root / "Home"
            home_dir.mkdir()
            (home_dir / "IMG_7345.jpeg").write_bytes(b"img1")
            (home_dir / "IMG_9999.jpeg").write_bytes(b"img2")
            (home_dir / "IMG_UNVERIFIED.jpeg").write_bytes(b"img3")
            (root / "_Imported" / "Home").mkdir(parents=True)
            (root / "_Imported" / "Home" / "OLD.jpeg").write_bytes(b"old")

            conn = sqlite3.connect(":memory:")
            try:
                cur = conn.cursor()
                _ensure_personal_routing_schema(cur)
                conn.execute("CREATE TABLE assets (asset_id TEXT PRIMARY KEY, original_filename TEXT)")
                conn.execute("INSERT INTO assets VALUES ('a1', 'IMG_7345.jpeg')")
                conn.execute(
                    "INSERT INTO personal_library_routing (asset_id, album_name, status, staged_path) VALUES (?, ?, ?, ?)",
                    ("a1", "Home", "exported", str(home_dir / "IMG_7345.jpeg")),
                )
                conn.execute(
                    "INSERT INTO personal_library_routing (asset_id, album_name, status, staged_path) VALUES (?, ?, ?, ?)",
                    ("a2", "Home", "imported", str(home_dir / "IMG_9999.jpeg")),
                )

                scanned = _scan_outbox_disk_files(root)
                self.assertEqual([x["filename"] for x in scanned], ["IMG_7345.jpeg", "IMG_9999.jpeg", "IMG_UNVERIFIED.jpeg"])

                stranded = _find_stranded_outbox_files(cur, root)
                self.assertEqual([x["filename"] for x in stranded], ["IMG_9999.jpeg", "IMG_UNVERIFIED.jpeg"])

                archived = _archive_verified_local_files(
                    root,
                    cur,
                    receipt_items=[{"asset_id": "a1", "album_name": "Home", "filename": "IMG_7345.jpeg"}],
                    inv_filenames_lc={"img_9999.jpeg"},
                )
                self.assertEqual(archived, 2)
                self.assertFalse((home_dir / "IMG_7345.jpeg").exists())
                self.assertFalse((home_dir / "IMG_9999.jpeg").exists())
                self.assertTrue((home_dir / "IMG_UNVERIFIED.jpeg").exists())
                self.assertTrue((root / "_Imported" / "Home" / "IMG_7345.jpeg").exists())
                self.assertTrue((root / "_Imported" / "Home" / "IMG_9999.jpeg").exists())
            finally:
                conn.close()

    def test_mbp_importer_script_compiles_and_collects_manifest_plus_stranded(self) -> None:
        import json
        import tempfile
        from pathlib import Path

        from backend.routers.media_modules.personal_branch import _MBP_IMPORTER_SCRIPT

        code = compile(_MBP_IMPORTER_SCRIPT, "import_to_personal_photos.py", "exec")
        ns: dict = {"__name__": "test_mbp_importer"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home_dir = root / "Home"
            home_dir.mkdir()
            (home_dir / "A_MANIFEST.jpeg").write_bytes(b"a")
            (home_dir / "B_STRANDED.jpeg").write_bytes(b"b")
            (root / "manifest.json").write_text(
                json.dumps(
                    {
                        "items": [
                            {
                                "asset_id": "aid-1",
                                "album_name": "Home",
                                "staged_relpath": "Home/A_MANIFEST.jpeg",
                                "original_filename": "A_MANIFEST.jpeg",
                                "date_created_utc": "2020-06-17 16:45:00",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            ns["__file__"] = str(root / "import_to_personal_photos.py")
            exec(code, ns)
            albums = ns["_collect_albums"]()
            self.assertIn("Home", albums)
            names = [it["filename"] for it in albums["Home"]]
            self.assertEqual(names, ["A_MANIFEST.jpeg", "B_STRANDED.jpeg"])


if __name__ == "__main__":
    unittest.main()
