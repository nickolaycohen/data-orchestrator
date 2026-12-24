### Bad-Date Quarantine & Timestamp Spike Process

#### 1. How Spikes Are Detected
- **Exact-second grouping (`YYYY-MM-DD HH:MM:SS`):** `detect_timestamp_spikes_in_range()` flags any exact second shared by **15 or more** active (non-quarantined) assets.
- Normal multi-camera bursts (e.g. `2022-02-12..14`, peaking at ~6 photos/second) produce **0 false warnings**, while bulk-copy/scan timestamp collisions (e.g. `2014-01-05 00:15:08` with 301 assets) are still caught cleanly.

#### 2. How to Quarantine Bad-Date Assets
- **Bulk spike — Timeline Detail Drawer:**
  1. Select a day, month, or date range in the **Library Timeline**.
  2. If exact-second spikes exist in that range, a single compact collapsed row appears (`⚠️ N exact-second spike(s) (M assets)`) with **`▾ Show Spikes`**. (If there are 0 spikes and 0 quarantined assets, nothing is rendered.)
  3. Click **`▾ Show Spikes`**, then click **`📅⚠️ Mark all N Bad Date`** and confirm.
- **Bulk spike — New / Edit v5 Story dialog:**
  1. Enter the UTC date range; the bottom **`Assets in Selected Range`** strip loads thumbnails chronologically (with **`‹ Prev`**, **`Next ›`**, **`+240`**, **`Load All (N)`**, and clickable **`DAYS:`** jump pills).
  2. If exact-second spikes exist in the range, a compact inline amber pill **`⚠️ N spike(s) (M) ▾`** appears in the strip header (collapsed by default).
  3. Click the pill to expand the list, then click **`📅⚠️ Mark all N Bad Date`** and confirm.
- **Single asset — Top Assets:**
  - Click the **`📅⚠️`** button on the right side of any asset row.

#### 3. What Quarantining Does (DB-Only & Non-Destructive)
- Writes a row to `v5_asset_date_overrides` in `media_organizer.db` (`date_status = 'incorrect_unknown'`, `reason`, `marked_at_utc`, `updated_at_utc`).
- **Never modifies** `assets.date_created_utc` or `All-Media.photoslibrary`, so Apple Photos syncs will not overwrite your quarantine marks.
- Immediately hides quarantined assets from:
  - **Top Assets** default list, summary counts, and `Next Unfeatured`
  - **Library Timeline** monthly/yearly counts (refreshes automatically via the 5-second DB poller)
  - **Timeline Detail Drawer** summary, daily breakdown, clusters, and asset list
  - **v5 Event Candidates** automatic UTC date window *(explicitly bound `v5_story_assets` remain preserved)*
  - **New / Edit v5 Story** `Assets in Selected Range` thumbnails

#### 4. Review, Restore, or Fix Later
- **View quarantined assets:** Click the amber **`📅⚠️ Bad Date: N`** pill in the **Library Timeline** header (shown whenever `N > 0`), or select the **`📅⚠️ Bad Date (N)`** filter in **Top Assets**.
- **Inspect or undo:** Quarantined ranked assets display an amber **`📅⚠️ Bad Date`** badge (hover for the stored reason, e.g. `Timestamp spike 2014-01-05 00:15:08`) and a **`↩️ Restore Date`** button to immediately return them to Top Assets and Timeline.
- **Unranked files (e.g. `.tif`, `.psd` without AI scores):** Still tracked in `v5_asset_date_overrides`, counted in the Timeline header's `Bad Date: N` total, and queryable via `GET /api/media/v5/date-overrides`.
- **Future date correction:** `v5_asset_date_overrides` already includes `corrected_utc`, `corrected_precision`, and `approximate` / `corrected` statuses for assigning real or approximate dates later without altering Apple Photos.

#### 5. Other Related v5 Story Updates
- **`➕ New Story`** always opens a blank event (and when editing an existing story from an asset, a separate `➕ New Story` button lets you switch to a blank event).
- **`🗑️ Delete`** is available directly on v5 Story popup cards and hover cards, and duplicate same-title/overlapping-date stories are blocked on both create and update.
