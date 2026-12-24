Ran search deduplication and similarity across repos
Ran list files containing dedup or similarity logic
Ran list pipeline dedup and triage scripts
Analyzed triage_media_intake.py:L1-80
Analyzed deduplicate_assets.py:L1-108
Analyzed dedup_unassigned_moments.py:L1-100
Ran inspect curation and UI similarity checks
Ran locate visual diversity dedup in curation and backend
Ran inspect intake and library triage similarity rules
Ran check curation lightbox and grouping dedup logic
Ran locate curation lightbox visual dedup implementation
Ran check Select Top curation deduplication logic
Ran check assetPreviewModal and publishing dedup logic
Ran check recent commits for dedup features
Ran inspect curation dedup commit cabb789
Ran inspect curation dedup diff in cabb789
Analyzed triage_media_intake.py:L585-710
Analyzed triage_media_intake.py:L755-805
Analyzed mode_m_dedup.py:L280-345

Deduplication and image similarity happen at **five distinct points** across the pipeline — from pre-import intake all the way through curation and Moment management:

---

### 1. Pre-Import Intake Triage (External Drives / Folders / Legacy Libraries)
- **Files:** [triage_media_intake.py](file:///Users/nickolaycohen/dev/data-orchestrator/submodules/media-organizer-pipeline/scripts/triage_media_intake.py#L607-L798) and [triage_photos_library.py](file:///Users/nickolaycohen/dev/data-orchestrator/submodules/media-organizer-pipeline/scripts/triage_photos_library.py) (plus [merge_directories.py](file:///Users/nickolaycohen/dev/data-orchestrator/submodules/media-organizer-pipeline/scripts/merge_directories.py) for chunk-level directory merges)
- **What it does:** Compares incoming files against `All-Media` before importing:
  - **Tier 1 (Exact Byte):** Same byte size + filename, byte size + capture date, or standalone UUID/size match → `Duplicates/` (`100%`, distance `0`).
  - **Tier 2 (Same Name + Date, different size):** Computes 64-bit **pHash** (`imagehash.phash`); smaller/equal (`≤ 1.02×`) → `Duplicates/` (`compressed`), larger (`> 1.02×`) → `Review-Similar/Upgrade-Candidates`.
  - **Tier 2.5 (Visual Similarity via 64-bit pHash):** Compares against same-date library candidates:
    - Hamming distance **`≤ 3`** (`≥ 95.3%` match) → `visual_duplicate` (or `upgrade_candidate` if incoming file is larger).
    - Hamming distance **`4–8`** (`87.5%–93.8%` match) → `Review-Similar/` (`visual_similar` / burst sibling).
  - Logs similarity score, Hamming distance, and `perceptual_hash` into `triage_session_assets`.

---

### 2. Mode `[B]` Monthly Batch Staging — Stage `2.2.5` (Status `200 ➜ 210`)
- **File:** [deduplicate_assets.py](file:///Users/nickolaycohen/dev/data-orchestrator/submodules/media-organizer-pipeline/scripts/deduplicate_assets.py#L21-L65) (runner task `media_dedupe`)
- **What it does:** **Filename-stem & format priority only (no image similarity).**
  - Groups exported staging files in the same folder with the same filename stem (e.g., Live Photo `.HEIC` + `.MOV` or `.HEIC` + `.JPG`), keeps one by `EXTENSION_PRIORITY = ["heic", "jpg", "jpeg", "png", "mp4", "mov"]` (tie-break: largest file size), deletes the redundant files, and updates `month_batches.assets_count`.

---

### 3. Mode `[M]` Unassigned Asset Dedup (Before Proposed Moment Grouping)
- **Files:** [dedup_unassigned_moments.py](file:///Users/nickolaycohen/dev/data-orchestrator/submodules/media-organizer-pipeline/scripts/dedup_unassigned_moments.py#L1-L100), [mode_m_dedup.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/mode_m_dedup.py#L378-L423), [mode_m_engine.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/mode_m_engine.py#L161-L255), and UI modal [intakeDedupModal.ts](file:///Users/nickolaycohen/dev/data-orchestrator/src/modules/intakeDedupModal.ts)
- **What it does:**
  - Scans unassigned high-rank assets against library peers using:
    - **Tier 1:** Exact byte size + capture date (±1 day)
    - **Tier 2:** Normalized camera filename stem + capture date (±1 day), or same-name photo+video pair
    - **Tier 2.5:** **64-bit pHash** (`imagehash.phash`), **Hamming distance `≤ 3`** (`PHASH_MAX_HAMMING_DIST = 3`), cached persistently in SQLite table `asset_phash_cache`.
  - Uses union-find to select one canonical keeper (preferring already-assigned Moments, higher quality/format/size) and offers moving redundant copies to the Apple Photos `Ignore` album (`/api/media/mode-m/dedup-preview` & `/dedup-apply`).
  - Mode `[M]` also checks Apple Photos' native `ZASSET.ZDUPLICATEASSETVISIBILITYSTATE` and runs `misdated_duplicate_triage` (`_detect_misdated_duplicate_assets`) to isolate misdated duplicate imports.

---

### 4. Mode `[G]` Moment Curation, Disjoint Resolution & Subevent Splitting
- **Files:** `_detect_duplicates_for_asset_list()` in [mode_m_dedup.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/mode_m_dedup.py#L70-L365), called by:
  - [grouping_actions.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/grouping_actions.py#L528) (Moment Picker / Curation Lightbox asset list)
  - [moment_tags.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/moment_tags.py#L674) (Disjoint / Manual Curation modal)
  - [subevents.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/subevents.py#L210) (Split Umbrella Subevents modal)
- **What it does:**
  - Runs the same multi-tier matcher within a Moment's asset pool, **plus** a **Tier 2: Same Capture Time (`≤ 1s`) + Exact Dimensions + File Size within `5%`** check (catches same-shot duplicates with different filenames like `Picture 021.jpg` vs `17st6yd...jpg`).
  - Runs **Tier 2.5: Visual pHash** (`Hamming distance ≤ 3`, using `asset_phash_cache`; live-computes hashes on the fly when `≤ 10` assets are uncached, otherwise uses cached hashes for speed).
  - Flags duplicates (`is_duplicate_copy = True`, unchecked by default in curation grids and skipped when auto-selecting top `ln(N)` keepers) and rolls up enrichment flags to the keeper.

---

### 5. Moment-Level Album Deduplication (Metadata / Album Level)
- **Files:** [grouping_actions.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/grouping_actions.py#L18-L171), [all_groupings.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/all_groupings.py#L518-L590), [disjoint_curation.py](file:///Users/nickolaycohen/dev/data-orchestrator/backend/routers/media_modules/disjoint_curation.py#L335-L360)
- **What it does:** Deduplicates overlapping legacy All-Media Moment albums into a canonical Moment (tracked in `deduped_moment_groups`, migrating tags, `assets.MomentsAlbumName`, and `publications`).

---

### Summary of Similarity Coverage (and Gaps)
- **Image similarity algorithm currently used:** 64-bit **pHash** (`imagehash.phash`), stored in `asset_phash_cache` (and `triage_session_assets`), scoped to **±1 day** capture windows.
- **Not currently done:**
  - Stage `210` (`deduplicate_assets.py`) does **no** perceptual/visual similarity check (stem + extension only).
  - In Curation (`_detect_duplicates_for_asset_list`), live pHash computation is skipped when `> 10` target assets are missing from `asset_phash_cache` (so uncached moments rely on metadata tiers + `≤ 1s` same-dims check until pHashes are populated).
  - There is **no** deep visual embedding similarity (e.g., CLIP/DINOv2) for near-duplicate burst pruning across wider angles/crops — only 64-bit pHash (plus InsightFace 512-D embeddings strictly for face identity matching).