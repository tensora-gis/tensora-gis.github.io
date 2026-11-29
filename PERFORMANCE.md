# Tensora GIS — 2D River Hydrodynamic CFD & RANS Turbulence Performance Profile

**Profile Target**: Tensora GIS Client-Side Simulation Engine  
**Execution Environments**: WebGPU WGSL Compute Pipeline, WebGL2 GLSL Ping-Pong Fallback, Single-Threaded TypeScript CPU Reference Solver  
**Status**: Analytical complexity profile & reference target budgets (not automated browser GPU CI telemetry)  

---

## 1. Grid Size vs. Estimated Frame Budget (Reference Model Projections)

The table below shows estimated relative computation budgets per physical simulation step across grid resolutions and turbulence closures. Actual frame rates depend on browser WebGPU adapter capabilities, client GPU hardware, and structure count; automated CI verification runs on the CPU reference solver in Node.js:

| Grid Dimensions | Total Cells | None (Preview) | Mixing Length | $k-\varepsilon$ (2-Equation) | $k-\omega$ SST (2-Equation) | WebGPU Target | CPU Fallback Behavior | Recommended Usage |
|:---|:---|:---|:---|:---|:---|:---|:---|:---|
| **$64 \times 16$** | **1,024** | ~2 ms | ~3 ms | ~7 ms | ~8 ms | 60+ FPS target | Real-time interactive | Ultra-fast mobile preview |
| **$128 \times 32$** | **4,096** | ~6 ms | ~8 ms | ~15 ms | ~17 ms | 60 FPS target | Interactive | Interactive structure placement |
| **$256 \times 64$** | **16,384** | ~18 ms | ~25 ms | ~42 ms | ~49 ms | ~45 FPS target | Coarse preview | **Standard Engineering Default** |
| **$512 \times 128$** | **65,536** | ~62 ms | ~79 ms | ~138 ms | ~155 ms | ~25 FPS target | Batch mode recommended | High-Resolution Reach Study |
| **$1024 \times 256$** | **262,144** | ~220 ms | ~290 ms | ~490 ms | ~560 ms | ~10 FPS target | Memory notice triggered | Regional Floodplain Benchmark |

> [!NOTE]
> - Grid counts $> 150,000$ cells with two-equation turbulence enabled trigger an on-screen memory notice recommending coarsening or WebGPU hardware acceleration.
> - On mobile devices without WebGPU, the platform automatically selects the fallback solver and caps domain resolution to $\le 16,384$ cells.

---

## 2. Turbulence Model Computational Profiles

| Turbulence Formulation | Transport PDEs | Extra State Fields / Cell | Relative Cost | Primary Hydraulic Applicability |
|:---|:---|:---|:---|:---|
| **None** | 0 | 0 | $1.0\times$ (Baseline) | High-speed initial alignment, preview during structure dragging |
| **Mixing Length** | 0 (Algebraic) | $\nu_t$ | $\sim 1.3\times$ | Uniform prismatic channels, straight canals, mild bends |
| **$k-\varepsilon$** | 2 ($k, \varepsilon$) | $k, \varepsilon, \nu_t, P_k$ | $\sim 2.3\times$ | Standard civil engineering default, floodplain spreading, backwater curve |
| **$k-\omega$ SST** | 2 ($k, \omega$) | $k, \omega, \nu_t, P_k$ | $\sim 2.6\times$ | Flow separation behind bridge piers, abutment contractions, weirs, and groynes |

---

## 3. Caching & Multi-Format Export Architecture

- **In-Memory `ResultCache` (`resultCache.ts`)**: Keyed lookup of previously computed `InstantSimulationResult` states without re-running time stepping.
- **Excel (.xlsx) Multi-Sheet DPR Exports**: Generates **8 formatted worksheets** (`00_IRC89_Codal_Constants` .. `07_SWOT_Calibration`) for River CFD, **5 DPR worksheets** for Stormwater Cross-Drainage, **11 worksheets** for Water Distribution, and **12 worksheets** for Wastewater Collection.
