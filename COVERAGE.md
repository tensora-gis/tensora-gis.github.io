# Global River Knowledge Graph — Bundled Inventory & Target Architecture Report

**Generated**: 2026-11-29T11:53:47.826Z
**Target**: Tensora GIS Client-Side Digital Twin
**Version**: Knowledge Graph v4.0 (Schema & Ingest Pipeline)

---

## 1. Bundled Catalog vs. Target External Census

The repository currently bundles **30 curated world river reaches** across 6 continents (`30` with bundled NASA SWOT benchmark WSE records, 100.0%), paired with a TypeScript ingest/sharding pipeline and a procedural Strahler reach synthesizer backed by live Copernicus GLO-30 / SRTM DEM elevation queries. Pre-computed external global datasets (`~8.5M` HydroRIVERS reaches across `~14,200` 1°×1° land shards) are **target external ingest schemas**, not committed binary tiles inside this repository.

| Dataset (Target Schema) | External Census Size | Role in Pipeline | Spatial Resolution | License |
|:---|:---|:---|:---|:---|
| **HydroRIVERS / HydroSHEDS** | ~8,500,000 reaches (external) | Topological skeleton ($Q \ge 0.1\text{ m}^3/\text{s}$) | Vector reaches | CC-BY-4.0 |
| **SWORD v16** | ~248,000 reaches (external) | High-resolution centerline overlay (width $>30\text{ m}$) | $\sim 10\text{ km}$ segments | Open (NASA/CNES) |
| **SWOT-River-Volume** | ~126,674–240,000 reaches (external) | Prior cross-section geometry schema | Reach-averaged | Open (Zenodo) |
| **GRADES-hydroDL** | ~2,940,000 reaches (external) | Daily discharge schema (1979–2019) | Daily | CC BY-NC 4.0 |
| **GRDC-Caravan** | ~6,000 gauges (external) | Observed gauge discharge ingest | Station | CC-BY-4.0 |
| **GRWL** | Global $>30\text{ m}$ (external) | Landsat river width ingest | Sub-pixel | CC BY 4.0 |
| **Copernicus GLO-30 DEM** | Live HTTP tile queries | Real-time floodplain & channel elevation sampling | $30\text{ m}$ | Free / Open |

---

## 2. Four Accuracy Tiers

Every river reach in Tensora GIS carries a provenance tier:

| Accuracy Tier | Geometry & Hydrology Source | Confidence Badge |
|:---|:---|:---|
| **Estimated (Global)** | Empirical Leopold-Maddock hydraulic geometry ($h \propto Q^{0.39}$) | 🌍 `Estimated (Global)` |
| **Estimated (SWOT)** | SWOT-River-Volume bathymetry schema (`swotVolume` present) | 📡 `Estimated (SWOT)` |
| **Calibrated (SWOT)** | Evaluated/calibrated against SWOT altimetry pass (`swotSp` present) | 🛰️ `Calibrated (SWOT)` |
| **Surveyed (Validated)** | Survey-grade soundings, LiDAR point cloud, or user-drawn cross-sections | 📐 `Surveyed (Validated)` |

---

## 3. Spatial Sharding & Procedural Architecture

- **1° × 1° Spatial Tiles (`reachShards.ts`)**: Format specification supporting ~14,200 land shards (`<5 MB` per shard when populated from external HydroRIVERS/SWORD exports).
- **Client-Side Loader & IndexedDB (`reachShardLoader.ts`, `indexedDbCache.ts`)**: Reads local shard payloads when present and caches active reaches/projects in browser IndexedDB.
- **Procedural Strahler Synthesizer**: For map coordinates outside the **30 bundled world rivers**, queries Copernicus 30m DEM elevations and synthesizes channel reach geometry plus tributary confluences.

---

## 4. Bundled Dataset Breakdown (30 Reaches)

- **North America**: 6 reaches
- **South America**: 4 reaches
- **Europe**: 7 reaches
- **Asia**: 7 reaches
- **Africa**: 4 reaches
- **Oceania**: 2 reaches
