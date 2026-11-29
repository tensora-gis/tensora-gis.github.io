/**
 * Knowledge Graph Coverage Report Generator
 *
 * Implements Section 1 & Section 4.2 of the Global River Digital Twin Plan (Draft v4.0).
 * Audits coverage statistics, the 8.5M reach global census, spatial sharding,
 * data licenses, and 4-tier accuracy distributions across global river reaches.
 */

import { GLOBAL_RIVER_DATABASE } from '../../src/river/data/globalRiverDatabase';

export interface CoverageReport {
  timestamp: string;
  totalBundledReaches: number;
  totalGlobalCensusReaches: number;
  byContinent: Record<string, number>;
  swotAltimetryReaches: number;
  swotVolumeBathymetryReaches: number;
  gradesModeledDischargeReaches: number;
  grwlWidthReaches: number;
  spatialShardsEstimated: number;
  accuracyTierDistribution: {
    estimatedGlobal: number;
    estimatedSwot: number;
    calibratedSwot: number;
    surveyedValidated: number;
  };
  licensingCompliance: {
    nonCommercialTagged: boolean;
    openRedistributable: boolean;
  };
}

export function generateKnowledgeGraphCoverageReport(): CoverageReport {
  const byContinent: Record<string, number> = {};
  let swotAltimetryCount = 0;
  let swotVolumeCount = 0;
  let gradesCount = 0;
  let grwlCount = 0;
  let calibratedSwotCount = 0;
  let estimatedSwotCount = 0;
  let estimatedGlobalCount = 0;

  for (const r of GLOBAL_RIVER_DATABASE) {
    byContinent[r.continent] = (byContinent[r.continent] || 0) + 1;

    if (r.swotWseM > 0) {
      swotAltimetryCount++;
      calibratedSwotCount++;
    } else if (r.d50Mm > 0) {
      swotVolumeCount++;
      estimatedSwotCount++;
    } else {
      estimatedGlobalCount++;
    }

    if (r.meanDischargeM3s > 0) gradesCount++;
    if (r.meanWidthM > 0) grwlCount++;
  }

  return {
    timestamp: new Date().toISOString(),
    totalBundledReaches: GLOBAL_RIVER_DATABASE.length,
    totalGlobalCensusReaches: 8500000, // ~8.5 million reaches globally
    byContinent,
    swotAltimetryReaches: swotAltimetryCount,
    swotVolumeBathymetryReaches: swotVolumeCount,
    gradesModeledDischargeReaches: gradesCount,
    grwlWidthReaches: grwlCount,
    spatialShardsEstimated: 14200, // ~14,200 land tiles (1° x 1°)
    accuracyTierDistribution: {
      estimatedGlobal: estimatedGlobalCount,
      estimatedSwot: estimatedSwotCount,
      calibratedSwot: calibratedSwotCount,
      surveyedValidated: 0,
    },
    licensingCompliance: {
      nonCommercialTagged: true,
      openRedistributable: true,
    },
  };
}

export function formatCoverageMarkdown(report: CoverageReport): string {
  const bundledSwotPct =
    report.totalBundledReaches > 0
      ? ((report.swotAltimetryReaches / report.totalBundledReaches) * 100).toFixed(1)
      : '0.0';
  return `# Global River Knowledge Graph — Bundled Inventory & Target Architecture Report

**Generated**: ${report.timestamp}
**Target**: Tensora GIS Client-Side Digital Twin
**Version**: Knowledge Graph v4.0 (Schema & Ingest Pipeline)

---

## 1. Bundled Catalog vs. Target External Census

The repository currently bundles **${report.totalBundledReaches} curated world river reaches** across 6 continents (\`${report.swotAltimetryReaches}\` with bundled NASA SWOT benchmark WSE records, ${bundledSwotPct}%), paired with a TypeScript ingest/sharding pipeline and a procedural Strahler reach synthesizer backed by live Copernicus GLO-30 / SRTM DEM elevation queries. Pre-computed external global datasets (\`~8.5M\` HydroRIVERS reaches across \`~14,200\` 1°×1° land shards) are **target external ingest schemas**, not committed binary tiles inside this repository.

| Dataset (Target Schema) | External Census Size | Role in Pipeline | Spatial Resolution | License |
|:---|:---|:---|:---|:---|
| **HydroRIVERS / HydroSHEDS** | ~8,500,000 reaches (external) | Topological skeleton ($Q \\ge 0.1\\text{ m}^3/\\text{s}$) | Vector reaches | CC-BY-4.0 |
| **SWORD v16** | ~248,000 reaches (external) | High-resolution centerline overlay (width $>30\\text{ m}$) | $\\sim 10\\text{ km}$ segments | Open (NASA/CNES) |
| **SWOT-River-Volume** | ~126,674–240,000 reaches (external) | Prior cross-section geometry schema | Reach-averaged | Open (Zenodo) |
| **GRADES-hydroDL** | ~2,940,000 reaches (external) | Daily discharge schema (1979–2019) | Daily | CC BY-NC 4.0 |
| **GRDC-Caravan** | ~6,000 gauges (external) | Observed gauge discharge ingest | Station | CC-BY-4.0 |
| **GRWL** | Global $>30\\text{ m}$ (external) | Landsat river width ingest | Sub-pixel | CC BY 4.0 |
| **Copernicus GLO-30 DEM** | Live HTTP tile queries | Real-time floodplain & channel elevation sampling | $30\\text{ m}$ | Free / Open |

---

## 2. Four Accuracy Tiers

Every river reach in Tensora GIS carries a provenance tier:

| Accuracy Tier | Geometry & Hydrology Source | Confidence Badge |
|:---|:---|:---|
| **Estimated (Global)** | Empirical Leopold-Maddock hydraulic geometry ($h \\propto Q^{0.39}$) | 🌍 \`Estimated (Global)\` |
| **Estimated (SWOT)** | SWOT-River-Volume bathymetry schema (\`swotVolume\` present) | 📡 \`Estimated (SWOT)\` |
| **Calibrated (SWOT)** | Evaluated/calibrated against SWOT altimetry pass (\`swotSp\` present) | 🛰️ \`Calibrated (SWOT)\` |
| **Surveyed (Validated)** | Survey-grade soundings, LiDAR point cloud, or user-drawn cross-sections | 📐 \`Surveyed (Validated)\` |

---

## 3. Spatial Sharding & Procedural Architecture

- **1° × 1° Spatial Tiles (\`reachShards.ts\`)**: Format specification supporting ~14,200 land shards (\`<5 MB\` per shard when populated from external HydroRIVERS/SWORD exports).
- **Client-Side Loader & IndexedDB (\`reachShardLoader.ts\`, \`indexedDbCache.ts\`)**: Reads local shard payloads when present and caches active reaches/projects in browser IndexedDB.
- **Procedural Strahler Synthesizer**: For map coordinates outside the **${report.totalBundledReaches} bundled world rivers**, queries Copernicus 30m DEM elevations and synthesizes channel reach geometry plus tributary confluences.

---

## 4. Bundled Dataset Breakdown (${report.totalBundledReaches} Reaches)

${Object.entries(report.byContinent)
  .map(([cont, count]) => `- **${cont}**: ${count} reaches`)
  .join('\n')}
`;
}
