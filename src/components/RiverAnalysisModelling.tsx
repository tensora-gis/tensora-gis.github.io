/**
 * River Analysis & 2D Hydrodynamic CFD Modelling Workspace
 *
 * Comprehensive client-side River CFD Platform:
 * - 2D Shallow-Water Saint-Venant CFD with Audusse well-balanced bed reconstruction
 * - Depth-Averaged RANS Turbulence Modelling (None, Mixing Length, k-ε, k-ω SST)
 * - Coupled Sediment Transport & Morphodynamic Bed Evolution (Exner equation)
 * - Custom CAD Civil Engineering Hydraulic Structures (6 formulations: Levees, Weirs, Bridges, Culverts, Gates, Embankments)
 * - NASA SWOT Radar Satellite Altimetry Calibration & Manning n Assimilation
 * - Real-world global terrain referencing via Copernicus GLO-30 / SRTM DEM
 * - High-Resolution Satellite & Topographic Maps (100% Free, NO API KEY REQUIRED)
 * - Global River Database (USGS HydroSHEDS, Copernicus GloFAS, GRDC, NASA SWOT)
 * - Multi-Format Export: 8-Sheet DPR Engineering Excel (.xlsx), GeoJSON, ASCII Grid, CSV
 * - 100% Client-Side execution (WebGPU / WebGL2 / CPU fallback) with IndexedDB persistence
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

import {
  RiverReachDefinition,
  RiverGridMesh,
  RiverBoundaryConditions,
  HydrodynamicsState,
  RiverCfdSummary,
  RiverGridCell,
  SwotRiverObservation,
} from '../river/types/riverReach';
import {
  TurbulenceParameters,
  TurbulenceState,
  DEFAULT_TURBULENCE_PARAMETERS,
} from '../river/types/turbulence';
import {
  SedimentParameters,
  SedimentState,
  DEFAULT_SEDIMENT_PARAMETERS,
} from '../river/types/sediment';
import { RiverHydraulicStructure, RiverStructureType } from '../river/structures/structureTypes';
import { createRhineReach } from '../river/data/hydroRiversLoader';
import {
  GLOBAL_RIVER_DATABASE,
  findNearestGlobalRiver,
  convertEntryToReachDefinition,
} from '../river/data/globalRiverDatabase';
import { detectFullRiverFromOriginToDisposure } from '../river/data/globalRiverSearchService';
import { RiverDataService } from '../river/data/riverDataService';
import { generateRiverGridMesh, RiverMeshOptions, scaleMesh } from '../river/geometry/meshGenerator';
import {
  createInitialHydroState,
  computeStableTimeStep,
} from '../river/gpu/cpuSolver';
import { createRiverSolver, IRiverSolver } from '../river/gpu/solverFactory';
import { createInitialTurbulenceState } from '../river/turbulence/turbulenceModels';
import { createInitialSedimentState } from '../river/sediment/sedimentTransport';
import {
  RiverResultsOverlay,
  RiverThematicField,
} from '../river/components/RiverResultsOverlay';
import { ReachSelector } from '../river/components/ReachSelector';
import { ConfidenceBadge } from '../river/components/ConfidenceBadge';
import { CrossSectionEditor } from '../river/components/CrossSectionEditor';
import { StructurePlacer } from '../river/components/StructurePlacer';
import { TurbulencePanel } from '../river/components/TurbulencePanel';
import { SedimentPanel } from '../river/components/SedimentPanel';
import { CalibrationPanel } from '../river/components/CalibrationPanel';
import { SimulationPanel } from '../river/components/SimulationPanel';
import { ReachPersistence } from '../river/components/ReachPersistence';
import { runInstantSimulation } from '../river/instant/instantSimulation';
import {
  createRiverExcelWorkbook,
  triggerFileDownload,
} from '../river/export/riverExport';
import {
  evaluateSwotCalibration,
  SwotCalibrationResult,
} from '../river/calibration/swotCalibration';
import { translateMesh, rotateMesh } from '../river/geometry/meshGenerator';
import {
  createStructureFromMapPolyline,
  createCirclePoints,
  findCellsInsidePolygon,
  reindexStructuresOnMesh,
} from '../river/structures/cadStructureBuilder';
import { ParaView3DVisualizer } from '../river/components/ParaView3DVisualizer';
import { LidarTerrainStudio } from '../river/components/LidarTerrainStudio';
import { sampleLidarTerrainForMesh } from '../river/geometry/lidarService';

function computeDefaultBoundariesForMesh(
  targetReach: RiverReachDefinition,
  targetMesh: RiverGridMesh,
  prev?: Partial<RiverBoundaryConditions>
): RiverBoundaryConditions {
  const downstreamSlice = targetMesh.cells.slice(Math.max(0, (targetMesh.nx - 1) * targetMesh.ny));
  const downstreamInvert =
    downstreamSlice.length > 0 ? Math.min(...downstreamSlice.map((c) => c.bedElevation)) : 0.0;
  const estDepth =
    targetReach.id === 'conical-flume'
      ? 0.45
      : Math.max(0.5, Math.min(6.0, (targetReach.meanWidthM || 100.0) * 0.025));
  const newDownstreamStageM = parseFloat((downstreamInvert + estDepth).toFixed(2));
  const p0 = targetReach.centerline[0];
  const pN = targetReach.centerline[targetReach.centerline.length - 1];
  const elev0 = p0?.bedElevationM ?? downstreamInvert;
  const elevN = pN?.bedElevationM ?? downstreamInvert;
  const dz = Math.abs(elev0 - elevN);
  const estSlope = Math.max(0.0001, dz / Math.max(1, targetReach.reachLengthM));

  return {
    upstreamType: prev?.upstreamType ?? 'constant-discharge',
    upstreamDischargeM3s: targetReach.upstreamDischargeEstimateM3s || 1050.0,
    downstreamType: prev?.downstreamType ?? 'normal-depth',
    downstreamSlope: estSlope,
    downstreamStageM: newDownstreamStageM,
    rainfallMmPerHour: prev?.rainfallMmPerHour ?? 0.0,
    initialWaterDepthM: estDepth,
    manningRoughnessDefault: targetReach.defaultManningN || 0.028,
  };
}

export const RiverAnalysisModelling: React.FC = () => {
  // Default to full Origin-to-Disposure course of the Rhine River (100% meshed by default)
  const [reach, setReach] = useState<RiverReachDefinition>(() => createRhineReach());
  const [mesh, setMesh] = useState<RiverGridMesh>(() => generateRiverGridMesh(reach));

  const [boundaries, setBoundaries] = useState<RiverBoundaryConditions>(() =>
    computeDefaultBoundariesForMesh(reach, mesh)
  );

  const [structures, setStructures] = useState<RiverHydraulicStructure[]>([]);
  const [turbParams, setTurbParams] = useState<TurbulenceParameters>(() => ({
    ...DEFAULT_TURBULENCE_PARAMETERS,
  }));
  const [sedParams, setSedParams] = useState<SedimentParameters>(() => ({
    ...DEFAULT_SEDIMENT_PARAMETERS,
  }));

  // Dynamic Flow & Field Buffers
  const [hydro, setHydro] = useState<HydrodynamicsState>(() =>
    createInitialHydroState(mesh, boundaries)
  );
  const [turb, setTurb] = useState<TurbulenceState>(() => createInitialTurbulenceState(mesh));
  const [sed, setSed] = useState<SedimentState>(() => createInitialSedimentState(mesh));
  const [summary, setSummary] = useState<RiverCfdSummary | null>(null);
  const [swotObs, setSwotObs] = useState<SwotRiverObservation | null>(() =>
    RiverDataService.getSwotData(reach.id)
  );
  const [calibrationResult, setCalibrationResult] = useState<SwotCalibrationResult | null>(null);

  // Visualization & Map State
  const [thematicDisplay, setThematicDisplay] = useState<RiverThematicField>('velocity');
  const [showVectors, setShowVectors] = useState(true);
  const [showStreamlines, setShowStreamlines] = useState(true);
  const [showMeshWireframe, setShowMeshWireframe] = useState(true);
  const [isMeshConfigModalOpen, setIsMeshConfigModalOpen] = useState(false);
  const [meshOptions, setMeshOptions] = useState<RiverMeshOptions>(() => ({
    transverseCellsCount: 8,
    domainWidthMultiplier: 1.0,
    channelWidthScaling: 1.0,
    lateralFloodplainWidthM: 0.0,
    localRefinementRatio: 1.0,
    localRefinementRadiusM: 20.0,
    shortenReachFraction: 1.0,
    streamwiseStretchRatio: 1.0,
    longitudinalTaperRatio: 1.0,
    meanderCurvatureScale: 1.0,
    asymmetricBankRatio: 0.0,
  }));
  const [basemapType, setBasemapType] = useState<'satellite' | 'streets'>('satellite');
  const [selectedCell, setSelectedCell] = useState<{ cell: RiverGridCell; idx: number } | null>(null);
  const [isLidarStudioOpen, setIsLidarStudioOpen] = useState(false);
  const [reachSpanPct, setReachSpanPct] = useState<number>(100);
  const [reachStartPct, setReachStartPct] = useState<number>(0);
  const [isSyncingEarthDem, setIsSyncingEarthDem] = useState<boolean>(false);
  const [earthDemStatus, setEarthDemStatus] = useState<string | null>(null);

  // CAD Interactive Hydraulic Structure Drawing Mode
  const [cadDrawMode, setCadDrawMode] = useState<RiverStructureType | null>(null);
  const [cadDrawPoints, setCadDrawPoints] = useState<{ lat: number; lng: number }[]>([]);
  const [cadNotification, setCadNotification] = useState<string | null>(null);
  const [cadIsSolid, setCadIsSolid] = useState(true);
  const [cadWallThicknessM, setCadWallThicknessM] = useState(2.0);
  const [cadCrestHeightM, setCadCrestHeightM] = useState(3.5);
  const [cadPermeability, setCadPermeability] = useState(0.0);
  const [cadHoverFeedback, setCadHoverFeedback] = useState<{
    lat: number;
    lng: number;
    distanceM: number;
    angleDeg: number;
  } | null>(null);

  // Mesh Movement & Alignment Mode (Pure Direct Drag & Drop)
  const [isMoveMeshMode, setIsMoveMeshMode] = useState(false);
  const [meshShiftM, setMeshShiftM] = useState({ x: 0, y: 0, rot: 0 });

  // Auto-Detected River Prompt (when clicking map)
  const [detectedRiver, setDetectedRiver] = useState<{
    river: any;
    distanceKm: number;
    clickedLat: number;
    clickedLng: number;
  } | null>(null);
  const [isDetectingFullRiver, setIsDetectingFullRiver] = useState(false);
  const [detectRiverError, setDetectRiverError] = useState<string | null>(null);

  // Real-Time Simulation State
  const [isSimulating, setIsSimulating] = useState(false);
  const [isParaView3DOpen, setIsParaView3DOpen] = useState(false);
  const [simSpeed] = useState(1);

  // Active In-Browser GPU Hardware Acceleration State
  const [preferredBackend, setPreferredBackend] = useState<'webgpu' | 'webgl2' | 'cpu'>('webgpu');
  const [activeGpuName, setActiveGpuName] = useState<string>('Integrated GPU (Detecting...)');
  const [activeBackendType, setActiveBackendType] = useState<'webgpu' | 'webgl2' | 'cpu'>('cpu');
  const [liveFps, setLiveFps] = useState<number>(60);
  const [liveThroughput, setLiveThroughput] = useState<number>(0);
  const [computeShadersActive, setComputeShadersActive] = useState<boolean>(false);
  const [isBackendDropdownOpen, setIsBackendDropdownOpen] = useState(false);
  const solverRef = useRef<IRiverSolver | null>(null);
  const liveMassBudgetRef = useRef<{
    initialVolumeM3: number;
    inflowVol: number;
    outflowVol: number;
    sourceVol: number;
    hasFluxAccounting: boolean;
  }>({ initialVolumeM3: 0, inflowVol: 0, outflowVol: 0, sourceVol: 0, hasFluxAccounting: false });

  // Modals
  const [isCrossSectionEditorOpen, setIsCrossSectionEditorOpen] = useState(false);
  const [isStructurePlacerOpen, setIsStructurePlacerOpen] = useState(false);
  const [isTurbulencePanelOpen, setIsTurbulencePanelOpen] = useState(false);
  const [isSedimentPanelOpen, setIsSedimentPanelOpen] = useState(false);
  const [isCalibrationPanelOpen, setIsCalibrationPanelOpen] = useState(false);
  const [isSimulationPanelOpen, setIsSimulationPanelOpen] = useState(false);
  const [isPersistenceOpen, setIsPersistenceOpen] = useState(false);
  const [isExportingExcel, setIsExportingExcel] = useState(false);

  // Leaflet Map Container & Tile Layer References
  const [mapInstance, setMapInstance] = useState<L.Map | null>(null);
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const tileLayerGroupRef = useRef<L.LayerGroup | null>(null);
  const cadPreviewLayerRef = useRef<L.LayerGroup | null>(null);
  const moveMeshLayerRef = useRef<L.LayerGroup | null>(null);
  const centerMarkerRef = useRef<L.Marker | null>(null);
  const rotMarkerRef = useRef<L.Marker | null>(null);
  const guideLineRef = useRef<L.Polyline | null>(null);
  const isDraggingGizmoRef = useRef<'center' | 'rot' | null>(null);
  const isReinitializingSolverRef = useRef<boolean>(false);

  // References for Real-time Animation Loop & Event Handlers
  const isMoveMeshModeRef = useRef(isMoveMeshMode);
  isMoveMeshModeRef.current = isMoveMeshMode;
  const hydroRef = useRef(hydro);
  hydroRef.current = hydro;
  const turbRef = useRef(turb);
  turbRef.current = turb;
  const sedRef = useRef(sed);
  sedRef.current = sed;
  const meshRef = useRef(mesh);
  meshRef.current = mesh;
  const boundariesRef = useRef(boundaries);
  boundariesRef.current = boundaries;
  const structuresRef = useRef(structures);
  structuresRef.current = structures;
  const turbParamsRef = useRef(turbParams);
  turbParamsRef.current = turbParams;
  const sedParamsRef = useRef(sedParams);
  sedParamsRef.current = sedParams;
  const isSimulatingRef = useRef(isSimulating);
  isSimulatingRef.current = isSimulating;
  const simSpeedRef = useRef(simSpeed);
  simSpeedRef.current = simSpeed;
  const cadDrawModeRef = useRef(cadDrawMode);
  cadDrawModeRef.current = cadDrawMode;
  const cadDrawPointsRef = useRef(cadDrawPoints);
  cadDrawPointsRef.current = cadDrawPoints;
  const cadIsSolidRef = useRef(cadIsSolid);
  cadIsSolidRef.current = cadIsSolid;
  const cadWallThicknessMRef = useRef(cadWallThicknessM);
  cadWallThicknessMRef.current = cadWallThicknessM;
  const cadCrestHeightMRef = useRef(cadCrestHeightM);
  cadCrestHeightMRef.current = cadCrestHeightM;
  const cadPermeabilityRef = useRef(cadPermeability);
  cadPermeabilityRef.current = cadPermeability;

  // Unified CAD Civil Hydraulic Structure Installer
  const installCadStructure = (newStruct: RiverHydraulicStructure) => {
    const updatedStructs = [...structuresRef.current, newStruct];
    setStructures(updatedStructs);
    setCadDrawPoints([]);
    setCadDrawMode(null);
    setCadHoverFeedback(null);
    setCadNotification(`✅ Installed ${newStruct.name} (${newStruct.cellIndices.length} cells). Running instant 2D CFD...`);

    runInstantSimulation({
      reach,
      mesh: meshRef.current,
      boundaries: boundariesRef.current,
      structures: updatedStructs,
      turbParams: turbParamsRef.current,
      sedParams: sedParamsRef.current,
      mode: 'preview',
    })
      .then((res) => {
        setHydro(res.hydro);
        setTurb(res.turb);
        setSed(res.sed);
        setSummary(res.summary);
        setCadNotification(`✅ Instant CFD complete for ${newStruct.name}! Wake & flux modifiers updated.`);
        setTimeout(() => setCadNotification(null), 5000);
      })
      .catch((err) => {
        console.warn('Instant simulation error:', err);
        setCadNotification(`⚠️ Instant CFD calculation failed: ${err?.message || 'Solver error'}`);
        setTimeout(() => setCadNotification(null), 5000);
      });
  };

  // Initialize Map with 100% Free, High-Res Satellite Tiles (No API key required!)
  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;

    const [minLat, minLng, maxLat, maxLng] = reach.bounds;
    const centerLat = 0.5 * (minLat + maxLat);
    const centerLng = 0.5 * (minLng + maxLng);

    const map = L.map(mapContainerRef.current, {
      center: [centerLat, centerLng],
      zoom: 6,
      zoomControl: false,
      maxZoom: 18,
      minZoom: 2,
    });
    map.fitBounds(
      [
        [minLat, minLng],
        [maxLat, maxLng],
      ],
      { padding: [50, 50], maxZoom: 16 }
    );

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    const tileGroup = L.layerGroup().addTo(map);
    tileLayerGroupRef.current = tileGroup;

    const cadLayer = L.layerGroup().addTo(map);
    cadPreviewLayerRef.current = cadLayer;

    const moveMeshLayer = L.layerGroup().addTo(map);
    moveMeshLayerRef.current = moveMeshLayer;

    // Apply default satellite imagery
    updateBasemapTiles(tileGroup, 'satellite');

    mapInstanceRef.current = map;
    setMapInstance(map);

    // Map mousemove handler: Real-time AutoCAD dimension & angle tracking
    map.on('mousemove', (e: L.LeafletMouseEvent) => {
      if (cadDrawModeRef.current && cadDrawPointsRef.current.length > 0) {
        const lastPt = cadDrawPointsRef.current[cadDrawPointsRef.current.length - 1];
        const cosLat = Math.cos((0.5 * (lastPt.lat + e.latlng.lat) * Math.PI) / 180.0);
        const dx = (e.latlng.lng - lastPt.lng) * 111320.0 * cosLat;
        const dy = (e.latlng.lat - lastPt.lat) * 111320.0;
        const distM = Math.hypot(dx, dy);
        let angleDeg = (Math.atan2(dy, dx) * 180.0) / Math.PI;
        if (angleDeg < 0) angleDeg += 360.0;

        setCadHoverFeedback({
          lat: e.latlng.lat,
          lng: e.latlng.lng,
          distanceM: distM,
          angleDeg: Math.round(angleDeg),
        });
      } else {
        setCadHoverFeedback(null);
      }
    });

    // Map click handler: CAD structure drawing or Auto River Detection
    map.on('click', async (e: L.LeafletMouseEvent) => {
      if (isDraggingGizmoRef.current) return;

      if (isMoveMeshModeRef.current) {
        return;
      }

      if (cadDrawModeRef.current) {
        const clickPt = { lat: e.latlng.lat, lng: e.latlng.lng };
        const mode = cadDrawModeRef.current;
        const cadOpts = {
          isSolid: cadIsSolidRef.current,
          wallThicknessM: cadWallThicknessMRef.current,
          crestElevationM: cadCrestHeightMRef.current,
          permeability: cadPermeabilityRef.current,
        };

        // 1. Bridge Pier: single click places pier
        if (mode === 'bridge-pier') {
          const newStruct = createStructureFromMapPolyline([clickPt], 'bridge-pier', meshRef.current, cadOpts);
          installCadStructure(newStruct);
          return;
        }

        // 2. Line (AutoCAD 2-point line)
        if (mode === 'line') {
          if (cadDrawPointsRef.current.length === 0) {
            setCadDrawPoints([clickPt]);
            setCadNotification('📏 Line: Start point placed. Click endpoint to complete.');
            return;
          } else {
            const p1 = cadDrawPointsRef.current[0];
            const newStruct = createStructureFromMapPolyline([p1, clickPt], 'line', meshRef.current, cadOpts);
            installCadStructure(newStruct);
            return;
          }
        }

        // 3. Circle (Center + Radius boundary)
        if (mode === 'circle') {
          if (cadDrawPointsRef.current.length === 0) {
            setCadDrawPoints([clickPt]);
            setCadNotification('⭕ Circle: Center placed. Click outer edge to set radius.');
            return;
          } else {
            const center = cadDrawPointsRef.current[0];
            const cosLat = Math.cos((0.5 * (center.lat + clickPt.lat) * Math.PI) / 180.0);
            const dx = (clickPt.lng - center.lng) * 111320.0 * cosLat;
            const dy = (clickPt.lat - center.lat) * 111320.0;
            const radiusM = Math.max(1.0, Math.hypot(dx, dy));
            const circlePoints = createCirclePoints(center, radiusM, 24);
            const newStruct = createStructureFromMapPolyline(circlePoints, 'circle', meshRef.current, {
              ...cadOpts,
              radiusM,
            });
            installCadStructure(newStruct);
            return;
          }
        }

        // 4. Rectangle (AutoCAD 3-point rotated rectangle: Corner 1 -> Corner 2 sets length & angle -> Corner 3 sets perpendicular width)
        if (mode === 'rectangle') {
          if (cadDrawPointsRef.current.length === 0) {
            setCadDrawPoints([clickPt]);
            setCadNotification('🔲 Corner 1 placed. Click Corner 2 to define base edge & rotation angle.');
            return;
          } else if (cadDrawPointsRef.current.length === 1) {
            setCadDrawPoints([cadDrawPointsRef.current[0], clickPt]);
            setCadNotification('🔲 Base edge set! Click Corner 3 for perpendicular width, or click Complete Rectangle.');
            return;
          } else {
            const p1 = cadDrawPointsRef.current[0];
            const p2 = cadDrawPointsRef.current[1];
            const p3 = clickPt;
            const newStruct = createStructureFromMapPolyline([p1, p2, p3], 'rectangle', meshRef.current, cadOpts);
            installCadStructure(newStruct);
            return;
          }
        }

        // 5. Spur Dike / Groyne: 2 clicks (bank root -> channel head)
        if (mode === 'spurdike') {
          if (cadDrawPointsRef.current.length === 0) {
            setCadDrawPoints([clickPt]);
            setCadNotification('Spur Dike: Bank root placed. Click in river to set length & deflection angle.');
            return;
          } else {
            const pt1 = cadDrawPointsRef.current[0];
            const newStruct = createStructureFromMapPolyline([pt1, clickPt], 'spurdike', meshRef.current, cadOpts);
            installCadStructure(newStruct);
            return;
          }
        }

        // 6. Weir / Bridge / Culvert: 2-point cross-channel transect
        if (mode === 'weir' || mode === 'bridge' || mode === 'culvert') {
          if (cadDrawPointsRef.current.length === 0) {
            setCadDrawPoints([clickPt]);
            setCadNotification(`Transect: 1st bank anchor placed. Click opposite bank to span ${mode.toUpperCase()}.`);
            return;
          } else {
            const updated = [...cadDrawPointsRef.current, clickPt];
            const newStruct = createStructureFromMapPolyline(updated, mode, meshRef.current, cadOpts);
            installCadStructure(newStruct);
            return;
          }
        }

        // 7. Multi-point structures: Polyline, Polygon, Obstacle, Levee, Embankment, Custom-Deflector
        const updatedPoints = [...cadDrawPointsRef.current, clickPt];

        // Check if clicking near the starting vertex to close polygon / obstacle
        if (
          (mode === 'polygon' || mode === 'obstacle') &&
          updatedPoints.length >= 4
        ) {
          const pStart = updatedPoints[0];
          const cosLat = Math.cos((0.5 * (pStart.lat + clickPt.lat) * Math.PI) / 180.0);
          const dx = (clickPt.lng - pStart.lng) * 111320.0 * cosLat;
          const dy = (clickPt.lat - pStart.lat) * 111320.0;
          if (Math.hypot(dx, dy) < 15.0) {
            // Closed polygon clicked near start!
            const closedPoints = updatedPoints.slice(0, -1);
            const newStruct = createStructureFromMapPolyline(closedPoints, mode, meshRef.current, cadOpts);
            installCadStructure(newStruct);
            return;
          }
        }

        setCadDrawPoints(updatedPoints);
        if (updatedPoints.length === 1) {
          setCadNotification(`CAD: Start point placed. Click next vertex, or click 'Complete Structure' when done.`);
        } else {
          setCadNotification(
            `CAD: ${updatedPoints.length} vertices placed. Click next vertex, or click 'Complete' / 'Close Polygon'.`
          );
        }
      } else {
        // Clicked on the world map: Auto-detect nearest full river or prepare OSM/DEM trace
        const match = findNearestGlobalRiver(e.latlng.lat, e.latlng.lng, 3500);
        setDetectRiverError(null);
        setDetectedRiver({
          river: match?.river ?? null,
          distanceKm: match?.distanceKm ?? Infinity,
          clickedLat: e.latlng.lat,
          clickedLng: e.latlng.lng,
        });
      }
    });

    // Double-click handler: complete polyline or close polygon in CAD mode
    map.on('dblclick', (e: L.LeafletMouseEvent) => {
      if (cadDrawModeRef.current) {
        L.DomEvent.stopPropagation(e.originalEvent);
        L.DomEvent.preventDefault(e.originalEvent);
        if (cadDrawPointsRef.current.length >= 2) {
          handleCompleteCadPolyline();
        }
      }
    });

    return () => {
      map.remove();
      mapInstanceRef.current = null;
      setMapInstance(null);
    };
  }, []);

  // Keyboard CAD drawing shortcuts (Escape to cancel, Enter to complete, Ctrl+Z to undo)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isMeshConfigModalOpen) {
          setIsMeshConfigModalOpen(false);
          return;
        }
        setIsBackendDropdownOpen(false);
        if (cadDrawModeRef.current) {
          setCadDrawMode(null);
          setCadDrawPoints([]);
          setCadHoverFeedback(null);
          setCadNotification(null);
          return;
        }
        setSelectedCell(null);
        setDetectedRiver(null);
      } else if (e.key === 'Enter') {
        if (cadDrawPointsRef.current.length >= 2) {
          handleCompleteCadPolyline();
        }
      } else if (e.key === 'z' && (e.ctrlKey || e.metaKey)) {
        if (cadDrawModeRef.current) {
          e.preventDefault();
          setCadDrawPoints((prev) => prev.slice(0, -1));
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMeshConfigModalOpen]);

  // Update CAD Preview Layer on Map with live rubber-banding, dimension feedback, and shape outlines
  useEffect(() => {
    if (!cadPreviewLayerRef.current) return;
    cadPreviewLayerRef.current.clearLayers();

    if (cadDrawPoints.length > 0) {
      // Draw circular markers at each clicked vertex
      for (let i = 0; i < cadDrawPoints.length; i++) {
        const pt = cadDrawPoints[i];
        L.circleMarker([pt.lat, pt.lng], {
          radius: i === 0 ? 6 : 5,
          color: '#f59e0b',
          fillColor: i === 0 ? '#fbbf24' : '#f59e0b',
          fillOpacity: 0.95,
          weight: 2,
        }).addTo(cadPreviewLayerRef.current);
      }

      // Draw dashed connecting polyline across existing vertices
      if (cadDrawPoints.length >= 2) {
        const latlngs = cadDrawPoints.map((p) => [p.lat, p.lng] as [number, number]);
        L.polyline(latlngs, {
          color: '#f59e0b',
          weight: 3.5,
          dashArray: '6, 6',
        }).addTo(cadPreviewLayerRef.current);
      }

      // Dynamic rubber-band preview from last vertex to current hover position
      if (cadHoverFeedback) {
        const p1 = cadDrawPoints[cadDrawPoints.length - 1];
        const p2 = { lat: cadHoverFeedback.lat, lng: cadHoverFeedback.lng };

        if (cadDrawMode === 'circle' && cadDrawPoints.length === 1) {
          // Live circle preview with radius
          L.circle([p1.lat, p1.lng], {
            radius: Math.max(1.0, cadHoverFeedback.distanceM),
            color: '#38bdf8',
            fillColor: '#0284c7',
            fillOpacity: 0.25,
            weight: 2,
            dashArray: '4, 4',
          }).addTo(cadPreviewLayerRef.current);

          L.polyline([[p1.lat, p1.lng], [p2.lat, p2.lng]], {
            color: '#38bdf8',
            weight: 1.5,
            dashArray: '3, 3',
          }).addTo(cadPreviewLayerRef.current);
        } else if (cadDrawMode === 'rectangle') {
          if (cadDrawPoints.length === 1) {
            // Live base edge preview line
            L.polyline([[p1.lat, p1.lng], [p2.lat, p2.lng]], {
              color: '#f59e0b',
              weight: 2.5,
              dashArray: '5, 5',
            }).addTo(cadPreviewLayerRef.current);
          } else if (cadDrawPoints.length === 2) {
            // Live 3-point rotated rectangle preview
            const pA = cadDrawPoints[0];
            const pB = cadDrawPoints[1];
            const cosLat = Math.cos((0.5 * (pA.lat + pB.lat) * Math.PI) / 180.0);
            const dx = (pB.lng - pA.lng) * 111320.0 * cosLat;
            const dy = (pB.lat - pA.lat) * 111320.0;
            const baseLen = Math.max(1e-4, Math.hypot(dx, dy));
            const ux = dx / baseLen;
            const uy = dy / baseLen;
            const nx = -uy;
            const ny = ux;
            const v3x = (p2.lng - pB.lng) * 111320.0 * cosLat;
            const v3y = (p2.lat - pB.lat) * 111320.0;
            const widthM = v3x * nx + v3y * ny;

            const offLat = (widthM * ny) / 111320.0;
            const offLng = (widthM * nx) / (111320.0 * cosLat);

            const c1 = pA;
            const c2 = pB;
            const c3 = { lat: pB.lat + offLat, lng: pB.lng + offLng };
            const c4 = { lat: pA.lat + offLat, lng: pA.lng + offLng };

            L.polygon([[c1.lat, c1.lng], [c2.lat, c2.lng], [c3.lat, c3.lng], [c4.lat, c4.lng]], {
              color: '#f59e0b',
              fillColor: '#d97706',
              fillOpacity: 0.3,
              weight: 2,
              dashArray: '4, 4',
            }).addTo(cadPreviewLayerRef.current);
          }
        } else {
          // Rubber-band line
          L.polyline([[p1.lat, p1.lng], [p2.lat, p2.lng]], {
            color: '#fbbf24',
            weight: 2,
            dashArray: '4, 4',
          }).addTo(cadPreviewLayerRef.current);

          // For polygon / obstacle, also rubber-band closing line back to point 0
          if ((cadDrawMode === 'polygon' || cadDrawMode === 'obstacle') && cadDrawPoints.length >= 2) {
            L.polyline([[p2.lat, p2.lng], [cadDrawPoints[0].lat, cadDrawPoints[0].lng]], {
              color: '#94a3b8',
              weight: 1.5,
              dashArray: '3, 3',
            }).addTo(cadPreviewLayerRef.current);
          }
        }
      }
    }
  }, [cadDrawPoints, cadHoverFeedback, cadDrawMode]);

  // Update Basemap Tiles (Esri Satellite vs OpenStreetMap)
  const updateBasemapTiles = (group: L.LayerGroup, type: 'satellite' | 'streets') => {
    group.clearLayers();

    if (type === 'satellite') {
      // 1. Esri World Imagery (High-Resolution Satellite Orthophoto - 100% Free, NO API KEY)
      L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          attribution: 'Tiles &copy; Esri, Maxar, Earthstar Geographics',
          maxZoom: 18,
          maxNativeZoom: 17,
          crossOrigin: 'anonymous',
        }
      ).addTo(group);

      // 2. High-contrast Boundaries & Places label overlay
      L.tileLayer(
        'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
        {
          maxZoom: 18,
          maxNativeZoom: 17,
          opacity: 0.8,
          crossOrigin: 'anonymous',
        }
      ).addTo(group);
    } else {
      // OpenStreetMap Standard Street / Topo Map (100% Free, NO API KEY)
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 18,
        maxNativeZoom: 18,
        crossOrigin: 'anonymous',
      }).addTo(group);
    }
  };

  const handleToggleBasemap = () => {
    const nextType = basemapType === 'satellite' ? 'streets' : 'satellite';
    setBasemapType(nextType);
    if (tileLayerGroupRef.current) {
      updateBasemapTiles(tileLayerGroupRef.current, nextType);
    }
  };

  // Initialize Hardware-Accelerated River Solver on user's integrated/discrete GPU
  useEffect(() => {
    let isMounted = true;
    const initHardwareSolver = async () => {
      try {
        if (solverRef.current) {
          try {
            solverRef.current.dispose();
          } catch {}
          solverRef.current = null;
        }

        const solver = await createRiverSolver(preferredBackend);
        await solver.init(mesh, boundaries, structures, turbParams, sedParams);
        if (isMounted) {
          solverRef.current = solver;
          const state = solver.getState();
          let initialVol = 0;
          for (let c = 0; c < mesh.cells.length; c++) {
            initialVol += (state.hydro.depth[c] || 0) * mesh.cells[c].areaM2;
          }
          liveMassBudgetRef.current = {
            initialVolumeM3: initialVol,
            inflowVol: 0,
            outflowVol: 0,
            sourceVol: 0,
            hasFluxAccounting: typeof solver.getLastStepFluxes === 'function',
          };
          hydroRef.current = state.hydro;
          turbRef.current = state.turb;
          sedRef.current = state.sed;
          setHydro({ ...state.hydro });
          setTurb({ ...state.turb });
          setSed({ ...state.sed });
          setActiveGpuName(solver.getGpuDeviceName());
          setActiveBackendType(solver.getBackendType());
          setComputeShadersActive(solver.getBackendType() !== 'cpu');
        }
      } catch (err) {
        console.warn('Hardware solver initialization failed, using CPU adapter fallback:', err);
        const cpuSolver = await createRiverSolver('cpu');
        await cpuSolver.init(mesh, boundaries, structures, turbParams, sedParams);
        if (isMounted) {
          solverRef.current = cpuSolver;
          const state = cpuSolver.getState();
          let initialVol = 0;
          for (let c = 0; c < mesh.cells.length; c++) {
            initialVol += (state.hydro.depth[c] || 0) * mesh.cells[c].areaM2;
          }
          liveMassBudgetRef.current = {
            initialVolumeM3: initialVol,
            inflowVol: 0,
            outflowVol: 0,
            sourceVol: 0,
            hasFluxAccounting: typeof cpuSolver.getLastStepFluxes === 'function',
          };
          hydroRef.current = state.hydro;
          turbRef.current = state.turb;
          sedRef.current = state.sed;
          setHydro({ ...state.hydro });
          setTurb({ ...state.turb });
          setSed({ ...state.sed });
          setActiveGpuName(cpuSolver.getGpuDeviceName());
          setActiveBackendType('cpu');
          setComputeShadersActive(false);
        }
      }
    };
    initHardwareSolver();
    return () => {
      isMounted = false;
    };
  }, [mesh, boundaries, structures, turbParams, sedParams, preferredBackend]);

  // High-Performance Decoupled Real-Time Simulation Loop
  useEffect(() => {
    let animId: number;
    let frameCount = 0;
    let stepCountTotal = 0;
    let lastTime = performance.now();
    let readbackPending = false;

    const loop = () => {
      if (isSimulatingRef.current && !isReinitializingSolverRef.current) {
        const solver = solverRef.current;
        if (solver) {
          const stepsToRun = Math.max(1, simSpeedRef.current);
          const currentMesh = meshRef.current;
          const currentHydro = hydroRef.current;
          const dtCfl = computeStableTimeStep(currentMesh, currentHydro, 0.45, 0.3);

          for (let s = 0; s < stepsToRun; s++) {
            solver.step(dtCfl);
            if (typeof solver.getLastStepFluxes === 'function') {
              const stepFlux = solver.getLastStepFluxes();
              liveMassBudgetRef.current.inflowVol += stepFlux.inflowVolM3;
              liveMassBudgetRef.current.outflowVol += stepFlux.outflowVolM3;
              liveMassBudgetRef.current.sourceVol += stepFlux.sourceVolM3;
              liveMassBudgetRef.current.hasFluxAccounting = true;
            }
          }

          frameCount++;
          stepCountTotal += stepsToRun;

          const now = performance.now();
          if (now - lastTime >= 250) {
            const dtSec = (now - lastTime) / 1000.0;
            const currentFps = Math.round(frameCount / dtSec);
            const currentThroughput = Math.round(stepCountTotal / dtSec);
            setLiveFps(Math.min(60, Math.max(1, currentFps)));
            setLiveThroughput(currentThroughput);

            if (typeof solver.readback === 'function') {
              if (!readbackPending) {
                readbackPending = true;
                solver
                  .readback()
                  .then(() => {
                    const st = solver.getState();
                    hydroRef.current = st.hydro;
                    turbRef.current = st.turb;
                    sedRef.current = st.sed;
                    setHydro({ ...st.hydro });
                    setTurb({ ...st.turb });
                    setSed({ ...st.sed });
                  })
                  .finally(() => {
                    readbackPending = false;
                  });
              }
            } else {
              const state = solver.getState();
              hydroRef.current = state.hydro;
              turbRef.current = state.turb;
              sedRef.current = state.sed;
              setHydro({ ...state.hydro });
              setTurb({ ...state.turb });
              setSed({ ...state.sed });
            }

            frameCount = 0;
            stepCountTotal = 0;
            lastTime = now;
          }
        }
      }

      animId = requestAnimationFrame(loop);
    };

    animId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(animId);
  }, []);

  const handleToggleSimulating = () => {
    const nextSim = !isSimulating;
    setIsSimulating(nextSim);
    isSimulatingRef.current = nextSim;
    if (!nextSim && solverRef.current) {
      const solver = solverRef.current;
      if (typeof solver.readback === 'function') {
        solver.readback().then(() => {
          const state = solver.getState();
          setHydro({ ...state.hydro });
          setTurb({ ...state.turb });
          setSed({ ...state.sed });
        });
      } else {
        const state = solver.getState();
        setHydro({ ...state.hydro });
        setTurb({ ...state.turb });
        setSed({ ...state.sed });
      }
    }
  };

  // Handle Reach Change & Smooth Map Flight
  const handleSelectReach = async (newReach: RiverReachDefinition) => {
    isReinitializingSolverRef.current = true;
    setReach(newReach);

    // Reset reach shortening fraction to 1.0 (100% full river Origin to Disposure)
    // and let adaptive resolution compute optimal nx and aspect ratio along this river
    const resetOptions: RiverMeshOptions = {
      ...meshOptions,
      shortenReachFraction: 1.0,
      startStationM: undefined,
      endStationM: undefined,
      streamwiseStretchRatio: 1.0,
      streamwiseCellsCount: undefined,
      originOffsetXM: 0,
      originOffsetYM: 0,
      rotationAngleDeg: 0,
    };
    setMeshOptions(resetOptions);
    setMeshShiftM({ x: 0, y: 0, rot: 0 });
    setReachSpanPct(100);
    setReachStartPct(0);
    setEarthDemStatus(null);

    const newMesh = generateRiverGridMesh(newReach, resetOptions);
    setMesh(newMesh);
    meshRef.current = newMesh;

    const newBoundaries = computeDefaultBoundariesForMesh(newReach, newMesh, boundaries);
    setBoundaries(newBoundaries);

    // Pre-populate benchmark obstacle if Conical Flume is selected
    let initialStructures: RiverHydraulicStructure[] = [];
    if (newReach.id === 'conical-flume') {
      const midIdx = Math.floor(newMesh.cells.length / 2);
      const midCell = newMesh.cells[midIdx];
      const coneRadiusM = 4.0;
      const coneCenter = { lat: midCell.centerLat, lng: midCell.centerLng };
      const conePoints = createCirclePoints(coneCenter, coneRadiusM, 16);
      const coneStruct = createStructureFromMapPolyline(conePoints, 'circle', newMesh, {
        name: 'Conical Island Obstacle (d=8m)',
        crestElevationM: midCell.bedElevation + 2.5,
        isSolid: true,
        radiusM: coneRadiusM,
      });
      initialStructures = [coneStruct];
    }
    setStructures(initialStructures);

    const newHydro = createInitialHydroState(newMesh, newBoundaries, initialStructures);
    const newTurb = createInitialTurbulenceState(newMesh);
    const newSed = createInitialSedimentState(newMesh);
    setHydro(newHydro);
    setTurb(newTurb);
    setSed(newSed);
    setSwotObs(RiverDataService.getSwotData(newReach.id));
    setCalibrationResult(null);
    setSummary(null);
    setDetectedRiver(null);
    setMeshShiftM({ x: 0, y: 0, rot: 0 });

    // Update solver refs synchronously to avoid animation loop race condition
    meshRef.current = newMesh;
    boundariesRef.current = newBoundaries;
    hydroRef.current = newHydro;
    turbRef.current = newTurb;
    sedRef.current = newSed;
    structuresRef.current = initialStructures;

    if (solverRef.current) {
      try {
        await solverRef.current.init(
          newMesh,
          newBoundaries,
          initialStructures,
          turbParamsRef.current,
          sedParamsRef.current
        );
        const state = solverRef.current.getState();
        hydroRef.current = state.hydro;
        turbRef.current = state.turb;
        sedRef.current = state.sed;
        setHydro({ ...state.hydro });
        setTurb({ ...state.turb });
        setSed({ ...state.sed });
      } catch (err) {
        console.warn('Reach solver re-init warning:', err);
      } finally {
        isReinitializingSolverRef.current = false;
      }
    } else {
      isReinitializingSolverRef.current = false;
    }

    // Smoothly fly map to the new reach coordinates (capping maxZoom to 16 so satellite tiles never blank out)
    if (mapInstanceRef.current && newReach.bounds) {
      const [minLat, minLng, maxLat, maxLng] = newReach.bounds;
      mapInstanceRef.current.flyToBounds(
        [
          [minLat, minLng],
          [maxLat, maxLng],
        ],
        { padding: [60, 60], duration: 1.2, maxZoom: 16 }
      );
    }
  };

  // Apply LiDAR & Hydro-Enforced Bathymetry onto Computational Mesh
  const handleApplyLidarMesh = async (updatedMesh: RiverGridMesh, notice: string) => {
    isReinitializingSolverRef.current = true;
    try {
      meshRef.current = updatedMesh;
      setMesh({ ...updatedMesh });

      // Re-index CAD structures on new terrain elevations
      const updatedStructures = reindexStructuresOnMesh(structuresRef.current, updatedMesh);
      structuresRef.current = updatedStructures;
      setStructures(updatedStructures);

      // Re-calculate reach boundary depths
      const downstreamSlice = updatedMesh.cells.slice((updatedMesh.nx - 1) * updatedMesh.ny);
      const downstreamInvert = downstreamSlice.length > 0 ? Math.min(...downstreamSlice.map((c) => c.bedElevation)) : 100.0;
      const estDepth = Math.max(0.5, Math.min(6.0, reach.meanWidthM * 0.025));
      const updatedBoundaries: RiverBoundaryConditions = {
        ...boundaries,
        downstreamStageM: parseFloat((downstreamInvert + estDepth).toFixed(2)),
      };
      boundariesRef.current = updatedBoundaries;
      setBoundaries(updatedBoundaries);

      // Synchronize initial hydro, turbulence, and sediment state
      const refreshedHydro = createInitialHydroState(updatedMesh, updatedBoundaries, updatedStructures);
      const refreshedTurb = createInitialTurbulenceState(updatedMesh);
      const refreshedSed = createInitialSedimentState(updatedMesh);
      hydroRef.current = refreshedHydro;
      turbRef.current = refreshedTurb;
      sedRef.current = refreshedSed;
      setHydro({ ...refreshedHydro });
      setTurb({ ...refreshedTurb });
      setSed({ ...refreshedSed });

      if (solverRef.current) {
        await solverRef.current.init(
          updatedMesh,
          updatedBoundaries,
          updatedStructures,
          turbParamsRef.current,
          sedParamsRef.current
        );
      }

      setCadNotification(notice);
      setTimeout(() => setCadNotification(null), 4000);
    } catch (err: any) {
      console.warn('Failed to reinitialize solver after LiDAR application:', err);
    } finally {
      isReinitializingSolverRef.current = false;
    }
  };

  // Live Turbulence Statistics for Diagnostics Panel
  const liveTurbStats = useMemo(() => {
    const nCells = Math.min(mesh.cells.length, turb.nuT.length, turb.k.length);
    let maxNuT = 0;
    let sumNuT = 0;
    let maxK = 0;
    for (let c = 0; c < nCells; c++) {
      const nu = turb.nuT[c] || 0;
      const kv = turb.k[c] || 0;
      if (nu > maxNuT) maxNuT = nu;
      if (kv > maxK) maxK = kv;
      sumNuT += nu;
    }
    return {
      maxNuT,
      meanNuT: nCells > 0 ? sumNuT / nCells : 0,
      maxK,
    };
  }, [mesh.cells.length, turb]);

  // Direct Excel Export Handler
  const handleExportExcelDirect = async () => {
    setIsExportingExcel(true);
    try {
      let currentSummary: RiverCfdSummary | null = summary;
      if (!currentSummary) {
        const nCells = mesh.cells.length;
        let maxWaterDepthM = 0;
        let maxVelocityMs = 0;
        let maxWseM = -Infinity;
        let velWetSum = 0;
        let wetCount = 0;
        let inundationAreaM2 = 0;
        let totalWaterVolumeM3 = 0;
        let criticalFroudeCellsCount = 0;
        let maxScourDepthM = 0;
        let maxDepositionHeightM = 0;

        for (let c = 0; c < nCells; c++) {
          const d = hydro.depth[c] || 0;
          const v = hydro.velocityMag[c] || 0;
          const w = hydro.wse[c];
          const area = mesh.cells[c].areaM2 || 0;
          if (d > maxWaterDepthM) maxWaterDepthM = d;
          if (v > maxVelocityMs) maxVelocityMs = v;
          if (Number.isFinite(w) && w > maxWseM) maxWseM = w;
          totalWaterVolumeM3 += d * area;
          if (d > 0.01) {
            inundationAreaM2 += area;
            velWetSum += v;
            wetCount++;
          }
          if ((hydro.froude[c] || 0) >= 1.0) {
            criticalFroudeCellsCount++;
          }
          const dz = sed.bedElevationChangeM[c] || 0;
          if (dz < 0 && -dz > maxScourDepthM) maxScourDepthM = -dz;
          if (dz > 0 && dz > maxDepositionHeightM) maxDepositionHeightM = dz;
        }

        if (!Number.isFinite(maxWseM)) maxWseM = 0;
        const budget = liveMassBudgetRef.current;
        const denom = Math.max(1e-6, budget.initialVolumeM3 + budget.inflowVol + Math.abs(budget.sourceVol));
        const expectedVol = budget.initialVolumeM3 + budget.inflowVol - budget.outflowVol + budget.sourceVol;
        const massErrPct =
          hydro.stepCount === 0
            ? 0
            : budget.hasFluxAccounting
            ? (Math.abs(totalWaterVolumeM3 - expectedVol) / denom) * 100
            : 0;

        currentSummary = {
          converged: hydro.stepCount > 0 && Number.isFinite(maxWseM),
          totalTimeSimulatedSec: hydro.timeSec,
          totalSteps: hydro.stepCount,
          backendUsed: activeBackendType,
          maxWaterDepthM,
          maxVelocityMs,
          maxWseM,
          meanVelocityMs: wetCount > 0 ? velWetSum / wetCount : 0,
          totalInundationAreaHa: inundationAreaM2 / 10000,
          totalWaterVolumeM3,
          massConservationErrorPercent: massErrPct,
          criticalFroudeCellsCount,
          turbulenceSummary: {
            model: turbParams.model,
            maxNuT: liveTurbStats.maxNuT,
            meanNuT: liveTurbStats.meanNuT,
            maxK: liveTurbStats.maxK,
          },
          sedimentSummary: {
            formula: sedParams.formula,
            d50Mm: sedParams.d50Mm,
            totalScourVolumeM3: sed.cumulativeScourVolumeM3,
            totalDepositionVolumeM3: sed.cumulativeDepositionVolumeM3,
            netBedVolumeChangeM3: sed.cumulativeDepositionVolumeM3 - sed.cumulativeScourVolumeM3,
            maxScourDepthM,
            maxDepositionHeightM,
          },
          gaugeHydrographs: {},
        };
      }

      const buffer = await createRiverExcelWorkbook({
        reach,
        mesh,
        hydro,
        turb,
        sed,
        structures,
        summary: currentSummary,
        turbParams,
        sedParams,
        calibrationResult,
      });

      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      triggerFileDownload(blob, `${reach.id}_2D_River_CFD_Analysis.xlsx`);
    } catch (err: any) {
      setCadNotification(`Excel export failed: ${err.message}`);
      setTimeout(() => setCadNotification(null), 5000);
    } finally {
      setIsExportingExcel(false);
    }
  };

  // Computational Mesh Generation & CFD Discretization Handler
  const handleRegenerateMesh = (updatedOptions: Partial<RiverMeshOptions>) => {
    const merged = { ...meshOptions, ...updatedOptions };
    if (merged.shortenReachFraction !== undefined && merged.shortenReachFraction >= 0.999) {
      merged.startStationM = undefined;
      merged.endStationM = undefined;
    }
    setMeshOptions(merged);
    if (merged.shortenReachFraction !== undefined) {
      const spanPct = Math.max(1, Math.min(100, Math.round(merged.shortenReachFraction * 100)));
      setReachSpanPct(
        merged.streamwiseStretchRatio && merged.streamwiseStretchRatio > 1.0 && spanPct === 100
          ? Math.round(merged.streamwiseStretchRatio * 100)
          : spanPct
      );
      if (spanPct >= 100) setReachStartPct(0);
    }

    const newMesh = generateRiverGridMesh(reach, {
      ...merged,
      originOffsetXM: meshShiftM.x,
      originOffsetYM: meshShiftM.y,
      rotationAngleDeg: meshShiftM.rot,
      localRefinementStructures: structures,
    });
    setMesh(newMesh);
    meshRef.current = newMesh;

    // Keep downstream outlet stage physically valid if reach outlet shifted when shortened
    const updatedBoundaries = computeDefaultBoundariesForMesh(reach, newMesh, boundariesRef.current);
    const finalBoundaries: RiverBoundaryConditions = {
      ...boundariesRef.current,
      downstreamStageM: updatedBoundaries.downstreamStageM,
      downstreamSlope: updatedBoundaries.downstreamSlope,
    };
    setBoundaries(finalBoundaries);
    boundariesRef.current = finalBoundaries;

    // Re-index all existing solid structures on the new discretized mesh
    const updatedStructures = structures.map((s) => {
      if (s.coordinates && s.coordinates.length >= 3) {
        const res = findCellsInsidePolygon(s.coordinates, newMesh);
        return {
          ...s,
          cellIndices: res.cellIndices.length > 0 ? res.cellIndices : [Math.floor(newMesh.cells.length / 2)],
          stationM: res.stationM > 0 ? res.stationM : s.stationM,
        };
      }
      return s;
    });
    setStructures(updatedStructures);
    structuresRef.current = updatedStructures;

    const newHydro = createInitialHydroState(newMesh, finalBoundaries, updatedStructures);
    const newTurb = createInitialTurbulenceState(newMesh);
    const newSed = createInitialSedimentState(newMesh);

    setHydro(newHydro);
    setTurb(newTurb);
    setSed(newSed);

    hydroRef.current = newHydro;
    turbRef.current = newTurb;
    sedRef.current = newSed;

    setCadNotification(`Mesh discretized: ${newMesh.nx}×${newMesh.ny} cells (${newMesh.cells.length} finite volumes, ${(newMesh.reachLengthM / 1000).toFixed(2)} km)`);
    setTimeout(() => setCadNotification(null), 3500);
  };

  // Interactive Reach Span & Elongation / Shortening along River Shape
  const handleUpdateReachSpan = (newPct: number, explicitStartPct?: number) => {
    const clamped = Math.max(1, Math.min(300, Math.round(newPct)));
    const rawStart = explicitStartPct !== undefined ? explicitStartPct : reachStartPct;
    const clampedStart = clamped >= 100 ? 0 : Math.max(0, Math.min(100 - clamped, Math.round(rawStart)));
    setReachSpanPct(clamped);
    setReachStartPct(clampedStart);
    const ratio = clamped / 100.0;
    if (clamped < 100) {
      const startStationM = clampedStart > 0 ? (clampedStart / 100.0) * reach.reachLengthM : undefined;
      const endStationM =
        startStationM !== undefined
          ? Math.min(reach.reachLengthM, startStationM + reach.reachLengthM * ratio)
          : undefined;
      handleRegenerateMesh({
        shortenReachFraction: ratio,
        startStationM,
        endStationM,
        streamwiseStretchRatio: 1.0,
        streamwiseCellsCount: undefined,
      });
    } else if (clamped > 100) {
      handleRegenerateMesh({
        shortenReachFraction: 1.0,
        startStationM: undefined,
        endStationM: undefined,
        streamwiseStretchRatio: ratio,
        streamwiseCellsCount: undefined,
      });
    } else {
      handleRegenerateMesh({
        shortenReachFraction: 1.0,
        startStationM: undefined,
        endStationM: undefined,
        streamwiseStretchRatio: 1.0,
        streamwiseCellsCount: undefined,
      });
    }
  };

  const handleFocusActiveMesh = () => {
    if (!mapInstanceRef.current || !meshRef.current.bounds) return;
    const [minLat, minLng, maxLat, maxLng] = meshRef.current.bounds;
    mapInstanceRef.current.flyToBounds(
      [
        [minLat, minLng],
        [maxLat, maxLng],
      ],
      { padding: [50, 50], duration: 1.0, maxZoom: 16 }
    );
  };

  const handleTraceFullRiverAtClick = async (lat: number, lng: number, preferLiveOsm: boolean) => {
    setIsDetectingFullRiver(true);
    setDetectRiverError(null);
    try {
      const result = await detectFullRiverFromOriginToDisposure(lat, lng, { preferLiveOsm });
      await handleSelectReach(result.reach);
      setCadNotification(
        `Loaded full ${result.reach.name} (${(result.reach.reachLengthM / 1000).toFixed(1)} km Origin → Disposure, ${result.sourceType})`
      );
      setTimeout(() => setCadNotification(null), 5000);
    } catch (err: any) {
      setDetectRiverError(err?.message || 'Could not detect waterway at this point.');
    } finally {
      setIsDetectingFullRiver(false);
    }
  };

  // Direct 1-Click Sync with Global Earth DEM (Copernicus GLO-30 / SRTM 30m)
  const handleSyncEarthDemDirect = async () => {
    setIsSyncingEarthDem(true);
    setEarthDemStatus('Sampling Copernicus GLO-30 / SRTM 30m DEM...');
    try {
      const updatedMesh = await sampleLidarTerrainForMesh(meshRef.current, {
        customSourceLabel: 'Copernicus GLO-30 / SRTM 30m (Earth DEM)',
        carveDepthM: Math.max(1.2, Math.min(8.0, reach.meanWidthM * 0.035)),
      });
      await handleApplyLidarMesh(
        updatedMesh,
        `Conformed ${updatedMesh.cells.length} finite volumes to real Copernicus GLO-30 / SRTM 30m Earth DEM.`
      );
      const minZ = Math.min(...updatedMesh.cells.map((c) => c.bedElevation));
      const maxZ = Math.max(...updatedMesh.cells.map((c) => c.bedElevation));
      setEarthDemStatus(`✓ Earth DEM Synced (${minZ.toFixed(1)}m – ${maxZ.toFixed(1)}m)`);
      setTimeout(() => setEarthDemStatus(null), 5000);
    } catch (err: any) {
      console.error('Earth DEM sync failed:', err);
      setEarthDemStatus(`Earth DEM sync failed: ${err?.message || 'probe error'}`);
      setTimeout(() => setEarthDemStatus(null), 5000);
    } finally {
      setIsSyncingEarthDem(false);
    }
  };

  // Mesh Movement & Alignment Actions
  const handleTranslateMesh = async (dxM: number, dyM: number, syncSolver: boolean = true) => {
    if (dxM === 0 && dyM === 0) return;
    const updated = translateMesh(meshRef.current, dxM, dyM);
    meshRef.current = updated;
    setMesh(updated);
    setMeshShiftM((prev) => ({ ...prev, x: prev.x + dxM, y: prev.y + dyM }));

    if (syncSolver) {
      isReinitializingSolverRef.current = true;
      const updatedStructures = reindexStructuresOnMesh(structuresRef.current, updated);
      structuresRef.current = updatedStructures;
      setStructures(updatedStructures);

      if (solverRef.current) {
        try {
          await solverRef.current.init(
            updated,
            boundariesRef.current,
            updatedStructures,
            turbParamsRef.current,
            sedParamsRef.current
          );
          const state = solverRef.current.getState();
          hydroRef.current = state.hydro;
          turbRef.current = state.turb;
          sedRef.current = state.sed;
          setHydro({ ...state.hydro });
          setTurb({ ...state.turb });
          setSed({ ...state.sed });
        } catch (err) {
          console.warn('Failed to sync solver on mesh translate:', err);
        } finally {
          isReinitializingSolverRef.current = false;
        }
      } else {
        const newHydro = createInitialHydroState(updated, boundariesRef.current, updatedStructures);
        const newTurb = createInitialTurbulenceState(updated);
        const newSed = createInitialSedimentState(updated);
        hydroRef.current = newHydro;
        turbRef.current = newTurb;
        sedRef.current = newSed;
        setHydro(newHydro);
        setTurb(newTurb);
        setSed(newSed);
        isReinitializingSolverRef.current = false;
      }
      setCadNotification(`Mesh shifted: dx = ${dxM >= 0 ? '+' : ''}${dxM.toFixed(0)}m, dy = ${dyM >= 0 ? '+' : ''}${dyM.toFixed(0)}m`);
      setTimeout(() => setCadNotification(null), 2500);
    }
  };

  const handleRotateMesh = async (dAngleDeg: number, syncSolver: boolean = true) => {
    if (dAngleDeg === 0) return;
    const centerLat = 0.5 * (meshRef.current.bounds[0] + meshRef.current.bounds[2]);
    const centerLng = 0.5 * (meshRef.current.bounds[1] + meshRef.current.bounds[3]);
    const updated = rotateMesh(meshRef.current, dAngleDeg, [centerLat, centerLng]);
    meshRef.current = updated;
    setMesh(updated);
    setMeshShiftM((prev) => ({ ...prev, rot: prev.rot + dAngleDeg }));

    if (syncSolver) {
      isReinitializingSolverRef.current = true;
      const updatedStructures = reindexStructuresOnMesh(structuresRef.current, updated);
      structuresRef.current = updatedStructures;
      setStructures(updatedStructures);

      if (solverRef.current) {
        try {
          await solverRef.current.init(
            updated,
            boundariesRef.current,
            updatedStructures,
            turbParamsRef.current,
            sedParamsRef.current
          );
          const state = solverRef.current.getState();
          hydroRef.current = state.hydro;
          turbRef.current = state.turb;
          sedRef.current = state.sed;
          setHydro({ ...state.hydro });
          setTurb({ ...state.turb });
          setSed({ ...state.sed });
        } catch (err) {
          console.warn('Failed to sync solver on mesh rotate:', err);
        } finally {
          isReinitializingSolverRef.current = false;
        }
      } else {
        const newHydro = createInitialHydroState(updated, boundariesRef.current, updatedStructures);
        const newTurb = createInitialTurbulenceState(updated);
        const newSed = createInitialSedimentState(updated);
        hydroRef.current = newHydro;
        turbRef.current = newTurb;
        sedRef.current = newSed;
        setHydro(newHydro);
        setTurb(newTurb);
        setSed(newSed);
        isReinitializingSolverRef.current = false;
      }
      setCadNotification(`Mesh rotated: ${dAngleDeg >= 0 ? '+' : ''}${dAngleDeg.toFixed(1)}°`);
      setTimeout(() => setCadNotification(null), 2500);
    }
  };

  const handleResetMesh = async () => {
    isReinitializingSolverRef.current = true;
    const defaultMesh = generateRiverGridMesh(reach, {
      ...meshOptions,
      originOffsetXM: 0,
      originOffsetYM: 0,
      rotationAngleDeg: 0,
      localRefinementStructures: structuresRef.current,
    });
    meshRef.current = defaultMesh;
    setMesh(defaultMesh);
    setMeshShiftM({ x: 0, y: 0, rot: 0 });
    setReachSpanPct(100);
    setEarthDemStatus(null);

    const updatedStructures = reindexStructuresOnMesh(structuresRef.current, defaultMesh);
    structuresRef.current = updatedStructures;
    setStructures(updatedStructures);

    if (solverRef.current) {
      try {
        await solverRef.current.init(
          defaultMesh,
          boundariesRef.current,
          updatedStructures,
          turbParamsRef.current,
          sedParamsRef.current
        );
        const state = solverRef.current.getState();
        hydroRef.current = state.hydro;
        turbRef.current = state.turb;
        sedRef.current = state.sed;
        setHydro({ ...state.hydro });
        setTurb({ ...state.turb });
        setSed({ ...state.sed });
      } catch (err) {
        console.warn('Failed to reset solver on mesh reset:', err);
      } finally {
        isReinitializingSolverRef.current = false;
      }
    } else {
      const newHydro = createInitialHydroState(defaultMesh, boundariesRef.current, updatedStructures);
      const newTurb = createInitialTurbulenceState(defaultMesh);
      const newSed = createInitialSedimentState(defaultMesh);
      hydroRef.current = newHydro;
      turbRef.current = newTurb;
      sedRef.current = newSed;
      setHydro(newHydro);
      setTurb(newTurb);
      setSed(newSed);
      isReinitializingSolverRef.current = false;
    }

    setCadNotification('Mesh alignment reset to river thalweg centerline.');
    setTimeout(() => setCadNotification(null), 3000);
  };


  const handleTranslateMeshRef = useRef(handleTranslateMesh);
  handleTranslateMeshRef.current = handleTranslateMesh;
  const handleRotateMeshRef = useRef(handleRotateMesh);
  handleRotateMeshRef.current = handleRotateMesh;

  // 1. Mount / unmount Move Mesh gizmo layer on map
  useEffect(() => {
    const map = mapInstance || mapInstanceRef.current;
    const layer = moveMeshLayerRef.current;
    if (!map || !layer) return;

    if (!isMoveMeshMode) {
      layer.clearLayers();
      centerMarkerRef.current = null;
      rotMarkerRef.current = null;
      guideLineRef.current = null;
      isDraggingGizmoRef.current = null;
      return;
    }

    layer.clearLayers();

    const curMesh = meshRef.current;
    const centerLat = 0.5 * (curMesh.bounds[0] + curMesh.bounds[2]);
    const centerLng = 0.5 * (curMesh.bounds[1] + curMesh.bounds[3]);
    const downstreamPt = curMesh.centerline[curMesh.centerline.length - 1] || { lat: centerLat, lng: centerLng };

    // Center Translation Handle (Pure Direct Drag & Drop)
    const centerIcon = L.divIcon({
      className: 'move-mesh-center-gizmo',
      html: `
        <div style="position: relative; width: 48px; height: 48px; pointer-events: none; user-select: none;">
          <div data-drag="center" style="position: absolute; top: 0; left: 0; width: 48px; height: 48px; border-radius: 50%; background: radial-gradient(circle, rgba(6, 182, 212, 0.45) 0%, rgba(15, 23, 42, 0.95) 75%); border: 2.5px solid #06b6d4; box-shadow: 0 0 20px rgba(6, 182, 212, 0.8), 0 4px 12px rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; color: #22d3ee; font-size: 22px; cursor: grab; pointer-events: auto; transition: transform 0.15s ease;" title="Drag to move computational mesh">
            ✥
          </div>
          <div style="position: absolute; top: 54px; left: 50%; transform: translateX(-50%); padding: 2px 8px; background: rgba(15, 23, 42, 0.92); border: 1px solid rgba(6, 182, 212, 0.6); border-radius: 9999px; color: #a5f3fc; font-size: 10px; font-weight: 600; white-space: nowrap; pointer-events: none; box-shadow: 0 2px 6px rgba(0,0,0,0.6);">
            Drag to Move
          </div>
        </div>
      `,
      iconSize: [48, 48],
      iconAnchor: [24, 24],
    });

    const centerMarker = L.marker([centerLat, centerLng], {
      draggable: true,
      icon: centerIcon,
      zIndexOffset: 1000,
    }).addTo(layer);
    centerMarkerRef.current = centerMarker;

    let lastDragPos = { lat: centerLat, lng: centerLng };

    centerMarker.on('dragstart', (e: any) => {
      isDraggingGizmoRef.current = 'center';
      lastDragPos = e.target.getLatLng();
    });

    centerMarker.on('drag', (e: any) => {
      const curPos = e.target.getLatLng();
      const cLat = 0.5 * (meshRef.current.bounds[0] + meshRef.current.bounds[2]);
      const cosLat = Math.cos((cLat * Math.PI) / 180.0);
      const dxM = (curPos.lng - lastDragPos.lng) * 111320.0 * cosLat;
      const dyM = (curPos.lat - lastDragPos.lat) * 111320.0;
      if (Math.abs(dxM) >= 0.5 || Math.abs(dyM) >= 0.5) {
        lastDragPos = curPos;
        handleTranslateMeshRef.current(dxM, dyM, false);
      }
    });

    centerMarker.on('dragend', (e: any) => {
      const curPos = e.target.getLatLng();
      const cLat = 0.5 * (meshRef.current.bounds[0] + meshRef.current.bounds[2]);
      const cosLat = Math.cos((cLat * Math.PI) / 180.0);
      const dxM = (curPos.lng - lastDragPos.lng) * 111320.0 * cosLat;
      const dyM = (curPos.lat - lastDragPos.lat) * 111320.0;
      handleTranslateMeshRef.current(dxM, dyM, true);
      isDraggingGizmoRef.current = null;
      const curMeshNow = meshRef.current;
      const fLat = 0.5 * (curMeshNow.bounds[0] + curMeshNow.bounds[2]);
      const fLng = 0.5 * (curMeshNow.bounds[1] + curMeshNow.bounds[3]);
      const fDown = curMeshNow.centerline[curMeshNow.centerline.length - 1] || { lat: fLat, lng: fLng };
      centerMarker.setLatLng([fLat, fLng]);
      if (rotMarkerRef.current) rotMarkerRef.current.setLatLng([fDown.lat, fDown.lng]);
      if (guideLineRef.current) guideLineRef.current.setLatLngs([[fLat, fLng], [fDown.lat, fDown.lng]]);
    });

    // Downstream Rotation Handle (Pure Direct Drag & Drop)
    const rotIcon = L.divIcon({
      className: 'move-mesh-rot-gizmo',
      html: `
        <div style="position: relative; width: 42px; height: 42px; pointer-events: none; user-select: none;">
          <div data-drag="rot" style="position: absolute; top: 0; left: 0; width: 42px; height: 42px; border-radius: 50%; background: radial-gradient(circle, rgba(245, 158, 11, 0.45) 0%, rgba(69, 26, 3, 0.95) 75%); border: 2.5px solid #f59e0b; box-shadow: 0 0 16px rgba(245, 158, 11, 0.8), 0 4px 12px rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; color: #fde68a; font-size: 20px; cursor: grab; pointer-events: auto; transition: transform 0.15s ease;" title="Drag to rotate mesh around center">
            ↻
          </div>
          <div style="position: absolute; top: 48px; left: 50%; transform: translateX(-50%); padding: 2px 8px; background: rgba(15, 23, 42, 0.92); border: 1px solid rgba(245, 158, 11, 0.6); border-radius: 9999px; color: #fde68a; font-size: 10px; font-weight: 600; white-space: nowrap; pointer-events: none; box-shadow: 0 2px 6px rgba(0,0,0,0.6);">
            Drag to Rotate
          </div>
        </div>
      `,
      iconSize: [42, 42],
      iconAnchor: [21, 21],
    });

    const rotMarker = L.marker([downstreamPt.lat, downstreamPt.lng], {
      draggable: true,
      icon: rotIcon,
      zIndexOffset: 1000,
    }).addTo(layer);
    rotMarkerRef.current = rotMarker;

    let lastRotPos = { lat: downstreamPt.lat, lng: downstreamPt.lng };

    rotMarker.on('dragstart', (e: any) => {
      isDraggingGizmoRef.current = 'rot';
      lastRotPos = e.target.getLatLng();
    });

    rotMarker.on('drag', (e: any) => {
      const curPos = e.target.getLatLng();
      const curMeshNow = meshRef.current;
      const cLat = 0.5 * (curMeshNow.bounds[0] + curMeshNow.bounds[2]);
      const cLng = 0.5 * (curMeshNow.bounds[1] + curMeshNow.bounds[3]);
      const cosL = Math.cos((cLat * Math.PI) / 180.0);

      const aPrev = Math.atan2((lastRotPos.lat - cLat) * 111320.0, (lastRotPos.lng - cLng) * 111320.0 * cosL);
      const aCur = Math.atan2((curPos.lat - cLat) * 111320.0, (curPos.lng - cLng) * 111320.0 * cosL);
      let dDeg = ((aCur - aPrev) * 180.0) / Math.PI;
      if (dDeg > 180) dDeg -= 360;
      if (dDeg < -180) dDeg += 360;

      if (Math.abs(dDeg) >= 0.25) {
        lastRotPos = curPos;
        handleRotateMeshRef.current(dDeg, false);
      }
    });

    rotMarker.on('dragend', (e: any) => {
      const curPos = e.target.getLatLng();
      const curMeshNow = meshRef.current;
      const cLat = 0.5 * (curMeshNow.bounds[0] + curMeshNow.bounds[2]);
      const cLng = 0.5 * (curMeshNow.bounds[1] + curMeshNow.bounds[3]);
      const cosL = Math.cos((cLat * Math.PI) / 180.0);

      const aPrev = Math.atan2((lastRotPos.lat - cLat) * 111320.0, (lastRotPos.lng - cLng) * 111320.0 * cosL);
      const aCur = Math.atan2((curPos.lat - cLat) * 111320.0, (curPos.lng - cLng) * 111320.0 * cosL);
      let dDeg = ((aCur - aPrev) * 180.0) / Math.PI;
      if (dDeg > 180) dDeg -= 360;
      if (dDeg < -180) dDeg += 360;

      handleRotateMeshRef.current(dDeg, true);
      isDraggingGizmoRef.current = null;
      const finalDownstream = curMeshNow.centerline[curMeshNow.centerline.length - 1];
      rotMarker.setLatLng([finalDownstream.lat, finalDownstream.lng]);
    });

    // Connecting dashed line between center gizmo and rotation handle
    const guideLine = L.polyline(
      [
        [centerLat, centerLng],
        [downstreamPt.lat, downstreamPt.lng],
      ],
      {
        color: '#f59e0b',
        weight: 2.2,
        dashArray: '5, 5',
        opacity: 0.85,
      }
    ).addTo(layer);
    guideLineRef.current = guideLine;

    return () => {
      layer.clearLayers();
      centerMarkerRef.current = null;
      rotMarkerRef.current = null;
      guideLineRef.current = null;
      isDraggingGizmoRef.current = null;
    };
  }, [isMoveMeshMode, mapInstance]);

  // 2. Synchronize gizmo marker positions whenever mesh changes without recreating DOM elements
  useEffect(() => {
    if (!isMoveMeshMode || !centerMarkerRef.current || !rotMarkerRef.current || !guideLineRef.current) {
      return;
    }

    const curMesh = meshRef.current;
    const centerLat = 0.5 * (curMesh.bounds[0] + curMesh.bounds[2]);
    const centerLng = 0.5 * (curMesh.bounds[1] + curMesh.bounds[3]);
    const downstreamPt = curMesh.centerline[curMesh.centerline.length - 1] || { lat: centerLat, lng: centerLng };

    if (isDraggingGizmoRef.current === 'center') {
      rotMarkerRef.current.setLatLng([downstreamPt.lat, downstreamPt.lng]);
      guideLineRef.current.setLatLngs([centerMarkerRef.current.getLatLng(), [downstreamPt.lat, downstreamPt.lng]]);
    } else if (isDraggingGizmoRef.current === 'rot') {
      guideLineRef.current.setLatLngs([centerMarkerRef.current.getLatLng(), rotMarkerRef.current.getLatLng()]);
    } else {
      centerMarkerRef.current.setLatLng([centerLat, centerLng]);
      rotMarkerRef.current.setLatLng([downstreamPt.lat, downstreamPt.lng]);
      guideLineRef.current.setLatLngs([[centerLat, centerLng], [downstreamPt.lat, downstreamPt.lng]]);
    }
  }, [mesh, isMoveMeshMode]);

  // Keyboard Escape listener to exit Move Mesh mode cleanly
  useEffect(() => {
    if (!isMoveMeshMode) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) {
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        setIsMoveMeshMode(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMoveMeshMode]);

  // Complete Multi-Point Polyline / Polygon CAD Structure
  const handleCompleteCadPolyline = () => {
    if (!cadDrawMode || cadDrawPoints.length < 2) return;
    const newStruct = createStructureFromMapPolyline(
      cadDrawPoints,
      cadDrawMode,
      meshRef.current,
      {
        isSolid: cadIsSolidRef.current,
        wallThicknessM: cadWallThicknessMRef.current,
        crestElevationM: cadCrestHeightMRef.current,
        permeability: cadPermeabilityRef.current,
      }
    );
    installCadStructure(newStruct);
  };

  const handleStartCadDraw = (type: RiverStructureType) => {
    setCadDrawMode(type);
    setCadDrawPoints([]);
    setCadHoverFeedback(null);
    if (type === 'bridge-pier') {
      setCadNotification('🏛️ Pier Mode: Click once in the river channel to place a Bridge Pier.');
    } else if (type === 'circle') {
      setCadNotification('⭕ Circle Mode: Click center, then click outer edge to set radius.');
    } else if (type === 'rectangle') {
      setCadNotification('🔲 Rectangle Mode: Click Corner 1, Corner 2 (base edge), then Corner 3 (width) — or Complete after 2 points.');
    } else if (type === 'line') {
      setCadNotification('📏 Line Mode: Click start point, then click endpoint.');
    } else if (type === 'polygon' || type === 'obstacle') {
      setCadNotification(
        `🔷 ${type === 'obstacle' ? 'Obstacle' : 'Polygon'} Mode: Click vertices in sequence, then click 'Close Polygon'.`
      );
    } else if (type === 'spurdike') {
      setCadNotification('📐 Spur Dike Mode: Click bank root, then click inside river to set groyne length & angle.');
    } else {
      setCadNotification(`📐 CAD Mode Active: Click points on the river to install ${type.toUpperCase()}.`);
    }
  };

  const handleCancelCadDraw = () => {
    setCadDrawMode(null);
    setCadDrawPoints([]);
    setCadHoverFeedback(null);
    setCadNotification(null);
  };

  return (
    <div className="relative w-full h-[calc(100vh-64px)] flex flex-col bg-slate-950 text-slate-100 overflow-hidden font-sans">
      {/* Top Header & Optimized Engineering Toolbar */}
      <div className="px-3 py-1.5 bg-slate-900 border-b border-slate-800 flex flex-col gap-1.5 z-10 shadow-md">
        {/* Row 1: River Dropdown (Single Source), CFD Run, 3D Post-Processing & Exports */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Active River Selection Dropdown & Flow Metadata */}
          <div className="flex items-center gap-2 flex-wrap">
            <ReachSelector
              currentReach={reach}
              onSelectReach={handleSelectReach}
              onUpdateDischarge={(q) => setBoundaries((prev) => ({ ...prev, upstreamDischargeM3s: q }))}
              liveDischargeM3s={boundaries.upstreamDischargeM3s}
            />
          </div>

          {/* Simulation, ParaView 3D & Export Controls */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {/* Real-time Play / Pause 2D CFD */}
            <button
              onClick={handleToggleSimulating}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold transition shadow ${
                isSimulating
                  ? 'bg-amber-600 hover:bg-amber-500 text-white'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white'
              }`}
              title={isSimulating ? 'Pause active 2D CFD simulation' : 'Start interactive 2D finite-volume CFD'}
            >
              {isSimulating ? (
                <>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 9v6m4-6v6m7-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span>Pause CFD</span>
                </>
              ) : (
                <>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span>Run 2D CFD</span>
                </>
              )}
            </button>

            {/* Batch CFD Simulation Modal */}
            <button
              onClick={() => setIsSimulationPanelOpen(true)}
              className="flex items-center gap-1 px-2.5 py-1 bg-cyan-700 hover:bg-cyan-600 text-white rounded-lg text-xs font-semibold transition shadow"
              title="Open Batch CFD Simulation & Convergence Solver Panel"
            >
              <span>⚡ Batch Sim</span>
            </button>

            {/* Interactive ParaView 3D Visualizer Modal */}
            <button
              onClick={() => setIsParaView3DOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1 bg-gradient-to-r from-purple-700 to-indigo-600 hover:from-purple-600 hover:to-indigo-500 text-white rounded-lg text-xs font-bold transition shadow-md ring-1 ring-purple-400/50"
              title="Open ParaView-style Interactive 3D CFD Visualizer (Streamlines, Velocity Vectors, WSE, Cut Planes)"
            >
              <span>🌌</span>
              <span>ParaView 3D</span>
            </button>

            {/* Active Integrated GPU Hardware Accelerator Status Indicator */}
            <div className="relative flex items-center bg-slate-800 rounded-lg border border-slate-700 p-0.5 shadow-sm">
              <button
                onClick={() => setIsBackendDropdownOpen(!isBackendDropdownOpen)}
                className={`flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold rounded border transition ${
                  activeBackendType === 'webgpu'
                    ? 'text-cyan-300 bg-cyan-950/70 border-cyan-500/40 hover:bg-cyan-900/60'
                    : activeBackendType === 'webgl2'
                    ? 'text-blue-300 bg-blue-950/70 border-blue-500/40 hover:bg-blue-900/60'
                    : 'text-amber-300 bg-amber-950/60 border-amber-600/40 hover:bg-amber-900/50'
                }`}
                title={`Active Hardware: ${activeGpuName} (${activeBackendType.toUpperCase()}) | Compute Shaders: ${computeShadersActive ? 'ACTIVE' : 'OFF'} | Click to switch GPU backend`}
              >
                <span className={`w-2 h-2 rounded-full ${
                  computeShadersActive ? 'bg-emerald-400 animate-pulse shadow-[0_0_8px_rgba(52,211,153,0.8)]' : 'bg-amber-400'
                }`}></span>
                <span className="flex items-center gap-1">
                  <span>⚡</span>
                  <span className="truncate max-w-[140px] sm:max-w-[200px]">{activeGpuName}</span>
                </span>
                <span className="text-[10px] uppercase font-mono px-1 py-0.2 bg-black/40 rounded border border-white/10 text-slate-300">
                  {activeBackendType}
                </span>
                {isSimulating && (
                  <span className="text-[10px] font-mono text-emerald-400 ml-0.5 font-normal">
                    {liveFps} FPS · {liveThroughput}/s
                  </span>
                )}
                <span className="text-[9px] text-slate-400 ml-0.5">▼</span>
              </button>

              {/* Hardware Selection Dropdown Modal */}
              {isBackendDropdownOpen && (
                <div className="absolute top-full left-0 mt-1.5 w-72 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl p-2.5 z-[1000] text-xs flex flex-col gap-2">
                  <div className="flex items-center justify-between pb-1.5 border-b border-slate-800">
                    <span className="font-bold text-slate-200 flex items-center gap-1">
                      <span>💻</span> Hardware Acceleration
                    </span>
                    <button
                      onClick={() => setIsBackendDropdownOpen(false)}
                      className="text-slate-400 hover:text-white text-xs px-1"
                    >
                      ✕
                    </button>
                  </div>

                  <div className="text-[11px] text-slate-400">
                    <div><span className="text-slate-500">Detected GPU:</span> <span className="font-semibold text-slate-200">{activeGpuName}</span></div>
                    <div><span className="text-slate-500">Active Shaders:</span> <span className="font-semibold text-emerald-400">{computeShadersActive ? 'WGSL / GLSL GPGPU Active' : 'CPU Reference'}</span></div>
                    {isSimulating && (
                      <div><span className="text-slate-500">Throughput:</span> <span className="font-semibold text-cyan-300">{liveFps} FPS ({liveThroughput} steps/sec)</span></div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1 pt-1">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Select Engine Backend:</span>
                    <button
                      onClick={() => { setPreferredBackend('webgpu'); setIsBackendDropdownOpen(false); }}
                      className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-left transition ${
                        preferredBackend === 'webgpu'
                          ? 'bg-cyan-950/80 border-cyan-500 text-cyan-200 font-bold'
                          : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      <div className="flex flex-col">
                        <span>⚡ WebGPU Compute (Recommended)</span>
                        <span className="text-[10px] text-slate-400 font-normal">Integrated GPU hardware compute shaders</span>
                      </div>
                      {preferredBackend === 'webgpu' && <span className="text-cyan-400">✓</span>}
                    </button>

                    <button
                      onClick={() => { setPreferredBackend('webgl2'); setIsBackendDropdownOpen(false); }}
                      className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-left transition ${
                        preferredBackend === 'webgl2'
                          ? 'bg-blue-950/80 border-blue-500 text-blue-200 font-bold'
                          : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      <div className="flex flex-col">
                        <span>⚡ WebGL2 GPGPU Float Textures</span>
                        <span className="text-[10px] text-slate-400 font-normal">Broad integrated GPU shader compatibility</span>
                      </div>
                      {preferredBackend === 'webgl2' && <span className="text-blue-400">✓</span>}
                    </button>

                    <button
                      onClick={() => { setPreferredBackend('cpu'); setIsBackendDropdownOpen(false); }}
                      className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-left transition ${
                        preferredBackend === 'cpu'
                          ? 'bg-amber-950/80 border-amber-500 text-amber-200 font-bold'
                          : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      <div className="flex flex-col">
                        <span>💻 CPU Reference Solver</span>
                        <span className="text-[10px] text-slate-400 font-normal">Host CPU Finite-Volume verification reference</span>
                      </div>
                      {preferredBackend === 'cpu' && <span className="text-amber-400">✓</span>}
                    </button>
                  </div>
                </div>
              )}

            </div>

            {/* Direct 6-Sheet Engineering Excel Export */}
            <button
              onClick={handleExportExcelDirect}
              disabled={isExportingExcel}
              className="flex items-center gap-1 px-2.5 py-1 bg-emerald-800/80 hover:bg-emerald-700 text-emerald-100 border border-emerald-600 rounded-lg text-xs font-semibold transition shadow-sm"
              title="Export 6-Sheet Professional Engineering Excel Model (.xlsx)"
            >
              <span>📊</span>
              <span>{isExportingExcel ? 'Exporting...' : '.xlsx'}</span>
            </button>

            {/* Project Save / Load Modal */}
            <button
              onClick={() => setIsPersistenceOpen(true)}
              className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-medium transition shadow-sm"
              title="Import or Export River Project Archive (JSON / IndexedDB)"
            >
              <span>💾</span>
              <span>Project</span>
            </button>
          </div>
        </div>

        {/* Row 2: CAD Structure Drawing & Physics Configuration */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/60 text-xs">
          {/* CAD Hydraulic Structure Unified Selector (Zero Duplication) */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[10px] font-semibold text-amber-400 uppercase tracking-wider">
              Draw:
            </span>

            {/* Single Consolidated Civil Structures Dropdown */}
            <select
              value={cadDrawMode || ''}
              onChange={(e) => {
                if (e.target.value) {
                  handleStartCadDraw(e.target.value as RiverStructureType);
                }
              }}
              className={`px-2.5 py-0.5 rounded text-xs font-semibold border transition cursor-pointer bg-slate-800 border-slate-700 text-slate-200 focus:outline-none focus:border-amber-400 ${
                cadDrawMode
                  ? 'bg-amber-600 border-amber-400 text-white font-bold ring-2 ring-amber-400/50'
                  : 'hover:bg-slate-700'
              }`}
            >
              <option value="" disabled className="bg-slate-900 text-slate-400">
                {cadDrawMode ? `Drawing: ${cadDrawMode.toUpperCase()}` : '🏗️ Civil Structure / Obstacle ▾'}
              </option>
              <optgroup label="Civil Hydraulic Structures" className="bg-slate-900 text-amber-400 font-bold">
                <option value="levee" className="bg-slate-900 text-slate-100">🧱 Levee / Floodwall</option>
                <option value="weir" className="bg-slate-900 text-slate-100">🌊 Hydraulic Control Weir</option>
                <option value="bridge-pier" className="bg-slate-900 text-slate-100">🏛️ Bridge Pier</option>
                <option value="spurdike" className="bg-slate-900 text-slate-100">📐 Spur Dike / Groyne</option>
                <option value="bridge" className="bg-slate-900 text-slate-100">🌉 Bridge Deck & Piers</option>
                <option value="culvert" className="bg-slate-900 text-slate-100">🕳️ Culvert Barrel</option>
                <option value="gate" className="bg-slate-900 text-slate-100">🚪 Sluice / Radial Gate</option>
                <option value="custom-deflector" className="bg-slate-900 text-slate-100">🧭 Guide Bank Deflector</option>
                <option value="embankment" className="bg-slate-900 text-slate-100">🛡️ Road Embankment</option>
              </optgroup>
              <optgroup label="Geometric Solid Obstacles" className="bg-slate-900 text-cyan-400 font-bold">
                <option value="rectangle" className="bg-slate-900 text-slate-100">🔲 Rotated Rectangle</option>
                <option value="circle" className="bg-slate-900 text-slate-100">⭕ Circular Cylinder / Island</option>
                <option value="obstacle" className="bg-slate-900 text-slate-100">⬛ Arbitrary Solid Polygon</option>
              </optgroup>
            </select>

            {cadDrawMode && (
              <button
                type="button"
                onClick={handleCancelCadDraw}
                className="px-2 py-0.5 rounded text-[11px] font-semibold bg-rose-900/70 hover:bg-rose-800 text-rose-200 border border-rose-600 transition"
                title="Cancel Drawing Mode"
              >
                Cancel ✕
              </button>
            )}

            {/* Manage Structures Inspector */}
            <button
              onClick={() => setIsStructurePlacerOpen(true)}
              className="px-2 py-0.5 rounded text-[11px] font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-amber-300 ml-0.5"
              title="Open Hydraulic Structure Editor and Parameter Inspector"
            >
              Structures ({structures.filter((s) => s.enabled).length})
            </button>

            {/* Mesh Discretization Studio */}
            <button
              onClick={() => setIsMeshConfigModalOpen(true)}
              className="px-2 py-0.5 rounded text-[11px] font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 ml-0.5 shadow-sm"
              title="Open Computational Mesh Generation & CFD Discretization Studio"
            >
              📐 Mesh Studio ({mesh.nx}×{mesh.ny})
            </button>

            {/* Interactive Reach Span: Shorten (1%-99%) or Elongate (101%-300%) along River Shape */}
            <div
              className="flex items-center gap-1 bg-slate-900/90 border border-slate-700/80 rounded px-1.5 py-0.5 shadow-sm text-[11px] ml-0.5"
              title="Interactive Reach Length Span: Shorten (1%-99%) along full river or Elongate (101%-300%)"
            >
              <span className="text-[10px] text-cyan-400 font-semibold uppercase tracking-wider">Span:</span>
              <button
                type="button"
                onClick={() => handleUpdateReachSpan(Math.max(1, reachSpanPct <= 10 ? reachSpanPct - 2 : reachSpanPct - 10))}
                className="w-4 h-4 flex items-center justify-center rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 font-bold border border-slate-700 hover:border-cyan-500 transition leading-none text-xs"
                title="Shorten mesh coverage along river"
              >
                −
              </button>
              <span className="font-mono text-cyan-200 font-bold min-w-[34px] text-center text-[10px]">
                {reachSpanPct}%
              </span>
              <button
                type="button"
                onClick={() => handleUpdateReachSpan(Math.min(300, reachSpanPct < 10 ? 10 : reachSpanPct + 10))}
                className="w-4 h-4 flex items-center justify-center rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 font-bold border border-slate-700 hover:border-cyan-500 transition leading-none text-xs"
                title="Expand mesh coverage along river"
              >
                +
              </button>
              <span className="text-[10px] text-slate-400 font-mono hidden sm:inline">
                {mesh.reachLengthM >= 1000
                  ? `${(mesh.reachLengthM / 1000).toFixed(mesh.reachLengthM >= 100000 ? 0 : 1)}km`
                  : `${mesh.reachLengthM.toFixed(0)}m`}
              </span>
              {reachSpanPct !== 100 && (
                <button
                  type="button"
                  onClick={() => handleUpdateReachSpan(100, 0)}
                  className="text-[9px] text-amber-400 hover:text-amber-300 underline font-medium ml-0.5"
                  title="Reset to 100% full Origin-to-Disposure river"
                >
                  Full
                </button>
              )}
              <button
                type="button"
                onClick={handleFocusActiveMesh}
                className="text-[10px] text-cyan-300 hover:text-white px-1 rounded bg-slate-800/80 border border-slate-700/80 ml-0.5"
                title="Fit map view to active meshed river bounds"
                aria-label="Fit map to active mesh"
              >
                ⌖
              </button>
            </div>

            {/* Move & Align Mesh Button (Direct Drag & Drop) */}
            <button
              onClick={() => {
                const next = !isMoveMeshMode;
                setIsMoveMeshMode(next);
                if (next) {
                  setDetectedRiver(null);
                  setCadDrawMode(null);
                }
              }}
              className={`px-2 py-0.5 rounded text-[11px] font-medium border transition ml-0.5 ${
                isMoveMeshMode
                  ? 'bg-cyan-600 border-cyan-400 text-white shadow ring-2 ring-cyan-400/50'
                  : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-cyan-300'
              }`}
              title="Drag and drop directly on map to translate or rotate the computational mesh"
            >
              🕹️ Move Mesh
            </button>
          </div>

          {/* Physics Panels & Thematic Selectors */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              onClick={() => setIsCrossSectionEditorOpen(true)}
              className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded text-[11px] transition"
            >
              Sections
            </button>

            <button
              onClick={() => setIsTurbulencePanelOpen(true)}
              className="px-2 py-0.5 bg-slate-800 hover:bg-purple-900/40 text-purple-300 border border-purple-800/60 rounded text-[11px] transition"
            >
              RANS: {turbParams.model.toUpperCase()}
            </button>

            <button
              onClick={() => setIsSedimentPanelOpen(true)}
              className={`px-2 py-0.5 rounded text-[11px] transition border ${
                sedParams.enabled
                  ? 'bg-amber-950/40 text-amber-300 border-amber-800/60'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}
            >
              Sediment: {sedParams.enabled ? sedParams.formula.toUpperCase() : 'OFF'}
            </button>

            <button
              onClick={() => setIsCalibrationPanelOpen(true)}
              className="px-2 py-0.5 bg-blue-950/40 hover:bg-blue-900/60 text-blue-300 border border-blue-800/60 rounded text-[11px] transition"
            >
              SWOT Altimetry
            </button>

            <button
              onClick={() => setIsLidarStudioOpen(true)}
              className={`px-2 py-0.5 rounded text-[11px] font-medium border transition ${
                mesh.lidarMetadata
                  ? 'bg-cyan-950/70 border-cyan-500/80 text-cyan-200 ring-1 ring-cyan-500/40'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
              }`}
              title="Sample high-resolution LiDAR / Copernicus 30m or import drone survey point clouds"
            >
              <span>🛰️ LiDAR / DEM</span>
              {mesh.lidarMetadata && (
                <span className="ml-1 text-[9px] bg-cyan-500 text-slate-950 font-bold px-1 rounded-full">
                  ✓
                </span>
              )}
            </button>

            {/* Direct 1-Click Earth DEM Sync Button */}
            <button
              type="button"
              onClick={handleSyncEarthDemDirect}
              disabled={isSyncingEarthDem}
              className={`px-2 py-0.5 rounded text-[11px] font-medium border transition flex items-center gap-1 ${
                mesh.lidarMetadata || (earthDemStatus && earthDemStatus.includes('✓'))
                  ? 'bg-emerald-950/70 border-emerald-500/80 text-emerald-200 ring-1 ring-emerald-500/40'
                  : isSyncingEarthDem
                  ? 'bg-cyan-900/60 border-cyan-500 text-cyan-200 animate-pulse'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
              }`}
              title="Directly sample real Earth Copernicus GLO-30 & SRTM 30m DEM via Open-Meteo and conform mesh bathymetry to true global terrain"
            >
              <span>{isSyncingEarthDem ? '🛰️ Syncing...' : '🛰️ Sync Earth DEM'}</span>
              {(mesh.lidarMetadata || (earthDemStatus && earthDemStatus.includes('✓'))) && (
                <span className="text-[9px] bg-emerald-500 text-slate-950 font-bold px-1 rounded-full leading-none">
                  ✓
                </span>
              )}
            </button>

            {/* Thematic Field Mode Dropdown + Visual Toggles */}
            <div className="flex items-center gap-1.5 bg-slate-950/90 px-2 py-0.5 rounded-lg border border-slate-800 shadow-sm">
              <span className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Field:</span>
              <select
                value={thematicDisplay}
                onChange={(e) => setThematicDisplay(e.target.value as RiverThematicField)}
                className="bg-slate-900 border border-slate-700 hover:border-cyan-500 text-cyan-300 text-[11px] font-medium rounded px-2 py-0.5 focus:outline-none focus:ring-1 focus:ring-cyan-500 transition cursor-pointer"
                title="Select hydrodynamic or sediment transport scalar field"
              >
                <option value="depth">Depth (h) [m]</option>
                <option value="velocity">Velocity Magnitude |V| [m/s]</option>
                <option value="pressure">Total Dynamic Head (H) [m]</option>
                <option value="turbK">Turbulent Kinetic Energy (k) [m²/s²]</option>
                <option value="wse">Water Surface Elevation (WSE) [m]</option>
                <option value="froude">Froude Number (Fr)</option>
                <option value="shear">Bed Shear Stress (τ_b) [N/m²]</option>
                <option value="nuT">Eddy Viscosity (ν_t) [m²/s]</option>
                <option value="sediment">Sediment Concentration (C) [kg/m³]</option>
                <option value="bedChange">Bed Morphodynamics (Δz_b) [m]</option>
                <option value="dynamic-pressure">Non-Hydrostatic Dynamic Pressure (q) [Pa]</option>
                <option value="lts-tier">LTS Sub-Cycling Tier (k)</option>
              </select>

              <div className="h-3.5 w-px bg-slate-800" />

              <button
                onClick={() => setShowStreamlines(!showStreamlines)}
                className={`px-2 py-0.5 rounded text-[10px] font-medium border transition ${
                  showStreamlines ? 'bg-cyan-950/70 border-cyan-500 text-cyan-300 shadow-sm' : 'bg-transparent border-slate-800 text-slate-500 hover:text-slate-400'
                }`}
                title="Toggle Flow-3D / Ansys Animated Streamlines"
              >
                Streamlines
              </button>

              <button
                onClick={() => setShowVectors(!showVectors)}
                className={`px-2 py-0.5 rounded text-[10px] font-medium border transition ${
                  showVectors ? 'bg-cyan-950/70 border-cyan-500 text-cyan-300 shadow-sm' : 'bg-transparent border-slate-800 text-slate-500 hover:text-slate-400'
                }`}
                title="Toggle Velocity Direction Arrows"
              >
                Vectors
              </button>

              <button
                onClick={() => setShowMeshWireframe(!showMeshWireframe)}
                className={`px-2 py-0.5 rounded text-[10px] font-medium border transition ${
                  showMeshWireframe ? 'bg-cyan-950/70 border-cyan-500 text-cyan-300 shadow-sm' : 'bg-transparent border-slate-800 text-slate-500 hover:text-slate-400'
                }`}
                title="Toggle 2D CFD Computational Mesh Grid Wireframe"
              >
                Grid
              </button>
            </div>

            {/* Basemap Switcher (Satellite vs Street) */}
            <button
              onClick={handleToggleBasemap}
              className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded text-[11px] font-medium transition shadow-sm"
              title="Toggle between High-Res Satellite Orthophoto and Topo Map (No API Key Required)"
            >
              {basemapType === 'satellite' ? '🛰️ Satellite' : '🗺️ Streets'}
            </button>
          </div>
        </div>
      </div>

      {/* Main Map Viewport */}
      <div className={`relative flex-1 w-full h-full ${cadDrawMode ? 'cursor-crosshair' : ''}`}>
        <div
          ref={mapContainerRef}
          className="w-full h-full z-0 bg-[#0f172a] bg-[radial-gradient(#1e293b_1px,transparent_1px)] [background-size:24px_24px]"
        />

        {/* 2D CFD Canvas Results Overlay */}
        <RiverResultsOverlay
          map={mapInstance || mapInstanceRef.current}
          mesh={mesh}
          hydro={hydro}
          turb={turb}
          sed={sed}
          hydroRef={hydroRef}
          turbRef={turbRef}
          sedRef={sedRef}
          structures={structures}
          thematicDisplay={thematicDisplay}
          showVelocityVectors={showVectors}
          showStreamlines={showStreamlines}
          showMeshWireframe={showMeshWireframe}
          isSimulating={isSimulating}
          isMoveMeshMode={isMoveMeshMode}
          onSelectCell={(cell, idx) => setSelectedCell({ cell, idx })}
        />

        {/* Active CAD Drawing Banner & Precision Control HUD */}
        {cadDrawMode && (
          <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[500] bg-slate-900/95 backdrop-blur-md border border-amber-500 text-amber-200 px-4 py-2.5 rounded-2xl text-xs font-semibold shadow-2xl flex flex-wrap items-center gap-3 animate-fade-in max-w-4xl">
            <span className="text-base">📐</span>
            <div className="flex flex-col">
              <span className="font-bold text-amber-300">
                AutoCAD {cadDrawMode.toUpperCase()} ({cadDrawPoints.length} pts placed)
              </span>
              <span className="text-[11px] text-slate-300 font-normal">
                {cadHoverFeedback ? (
                  cadDrawMode === 'circle' ? (
                    <>
                      Radius:{' '}
                      <strong className="text-cyan-300">{cadHoverFeedback.distanceM.toFixed(1)} m</strong>{' '}
                      | Area:{' '}
                      <strong className="text-cyan-300">
                        {(Math.PI * Math.pow(cadHoverFeedback.distanceM, 2)).toFixed(0)} m²
                      </strong>
                    </>
                  ) : (
                    <>
                      Distance:{' '}
                      <strong className="text-cyan-300">{cadHoverFeedback.distanceM.toFixed(1)} m</strong>{' '}
                      | Angle: <strong className="text-cyan-300">{cadHoverFeedback.angleDeg}°</strong>
                    </>
                  )
                ) : cadDrawMode === 'bridge-pier' ? (
                  'Click any location in the river channel to place Bridge Pier.'
                ) : cadDrawMode === 'circle' ? (
                  cadDrawPoints.length === 0
                    ? 'Click center point of circle.'
                    : 'Click perimeter point to set radius.'
                ) : cadDrawMode === 'rectangle' ? (
                  cadDrawPoints.length === 0
                    ? 'Click Corner 1 of rectangle.'
                    : cadDrawPoints.length === 1
                    ? 'Click Corner 2 to set length & angle.'
                    : 'Click Corner 3 to set perpendicular width.'
                ) : cadDrawMode === 'line' ? (
                  cadDrawPoints.length === 0 ? 'Click line start point.' : 'Click line endpoint.'
                ) : (
                  'Click vertices in sequence across/along river. (Dbl-click or Enter to complete)'
                )}
              </span>
            </div>

            {/* Solid Masking vs Porous Toggle */}
            <button
              onClick={() => setCadIsSolid(!cadIsSolid)}
              className={`px-2 py-1 rounded text-[11px] font-bold border transition ${
                cadIsSolid
                  ? 'bg-rose-950/80 border-rose-500 text-rose-300'
                  : 'bg-cyan-950/80 border-cyan-500 text-cyan-300'
              }`}
              title="Solid masking completely blocks flow and applies reflective slip/no-slip wall boundary conditions"
            >
              {cadIsSolid ? '🛡️ Solid Mask (Obstacle)' : '🌊 Porous Wall / Hydraulic'}
            </button>

            {/* Thickness and Crest Height Controls */}
            <div className="flex items-center gap-2 text-[11px] text-slate-300 bg-slate-950/60 px-2 py-1 rounded border border-slate-800">
              <label className="flex items-center gap-1">
                <span>Thick:</span>
                <input
                  type="number"
                  step="0.5"
                  min="0.5"
                  max="50"
                  value={cadWallThicknessM}
                  onChange={(e) => setCadWallThicknessM(Math.max(0.2, parseFloat(e.target.value) || 2))}
                  className="w-12 bg-slate-800 text-amber-200 border border-slate-700 rounded px-1 text-center font-mono"
                />
                <span>m</span>
              </label>

              <label className="flex items-center gap-1">
                <span>Crest:</span>
                <input
                  type="number"
                  step="0.5"
                  min="0.5"
                  max="30"
                  value={cadCrestHeightM}
                  onChange={(e) => setCadCrestHeightM(Math.max(0.1, parseFloat(e.target.value) || 3.5))}
                  className="w-12 bg-slate-800 text-amber-200 border border-slate-700 rounded px-1 text-center font-mono"
                />
                <span>m</span>
              </label>

              {!cadIsSolid && (
                <label className="flex items-center gap-1" title="Permeability fraction (0 = solid barrier, 0.5 = 50% open)">
                  <span>Perm:</span>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    max="1"
                    value={cadPermeability}
                    onChange={(e) =>
                      setCadPermeability(Math.max(0.0, Math.min(1.0, parseFloat(e.target.value) || 0)))
                    }
                    className="w-12 bg-slate-800 text-cyan-300 border border-slate-700 rounded px-1 text-center font-mono"
                  />
                </label>
              )}
            </div>

            {/* Complete / Close Button */}
            {cadDrawMode === 'polygon' || cadDrawMode === 'obstacle' ? (
              <button
                onClick={handleCompleteCadPolyline}
                disabled={cadDrawPoints.length < 3}
                className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-lg text-[11px] font-bold transition shadow"
              >
                ✓ Close Polygon ({cadDrawPoints.length} pts)
              </button>
            ) : cadDrawMode === 'rectangle' && cadDrawPoints.length >= 2 ? (
              <button
                onClick={handleCompleteCadPolyline}
                className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[11px] font-bold transition shadow"
              >
                ✓ Complete Rectangle ({cadDrawPoints.length} pts)
              </button>
            ) : (
              cadDrawPoints.length >= 2 && (
                <button
                  onClick={handleCompleteCadPolyline}
                  className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[11px] font-bold transition shadow"
                >
                  ✓ Complete ({cadDrawPoints.length} pts)
                </button>
              )
            )}

            {/* Undo last point */}
            {cadDrawPoints.length > 0 && (
              <button
                onClick={() => setCadDrawPoints((prev) => prev.slice(0, -1))}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-amber-300 rounded-lg text-[11px] transition"
                title="Undo last placed vertex"
              >
                ↩ Undo
              </button>
            )}

            <button
              onClick={() => {
                setCadDrawMode(null);
                setCadDrawPoints([]);
                setCadHoverFeedback(null);
                setCadNotification(null);
              }}
              className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-[11px] transition font-bold"
            >
              Cancel
            </button>
          </div>
        )}

        {/* Move Mesh Active Banner (Pure Direct Drag & Drop - No Duplicate Controls) */}
        {isMoveMeshMode && (
          <div
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="absolute top-4 left-1/2 -translate-x-1/2 z-[1000] bg-slate-900/95 backdrop-blur-md border border-cyan-500/80 text-cyan-200 px-4 py-2 rounded-2xl shadow-2xl flex items-center gap-4 text-xs font-medium animate-fade-in"
          >
            <div className="flex items-center gap-2">
              <span className="text-cyan-400 font-bold text-base">✥</span>
              <span>Drag center handle to move • Drag amber handle to rotate</span>
            </div>
            {(meshShiftM.x !== 0 || meshShiftM.y !== 0 || meshShiftM.rot !== 0) && (
              <>
                <div className="h-4 w-px bg-slate-700" />
                <div className="font-mono text-[11px] text-slate-300">
                  Δ: {meshShiftM.x >= 0 ? '+' : ''}{meshShiftM.x.toFixed(0)}m, {meshShiftM.y >= 0 ? '+' : ''}{meshShiftM.y.toFixed(0)}m • {meshShiftM.rot >= 0 ? '+' : ''}{meshShiftM.rot.toFixed(1)}°
                </div>
                <button
                  onClick={handleResetMesh}
                  className="text-[11px] text-amber-400 hover:text-amber-300 font-semibold underline underline-offset-2 transition"
                  title="Reset mesh back to default reach alignment"
                >
                  Reset
                </button>
              </>
            )}
            <button
              onClick={() => setIsMoveMeshMode(false)}
              className="px-3 py-1 bg-cyan-600 hover:bg-cyan-500 text-white rounded-xl text-[11px] font-bold transition shadow-sm"
              title="Exit Move Mesh Mode (Esc)"
            >
              Done
            </button>
          </div>
        )}

        {/* CAD Notification Toast */}
        {cadNotification && (
          <div
            role="status"
            aria-live="polite"
            className="absolute top-16 left-1/2 -translate-x-1/2 z-[500] bg-slate-900/95 border border-amber-500/80 text-amber-200 px-4 py-2 rounded-xl text-xs font-medium shadow-2xl animate-fade-in flex items-center gap-3"
          >
            <span>{cadNotification}</span>
            <button
              type="button"
              onClick={() => setCadNotification(null)}
              className="text-amber-400 hover:text-white text-xs font-bold transition ml-1"
              aria-label="Dismiss CAD notification"
            >
              ✕
            </button>
          </div>
        )}

        {/* Earth DEM Sync Status Toast */}
        {earthDemStatus && (
          <div
            role="status"
            aria-live="polite"
            className="absolute top-24 left-1/2 -translate-x-1/2 z-[500] bg-slate-900/95 border border-cyan-500/80 text-cyan-200 px-4 py-2 rounded-xl text-xs font-medium shadow-2xl animate-fade-in flex items-center gap-2"
          >
            <span>🛰️</span>
            <span>{earthDemStatus}</span>
            <button
              type="button"
              onClick={() => setEarthDemStatus(null)}
              className="text-cyan-400 hover:text-white text-xs font-bold transition ml-2"
              aria-label="Dismiss Earth DEM status"
            >
              ✕
            </button>
          </div>
        )}

        {/* Auto-Detected River Floating Pill (When clicking the map) */}
        {detectedRiver && !isMoveMeshMode && (
          <div className="absolute top-4 left-4 z-[500] bg-slate-900/95 backdrop-blur-md border border-cyan-500/80 text-slate-100 p-3 rounded-2xl shadow-2xl text-xs max-w-sm flex flex-col gap-2 animate-fade-in">
            <div className="flex items-center justify-between border-b border-slate-800 pb-1.5">
              <span className="font-bold text-cyan-400 flex items-center gap-1.5">
                <span>🌊</span>
                <span>Origin → Disposure River Detection</span>
              </span>
              <button
                type="button"
                onClick={() => setDetectedRiver(null)}
                className="text-slate-400 hover:text-white"
              >
                ✕
              </button>
            </div>

            {detectedRiver.river && (
              <div>
                <div className="font-semibold text-slate-100">{detectedRiver.river.name}</div>
                <div className="text-[11px] text-slate-400">
                  {detectedRiver.river.originName || 'Origin'} → {detectedRiver.river.disposureName || 'Disposure'}
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5">
                  Q ≈ {detectedRiver.river.meanDischargeM3s.toLocaleString()} m³/s • W ≈{' '}
                  {detectedRiver.river.meanWidthM} m • {detectedRiver.distanceKm.toFixed(0)} km from pin
                </div>
              </div>
            )}

            <div className="text-[10px] text-slate-400 font-mono">
              Pin: [{detectedRiver.clickedLat.toFixed(4)}, {detectedRiver.clickedLng.toFixed(4)}]
            </div>

            {detectRiverError && (
              <div className="text-[11px] text-rose-300 bg-rose-950/70 border border-rose-800/70 px-2 py-1 rounded-lg">
                {detectRiverError}
              </div>
            )}

            {detectedRiver.river && detectedRiver.distanceKm <= 60 ? (
              <>
                <button
                  type="button"
                  disabled={isDetectingFullRiver}
                  onClick={() => handleSelectReach(convertEntryToReachDefinition(detectedRiver.river))}
                  className="w-full py-1.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white rounded-lg text-xs font-bold transition shadow"
                >
                  Mesh Full {detectedRiver.river.name} (Origin → Disposure) →
                </button>
                <button
                  type="button"
                  disabled={isDetectingFullRiver}
                  onClick={() =>
                    void handleTraceFullRiverAtClick(detectedRiver.clickedLat, detectedRiver.clickedLng, true)
                  }
                  className="w-full py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 rounded-lg text-[11px] font-medium transition"
                >
                  {isDetectingFullRiver ? 'Tracing OSM + Copernicus DEM...' : 'Trace Exact Live Waterway at Pin (OSM + DEM)'}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={isDetectingFullRiver}
                  onClick={() =>
                    void handleTraceFullRiverAtClick(detectedRiver.clickedLat, detectedRiver.clickedLng, true)
                  }
                  className="w-full py-1.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white rounded-lg text-xs font-bold transition shadow"
                >
                  {isDetectingFullRiver
                    ? 'Tracing Origin → Disposure (OSM + DEM)...'
                    : '🌊 Trace Full River at Pin (Origin → Disposure)'}
                </button>
                {detectedRiver.river && (
                  <button
                    type="button"
                    disabled={isDetectingFullRiver}
                    onClick={() => handleSelectReach(convertEntryToReachDefinition(detectedRiver.river))}
                    className="w-full py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 rounded-lg text-[11px] font-medium transition"
                  >
                    Or load {detectedRiver.river.name} ({detectedRiver.distanceKm.toFixed(0)} km away)
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {/* Floating Cell Inspector HUD */}
        {selectedCell && (
          <div className="absolute bottom-6 left-6 z-[500] bg-slate-900/95 backdrop-blur border border-slate-800 rounded-xl p-3.5 shadow-2xl text-xs max-w-xs w-full space-y-2">
            <div className="flex items-center justify-between border-b border-slate-800 pb-1.5">
              <span className="font-semibold text-cyan-400">
                Cell #{selectedCell.cell.id} ({selectedCell.cell.i}, {selectedCell.cell.j})
              </span>
              <div className="flex items-center gap-1.5">
                <ConfidenceBadge tier={reach.accuracyTier} compact />
                <button onClick={() => setSelectedCell(null)} className="text-slate-400 hover:text-white">
                  ✕
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px]">
              <div>
                <span className="text-slate-400">Bed Elevation:</span>{' '}
                <strong className="text-slate-200">{selectedCell.cell.bedElevation.toFixed(2)} m</strong>
              </div>
              <div>
                <span className="text-slate-400">Water Depth:</span>{' '}
                <strong className="text-cyan-300">{hydro.depth[selectedCell.idx].toFixed(2)} m</strong>
              </div>
              <div>
                <span className="text-slate-400">WSE:</span>{' '}
                <strong className="text-slate-200">{hydro.wse[selectedCell.idx].toFixed(2)} m</strong>
              </div>
              <div>
                <span className="text-slate-400">Velocity:</span>{' '}
                <strong className="text-amber-300">{hydro.velocityMag[selectedCell.idx].toFixed(2)} m/s</strong>
              </div>
              <div>
                <span className="text-slate-400">Froude Fr:</span>{' '}
                <strong className={hydro.froude[selectedCell.idx] >= 1 ? 'text-red-400' : 'text-slate-300'}>
                  {hydro.froude[selectedCell.idx].toFixed(2)}
                </strong>
              </div>
              <div>
                <span className="text-slate-400">Shear Stress:</span>{' '}
                <strong className="text-slate-200">{hydro.shearStress[selectedCell.idx].toFixed(1)} Pa</strong>
              </div>
              <div>
                <span className="text-slate-400">Eddy Visc ν_t:</span>{' '}
                <strong className="text-purple-300">{turb.nuT[selectedCell.idx].toFixed(4)} m²/s</strong>
              </div>
              <div>
                <span className="text-slate-400">Sediment C:</span>{' '}
                <strong className="text-amber-400">{sed.concentrationKgM3[selectedCell.idx].toFixed(3)} kg/m³</strong>
              </div>
              <div>
                <span className="text-slate-400">Bed Shift Δz_b:</span>{' '}
                <strong
                  className={sed.bedElevationChangeM[selectedCell.idx] < 0 ? 'text-rose-400' : 'text-emerald-400'}
                >
                  {sed.bedElevationChangeM[selectedCell.idx].toFixed(4)} m
                </strong>
              </div>
              <div>
                <span className="text-slate-400">Manning n:</span>{' '}
                <strong className="text-slate-300">{selectedCell.cell.manningN.toFixed(3)}</strong>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Cross-Section Geometry Editor Modal */}
      <CrossSectionEditor
        isOpen={isCrossSectionEditorOpen}
        onClose={() => setIsCrossSectionEditorOpen(false)}
        crossSections={reach.crossSections}
        onUpdateSections={(updated) => {
          const updatedReach = { ...reach, crossSections: updated };
          setReach(updatedReach);
          const newMesh = generateRiverGridMesh(updatedReach);
          setMesh(newMesh);
        }}
        currentSimWaterDepthM={hydro.depth[0] || 1.5}
      />

      {/* CAD Hydraulic Structures Placer Modal */}
      <StructurePlacer
        isOpen={isStructurePlacerOpen}
        onClose={() => setIsStructurePlacerOpen(false)}
        mesh={mesh}
        structures={structures}
        onUpdateStructures={(updated) => setStructures(updated)}
        onStartMapDrawStructure={handleStartCadDraw}
      />

      {/* RANS Turbulence Configuration Panel */}
      <TurbulencePanel
        isOpen={isTurbulencePanelOpen}
        onClose={() => setIsTurbulencePanelOpen(false)}
        parameters={turbParams}
        onUpdateParameters={(params) => setTurbParams(params)}
        currentMaxNuT={liveTurbStats.maxNuT}
        currentMeanNuT={liveTurbStats.meanNuT}
        currentMaxK={liveTurbStats.maxK}
      />

      {/* Sediment Transport Configuration Panel */}
      <SedimentPanel
        isOpen={isSedimentPanelOpen}
        onClose={() => setIsSedimentPanelOpen(false)}
        parameters={sedParams}
        onUpdateParameters={(params) => setSedParams(params)}
        cumulativeScourM3={sed.cumulativeScourVolumeM3}
        cumulativeDepoM3={sed.cumulativeDepositionVolumeM3}
      />

      {/* NASA SWOT Calibration Panel */}
      <CalibrationPanel
        isOpen={isCalibrationPanelOpen}
        onClose={() => setIsCalibrationPanelOpen(false)}
        mesh={mesh}
        hydro={hydro}
        swotObs={swotObs}
        onCalibrationResult={(res) => setCalibrationResult(res)}
        onApplyCalibratedManningN={(newN) => {
          setBoundaries((prev) => ({ ...prev, manningRoughnessDefault: newN }));
          const updatedReach: RiverReachDefinition = {
            ...reach,
            defaultManningN: newN,
            accuracyTier: 'Calibrated (SWOT)',
          };
          setReach(updatedReach);
          const updatedMesh = generateRiverGridMesh(updatedReach, {
            ...meshOptions,
            originOffsetXM: meshShiftM.x,
            originOffsetYM: meshShiftM.y,
            rotationAngleDeg: meshShiftM.rot,
            localRefinementStructures: structures,
          });
          setMesh(updatedMesh);
        }}
      />

      {/* Full-Scale 2D CFD Simulation Panel */}
      <SimulationPanel
        isOpen={isSimulationPanelOpen}
        onClose={() => setIsSimulationPanelOpen(false)}
        reach={reach}
        mesh={mesh}
        boundaries={boundaries}
        structures={structures}
        turbParams={turbParams}
        sedParams={sedParams}
        calibrationResult={calibrationResult}
        onSimulationFinished={(finalHydro, finalTurb, finalSed, resSummary) => {
          setHydro({ ...finalHydro });
          setTurb({ ...finalTurb });
          setSed({ ...finalSed });
          setSummary(resSummary);
          if (swotObs) {
            const cal = evaluateSwotCalibration(mesh, finalHydro, swotObs);
            setCalibrationResult(cal);
          }
        }}
      />

      {/* Local IndexedDB Project Persistence Modal */}
      <ReachPersistence
        isOpen={isPersistenceOpen}
        onClose={() => setIsPersistenceOpen(false)}
        reach={reach}
        mesh={mesh}
        boundaries={boundaries}
        structures={structures}
        gauges={[]}
        swotObservation={swotObs || undefined}
        turbParams={turbParams}
        sedParams={sedParams}
        onLoadArchive={(archive) => {
          isReinitializingSolverRef.current = true;
          const loadedReach = archive.reach;
          const loadedBoundaries = archive.boundaries || boundaries;
          const loadedStructures = archive.structures || [];
          const loadedTurb = archive.turbParams || turbParams;
          const loadedSed = archive.sedParams || sedParams;
          const loadedMesh =
            archive.mesh && archive.mesh.cells?.length > 0
              ? archive.mesh
              : generateRiverGridMesh(loadedReach);

          setReach(loadedReach);
          setBoundaries(loadedBoundaries);
          boundariesRef.current = loadedBoundaries;
          setStructures(loadedStructures);
          structuresRef.current = loadedStructures;
          setTurbParams(loadedTurb);
          turbParamsRef.current = loadedTurb;
          setSedParams(loadedSed);
          sedParamsRef.current = loadedSed;
          setMesh(loadedMesh);
          meshRef.current = loadedMesh;
          setSwotObs(archive.swotObservation ?? RiverDataService.getSwotData(loadedReach.id));
          setCalibrationResult(null);
          setSummary(null);
          setDetectedRiver(null);

          const restoredHydro = createInitialHydroState(loadedMesh, loadedBoundaries, loadedStructures);
          const restoredTurb = createInitialTurbulenceState(loadedMesh);
          const restoredSed = createInitialSedimentState(loadedMesh);
          hydroRef.current = restoredHydro;
          turbRef.current = restoredTurb;
          sedRef.current = restoredSed;
          setHydro(restoredHydro);
          setTurb(restoredTurb);
          setSed(restoredSed);
          isReinitializingSolverRef.current = false;

          if (mapInstanceRef.current && loadedReach.bounds) {
            const [minLat, minLng, maxLat, maxLng] = loadedReach.bounds;
            mapInstanceRef.current.flyToBounds(
              [
                [minLat, minLng],
                [maxLat, maxLng],
              ],
              { padding: [60, 60], duration: 1.2, maxZoom: 16 }
            );
          }
        }}
      />

      {/* Interactive ParaView 3D CFD Post-Processing Visualizer */}
      <ParaView3DVisualizer
        isOpen={isParaView3DOpen}
        onClose={() => setIsParaView3DOpen(false)}
        reach={reach}
        mesh={mesh}
        hydro={hydro}
        turb={turb}
        sed={sed}
        structures={structures}
        boundaries={boundaries}
        isSimulating={isSimulating}
        onToggleSimulation={handleToggleSimulating}
      />

      {/* High-Resolution LiDAR & Field Survey Terrain Studio Modal */}
      <LidarTerrainStudio
        isOpen={isLidarStudioOpen}
        onClose={() => setIsLidarStudioOpen(false)}
        mesh={mesh}
        onApplyLidarMesh={handleApplyLidarMesh}
      />

      {/* Completely Modifiable Mesh Generation & CFD Discretization Studio Modal */}
      {isMeshConfigModalOpen && (
        <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/75 backdrop-blur-md p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Computational Mesh Generation & CFD Discretization"
            className="bg-slate-900 border border-slate-800 rounded-2xl max-w-2xl w-full p-6 shadow-2xl text-slate-100 flex flex-col gap-4 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2.5">
                <span className="p-2 bg-cyan-500/20 text-cyan-400 rounded-xl text-lg">📐</span>
                <div>
                  <h3 className="text-lg font-bold text-slate-100">
                    Computational Mesh Generation & CFD Discretization
                  </h3>
                  <p className="text-xs text-slate-400">
                    Interactive curvilinear grid grading, solid boundary refinement, and lateral floodplain scaling
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsMeshConfigModalOpen(false)}
                aria-label="Close mesh configuration dialog"
                className="text-slate-400 hover:text-white transition"
              >
                ✕
              </button>
            </div>

            {/* Mesh Statistics Summary Card */}
            <div className="grid grid-cols-4 gap-2 bg-slate-950/80 p-3 rounded-xl border border-slate-800 text-xs">
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">Grid Dimensions</span>
                <span className="text-cyan-400 font-mono font-bold">
                  {mesh.nx} × {mesh.ny}
                </span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">Total Finite Volumes</span>
                <span className="text-emerald-400 font-mono font-bold">{mesh.cells.length} cells</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">Mean Cell Spacing Δx</span>
                <span className="text-amber-400 font-mono font-bold">
                  {(mesh.reachLengthM / Math.max(1, mesh.nx)).toFixed(1)} m
                </span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">Cross-Channel Δy</span>
                <span className="text-purple-400 font-mono font-bold">
                  {(mesh.meanWidthM / Math.max(1, mesh.ny)).toFixed(1)} m
                </span>
              </div>
            </div>

            {/* Quick River Shape & Flume Presets */}
            <div className="bg-slate-950/80 p-3 rounded-xl border border-slate-800">
              <span className="text-slate-400 block text-[10px] uppercase font-semibold mb-2">
                ⚡ Rapid Reach Shape Presets (Elongate, Compress, Taper, Flume)
              </span>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                {[
                  {
                    name: '🏞️ Natural Reach',
                    opts: { streamwiseStretchRatio: 1.0, channelWidthScaling: 1.0, longitudinalTaperRatio: 1.0, meanderCurvatureScale: 1.0, asymmetricBankRatio: 0.0 },
                  },
                  {
                    name: '📏 Straight Flume',
                    opts: { streamwiseStretchRatio: 1.0, channelWidthScaling: 1.0, longitudinalTaperRatio: 1.0, meanderCurvatureScale: 0.0, asymmetricBankRatio: 0.0 },
                  },
                  {
                    name: '🌊 Convergent Gorge',
                    opts: { streamwiseStretchRatio: 1.0, channelWidthScaling: 0.8, longitudinalTaperRatio: 0.4, meanderCurvatureScale: 0.8, asymmetricBankRatio: 0.0 },
                  },
                  {
                    name: '🌾 Expanding Delta',
                    opts: { streamwiseStretchRatio: 1.25, channelWidthScaling: 1.3, longitudinalTaperRatio: 2.2, meanderCurvatureScale: 1.0, asymmetricBankRatio: 0.0 },
                  },
                  {
                    name: '🌀 S-Curve Meander',
                    opts: { streamwiseStretchRatio: 1.0, channelWidthScaling: 1.0, longitudinalTaperRatio: 1.0, meanderCurvatureScale: 1.8, asymmetricBankRatio: 0.0 },
                  },
                  {
                    name: '⚡ Compressed Chute',
                    opts: { streamwiseStretchRatio: 0.5, channelWidthScaling: 0.7, longitudinalTaperRatio: 0.7, meanderCurvatureScale: 0.3, asymmetricBankRatio: 0.0 },
                  },
                ].map((preset, pIdx) => (
                  <button
                    key={pIdx}
                    type="button"
                    onClick={() => handleRegenerateMesh(preset.opts)}
                    className="px-2 py-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-700/80 hover:border-cyan-500/80 rounded-lg text-[11px] font-medium text-slate-200 transition text-center shadow-sm"
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
            </div>

            {/* Parameters Form */}
            <div className="space-y-4 text-xs">
              {/* Primary: River Reach Coverage & Centerline Shortening */}
              <div className="bg-slate-950/80 p-3.5 rounded-xl border border-cyan-800/60 shadow-inner space-y-3">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2 flex-wrap gap-2">
                  <div>
                    <span className="text-cyan-400 font-bold uppercase tracking-wider text-[11px] flex items-center gap-1.5">
                      <span>🌊</span> Full-River Origin-to-Disposure Coverage &amp; Shortening
                    </span>
                    <span className="text-[10px] text-slate-400 block mt-0.5">
                      Full Course Length: <strong className="text-slate-200">{(reach.reachLengthM / 1000).toFixed(2)} km</strong> ({Math.round(reach.reachLengthM).toLocaleString()} m)
                    </span>
                  </div>
                  <div className="flex items-center gap-1 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleUpdateReachSpan(100, 0)}
                      className={`px-2 py-1 rounded text-[10px] font-bold border transition ${
                        (meshOptions.shortenReachFraction ?? 1.0) >= 0.999
                          ? 'bg-emerald-950 border-emerald-500 text-emerald-300 shadow-sm'
                          : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-emerald-500/60'
                      }`}
                      title="Simulate 100% complete river from Origin to Disposure"
                    >
                      ✓ Full River (100%)
                    </button>
                    {[75, 50, 25, 10, 2].map((pctPreset) => (
                      <button
                        key={pctPreset}
                        type="button"
                        onClick={() => handleUpdateReachSpan(pctPreset)}
                        className={`px-2 py-1 border rounded text-[10px] font-semibold transition ${
                          Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100) === pctPreset
                            ? 'bg-cyan-950 border-cyan-500 text-cyan-300'
                            : 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-700'
                        }`}
                      >
                        {pctPreset}%
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={handleFocusActiveMesh}
                      className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 rounded text-[10px] font-semibold"
                      title="Zoom map directly to active sub-reach or full river mesh"
                    >
                      ⌖ Focus Map
                    </button>
                  </div>
                </div>

                <div>
                  <div className="flex justify-between items-center text-slate-300 font-semibold mb-1">
                    <span>Active Computational Mesh Span</span>
                    <span className="font-mono text-cyan-300 text-xs">
                      {Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100)}%
                      <span className="text-slate-400 font-normal ml-1.5">
                        ({(mesh.reachLengthM / 1000).toFixed(2)} km of {(reach.reachLengthM / 1000).toFixed(2)} km)
                      </span>
                    </span>
                  </div>
                  <input
                    type="range"
                    min="1"
                    max="100"
                    step="1"
                    aria-label="Shorten river mesh coverage percentage"
                    value={Math.max(1, Math.min(100, Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100)))}
                    onChange={(e) => handleUpdateReachSpan(parseInt(e.target.value, 10))}
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <div className="flex justify-between text-[10px] text-slate-500 mt-1">
                    <span>1% (Short Local Sub-Reach)</span>
                    <span className="text-emerald-400 font-semibold">100% (Full Origin → Disposure)</span>
                  </div>
                </div>

                {(meshOptions.shortenReachFraction ?? 1.0) < 0.999 && (
                  <div className="pt-2 border-t border-slate-800/80">
                    <div className="flex justify-between items-center text-slate-300 font-semibold mb-1">
                      <span>Sub-Reach Origin Offset along River</span>
                      <span className="font-mono text-amber-300 text-xs">
                        {reachStartPct}% → {Math.min(100, reachStartPct + Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100))}%
                        <span className="text-slate-400 font-normal ml-1.5">
                          ({((reachStartPct / 100) * (reach.reachLengthM / 1000)).toFixed(1)} km downstream of origin)
                        </span>
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max={Math.max(0, 100 - Math.max(1, Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100)))}
                      step="1"
                      aria-label="Sub-reach start offset percentage from river origin"
                      value={Math.min(reachStartPct, Math.max(0, 100 - Math.max(1, Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100))))}
                      onChange={(e) =>
                        handleUpdateReachSpan(
                          Math.round((meshOptions.shortenReachFraction ?? 1.0) * 100),
                          parseInt(e.target.value, 10)
                        )
                      }
                      className="w-full accent-amber-500 cursor-pointer"
                    />
                    <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                      <span>0% (Headwaters Origin)</span>
                      <span>Downstream Mouth Disposure</span>
                    </div>
                  </div>
                )}

                <p className="text-[10px] text-slate-400 leading-relaxed">
                  All rivers mesh 100% from Origin to Disposure by default. Shortening focuses the full high-resolution curvilinear grid onto any chosen section along the real channel centerline.
                </p>
              </div>

              {/* Row 1: nx and ny */}
              <div className="grid grid-cols-2 gap-4 bg-slate-950/60 p-3.5 rounded-xl border border-slate-800">
                <div>
                  <div className="flex justify-between items-center text-slate-300 font-semibold mb-1">
                    <div className="flex items-center gap-1.5">
                      <span>Streamwise Cells (nx)</span>
                      {meshOptions.streamwiseCellsCount === undefined && (
                        <span className="px-1.5 py-0.2 bg-cyan-950 text-cyan-300 border border-cyan-700/60 rounded text-[9px] font-mono">
                          Auto
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {meshOptions.streamwiseCellsCount !== undefined && (
                        <button
                          type="button"
                          onClick={() => handleRegenerateMesh({ streamwiseCellsCount: undefined })}
                          className="text-[10px] text-amber-400 hover:underline"
                        >
                          Auto
                        </button>
                      )}
                      <span className="text-cyan-400 font-mono">
                        {meshOptions.streamwiseCellsCount ?? mesh.nx}
                      </span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min="15"
                    max="180"
                    step="1"
                    value={meshOptions.streamwiseCellsCount ?? mesh.nx}
                    onChange={(e) =>
                      handleRegenerateMesh({ streamwiseCellsCount: parseInt(e.target.value) })
                    }
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                    <span>15 (Coarse)</span>
                    <span>180 (Ultra-Fine)</span>
                  </div>
                </div>

                <div>
                  <div className="flex justify-between text-slate-300 font-semibold mb-1">
                    <span>Transverse Cells (ny)</span>
                    <span className="text-cyan-400 font-mono">
                      {meshOptions.transverseCellsCount ?? mesh.ny}
                    </span>
                  </div>
                  <input
                    type="range"
                    min="4"
                    max="40"
                    step="1"
                    value={meshOptions.transverseCellsCount ?? mesh.ny}
                    onChange={(e) =>
                      handleRegenerateMesh({ transverseCellsCount: parseInt(e.target.value) })
                    }
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                    <span>4 (Fast)</span>
                    <span>40 (Detailed Boundary Layer)</span>
                  </div>
                </div>
              </div>

              {/* Row 2: Arbitrary Mesh Shaping & Deformation (Elongation / Compression / Taper / Meanders) */}
              <div className="bg-slate-950/80 p-3.5 rounded-xl border border-cyan-900/50 shadow-inner space-y-3.5">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <span className="text-cyan-400 font-bold uppercase tracking-wider text-[11px] flex items-center gap-1.5">
                    <span>📐</span> Arbitrary Mesh Shaping & Longitudinal Deformation
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        const cur = meshOptions.streamwiseStretchRatio ?? 1.0;
                        handleRegenerateMesh({ streamwiseStretchRatio: Math.max(0.2, Number((cur * 0.8).toFixed(2))) });
                      }}
                      className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-amber-300 text-[10px] font-semibold rounded border border-slate-700"
                      title="Compress mesh along river thalweg centerline by 20%"
                    >
                      -20% Compress
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRegenerateMesh({ streamwiseStretchRatio: 1.0, longitudinalTaperRatio: 1.0, meanderCurvatureScale: 1.0, asymmetricBankRatio: 0.0 })}
                      className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] font-semibold rounded border border-slate-700"
                      title="Reset shape to 1.0x neutral"
                    >
                      1.0x Reset
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const cur = meshOptions.streamwiseStretchRatio ?? 1.0;
                        handleRegenerateMesh({ streamwiseStretchRatio: Math.min(3.0, Number((cur * 1.2).toFixed(2))) });
                      }}
                      className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-emerald-300 text-[10px] font-semibold rounded border border-slate-700"
                      title="Elongate mesh along river thalweg centerline by 20%"
                    >
                      +20% Elongate
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  {/* Streamwise Elongation / Compression */}
                  <div>
                    <div className="flex justify-between text-slate-300 font-semibold mb-1">
                      <span>Streamwise Stretch / Compress</span>
                      <span className="text-cyan-400 font-mono">
                        {(meshOptions.streamwiseStretchRatio ?? 1.0).toFixed(2)}x
                        {(meshOptions.streamwiseStretchRatio ?? 1.0) < 0.95 ? ' (Compressed)' : (meshOptions.streamwiseStretchRatio ?? 1.0) > 1.05 ? ' (Elongated)' : ' (Neutral)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0.2"
                      max="3.0"
                      step="0.05"
                      value={meshOptions.streamwiseStretchRatio ?? 1.0}
                      onChange={(e) =>
                        handleRegenerateMesh({ streamwiseStretchRatio: parseFloat(e.target.value) })
                      }
                      className="w-full accent-cyan-500 cursor-pointer"
                    />
                    <span className="text-[10px] text-slate-400 mt-0.5 block">
                      Elongates (&gt;1.0x) or compresses (&lt;1.0x) total reach length along the centerline
                    </span>
                  </div>

                  {/* Longitudinal Channel Taper */}
                  <div>
                    <div className="flex justify-between text-slate-300 font-semibold mb-1">
                      <span>Downstream Width Taper Ratio</span>
                      <span className="text-cyan-400 font-mono">
                        {(meshOptions.longitudinalTaperRatio ?? 1.0).toFixed(2)}x
                        {(meshOptions.longitudinalTaperRatio ?? 1.0) < 0.95 ? ' (Converging Nozzle)' : (meshOptions.longitudinalTaperRatio ?? 1.0) > 1.05 ? ' (Expanding Delta)' : ' (Uniform)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0.2"
                      max="3.0"
                      step="0.05"
                      value={meshOptions.longitudinalTaperRatio ?? 1.0}
                      onChange={(e) =>
                        handleRegenerateMesh({ longitudinalTaperRatio: parseFloat(e.target.value) })
                      }
                      className="w-full accent-cyan-500 cursor-pointer"
                    />
                    <span className="text-[10px] text-slate-400 mt-0.5 block">
                      Tapers channel downstream: &lt;1.0 constricts into a gorge; &gt;1.0 widens into an estuary
                    </span>
                  </div>

                  {/* Meander Curvature Scale */}
                  <div>
                    <div className="flex justify-between text-slate-300 font-semibold mb-1">
                      <span>Meander Curvature Scale</span>
                      <span className="text-cyan-400 font-mono">
                        {(meshOptions.meanderCurvatureScale ?? 1.0).toFixed(2)}x
                        {(meshOptions.meanderCurvatureScale ?? 1.0) === 0 ? ' (Straight Flume)' : (meshOptions.meanderCurvatureScale ?? 1.0) > 1.05 ? ' (Amplified Bends)' : ' (Natural)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0.0"
                      max="2.5"
                      step="0.05"
                      value={meshOptions.meanderCurvatureScale ?? 1.0}
                      onChange={(e) =>
                        handleRegenerateMesh({ meanderCurvatureScale: parseFloat(e.target.value) })
                      }
                      className="w-full accent-cyan-500 cursor-pointer"
                    />
                    <span className="text-[10px] text-slate-400 mt-0.5 block">
                      0.0x converts into a straight hydraulic lab flume; &gt;1.0x amplifies sinuous oxbow bends
                    </span>
                  </div>

                  {/* Asymmetric Bank Skew */}
                  <div>
                    <div className="flex justify-between text-slate-300 font-semibold mb-1">
                      <span>Asymmetric Bank Skew</span>
                      <span className="text-cyan-400 font-mono">
                        {(meshOptions.asymmetricBankRatio ?? 0.0) < -0.05
                          ? `Left Bank Skew (${(meshOptions.asymmetricBankRatio ?? 0).toFixed(2)})`
                          : (meshOptions.asymmetricBankRatio ?? 0.0) > 0.05
                          ? `Right Bank Skew (${(meshOptions.asymmetricBankRatio ?? 0).toFixed(2)})`
                          : 'Symmetric (0.00)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min="-1.0"
                      max="1.0"
                      step="0.05"
                      value={meshOptions.asymmetricBankRatio ?? 0.0}
                      onChange={(e) =>
                        handleRegenerateMesh({ asymmetricBankRatio: parseFloat(e.target.value) })
                      }
                      className="w-full accent-cyan-500 cursor-pointer"
                    />
                    <span className="text-[10px] text-slate-400 mt-0.5 block">
                      Biases grid lateral width toward left (-1.0) or right (+1.0) bank for cut-bank shear
                    </span>
                  </div>
                </div>
              </div>

              {/* Row 2: Channel Width Scale & Lateral Floodplain Width */}
              <div className="grid grid-cols-2 gap-4 bg-slate-950/60 p-3.5 rounded-xl border border-slate-800">
                <div>
                  <div className="flex justify-between text-slate-300 font-semibold mb-1">
                    <span>Channel Width Scaling Multiplier</span>
                    <span className="text-cyan-400 font-mono">
                      {(meshOptions.channelWidthScaling ?? 1.0).toFixed(2)}x
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2.5"
                    step="0.05"
                    value={meshOptions.channelWidthScaling ?? 1.0}
                    onChange={(e) =>
                      handleRegenerateMesh({ channelWidthScaling: parseFloat(e.target.value) })
                    }
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    Scales main channel cross-section width from 0.5x (constricted gorge) to 2.5x (braided bed)
                  </span>
                </div>

                <div>
                  <div className="flex justify-between text-slate-300 font-semibold mb-1">
                    <span>Lateral Floodplain Overbank Width</span>
                    <span className="text-cyan-400 font-mono">
                      {(meshOptions.lateralFloodplainWidthM ?? 0).toFixed(0)} m
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="80"
                    step="5"
                    value={meshOptions.lateralFloodplainWidthM ?? 0}
                    onChange={(e) =>
                      handleRegenerateMesh({ lateralFloodplainWidthM: parseFloat(e.target.value) })
                    }
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    Expands 2D mesh into left & right floodplain terraces for 2D overbank inundation modeling
                  </span>
                </div>
              </div>

              {/* Row 3: CFD Boundary Layer Refinement around Solid Structures */}
              <div className="grid grid-cols-2 gap-4 bg-slate-950/60 p-3.5 rounded-xl border border-slate-800">
                <div>
                  <div className="flex justify-between text-slate-300 font-semibold mb-1">
                    <span>Boundary Layer Grid Refinement</span>
                    <span className="text-cyan-400 font-mono">
                      {(meshOptions.localRefinementRatio ?? 1.0).toFixed(1)}x
                    </span>
                  </div>
                  <input
                    type="range"
                    min="1.0"
                    max="4.0"
                    step="0.2"
                    value={meshOptions.localRefinementRatio ?? 1.0}
                    onChange={(e) =>
                      handleRegenerateMesh({ localRefinementRatio: parseFloat(e.target.value) })
                    }
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    Concentrates grid lines near solid structures to capture no-slip viscous sublayer
                  </span>
                </div>

                <div>
                  <div className="flex justify-between text-slate-300 font-semibold mb-1">
                    <span>Refinement Influence Radius</span>
                    <span className="text-cyan-400 font-mono">
                      {(meshOptions.localRefinementRadiusM ?? 20.0).toFixed(0)} m
                    </span>
                  </div>
                  <input
                    type="range"
                    min="5"
                    max="60"
                    step="5"
                    value={meshOptions.localRefinementRadiusM ?? 20.0}
                    onChange={(e) =>
                      handleRegenerateMesh({ localRefinementRadiusM: parseFloat(e.target.value) })
                    }
                    className="w-full accent-cyan-500 cursor-pointer"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    Proximity radius around piers, groynes and levees where cell resolution increases
                  </span>
                </div>
              </div>
            </div>

            {/* Modal Actions */}
            <div className="flex items-center justify-between border-t border-slate-800 pt-3">
              <button
                type="button"
                onClick={() =>
                  handleRegenerateMesh({
                    streamwiseCellsCount: undefined,
                    transverseCellsCount: 8,
                    channelWidthScaling: 1.0,
                    lateralFloodplainWidthM: 0.0,
                    localRefinementRatio: 1.0,
                    localRefinementRadiusM: 20.0,
                    shortenReachFraction: 1.0,
                    streamwiseStretchRatio: 1.0,
                    longitudinalTaperRatio: 1.0,
                    meanderCurvatureScale: 1.0,
                    asymmetricBankRatio: 0.0,
                  })
                }
                className="text-xs text-amber-400 hover:underline font-semibold"
              >
                Reset Default Full River CFD Discretization & Shape
              </button>

              <button
                type="button"
                onClick={() => setIsMeshConfigModalOpen(false)}
                className="px-5 py-2 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white rounded-xl text-xs font-bold transition shadow-lg"
              >
                Apply & Return to Simulation
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
