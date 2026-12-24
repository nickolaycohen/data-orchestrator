// ==========================================================================
// TypeScript Interfaces for Data Orchestrator Frontend & FastAPI Contracts
// ==========================================================================

export interface VolumeMount {
  name: string;
  path: string;
  mounted: boolean;
  total_gb?: number;
  used_gb?: number;
  free_gb?: number;
  pct_used?: number;
}

export interface SubmoduleInfo {
  exists: boolean;
  is_git: boolean;
  path?: string;
  branch?: string;
  commit?: string;
}

export interface SystemAlert {
  title: string;
  message: string;
  level?: string;
}

export interface SystemStatusResponse {
  mounts: VolumeMount[];
  submodules: Record<string, SubmoduleInfo>;
  alerts?: SystemAlert[];
}

export interface CleanupDevice {
  camera_model: string;
  primary_owner: string;
  owner?: string;
  is_active: boolean;
  start_date: string | null;
  end_date: string | null;
  total_files: number;
  total_gb: number;
  q1_files: number;
  q1_gb: number;
  q2_files: number;
  q2_gb: number;
  q3_files: number;
  q3_gb: number;
  q4_files: number;
  q4_gb: number;
  q1_max_score: number;
  q2_max_score: number;
  q3_max_score: number;
  reclaimable_files: number;
  reclaimable_gb: number;
  removed_files: number;
  has_actual_snapshot?: boolean;
  snapshot_folder?: string | null;
  snapshot_total_files?: number;
  snapshot_synced_at?: string | null;
  actual_low_count?: number;
  actual_low_gb?: number;
  actual_total_count?: number;
  actual_total_gb?: number;
}

export interface CleanupOwnerGroup {
  owner_name: string;
  device_count: number;
  active_device_count?: number;
  total_files: number;
  reclaimable_files: number;
  reclaimable_gb: number;
  devices: CleanupDevice[];
}

export interface CleanupDevicesResponse {
  connected: boolean;
  error?: string;
  summary: {
    total_devices: number;
    active_devices: number;
    inactive_devices: number;
    total_owners: number;
    total_reclaimable_files: number;
    total_reclaimable_gb: number;
    active_reclaimable_files: number;
    active_reclaimable_gb: number;
    total_removed_files: number;
  };
  owners: CleanupOwnerGroup[];
  devices: CleanupDevice[];
}

export interface CleanupCandidateAsset {
  asset_id: string;
  original_filename: string;
  filename?: string;
  camera_model: string;
  carrier_device?: string;
  origin_camera_model?: string;
  origin_make?: string;
  primary_owner: string;
  month: string;
  date_created_utc?: string;
  capture_timestamp: string;
  file_size_bytes: number;
  bytes?: number;
  file_size_mb: number;
  score_normalized: number;
  score_quartile: number | string;
  assigned_moment: string;
  asset_tags?: MomentTagItem[];
  last_asset_pub?: string | null;
  media_type: 'video' | 'photo';
  duration_sec: number;
  width: number;
  height: number;
  fps: number;
  notes?: string;
  duplicate_state?: number;
  is_duplicate_copy?: boolean;
  actually_on_device?: boolean;
  device_location_filename?: string | null;
  device_match_tier?: string | null;
  device_source_folder?: string | null;
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  smiling_face_count?: number;
  closed_eyes_count?: number;
  people_rank_score?: number;
}

export interface CleanupCandidatesResponse {
  connected: boolean;
  error?: string;
  camera_model: string;
  total_candidates: number;
  total_candidates_gb: number;
  q1_max_score: number;
  q2_max_score: number;
  offset: number;
  limit: number;
  candidates: CleanupCandidateAsset[];
}

export interface BatchDeviceSummary {
  coverage_percent: number;
  active_family_count: number;
  matched_family_count: number;
  matched_family_devices: Array<{
    camera_model: string;
    owner_name: string;
    count: number;
  }>;
  missing_family_devices: Array<{
    camera_model: string;
    owner_name: string;
  }>;
  other_devices: Array<{
    camera_model: string;
    owner_name?: string | null;
    count: number;
  }>;
  other_assets_count: number;
}

export interface AppleMonthSelectionStatus {
  expected_album: string;
  exists: boolean;
  has_assets: boolean;
  asset_count: number;
  matched_album_name?: string | null;
  batch_selected_count?: number;
  ready: boolean;
  status: 'ready' | 'empty' | 'missing';
}

export interface PlannerBatchCandidate {
  month: string;
  status_code: string;
  status_name?: string;
  total_assets: number;
  fav_assets?: number;
  is_bypassed?: boolean;
  elapsed_days?: number | null;
  in_queue?: boolean;
  next_step: string;
  month_selection?: AppleMonthSelectionStatus;
  device_summary?: BatchDeviceSummary | null;
}

export interface GroupingRuleItem {
  id: string;
  priority: number;
  name: string;
  description: string;
  enabled: boolean;
  cluster_count: number;
  asset_count: number;
}

export interface GroupingRulesState {
  rules: GroupingRuleItem[];
  refused_clusters: string[];
  custom_split_groups?: string[];
  ungrouped_count?: number;
}

export interface PlannerUnassignedCluster {
  orig_rank: number;
  folder: string;
  group_type: string;
  rule_id?: string;
  rule_label?: string;
  rule_reason?: string;
  refused_from_group?: string | null;
  asset_count: number;
  duplicate_copy_count?: number;
  score_span: string;
  max_score: number;
  min_score: number;
  months: string;
  assets: CleanupCandidateAsset[];
}

export interface MonthIngestionUnlockInfo {
  unlocked: boolean;
  pending_months: string[];
  target_month: string;
  latest_ingested_month?: string | null;
  last_complete_month: string;
  active_devices: string[];
}

export interface PlannerModeB {
  status_breakdown: Record<string, { name: string; count: number; assets: number }>;
  active_queue: Array<{
    month: string;
    status: string;
    total_assets: number;
    status_code: string;
    status_name: string;
  }>;
  month_ingestion_unlock?: MonthIngestionUnlockInfo | null;
  manual_400_candidates: PlannerBatchCandidate[];
  pipeline_500_candidates: PlannerBatchCandidate[];
  pipeline_000_candidates: PlannerBatchCandidate[];
  total_000_batches: number;
  primary_suggestion: {
    type: string;
    headline: string;
    detail: string;
    recommended_month: string;
    secondary?: string | null;
  } | null;
}

export interface ThresholdDriverInfo {
  folder: string;
  position: number;
  asset_id: string;
  filename: string;
  score: number;
  unique_count: number;
  asset_count: number;
  rule_id: string;
}

export interface PlannerModeM {
  threshold: {
    historical_min: number;
    current: number;
    aligned: boolean;
    unassigned_above_count?: number;
    proposed_folders_count?: number;
    last_checked_utc?: string | null;
    driver?: ThresholdDriverInfo | null;
  };
  stage_counts: {
    M400: number;
    M450: number;
    M500: number;
    total_moments: number;
    published_moments_total?: number;
    published_untagged_total?: number;
    published_assets_total: number;
    top_published?: { moment_name: string; avg_score: number } | null;
  };
  needs_sync_moments: Array<{
    moment_name: string;
    stage: string;
    assets: number;
    rank_score: number;
    action: string;
  }>;
  actionable_recommendations: Array<{
    rank: number;
    moment_name: string;
    avg_score: number;
    files: number;
    curated: number;
    published: string;
    action: string;
    details: string;
    display_stage?: string;
    to_be_curated_exists?: boolean;
    to_be_curated_count?: number;
    to_be_curated_str?: string;
    curated_str?: string;
    published_str?: string;
    can_publish_str?: string;
    is_tagged?: boolean;
    paradigm_confirmed?: boolean;
    tag_summary?: string;
  }>;
  disjoint_recommendations: Array<{
    moment_name: string;
    avg_score: number;
    files: number;
    curated: number;
    published: string;
    action: string;
    details: string;
    suggested_target?: string;
    asset_ids?: string[];
    is_tagged?: boolean;
    paradigm_confirmed?: boolean;
    tag_summary?: string;
  }>;
  unassigned_total_assets: number;
  unassigned_total_clusters: number;
  unassigned_clusters: PlannerUnassignedCluster[];
  grouping_rules?: GroupingRulesState;
  cli_step2_sim?: CliStep2Simulation | null;
}

export interface CliStep2ConsoleMomentRow {
  no: number;
  moment_name: string;
  display_stage: string;
  rank_score: number;
  avg_score: number;
  min_score: number;
  max_score: number;
  total_qualified: number;
  proposed_count: number;
  curated_count: number;
  assets_display: number;
  pub_count: number;
  pub_avg_str: string;
  pub_range_str: string;
  to_be_curated_exists: boolean;
  to_be_curated_count: number;
  to_be_curated_str: string;
  curated_str: string;
  published_str: string;
  can_publish_str: string;
  last_pub_str: string;
  needs_update: boolean;
}

export interface CliStep2PendingPublishingRow {
  moment_name: string;
  display_stage: string;
  avg_proposed: number;
  curated: number;
  published: number;
  pending: number;
  propose: number;
  propose_str: string;
  can_publish_str: string;
  can_publish_ok: boolean;
  to_be_curated_exists: boolean;
  to_be_curated_count: number;
  total_qualified: number;
  proposed_scores: number[];
  proposed_filenames: string[];
}

export interface CliStep2Simulation {
  gate: 'threshold_unaligned' | 'auto_option_2_export' | 'pending_curation_m200_m300' | 'unlocked_publishing_candidates';
  gate_label: string;
  has_pending_curation: boolean;
  all_needs_folder: boolean;
  threshold_aligned: boolean;
  lacie_mounted: boolean;
  table_title: string;
  next_prompt: string;
  counts: {
    ranked_total: number;
    console_total: number;
    needs_update: number;
    up_to_date: number;
    needs_sync_option1: number;
    m100: number;
    m200: number;
    m300: number;
    publishable_tbc: number;
    publishable_clean: number;
    pending_curation: number;
    pending_cooldown: number;
    disjoint_pending: number;
    publishable_tbc_total?: number;
    publishable_clean_total?: number;
    pending_curation_total?: number;
    pending_cooldown_total?: number;
    disjoint_pending_total?: number;
  };
  console_moments: CliStep2ConsoleMomentRow[];
  pending_publishing: {
    publishable_tbc: CliStep2PendingPublishingRow[];
    publishable_clean: CliStep2PendingPublishingRow[];
    pending_curation: CliStep2PendingPublishingRow[];
    pending_cooldown: CliStep2PendingPublishingRow[];
    disjoint: CliStep2PendingPublishingRow[];
  };
}

export interface PlannerOverviewResponse {
  connected: boolean;
  error?: string;
  mode?: string;
  mode_b?: PlannerModeB | null;
  mode_m?: PlannerModeM | null;
}

export interface ModeMDedupDuplicate {
  duplicate_asset_id: string;
  duplicate_filename: string;
  duplicate_ext: string;
  duplicate_score: number;
  duplicate_size_bytes: number;
  duplicate_size_mb: number;
  duplicate_resolution: string;
  duplicate_date: string;
  duplicate_month: string;
  keeper_asset_id: string;
  keeper_filename: string;
  keeper_ext: string;
  keeper_score: number;
  keeper_size_bytes: number;
  keeper_size_mb: number;
  keeper_resolution: string;
  keeper_date: string;
  keeper_moment: string | null;
  match_tier: string;
  hamming_distance: number | null;
  similarity_pct: number | null;
}

export interface ModeMDedupPreviewResponse {
  ok: boolean;
  error?: string;
  threshold: number;
  scanned_unassigned: number;
  pool_size: number;
  duplicate_count: number;
  reclaimable_bytes: number;
  duration_sec: number;
  has_imagehash: boolean;
  newly_hashed?: number;
  duplicates: ModeMDedupDuplicate[];
}

export interface ModeMDedupApplyResponse {
  ok: boolean;
  requested: number;
  photos_added: number;
  db_updated: number;
  ignore_album_path?: string;
  errors?: string[];
  error?: string;
}

export interface MemoriesFolderItem {
  album_pk: number;
  album_name: string;
  parent_folder_pk: number | null;
  parent_folder_name: string;
  full_path: string;
  is_folder: boolean;
  depth: number;
  asset_count: number;
  synced_at_utc: string;
  memory_stage: string | null;
  curated_count: number;
  published_count: number;
  is_tagged?: boolean;
  paradigm_confirmed?: boolean;
  tag_summary?: string;
}

export interface MemoriesFoldersResponse {
  connected: boolean;
  error?: string;
  source?: string;
  synced_at_utc?: string | null;
  scope?: string;
  total?: number;
  returned?: number;
  scope_counts?: {
    moments?: number;
    curated?: number;
    published?: number;
    to_be_curated?: number;
    folders?: number;
    all?: number;
  };
  items: MemoriesFolderItem[];
}

export interface CreateMomentResponse {
  ok: boolean;
  error?: string;
  db_error?: string;
  action?: string;
  album_pk?: number;
  moment_name?: string;
  parent_folder?: string;
  full_path?: string;
  requested_assets?: number;
  photos_added?: number;
  db_inserted_assets?: number;
  db_updated_assets?: number;
  ignored_photos_added?: number;
  ignored_db_updated?: number;
}

export interface PublishMomentAssetItem {
  asset_id: string;
  filename: string;
  score: number;
  media_type: 'photo' | 'video';
  local_files?: string[];
  date_created_utc?: string;
  file_size_bytes?: number;
  duration?: number;
  width?: number;
  height?: number;
  camera_model?: string;
  primary_owner?: string;
  asset_tags?: MomentTagItem[];
}

export interface PublishMomentInfoResponse {
  ok: boolean;
  error?: string;
  moment_name?: string;
  memory_stage?: string;
  shutterfly_url?: string;
  youtube_url?: string;
  legacy_shutterfly_conflict?: boolean;
  legacy_shutterfly_url?: string;
  legacy_shutterfly_renamed_album?: string;
  legacy_published_count?: number;
  archived_shutterfly_url?: string;
  curated_count?: number;
  published_count?: number;
  unpublished_count?: number;
  target_batch_size?: number;
  curated_dir?: string;
  curated_dir_exists?: boolean;
  published_dir?: string;
  published_dir_exists?: boolean;
  pub_rec_dir?: string;
  pub_rec_dir_exists?: boolean;
  pub_rec_sync?: {
    synced?: boolean;
    copied?: number;
    removed?: number;
    removed_folder?: boolean;
    reason?: string;
    expected_files?: string[];
  };
  assets?: PublishMomentAssetItem[];
  skip_publishing_moved?: number;
  skip_publishing_error?: string;
}

export interface PublishMomentResponse {
  ok: boolean;
  error?: string;
  moment_name?: string;
  inserted_count?: number;
  skipped_count?: number;
  skip_publishing_moved?: number;
  skip_publishing_error?: string;
  photos_count?: number;
  videos_count?: number;
  total_published?: number;
  curated_total?: number;
  new_stage?: string;
  shutterfly_url?: string;
  youtube_url?: string;
  legacy_shutterfly_conflict?: boolean;
  legacy_shutterfly_url?: string;
  legacy_shutterfly_renamed_album?: string;
  legacy_published_count?: number;
  archived_shutterfly_url?: string;
  published_folder_move?: {
    ok?: boolean;
    target_album_path?: string;
    curated_album_removed?: boolean;
    remaining_in_curated?: number;
    lacie_published_dir?: string;
    lacie_moved_files?: number;
    lacie_curated_removed?: boolean;
    photos_warning?: string | null;
  };
  pub_rec_sync?: {
    synced?: boolean;
    copied?: number;
    removed?: number;
    removed_folder?: boolean;
    pub_rec_dir?: string;
  };
}

export interface ArchiveLegacyShutterflyResponse {
  ok: boolean;
  error?: string;
  moment_name?: string;
  archived_moment_name?: string;
  archived_shutterfly_url?: string;
  moved_publications_count?: number;
}

export interface RemoveMomentAssetsResponse {
  ok: boolean;
  error?: string;
  moment_name?: string;
  removed_count?: number;
  remaining_count?: number;
  restored_moments?: Record<string, number>;
  unassigned_count?: number;
  photos_warning?: string | null;
}

export interface PhotosUploadProgressResponse {
  ok: boolean;
  active: boolean;
  phase: string;
  operation: string;
  lock_held: boolean;
  lock_status_note: string;
  total_requested: number;
  already_in_library: number;
  to_upload_total: number;
  staged_count: number;
  uploaded_count: number;
  processed_count: number;
  phase_total: number;
  percent: number;
  elapsed_sec: number;
  rate_per_sec?: number | null;
  eta_sec?: number | null;
  current_item?: string;
  message?: string;
}

export interface DisjointDetailAsset {
  asset_id: string;
  original_filename: string;
  score_normalized: number;
  date_created_utc: string;
  month: string;
  media_type: 'photo' | 'video';
  duration: number;
  width: number;
  height: number;
  file_size_bytes: number;
  camera_model: string;
  primary_owner: string;
  qualified: boolean;
  in_organizer_curated?: boolean;
  is_duplicate_copy?: boolean;
  duplicate_keeper_id?: string;
  duplicate_keeper_filename?: string;
  duplicate_keeper_moment?: string;
  duplicate_match_tier?: string;
  duplicate_similarity_pct?: number;
  duplicate_enrichment_flags?: string[];
  asset_tags?: MomentTagItem[];
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  smiling_face_count?: number;
  closed_eyes_count?: number;
  people_rank_score?: number;
}

export interface MomentTagItem {
  category: 'activity' | 'location' | 'people' | 'when' | 'family_member' | 'featured';
  tag_value: string;
  include_in_name: boolean;
  tagged_asset_count?: number;
  db_asset_count?: number;
  db_moment_count?: number;
}

export interface MomentTagSessionSummary {
  session_id: number;
  moment_name: string;
  apply_to_folder_name: boolean;
  composed_name?: string;
  asset_count: number;
  created_at_utc: string;
  metadata_summary?: string;
}

export interface DisjointNameSuggestion {
  activity: string;
  location: string;
  people: string;
  when: string;
  family_members?: string[];
  family_member_pool?: string[];
  suggested_name: string;
  location_candidates?: string[];
  people_candidates?: Array<{ name: string; short_name: string; count: number }>;
}

export interface TagCatalogItem {
  tag_value: string;
  assets: number;
  moments: number;
}

export interface DisjointDetailResponse {
  ok: boolean;
  error?: string;
  moment_name?: string;
  historical_min?: number;
  suggested_target?: string;
  has_subevents?: boolean;
  bypass_log_rule?: boolean;
  parent_moment_name?: string;
  assets?: DisjointDetailAsset[];
  albums_present?: Array<{ parent: string; asset_count: number; full_path: string }>;
  name_suggestion?: DisjointNameSuggestion;
  saved_tags?: MomentTagItem[];
  last_tag_session?: MomentTagSessionSummary | null;
  tag_db_counts?: Record<string, { assets: number; moments: number }>;
  tag_catalog_by_category?: Record<string, TagCatalogItem[]>;
  metadata_summary?: string;
  metadata_struct?: Record<string, any>;
  moment_tagging_paradigm?: string;
  existing_albums?: Array<{ album_name: string; parent_folder_name: string; asset_count: number }>;
  nearby_candidates?: Array<{
    moment_name: string;
    qualified_count: number;
    rel_label: string;
    is_suggested: boolean;
  }>;
}

export interface SaveMomentTagsResponse {
  ok: boolean;
  error?: string;
  session_id?: number;
  moment_name?: string;
  apply_to_folder_name?: boolean;
  composed_name?: string;
  tags_saved?: number;
  assets_tagged?: number;
  merged_existing_count?: number;
  removed_count?: number;
  saved_tags?: MomentTagItem[];
  created_at_utc?: string;
  tag_db_counts?: Record<string, { assets: number; moments: number }>;
  tag_catalog_by_category?: Record<string, TagCatalogItem[]>;
  metadata_summary?: string;
  metadata_struct?: Record<string, any>;
  moment_tags_union?: MomentTagItem[];
  moment_paradigm_confirmed?: boolean;
}

export interface TagLookupAssetItem {
  asset_id: string;
  original_filename: string;
  moment_name: string;
  category: string;
  tag_value: string;
  score_normalized: number;
  date_created_utc: string;
  media_type: 'photo' | 'video';
  is_current: boolean;
}

export interface TagLookupResponse {
  ok: boolean;
  error?: string;
  tag_value?: string;
  category?: string;
  total_assets?: number;
  total_moments?: number;
  moments?: Array<{
    moment_name: string;
    asset_count: number;
    max_score: number;
    is_current: boolean;
  }>;
  assets?: TagLookupAssetItem[];
}

export interface SearchMomentItem {
  moment_name: string;
  total_count: number;
  qualified_count: number;
  rel_label: string;
  min_date: string;
  saved_tags_count: number;
}

export interface SearchMomentsResponse {
  ok: boolean;
  error?: string;
  moments?: SearchMomentItem[];
  total_matched?: number;
}

export interface MomentAssetsPreviewResponse {
  ok: boolean;
  error?: string;
  moment_name?: string;
  historical_min?: number;
  assets?: DisjointDetailAsset[];
  albums_present?: Array<{ parent: string; asset_count: number; full_path: string }>;
  name_suggestion?: DisjointNameSuggestion;
  saved_tags?: MomentTagItem[];
  last_tag_session?: MomentTagSessionSummary | null;
  tag_db_counts?: Record<string, { assets: number; moments: number }>;
  tag_catalog_by_category?: Record<string, TagCatalogItem[]>;
  metadata_summary?: string;
  metadata_struct?: Record<string, any>;
  moment_tags_union?: MomentTagItem[];
  moment_paradigm_confirmed?: boolean;
}

export interface ResolveDisjointResponse {
  ok: boolean;
  error?: string;
  action?: string;
  source_moment?: string;
  combined_moments?: string[];
  target_moment?: string;
  target_parent?: string;
  photos_added?: number;
  albums_deleted?: number;
  db_updated?: number;
  tag_session_id?: number | null;
  tags_applied?: number;
  moment_tags_union?: MomentTagItem[];
  moment_paradigm_confirmed?: boolean;
}

export interface MonthSelectionDetailAsset {
  asset_id: string;
  original_filename: string;
  date_created_utc: string;
  score_normalized: number;
  month: string;
}

export interface LivePhotosMonthSelectionCheck {
  checked: boolean;
  exists: boolean;
  count: number;
  matched_name?: string | null;
  error?: string | null;
}

export interface AppleMonthSelectionDetailResponse {
  ok: boolean;
  error?: string;
  month: string;
  status_code: string;
  is_bypassed: boolean;
  in_queue: boolean;
  batch_assets_count: number;
  db_synced_at_utc?: string | null;
  expected_path: string;
  month_selection: AppleMonthSelectionStatus;
  assets: MonthSelectionDetailAsset[];
  live_photos_app?: LivePhotosMonthSelectionCheck | null;
}

export interface UnifiedGroupingBatchSummary {
  month: string;
  status_code: string;
  count: number;
}

export interface UnifiedGroupingPhotosFolder {
  album_name?: string;
  parent_folder: string;
  full_path: string;
  asset_count: number;
  library_scope?: 'organizer' | 'all_media';
  in_photos_library?: boolean;
}

export interface OrganizerTargetFolderRef {
  album_name: string;
  parent_folder: string;
  full_path: string;
  matched_count: number;
}

export interface SourceAllMediaFolderRef {
  album_name: string;
  parent_folder: string;
  full_path: string;
  matched_count: number;
  source_total_count: number;
  all_migrated: boolean;
}

export interface PhotosLibrariesStatus {
  ok: boolean;
  source_library_path: string;
  source_online: boolean;
  organizer_library_path: string;
  organizer_exists: boolean;
  photos_running: boolean;
  active_photos_library: string;
  organizer_active_in_photos: boolean;
  all_media_open_in_photos: boolean;
  mapped_assets_count: number;
  organizer_albums_count: number;
  unalbumed_non_fav_count?: number;
  unalbumed_non_fav_bytes?: number;
}

export interface PruneUnalbumedAssetItem {
  organizer_uuid: string;
  source_asset_id?: string | null;
  original_filename: string;
  date_created_utc: string;
  added_to_organizer_utc?: string;
  days_in_organizer?: number;
  file_size_bytes: number;
  media_type: 'photo' | 'video';
  duration: number;
  backed_in_all_media: boolean;
  moment_name: string;
  score_normalized: number;
  recognized_people?: string;
  is_people_recognized?: boolean;
  is_featured_in_organizer?: boolean;
}

export interface PruneUnalbumedPreviewResponse {
  ok: boolean;
  error?: string;
  organizer_library_path?: string;
  summary?: {
    total_active: number;
    in_albums_count: number;
    favorites_protected: number;
    people_selection_count: number;
    historical_featured_count: number;
    prunable_count: number;
    prunable_bytes: number;
    backed_count: number;
    local_only_count: number;
    people_recognized_count?: number;
    featured_ai_count?: number;
    harvested_people_total?: number;
    harvested_featured_total?: number;
  };
  assets?: PruneUnalbumedAssetItem[];
}

export interface PruneUnalbumedExecuteResponse {
  ok: boolean;
  error?: string;
  deleted_count?: number;
  staged_count?: number;
  album_name?: string;
  skipped_protected_count?: number;
  freed_bytes?: number;
  errors?: string[];
  message?: string;
}

export interface UnifiedGroupingPreviewAsset {
  asset_id: string;
  filename: string;
  score: number;
  media_type: 'photo' | 'video';
  is_curated?: boolean;
  is_published?: boolean;
}

export interface UnifiedGroupingAssetItem {
  asset_id: string;
  original_filename: string;
  score_normalized: number;
  qualified: boolean;
  date_created_utc: string;
  month: string;
  batch_status: string;
  media_type: 'photo' | 'video';
  duration?: number;
  width?: number;
  height?: number;
  file_size_bytes?: number;
  camera_model?: string;
  primary_owner?: string;
  is_duplicate_copy?: boolean;
  duplicate_keeper_filename?: string;
  duplicate_keeper_moment?: string;
  in_moments?: boolean;
  in_to_be_curated?: boolean;
  in_curated?: boolean;
  in_published_folder?: boolean;
  is_published?: boolean;
  in_organizer_library?: boolean;
  organizer_folders?: string[];
  asset_tags?: MomentTagItem[];
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  smiling_face_count?: number;
  closed_eyes_count?: number;
  people_rank_score?: number;
}

export interface ProposedPublishPreviewItem {
  filename: string;
  score: number;
}

export interface UnifiedGroupingItem {
  grouping_id: string;
  kind: 'moment' | 'unassigned';
  name: string;
  moment_status: string;
  status_detail: string;
  rule_id?: string;
  rule_reason?: string;
  is_disjoint: boolean;
  is_duplicate_group?: boolean;
  is_deduped_group?: boolean;
  duplicate_of_moment?: string;
  has_subevents?: boolean;
  parent_moment_name?: string;
  unsplit_assets_count?: number;
  subevents?: Array<{
    name: string;
    moment_status: string;
    total_assets: number;
    curated_count: number;
    published_count: number;
    avg_score: number;
  }>;
  manually_curated?: boolean;
  is_personal_album?: boolean;
  pipeline_version?: 'v1' | 'v2' | 'v3' | 'v4' | 'personal' | null;
  featured_kind?: 'asset' | 'moment' | 'both' | null;
  personal_count?: number;
  personal_album?: string | null;
  personal_status?: 'queued' | 'exported' | 'imported' | null;
  creators?: string[];
  creator_counts?: Record<string, number>;
  shared_with?: string[];
  pipeline_label?: string | null;
  curation_matches_log?: boolean;
  bypass_log_rule?: boolean;
  curation_mismatch_count?: number;
  can_publish_str: string;
  can_publish_ok: boolean;
  pending_publish_count?: number;
  propose_next_count?: number;
  propose_next_str?: string;
  proposed_publish_preview?: ProposedPublishPreviewItem[];
  parent_folders: string[];
  photos_folders?: UnifiedGroupingPhotosFolder[];
  organizer_target_folders?: OrganizerTargetFolderRef[];
  source_all_media_folders?: SourceAllMediaFolderRef[];
  in_organizer_library?: boolean;
  organizer_mapped_count?: number;
  curated_folder_exists?: boolean;
  published_folder_exists?: boolean;
  pub_rec_folder_exists?: boolean;
  total_assets: number;
  event_total_assets?: number;
  expected_curated_count?: number;
  expected_curated_ln?: number;
  qualified_assets: number;
  unique_count: number;
  curated_count: number;
  to_be_curated_count: number;
  published_count: number;
  shutterfly_count?: number;
  youtube_count?: number;
  shutterfly_url?: string;
  youtube_url?: string;
  published_at_local?: string;
  duplicate_count: number;
  avg_score: number;
  curated_avg_score?: number;
  featured_count?: number;
  featured_avg_score?: number;
  featured_min_score?: number;
  featured_max_score?: number;
  qualified_avg_score: number;
  min_score: number;
  max_score: number;
  rank_score: number;
  earliest_date: string;
  date_range: string;
  batches: UnifiedGroupingBatchSummary[];
  is_tagged: boolean;
  paradigm_confirmed: boolean;
  tag_summary: string;
  asset_filenames?: string[];
  asset_ids?: string[];
  preview_assets: UnifiedGroupingPreviewAsset[];
  inline_assets?: UnifiedGroupingAssetItem[];
}

export interface SubeventSectionAssetItem {
  asset_id: string;
  original_filename: string;
  score_normalized: number;
  qualified: boolean;
  date_created_utc: string;
  month: string;
  media_type: 'photo' | 'video';
  duration: number;
  file_size_bytes: number;
  camera_model: string;
  primary_owner: string;
  location_label?: string;
  is_duplicate_copy?: boolean;
  duplicate_keeper_filename?: string;
  already_in_subevent?: string;
  duplicate_enrichment_flags?: string[];
  asset_tags?: MomentTagItem[];
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  smiling_face_count?: number;
  closed_eyes_count?: number;
  people_rank_score?: number;
}

export interface SubeventSuggestionSection {
  section_id: string;
  index: number;
  title: string;
  basis_label: string;
  location_hint?: string;
  date_label: string;
  time_of_day?: string;
  time_range: string;
  total_assets: number;
  unique_assets: number;
  qualified_assets: number;
  unsplit_assets: number;
  assigned_subevents: string[];
  avg_score: number;
  qualified_avg_score: number;
  min_score: number;
  max_score: number;
  rank_score: number;
  expected_curated_count: number;
  expected_curated_ln: number;
  has_parent_peak_asset: boolean;
  peak_asset_id: string;
  peak_asset_filename: string;
  peak_asset_score: number;
  assets: SubeventSectionAssetItem[];
}

export interface SubeventSuggestionsResponse {
  ok: boolean;
  error?: string;
  moment_name: string;
  granularity: 'auto' | '1h' | '4h' | 'day';
  historical_min: number;
  total_assets: number;
  unsplit_assets: number;
  organizer_album_exists?: boolean;
  parent_peak_asset?: {
    asset_id: string;
    filename: string;
    score: number;
  };
  parent_saved_tags?: MomentTagItem[];
  family_member_pool?: string[];
  tag_db_counts?: Record<string, { assets: number; moments: number }>;
  tag_catalog_by_category?: Record<string, TagCatalogItem[]>;
  existing_subevents?: Array<{
    subevent_name: string;
    moment_status: string;
    curated_count: number;
    total_assets: number;
  }>;
  sections: SubeventSuggestionSection[];
}

export interface CreateSubeventResponse {
  ok: boolean;
  error?: string;
  library_target?: string;
  parent_moment?: string;
  subevent_name?: string;
  full_path?: string;
  asset_count?: number;
  photos_added?: number;
  newly_imported?: number;
  expected_curated_count?: number;
  expected_curated_ln?: number;
  tags_saved?: number;
}

export interface AllGroupingsResponse {
  ok: boolean;
  error?: string;
  cache_version?: string;
  historical_min: number;
  total_groupings: number;
  moments_count: number;
  unassigned_count: number;
  in_organizer_count?: number;
  total_assets: number;
  overall_avg_score: number;
  by_status: Record<string, number>;
  library_status?: PhotosLibrariesStatus;
  available_creators?: string[];
  groupings: UnifiedGroupingItem[];
}

export interface FaceRankedPersonDetail {
  name: string;
  confidence: number;
  manual_verified: boolean;
}

export interface FaceRankedAssetItem {
  rank: number;
  asset_id: string;
  original_filename: string;
  score_normalized: number;
  people_rank_score: number;
  date_created_utc: string;
  month: string;
  device: string;
  moment_name: string;
  face_count: number;
  named_face_count: number;
  recognized_people: string[];
  matched_people_details: FaceRankedPersonDetail[];
  avg_face_quality: number;
  scanned_at_utc: string;
  has_faces: boolean;
  width?: number;
  height?: number;
  orientation?: 'portrait' | 'landscape' | 'square' | 'unknown';
  shutterfly_url?: string;
  shutterfly_scope?: 'asset' | 'moment' | '';
  shutterfly_label?: string;
  v5_stories?: V5StoryBadge[];
  v5_matching_events?: V5MatchingEventItem[];
  bad_date_status?: string | null;
  bad_date_reason?: string | null;
}

export interface FaceRankedAssetsResponse {
  ok: boolean;
  error?: string;
  scanned_total: number;
  with_faces_total: number;
  named_total: number;
  unnamed_total: number;
  filtered_total: number;
  limit: number;
  offset: number;
  people_counts: Array<{ name: string; count: number }>;
  items: FaceRankedAssetItem[];
}

export interface GroupingAssetsResponse {
  ok: boolean;
  error?: string;
  moment_name: string;
  historical_min: number;
  assets: UnifiedGroupingAssetItem[];
}

export interface TimeframeDeviceSummary {
  device_key: string;
  label: string;
  owner_name: string;
  camera_model: string;
  total_count: number;
  qualified_count: number;
  other_count: number;
  moments_seen: string[];
}

export interface TimeframeDeviceAssetItem {
  asset_id: string;
  original_filename: string;
  score_normalized: number;
  qualified: boolean;
  date_created_utc: string;
  media_type: 'photo' | 'video';
  duration: number;
  file_size_bytes: number;
  camera_model: string;
  owner_name: string;
  device_key: string;
  assigned_moment: string;
  in_source: boolean;
  is_excluded: boolean;
  asset_tags: MomentTagItem[];
}

export interface TimeframeDevicesResponse {
  ok: boolean;
  error?: string;
  window_label: string;
  window_days: number;
  total_assets: number;
  devices: TimeframeDeviceSummary[];
  naming_hints: {
    locations: string[];
    people: string[];
    family_owners: string[];
    activities: string[];
    moments: Array<{ moment_name: string; count: number }>;
  };
  assets: TimeframeDeviceAssetItem[];
}

export interface V5MatchingEventItem {
  story_id: number;
  title: string;
  story_kind: 'event';
  date_min: string;
  date_max: string;
}

export interface TopRatedAssetStatusItem {
  rank: number;
  score_rank?: number;
  people_rank?: number;
  asset_id: string;
  umbrella_event?: string | null;
  media_organizer_folders?: string | null;
  organizer_moment_status?: string | null;
  original_filename: string;
  score_normalized: number;
  people_rank_score?: number;
  date_created_utc: string;
  month: string;
  device: string;
  moment_name?: string | null;
  subevent?: string | null;
  curated_album?: string | null;
  organizer_moment_name?: string | null;
  organizer_asset_uuid?: string | null;
  pipeline_version?: 'v1' | 'v2' | 'v3' | 'v4' | 'personal' | null;
  featured_kind?: 'asset' | 'moment' | 'both' | null;
  creators?: string[];
  creator_counts?: Record<string, number>;
  shared_with?: string[];
  pipeline_label?: string | null;
  featured_folders?: string[];
  asset_featured_tags?: string[];
  personal_album?: string | null;
  personal_status?: 'queued' | 'exported' | 'imported' | null;
  face_scanned?: boolean;
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  matched_people_details?: FaceRankedPersonDetail[];
  avg_face_quality?: number;
  has_faces?: boolean;
  width?: number;
  height?: number;
  orientation?: 'portrait' | 'landscape' | 'square' | 'unknown';
  shutterfly_url?: string;
  shutterfly_scope?: 'asset' | 'moment' | '';
  shutterfly_label?: string;
  v5_stories?: V5StoryBadge[];
  v5_matching_events?: V5MatchingEventItem[];
  duplicate_count?: number;
  duplicate_asset_ids?: string[];
  duplicate_filenames?: string[];
  bad_date_status?: string | null;
  bad_date_reason?: string | null;
}

export interface NextUnfeaturedAssetSummary {
  rank: number;
  asset_id: string;
  original_filename: string;
  score_normalized: number;
  people_rank_score?: number;
  has_faces?: boolean;
  recognized_people?: string[];
  moment_name?: string | null;
  pipeline_version?: 'v1' | 'v2' | 'v3' | 'v4' | 'personal' | null;
  pipeline_label?: string | null;
  featured_folders?: string[];
}

export interface TopRatedAssetsResponse {
  ok: boolean;
  error?: string;
  sort_by?: 'score' | 'people';
  people_counts?: Array<{ name: string; count: number }>;
  summary?: {
    total_ranked: number;
    assigned_count: number;
    unassigned_count: number;
    subevent_count: number;
    umbrella_only_count: number;
    personal_count?: number;
    bad_date_count?: number;
    total_bad_date_count?: number;
    collapsed_duplicates_count?: number;
    scanned_total?: number;
    with_faces_total?: number;
    named_total?: number;
    unnamed_total?: number;
    filtered_total: number;
    next_unfeatured_asset?: NextUnfeaturedAssetSummary | null;
  };
  limit?: number;
  offset?: number;
  assets?: TopRatedAssetStatusItem[];
}

export interface V5StoryBadge {
  story_id: number;
  title: string;
  story_kind: 'theme' | 'milestone' | 'umbrella' | 'event';
  timeline_significance: 'low' | 'medium' | 'high';
  binding_role: 'example' | 'featured' | 'curated' | 'include' | 'exclude';
  asset_when_label?: string;
  asset_detail?: string;
}

export interface V5StorySlot {
  slot_type: string;
  slot_value: string;
  sort_order?: number;
}

export interface V5DeviceFilterEntry {
  owner_name: string;
  camera_model: string;
}

export interface V5StoryItem {
  story_id: number;
  parent_story_id: number | null;
  since_milestone_id: number | null;
  story_kind: 'theme' | 'milestone' | 'umbrella' | 'event';
  timeline_significance: 'low' | 'medium' | 'high';
  title: string;
  narrative_template: string;
  story_prose: string;
  start_utc: string | null;
  end_utc: string | null;
  anchor_utc: string | null;
  date_precision: 'exact' | 'day' | 'month' | 'season' | 'year';
  device_filter: V5DeviceFilterEntry[];
  curation_rules: Record<string, any>;
  created_at_utc: string;
  updated_at_utc: string;
  slots?: V5StorySlot[];
  rendered_story?: string;
  rendered_story_marked?: string;
  bound_assets_count?: number;
  featured_count?: number;
  cover_asset_id?: string;
  date_min?: string;
  date_max?: string;
  parent_title?: string;
  since_milestone_title?: string;
  in_period_assets?: Array<{
    asset_id: string;
    original_filename: string;
    date_created_utc: string;
    binding_role: string;
    asset_when_label: string;
    asset_detail: string;
  }>;
}

export interface V5StoryAssetBinding {
  story_id: number;
  story_title?: string;
  story_kind?: 'theme' | 'milestone' | 'umbrella' | 'event';
  timeline_significance?: 'low' | 'medium' | 'high';
  asset_id?: string;
  original_filename?: string;
  date_created_utc?: string;
  binding_role: 'example' | 'featured' | 'curated' | 'include' | 'exclude';
  asset_when_label: string;
  asset_detail: string;
  rendered_story_override: string;
  rendered_story: string;
  rendered_story_marked: string;
  selection_provenance: Record<string, any>;
  start_utc?: string | null;
  end_utc?: string | null;
}

export interface V5AssetStoriesResponse {
  ok: boolean;
  error?: string;
  asset: {
    asset_id: string;
    original_filename: string;
    date_created_utc: string;
    camera_model: string;
    owner_name: string;
    aesthetic_score: number;
    default_when_label: string;
    detected_people: string[];
  };
  bindings: V5StoryAssetBinding[];
  suggested_events: V5StoryItem[];
  suggested_themes: V5StoryItem[];
  all_stories: V5StoryItem[];
  all_milestones: V5StoryItem[];
}

export interface V5StoryCandidateItem {
  asset_id: string;
  original_filename: string;
  date_created_utc: string;
  camera_model: string;
  owner_name: string;
  score_normalized: number;
  media_type?: 'photo' | 'video';
  source: string;
  binding_role: string | null;
  asset_when_label: string;
  asset_detail: string;
  rendered_story?: string;
  v5_stories?: V5StoryBadge[];
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  people_rank_score?: number;
  stack_id?: string;
  stack_size?: number;
  stack_bound_count?: number;
  stack_featured_count?: number;
  similarity_pct?: number;
  similarity_distance?: number;
  stack_members?: V5StoryCandidateItem[];
}

export interface V5RangePreviewAssetItem {
  asset_id: string;
  original_filename: string;
  date_created_utc: string;
  camera_model: string;
  owner_name: string;
  score_normalized: number;
  media_type?: 'photo' | 'video';
  has_gps?: boolean;
}

export interface V5GisClusterItem {
  lat: number;
  lon: number;
  asset_count: number;
  sample_asset_ids: string[];
  sample_filenames: string[];
  date_min: string;
  date_max: string;
  primary_label: string;
  address: string;
  city: string;
  state: string;
  country: string;
  country_code: string;
  is_home: boolean;
  has_reverse_geo: boolean;
  place_suggestions: string[];
  apple_maps_url: string;
  google_maps_url: string;
  osm_url: string;
}

export interface V5GisLookupResponse {
  ok: boolean;
  error?: string;
  scope: 'selection' | 'range' | 'empty';
  total_assets: number;
  with_gps_count: number;
  without_gps_count: number;
  clusters: V5GisClusterItem[];
  bounds: {
    min_lat: number;
    max_lat: number;
    min_lon: number;
    max_lon: number;
  } | null;
  place_suggestions: string[];
}

export interface V5TimestampSpikeItem {
  minute_utc: string;
  asset_count: number;
  camera_count: number;
  sample_filenames: string[];
  asset_ids: string[];
}

export interface V5RangePreviewResponse {
  ok: boolean;
  error?: string;
  start_utc: string | null;
  end_utc: string | null;
  total: number;
  shown: number;
  offset?: number;
  limit?: number;
  has_more?: boolean;
  truncated: boolean;
  bad_date_in_range_count?: number;
  timestamp_spikes?: V5TimestampSpikeItem[];
  day_counts?: Array<{ day: string; count: number; first_offset: number }>;
  assets: V5RangePreviewAssetItem[];
}

export interface V5StoryCandidatesResponse {
  ok: boolean;
  error?: string;
  story: V5StoryItem;
  window_total: number;
  filtered_out_by_device: number;
  effective_total: number;
  excluded_count: number;
  bound_count?: number;
  featured_count?: number;
  faces_count?: number;
  named_count?: number;
  recommended_count?: number;
  filtered_total?: number;
  limit?: number;
  offset?: number;
  sort_by?: 'score' | 'people' | 'date';
  filter_mode?: 'all' | 'bound' | 'featured' | 'faces' | 'named' | 'excluded';
  stack_similar?: boolean;
  similarity_level?: 'tight' | 'balanced' | 'loose';
  stacks_total?: number;
  collapsed_duplicates_count?: number;
  vision_cached_count?: number;
  vision_computed_now?: number;
  vision_engine?: string;
  devices_in_window: Array<{
    owner_name: string;
    camera_model: string;
    device_key: string;
    asset_count: number;
    selected: boolean;
  }>;
  candidates: V5StoryCandidateItem[];
  excluded_assets: Array<{
    asset_id: string;
    original_filename: string;
    date_created_utc: string;
    camera_model: string;
    owner_name: string;
    score_normalized: number;
    binding_role: string | null;
  }>;
  included_events?: Array<{
    story_id: number;
    title: string;
    story_kind: string;
    date_min: string;
    date_max: string;
  }>;
}

export type TriggerTaskFn = (
  taskId: string,
  args?: Record<string, any> | null,
  openConsole?: boolean,
  onLog?: ((line: string) => void) | null,
  onDone?: ((exitCode: number) => void) | null
) => Promise<void>;

declare global {
  interface Window {
    loadReport: (id: string, title: string, filename: string) => Promise<void>;
    triggerTask: TriggerTaskFn;
    openManagedIntakeModal: (defaultMonth?: string) => void;
    runPlannerBatchAction: (month: string, action: string, confirmMissingMonthSelection?: boolean) => Promise<void>;
    openMonthSelectionDialog: (
      month: string,
      opts?: { sourceStep?: 'step2' | 'step3'; queueBlocked?: boolean }
    ) => Promise<void>;
    createEmptyMonthSelectionFolder: (month: string, expectedAlbum?: string) => Promise<void>;
  }
}

