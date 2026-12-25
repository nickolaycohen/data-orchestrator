import { defineConfig } from 'vite';

const MEDIA_SHARED_FILES = new Set([
  'cleanup.ts',
  'assetPreviewModal.ts',
  'assetStatusList.ts',
  'publishModal.ts'
]);

const V5_STORIES_FILES = new Set([
  'v5StoryModal.ts',
  'v5StoryBindTab.ts',
  'v5StoryEditorTab.ts',
  'v5GisPanel.ts',
  'v5StoryModalHelpers.ts',
  'v5AssetCard.ts',
  'v5HoverPopover.ts',
  'v5EventAssetsPreview.ts',
  'v5OngoingStoryDrawer.ts',
  'timelineSwimlane.ts'
]);

const CURATION_MODALS_FILES = new Set([
  'disjointModal.ts',
  'disjointActions.ts',
  'disjointAssetsGrid.ts',
  'disjointConsolidation.ts',
  'disjointTimeframeDevices.ts',
  'taggingEngine.ts',
  'splitSubeventsModal.ts',
  'createMomentModal.ts',
  'pruneOrganizerModal.ts',
  'intakeDedupModal.ts'
]);

const TIMELINE_FILES = new Set([
  'timelineChart.ts',
  'timelineSvgRenderers.ts',
  'timelineDetailDrawer.ts',
  'timelineSync.ts'
]);

const GROUPINGS_FILES = new Set([
  'allGroupings.ts',
  'allGroupingsExpanded.ts',
  'mergedRankedAssetsPane.ts',
  'topRatedAssetsPane.ts',
  'personalOutboxBar.ts',
  'faceRecognitionPane.ts',
  'historicalFeaturedPane.ts'
]);

const PLANNER_MONITOR_FILES = new Set([
  'planner.ts',
  'plannerModeB.ts',
  'plannerModeM.ts',
  'unassignedClusters.ts',
  'peopleDirectory.ts',
  'photosSyncLock.ts',
  'publishedHistory.ts',
  'executorMonitor.ts',
  'utilities.ts'
]);

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('/src/utils/')) {
            return 'media-shared';
          }
          if (!norm.includes('/src/modules/')) {
            return undefined;
          }
          const base = norm.slice(norm.lastIndexOf('/') + 1);
          if (MEDIA_SHARED_FILES.has(base)) return 'media-shared';
          if (V5_STORIES_FILES.has(base)) return 'v5-stories';
          if (CURATION_MODALS_FILES.has(base)) return 'curation-modals';
          if (TIMELINE_FILES.has(base)) return 'timeline';
          if (GROUPINGS_FILES.has(base)) return 'groupings';
          if (PLANNER_MONITOR_FILES.has(base)) return 'planner-monitor';
          return undefined;
        }
      }
    }
  },
  server: {
    port: 5173,
    host: '0.0.0.0',
    allowedHosts: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8008',
        changeOrigin: true,
        ws: true
      },
      '/ws': {
        target: 'ws://127.0.0.1:8008',
        ws: true
      }
    }
  },
  preview: {
    host: '0.0.0.0',
    allowedHosts: true
  }
});
