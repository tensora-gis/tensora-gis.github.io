/**
 * Water Distribution Modelling Workspace (Real Ground Terrain Hydraulics)
 *
 * Provides a professional hydraulic network modeling environment
 * running on real-world global Digital Elevation Models (DEMs).
 *
 * Capabilities:
 * - Real terrain elevation auto-sampling via Copernicus GLO-30 / SRTM / Open-Meteo
 * - Interactive CAD network modeling (Junctions, Pipes, Reservoirs, Tanks, Pumps, Valves)
 * - EPANET-standard Global Gradient Algorithm (GGA) hydraulic simulation engine
 * - Hydraulic FlexTables tabular data editor with live inline modification & CSV export
 * - Longitudinal Hydraulic Grade Line (HGL) terrain profile viewer
 * - Thematic color-coding by Pressure (Nodes) and Velocity / Diameter / Flow (Pipes)
 * - Two-way EPANET standard (.inp) file import & export
 */

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ActiveTool,
  MapThematicDisplay,
  NetworkElement,
  SimulationSummary,
  WaterDistributionNetwork,
  WaterJunction,
  WaterPipe,
  WaterPump,
  WaterReservoir,
  WaterTank,
  WaterValve,
} from '../types/waterDistribution';
import { createHighlandMunicipalNetwork } from '../data/sampleWaterNetworks';
import { simulateWaterNetwork, applyWaterPipeOptimization } from '../utils/waterHydraulicsEngine';
import {
  sampleAllNetworkElevations,
  sampleGroundElevation,
  calculateGeodesicDistanceM,
} from '../utils/waterTerrainService';
import { exportToEpanetInp, parseEpanetInp } from '../utils/epanetParser';
import { downloadWaterHydraulicExcel } from '../utils/waterExcelExport';
import { getNextId } from '../utils/idUtils';
import { WaterToolbar } from './water/WaterToolbar';
import { WaterMapViewport } from './water/WaterMapViewport';
import { WaterPropertyInspector } from './water/WaterPropertyInspector';
import { WaterFlexTables } from './water/WaterFlexTables';
import { WaterProfileViewer } from './water/WaterProfileViewer';
import { WaterSimulationResultsModal } from './water/WaterSimulationResultsModal';

export const WaterDistributionModelling: React.FC = () => {
  // Network Model State
  const [network, setNetwork] = useState<WaterDistributionNetwork>(() =>
    createHighlandMunicipalNetwork()
  );
  const networkRef = useRef(network);
  networkRef.current = network;

  // Active Tool & Mode State
  const [activeTool, setActiveTool] = useState<ActiveTool>('select');
  const [thematicDisplay, setThematicDisplay] = useState<MapThematicDisplay>('pressure');
  const [selectedElement, setSelectedElement] = useState<NetworkElement | null>(null);

  // UI Panels State
  const [isFlexTablesOpen, setIsFlexTablesOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isSummaryModalOpen, setIsSummaryModalOpen] = useState(false);
  const [fitBoundsTrigger, setFitBoundsTrigger] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Simulation State
  const [simulationSummary, setSimulationSummary] = useState<SimulationSummary | null>(null);
  const [isSimulating, setIsSimulating] = useState(false);
  const [isSamplingElevation, setIsSamplingElevation] = useState(false);
  const [epsHour, setEpsHour] = useState<number>(12);
  const [epsScrubActive, setEpsScrubActive] = useState<boolean>(false);
  const [transientScenario, setTransientScenario] = useState<'PUMP_TRIP' | 'VALVE_CLOSURE'>('PUMP_TRIP');
  const [transientTimeSec, setTransientTimeSec] = useState<number>(2.0);
  const simSummaryRef = useRef(simulationSummary);
  simSummaryRef.current = simulationSummary;
  const demReqGenRef = useRef(0);

  // Profile Route Selection
  const [profileRouteNodeIds, setProfileRouteNodeIds] = useState<string[]>([
    'R-1',
    'J-1',
    'J-2',
    'J-3',
    'J-4',
    'J-6',
    'J-7',
    'T-1',
  ]);

  const syncSelection = useCallback(
    (updatedNetwork: WaterDistributionNetwork, targetId?: string | null) => {
      const lookupId = targetId ?? selectedElement?.id;
      if (!lookupId) return;
      const refreshed = [
        ...updatedNetwork.junctions,
        ...updatedNetwork.pipes,
        ...updatedNetwork.pumps,
        ...(updatedNetwork.valves || []),
        ...updatedNetwork.reservoirs,
        ...updatedNetwork.tanks,
      ].find((el) => el.id === lookupId);
      if (refreshed) {
        setSelectedElement(refreshed);
      }
    },
    [selectedElement?.id]
  );

  // Run initial simulation on demo network mount
  useEffect(() => {
    try {
      const { updatedNetwork, summary } = simulateWaterNetwork(network, {
        transientScenario,
        closureOrTripTimeSec: transientTimeSec,
      });
      setNetwork(updatedNetwork);
      setSimulationSummary(summary);
      setFitBoundsTrigger((n) => n + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Initial water simulation error');
    }
  }, []);

  // Compute Hydraulics & Update Network State
  const handleRunSimulation = useCallback(
    async (
      overrideScenario?: 'PUMP_TRIP' | 'VALVE_CLOSURE',
      overrideTimeSec?: number,
      openModal: boolean = true
    ) => {
      const scen = overrideScenario ?? transientScenario;
      const tSec = overrideTimeSec ?? transientTimeSec;
      setIsSimulating(true);
      setErrorBanner(null);
      try {
        const { updatedNetwork, summary } = simulateWaterNetwork(networkRef.current, {
          transientScenario: scen,
          closureOrTripTimeSec: tSec,
        });
        setNetwork(updatedNetwork);
        setSimulationSummary(summary);
        setEpsScrubActive(false);
        syncSelection(updatedNetwork);
        if (openModal) setIsSummaryModalOpen(true);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : 'Hydraulic simulation failed');
      } finally {
        setIsSimulating(false);
      }
    },
    [transientScenario, transientTimeSec, syncSelection]
  );

  const handleRerunTransient = useCallback(
    (scenario: 'PUMP_TRIP' | 'VALVE_CLOSURE', timeSec: number) => {
      setTransientScenario(scenario);
      setTransientTimeSec(timeSec);
      void handleRunSimulation(scenario, timeSec, false);
    },
    [handleRunSimulation]
  );

  const handleExportExcel = useCallback(async () => {
    if (!simulationSummary) return;
    try {
      await downloadWaterHydraulicExcel(network, simulationSummary);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to export Excel workbook');
    }
  }, [network, simulationSummary]);

  // Apply Darwin auto-designed pipe diameters to network
  const handleApplyAutoDesign = useCallback(() => {
    if (!simulationSummary?.autoDesignRecommendations?.length) return;
    const optimized = applyWaterPipeOptimization(
      networkRef.current,
      simulationSummary.autoDesignRecommendations
    );
    const { updatedNetwork, summary } = simulateWaterNetwork(optimized, {
      transientScenario,
      closureOrTripTimeSec: transientTimeSec,
    });
    setNetwork(updatedNetwork);
    setSimulationSummary(summary);
    setEpsScrubActive(false);
    syncSelection(updatedNetwork);
  }, [simulationSummary, transientScenario, transientTimeSec, syncSelection]);

  // Bulk DEM Elevation Sampling
  const handleSampleAllElevations = useCallback(async () => {
    const reqGen = ++demReqGenRef.current;
    setIsSamplingElevation(true);
    setErrorBanner(null);
    try {
      const res = await sampleAllNetworkElevations(networkRef.current);
      if (demReqGenRef.current !== reqGen) return;
      const { updatedNetwork: simulated, summary } = simulateWaterNetwork(res.updatedNetwork, {
        transientScenario,
        closureOrTripTimeSec: transientTimeSec,
      });
      setNetwork(simulated);
      setSimulationSummary(summary);
      setEpsScrubActive(false);
      syncSelection(simulated);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'DEM sampling error');
    } finally {
      setIsSamplingElevation(false);
    }
  }, [transientScenario, transientTimeSec, syncSelection]);

  const applyElementUpdate = useCallback(
    (updates: NetworkElement[]) => {
      if (updates.length === 0) return;
      const prev = networkRef.current;
      let next: WaterDistributionNetwork = {
        ...prev,
        junctions: [...prev.junctions],
        pipes: [...prev.pipes],
        pumps: [...prev.pumps],
        valves: [...(prev.valves || [])],
        reservoirs: [...prev.reservoirs],
        tanks: [...prev.tanks],
      };
      const movedNodeIds = new Set<string>();

      for (const updated of updates) {
        if (updated.type === 'junction') {
          const uj = updated as WaterJunction;
          next.junctions = next.junctions.map((j) => (j.id === uj.id ? uj : j));
          movedNodeIds.add(uj.id);
        } else if (updated.type === 'pipe') {
          next.pipes = next.pipes.map((p) => (p.id === updated.id ? (updated as WaterPipe) : p));
        } else if (updated.type === 'pump') {
          next.pumps = next.pumps.map((p) => (p.id === updated.id ? (updated as WaterPump) : p));
        } else if (updated.type === 'tank') {
          const ut = updated as WaterTank;
          next.tanks = next.tanks.map((t) => (t.id === ut.id ? ut : t));
          movedNodeIds.add(ut.id);
        } else if (updated.type === 'reservoir') {
          const ur = updated as WaterReservoir;
          next.reservoirs = next.reservoirs.map((r) => (r.id === ur.id ? ur : r));
          movedNodeIds.add(ur.id);
        } else if (updated.type === 'valve') {
          next.valves = (next.valves || []).map((v) =>
            v.id === updated.id ? (updated as WaterValve) : v
          );
        }
      }

      if (movedNodeIds.size > 0) {
        const allNodes = [...next.junctions, ...next.reservoirs, ...next.tanks];
        next.pipes = next.pipes.map((p) => {
          if (!movedNodeIds.has(p.startNodeId) && !movedNodeIds.has(p.endNodeId)) return p;
          const startCoords = allNodes.find((n) => n.id === p.startNodeId);
          const endCoords = allNodes.find((n) => n.id === p.endNodeId);
          if (startCoords && endCoords) {
            const newLen = Math.round(
              calculateGeodesicDistanceM(startCoords.lat, startCoords.lng, endCoords.lat, endCoords.lng)
            );
            return { ...p, length: Math.max(5, newLen) };
          }
          return p;
        });
      }

      if (simSummaryRef.current && next.reservoirs.length + next.tanks.length > 0) {
        const { updatedNetwork, summary } = simulateWaterNetwork(next, {
          transientScenario,
          closureOrTripTimeSec: transientTimeSec,
        });
        setNetwork(updatedNetwork);
        setSimulationSummary(summary);
        syncSelection(updatedNetwork, updates[0].id);
      } else {
        setNetwork(next);
        if (updates.length === 1) setSelectedElement(updates[0]);
      }
    },
    [transientScenario, transientTimeSec, syncSelection]
  );

  const handleUpdateElement = useCallback(
    (updated: NetworkElement) => applyElementUpdate([updated]),
    [applyElementUpdate]
  );

  // Element CRUD Operations
  const handleAddJunction = useCallback(
    async (lat: number, lng: number) => {
      const cur = networkRef.current;
      const newId = getNextId('J-', cur.junctions.map((j) => j.id));
      const newJunction: WaterJunction = {
        id: newId,
        label: `Junction ${newId}`,
        type: 'junction',
        lat,
        lng,
        elevation: 170.0,
        baseDemand: 0,
      };

      const next = { ...cur, junctions: [...cur.junctions, newJunction] };
      setNetwork(next);
      setSelectedElement(newJunction);

      try {
        const elev = await sampleGroundElevation(lat, lng);
        if (elev !== null) {
          const rounded = Math.round(elev * 10) / 10;
          setNetwork((prev) => ({
            ...prev,
            junctions: prev.junctions.map((j) => (j.id === newId ? { ...j, elevation: rounded } : j)),
          }));
        }
      } catch (err) {
        console.error('Failed to sample elevation for new junction:', err);
      }
    },
    []
  );

  const handleAddPipe = useCallback((startNodeId: string, endNodeId: string) => {
    const cur = networkRef.current;
    const allNodes = [...cur.junctions, ...cur.reservoirs, ...cur.tanks];
    const start = allNodes.find((n) => n.id === startNodeId);
    const end = allNodes.find((n) => n.id === endNodeId);
    const length = start && end ? calculateGeodesicDistanceM(start.lat, start.lng, end.lat, end.lng) : 150;

    const newId = getNextId('P-', cur.pipes.map((p) => p.id));
    const newPipe: WaterPipe = {
      id: newId,
      label: `Pipe ${newId}`,
      type: 'pipe',
      startNodeId,
      endNodeId,
      length: Math.max(10, length),
      diameter: 150,
      roughness: 130,
      minorLossCoeff: 0.2,
      status: 'OPEN',
    };

    const next = { ...cur, pipes: [...cur.pipes, newPipe] };
    setNetwork(next);
    setSelectedElement(newPipe);
  }, []);

  const handleAddReservoir = useCallback(async (lat: number, lng: number) => {
    const cur = networkRef.current;
    const newId = getNextId('R-', cur.reservoirs.map((r) => r.id));
    const newRes: WaterReservoir = {
      id: newId,
      label: `Reservoir ${newId}`,
      type: 'reservoir',
      lat,
      lng,
      elevation: 160.0,
      totalHead: 175.0,
    };

    setNetwork({ ...cur, reservoirs: [...cur.reservoirs, newRes] });
    setSelectedElement(newRes);

    try {
      const elev = await sampleGroundElevation(lat, lng);
      if (elev !== null) {
        const rounded = Math.round(elev * 10) / 10;
        setNetwork((prev) => ({
          ...prev,
          reservoirs: prev.reservoirs.map((r) => {
            if (r.id !== newId) return r;
            const offset = r.totalHead - r.elevation;
            return { ...r, elevation: rounded, totalHead: Math.round((rounded + offset) * 10) / 10 };
          }),
        }));
      }
    } catch (err) {
      console.error('Error sampling reservoir elevation:', err);
    }
  }, []);

  const handleAddTank = useCallback(async (lat: number, lng: number) => {
    const cur = networkRef.current;
    const newId = getNextId('T-', cur.tanks.map((t) => t.id));
    const newTank: WaterTank = {
      id: newId,
      label: `Tank ${newId}`,
      type: 'tank',
      lat,
      lng,
      elevation: 180.0,
      initialLevel: 4.0,
      minLevel: 1.0,
      maxLevel: 6.0,
      diameter: 10.0,
    };

    setNetwork({ ...cur, tanks: [...cur.tanks, newTank] });
    setSelectedElement(newTank);

    try {
      const elev = await sampleGroundElevation(lat, lng);
      if (elev !== null) {
        const rounded = Math.round(elev * 10) / 10;
        setNetwork((prev) => ({
          ...prev,
          tanks: prev.tanks.map((t) => (t.id === newId ? { ...t, elevation: rounded } : t)),
        }));
      }
    } catch (err) {
      console.error('Error sampling tank elevation:', err);
    }
  }, []);

  const handleAddPump = useCallback((startNodeId: string, endNodeId: string) => {
    const cur = networkRef.current;
    const newId = getNextId('PMP-', cur.pumps.map((p) => p.id));
    const newPump: WaterPump = {
      id: newId,
      label: `Booster Pump ${newId}`,
      type: 'pump',
      startNodeId,
      endNodeId,
      status: 'OPEN',
      curveType: '1-POINT',
      designFlow: 50.0,
      designHead: 40.0,
      shutoffHead: 53.0,
      maxFlow: 100.0,
      powerKw: 30.0,
      speed: 1.0,
    };

    setNetwork({ ...cur, pumps: [...cur.pumps, newPump] });
    setSelectedElement(newPump);
  }, []);

  const handleAddPumpOnGround = useCallback(async (lat: number, lng: number) => {
    const cur = networkRef.current;
    const deltaLat = 0.00075;
    const inId = getNextId('J-', cur.junctions.map((j) => j.id));
    const outId = getNextId('J-', [...cur.junctions.map((j) => j.id), inId]);
    const pumpId = getNextId('PMP-', cur.pumps.map((p) => p.id));

    const jIn: WaterJunction = {
      id: inId,
      label: `Suction ${inId}`,
      type: 'junction',
      lat: lat - deltaLat,
      lng,
      elevation: 170.0,
      baseDemand: 0,
    };

    const jOut: WaterJunction = {
      id: outId,
      label: `Discharge ${outId}`,
      type: 'junction',
      lat: lat + deltaLat,
      lng,
      elevation: 170.0,
      baseDemand: 0,
    };

    const newPump: WaterPump = {
      id: pumpId,
      label: `Booster Pump ${pumpId}`,
      type: 'pump',
      startNodeId: inId,
      endNodeId: outId,
      status: 'OPEN',
      curveType: '1-POINT',
      designFlow: 50.0,
      designHead: 40.0,
      shutoffHead: 53.0,
      maxFlow: 100.0,
      powerKw: 30.0,
      speed: 1.0,
    };

    setNetwork({
      ...cur,
      junctions: [...cur.junctions, jIn, jOut],
      pumps: [...cur.pumps, newPump],
    });
    setSelectedElement(newPump);

    try {
      const elev = await sampleGroundElevation(lat, lng);
      if (elev !== null) {
        const rounded = Math.round(elev * 10) / 10;
        setNetwork((prev) => ({
          ...prev,
          junctions: prev.junctions.map((j) =>
            j.id === inId || j.id === outId ? { ...j, elevation: rounded } : j
          ),
        }));
      }
    } catch (err) {
      console.error('Error sampling ground elevation for pump station:', err);
    }
  }, []);

  const handleAddValve = useCallback((startNodeId: string, endNodeId: string) => {
    const cur = networkRef.current;
    const newId = getNextId('VLV-', (cur.valves || []).map((v) => v.id));
    const newValve: WaterValve = {
      id: newId,
      label: `PRV ${newId}`,
      type: 'valve',
      startNodeId,
      endNodeId,
      valveType: 'PRV',
      setting: 30.0,
      diameter: 150,
      status: 'ACTIVE',
    };

    setNetwork({ ...cur, valves: [...(cur.valves || []), newValve] });
    setSelectedElement(newValve);
  }, []);

  const handleAddValveOnGround = useCallback(async (lat: number, lng: number) => {
    const cur = networkRef.current;
    const deltaLat = 0.00075;
    const inId = getNextId('J-', cur.junctions.map((j) => j.id));
    const outId = getNextId('J-', [...cur.junctions.map((j) => j.id), inId]);
    const valveId = getNextId('VLV-', (cur.valves || []).map((v) => v.id));

    const jIn: WaterJunction = {
      id: inId,
      label: `Inlet ${inId}`,
      type: 'junction',
      lat: lat - deltaLat,
      lng,
      elevation: 170.0,
      baseDemand: 0,
    };

    const jOut: WaterJunction = {
      id: outId,
      label: `Regulated ${outId}`,
      type: 'junction',
      lat: lat + deltaLat,
      lng,
      elevation: 170.0,
      baseDemand: 0,
    };

    const newValve: WaterValve = {
      id: valveId,
      label: `Pressure Reducing Valve ${valveId}`,
      type: 'valve',
      startNodeId: inId,
      endNodeId: outId,
      valveType: 'PRV',
      setting: 25.0,
      diameter: 150,
      status: 'ACTIVE',
    };

    setNetwork({
      ...cur,
      junctions: [...cur.junctions, jIn, jOut],
      valves: [...(cur.valves || []), newValve],
    });
    setSelectedElement(newValve);

    try {
      const elev = await sampleGroundElevation(lat, lng);
      if (elev !== null) {
        const rounded = Math.round(elev * 10) / 10;
        setNetwork((prev) => ({
          ...prev,
          junctions: prev.junctions.map((j) =>
            j.id === inId || j.id === outId ? { ...j, elevation: rounded } : j
          ),
        }));
      }
    } catch (err) {
      console.error('Error sampling ground elevation for valve station:', err);
    }
  }, []);

  const handleDeleteElement = useCallback(
    (id: string, type: NetworkElement['type']) => {
      const prev = networkRef.current;
      let next: WaterDistributionNetwork = prev;
      if (type === 'junction') {
        next = {
          ...prev,
          junctions: prev.junctions.filter((j) => j.id !== id),
          pipes: prev.pipes.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          pumps: prev.pumps.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          valves: (prev.valves || []).filter((v) => v.startNodeId !== id && v.endNodeId !== id),
        };
      } else if (type === 'pipe') {
        next = { ...prev, pipes: prev.pipes.filter((p) => p.id !== id) };
      } else if (type === 'pump') {
        next = { ...prev, pumps: prev.pumps.filter((p) => p.id !== id) };
      } else if (type === 'valve') {
        next = { ...prev, valves: (prev.valves || []).filter((v) => v.id !== id) };
      } else if (type === 'tank') {
        next = {
          ...prev,
          tanks: prev.tanks.filter((t) => t.id !== id),
          pipes: prev.pipes.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          pumps: prev.pumps.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          valves: (prev.valves || []).filter((v) => v.startNodeId !== id && v.endNodeId !== id),
        };
      } else if (type === 'reservoir') {
        next = {
          ...prev,
          reservoirs: prev.reservoirs.filter((r) => r.id !== id),
          pipes: prev.pipes.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          pumps: prev.pumps.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          valves: (prev.valves || []).filter((v) => v.startNodeId !== id && v.endNodeId !== id),
        };
      }

      const hasSources = next.reservoirs.length + next.tanks.length > 0;
      if (hasSources && simSummaryRef.current) {
        const { updatedNetwork, summary } = simulateWaterNetwork(next, {
          transientScenario,
          closureOrTripTimeSec: transientTimeSec,
        });
        setNetwork(updatedNetwork);
        setSimulationSummary(summary);
      } else {
        setNetwork(next);
        if (!hasSources) setSimulationSummary(null);
      }

      setProfileRouteNodeIds((prevIds) => prevIds.filter((nodeId) => nodeId !== id));
      if (selectedElement?.id === id) {
        setSelectedElement(null);
      }
    },
    [selectedElement, transientScenario, transientTimeSec]
  );

  // EPANET INP Export
  const handleExportInp = useCallback(() => {
    const text = exportToEpanetInp(network);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${network.name.replace(/\s+/g, '_')}.inp`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        if (a.parentNode) a.parentNode.removeChild(a);
      } catch {}
      URL.revokeObjectURL(url);
    }, 10000);
  }, [network]);

  // EPANET INP Import
  const handleImportInp = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      e.target.value = '';
      setErrorBanner(null);

      try {
        const text = await file.text();
        const parsed = parseEpanetInp(text, file.name);
        if (parsed.junctions.length + parsed.reservoirs.length + parsed.tanks.length === 0) {
          throw new Error(`Parsed 0 nodes from "${file.name}". Check [JUNCTIONS]/[RESERVOIRS] sections.`);
        }
        const { updatedNetwork, summary } = simulateWaterNetwork(parsed, {
          transientScenario,
          closureOrTripTimeSec: transientTimeSec,
        });
        setNetwork(updatedNetwork);
        setSimulationSummary(summary);
        setSelectedElement(null);
        setEpsScrubActive(false);
        setFitBoundsTrigger((n) => n + 1);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : 'Error importing EPANET .INP file');
      }
    },
    [transientScenario, transientTimeSec]
  );

  // Load Demo Model
  const handleLoadDemo = useCallback(() => {
    setErrorBanner(null);
    const demo = createHighlandMunicipalNetwork();
    const { updatedNetwork, summary } = simulateWaterNetwork(demo, {
      transientScenario,
      closureOrTripTimeSec: transientTimeSec,
    });
    setNetwork(updatedNetwork);
    setSimulationSummary(summary);
    setSelectedElement(null);
    setEpsScrubActive(false);
    setProfileRouteNodeIds(['R-1', 'J-1', 'J-2', 'J-3', 'J-4', 'J-6', 'J-7', 'T-1']);
    setFitBoundsTrigger((n) => n + 1);
  }, [transientScenario, transientTimeSec]);

  // Clear Network
  const handleClear = useCallback(() => {
    const hasElements =
      networkRef.current.junctions.length +
        networkRef.current.pipes.length +
        networkRef.current.reservoirs.length +
        networkRef.current.tanks.length >
      0;
    if (
      hasElements &&
      typeof window !== 'undefined' &&
      !window.confirm('Clear all junctions, pipes, pumps, valves, and tanks from the current network?')
    ) {
      return;
    }
    setNetwork({
      name: 'New Distribution Network',
      units: 'SI',
      headlossFormula: 'H-W',
      junctions: [],
      reservoirs: [],
      tanks: [],
      pipes: [],
      pumps: [],
      valves: [],
    });
    setSelectedElement(null);
    setSimulationSummary(null);
    setEpsScrubActive(false);
    setProfileRouteNodeIds([]);
  }, []);

  // Derive EPS hourly view snapshot when EPS scrubber is active
  const displayNetwork = useMemo<WaterDistributionNetwork>(() => {
    if (!epsScrubActive || !simulationSummary?.hourlyEpsPoints?.length) return network;
    const hrPt = simulationSummary.hourlyEpsPoints.find((pt) => pt.hour === epsHour);
    if (!hrPt) return network;

    return {
      ...network,
      junctions: network.junctions.map((j) => {
        const h = hrPt.nodeHeads?.[j.id];
        const p = hrPt.nodePressures?.[j.id];
        return {
          ...j,
          actualDemand: Math.round(j.baseDemand * hrPt.demandMultiplier * 100) / 100,
          head: h ?? j.head,
          pressure: p ?? j.pressure,
          status:
            p === undefined
              ? j.status
              : p < 0
              ? 'negative'
              : p < 15
              ? 'low-pressure'
              : p > 75
              ? 'high-pressure'
              : 'normal',
        };
      }),
      pipes: network.pipes.map((p) => {
        const q = hrPt.pipeFlows?.[p.id];
        const v = hrPt.pipeVelocities?.[p.id];
        return {
          ...p,
          flow: q ?? p.flow,
          velocity: v ?? p.velocity,
        };
      }),
      tanks: network.tanks.map((t) => {
        const lvl = hrPt.tankWaterLevels?.[t.id];
        return lvl !== undefined ? { ...t, initialLevel: lvl } : t;
      }),
    };
  }, [network, epsScrubActive, epsHour, simulationSummary]);

  const displaySelectedElement = useMemo(() => {
    if (!selectedElement) return null;
    return (
      [
        ...displayNetwork.junctions,
        ...displayNetwork.pipes,
        ...displayNetwork.pumps,
        ...(displayNetwork.valves || []),
        ...displayNetwork.reservoirs,
        ...displayNetwork.tanks,
      ].find((el) => el.id === selectedElement.id) ?? selectedElement
    );
  }, [displayNetwork, selectedElement]);

  const elementCounts = {
    junctions: network.junctions.length,
    pipes: network.pipes.length,
    tanks: network.tanks.length,
    reservoirs: network.reservoirs.length,
    pumps: network.pumps.length,
    valves: (network.valves || []).length,
  };

  return (
    <div className="flex-1 h-full flex flex-col bg-[#0a0a0a] text-[#e5e7eb] overflow-hidden select-none relative">
      {errorBanner && (
        <div className="px-4 py-1.5 bg-red-950/90 border-b border-red-500/40 text-red-200 text-xs font-mono flex items-center justify-between">
          <span>⚠️ {errorBanner}</span>
          <button
            onClick={() => setErrorBanner(null)}
            className="text-red-300 hover:text-white text-[11px] underline ml-4 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 1. Network CAD Toolbar */}
      <WaterToolbar
        activeTool={activeTool}
        onSelectTool={setActiveTool}
        thematicDisplay={thematicDisplay}
        onSelectThematic={setThematicDisplay}
        onRunSimulation={() => void handleRunSimulation()}
        onSampleElevations={handleSampleAllElevations}
        onToggleFlexTables={() => setIsFlexTablesOpen((prev) => !prev)}
        onToggleProfile={() => setIsProfileOpen((prev) => !prev)}
        onExportInp={handleExportInp}
        onImportInp={handleImportInp}
        onLoadDemo={handleLoadDemo}
        onClear={handleClear}
        onApplyAutoDesign={
          simulationSummary?.autoDesignRecommendations?.length
            ? handleApplyAutoDesign
            : undefined
        }
        epsHour={epsHour}
        epsScrubActive={epsScrubActive}
        onSelectEpsHour={(hr) => {
          setEpsHour(hr);
          setEpsScrubActive(true);
        }}
        onExitEpsView={() => setEpsScrubActive(false)}
        simulationSummary={simulationSummary}
        isSimulating={isSimulating}
        isSamplingElevation={isSamplingElevation}
        isFlexTablesOpen={isFlexTablesOpen}
        isProfileOpen={isProfileOpen}
        elementCounts={elementCounts}
      />

      {/* 2. Middle Main Area: Map Viewport + Property Inspector */}
      <div className="flex-1 flex overflow-hidden relative">
        <WaterMapViewport
          network={displayNetwork}
          activeTool={activeTool}
          thematicDisplay={thematicDisplay}
          selectedElement={displaySelectedElement}
          fitBoundsTrigger={fitBoundsTrigger}
          onSelectElement={setSelectedElement}
          onUpdateElement={handleUpdateElement}
          onUpdateElementsBatch={applyElementUpdate}
          onAddJunction={handleAddJunction}
          onAddPipe={handleAddPipe}
          onAddReservoir={handleAddReservoir}
          onAddTank={handleAddTank}
          onAddPump={handleAddPump}
          onAddPumpOnGround={handleAddPumpOnGround}
          onAddValve={handleAddValve}
          onAddValveOnGround={handleAddValveOnGround}
          onDeleteElement={handleDeleteElement}
          onProfileRouteSelected={(nodes) => {
            setProfileRouteNodeIds(nodes);
            setIsProfileOpen(true);
          }}
        />

        {displaySelectedElement && (
          <WaterPropertyInspector
            element={displaySelectedElement}
            onClose={() => setSelectedElement(null)}
            onUpdateElement={handleUpdateElement}
            onDeleteElement={handleDeleteElement}
          />
        )}
      </div>

      {/* 3. Bottom Panels: FlexTables & Profile Viewer */}
      {isFlexTablesOpen && (
        <WaterFlexTables
          network={displayNetwork}
          summary={simulationSummary}
          onUpdateElement={handleUpdateElement}
          onSelectElement={setSelectedElement}
          onDeleteElement={handleDeleteElement}
          onExportExcel={handleExportExcel}
          onClose={() => setIsFlexTablesOpen(false)}
        />
      )}

      {isProfileOpen && (
        <WaterProfileViewer
          network={displayNetwork}
          selectedRouteNodeIds={profileRouteNodeIds}
          mocResult={simulationSummary?.transientSurgeSummary?.mocResult}
          onClose={() => setIsProfileOpen(false)}
        />
      )}

      {/* 4. Calculation Results Summary Modal */}
      {isSummaryModalOpen && (
        <WaterSimulationResultsModal
          network={network}
          summary={simulationSummary}
          transientScenario={transientScenario}
          transientTimeSec={transientTimeSec}
          onRerunTransient={handleRerunTransient}
          onClose={() => setIsSummaryModalOpen(false)}
          onExportExcel={handleExportExcel}
          onExportInp={handleExportInp}
          onApplyAutoDesign={
            simulationSummary?.autoDesignRecommendations?.length
              ? handleApplyAutoDesign
              : undefined
          }
        />
      )}
    </div>
  );
};
