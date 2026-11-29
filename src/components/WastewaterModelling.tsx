/**
 * Wastewater Collection & Sewer Network Modelling Workspace
 *
 * Provides a comprehensive sanitary sewer engineering environment
 * running on real-world global Digital Elevation Models (DEMs).
 */

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ActiveWastewaterTool,
  WastewaterThematicDisplay,
  WastewaterNetworkElement,
  WastewaterSimulationSummary,
  WastewaterNetwork,
  WastewaterManhole,
  WastewaterConduit,
  WastewaterWetWell,
  WastewaterPump,
  WastewaterForceMain,
  WastewaterOutfall,
} from '../types/wastewater';
import {
  createMunicipalWastewaterNetwork,
  ARBITRARY_WASTEWATER_DEMOS,
} from '../data/sampleWastewaterNetworks';
import {
  simulateWastewaterNetwork,
  applyAutoDesignSizing,
} from '../utils/wastewaterHydraulicsEngine';
import { downloadWastewaterExcel } from '../utils/wastewaterExcelExport';
import {
  sampleWastewaterGroundElevation,
  sampleAllWastewaterElevations,
  calculateWastewaterDistanceM,
} from '../utils/wastewaterTerrainService';
import { exportToSwmmInp, parseSwmmInp } from '../utils/swmmParser';
import { getNextId } from '../utils/idUtils';

import { WastewaterToolbar } from './wastewater/WastewaterToolbar';
import { WastewaterMapViewport } from './wastewater/WastewaterMapViewport';
import { WastewaterPropertyInspector } from './wastewater/WastewaterPropertyInspector';
import { WastewaterFlexTables } from './wastewater/WastewaterFlexTables';
import { WastewaterProfileViewer } from './wastewater/WastewaterProfileViewer';
import { WastewaterSimulationResultsModal } from './wastewater/WastewaterSimulationResultsModal';

function findElementById(
  net: WastewaterNetwork,
  id: string | undefined
): WastewaterNetworkElement | null {
  if (!id) return null;
  return (
    [
      ...net.manholes,
      ...net.conduits,
      ...net.wetWells,
      ...net.pumps,
      ...net.forceMains,
      ...net.outfalls,
    ].find((el) => el.id === id) || null
  );
}

function recomputeConnectedLinks(net: WastewaterNetwork, movedNodeId: string): WastewaterNetwork {
  const getCoords = (id: string) =>
    net.manholes.find((m) => m.id === id) ||
    net.wetWells.find((w) => w.id === id) ||
    net.outfalls.find((o) => o.id === id);

  return {
    ...net,
    conduits: net.conduits.map((c) => {
      if (c.startNodeId !== movedNodeId && c.endNodeId !== movedNodeId) return c;
      const s = getCoords(c.startNodeId);
      const e = getCoords(c.endNodeId);
      if (!s || !e) return c;
      const newLen = Math.max(
        5,
        Math.round(calculateWastewaterDistanceM(s.lat, s.lng, e.lat, e.lng) * 10) / 10
      );
      const newSlope =
        Math.round(((c.upstreamInvertM - c.downstreamInvertM) / newLen) * 10000) / 10000;
      return { ...c, lengthM: newLen, slopeMPerM: newSlope };
    }),
    forceMains: net.forceMains.map((f) => {
      if (f.startNodeId !== movedNodeId && f.endNodeId !== movedNodeId) return f;
      const s = getCoords(f.startNodeId);
      const e = getCoords(f.endNodeId);
      if (!s || !e) return f;
      const newLen = Math.max(
        5,
        Math.round(calculateWastewaterDistanceM(s.lat, s.lng, e.lat, e.lng) * 10) / 10
      );
      return { ...f, lengthM: newLen };
    }),
  };
}

function applySingleUpdate(
  net: WastewaterNetwork,
  updated: WastewaterNetworkElement
): WastewaterNetwork {
  let next = net;
  if (updated.type === 'manhole') {
    const um = updated as WastewaterManhole;
    next = {
      ...net,
      manholes: net.manholes.map((m) => (m.id === updated.id ? um : m)),
    };
    next = recomputeConnectedLinks(next, updated.id);
  } else if (updated.type === 'conduit') {
    next = {
      ...net,
      conduits: net.conduits.map((c) =>
        c.id === updated.id ? (updated as WastewaterConduit) : c
      ),
    };
  } else if (updated.type === 'wet-well') {
    const uw = updated as WastewaterWetWell;
    next = {
      ...net,
      wetWells: net.wetWells.map((w) => (w.id === updated.id ? uw : w)),
    };
    next = recomputeConnectedLinks(next, updated.id);
  } else if (updated.type === 'pump') {
    next = {
      ...net,
      pumps: net.pumps.map((p) => (p.id === updated.id ? (updated as WastewaterPump) : p)),
    };
  } else if (updated.type === 'force-main') {
    next = {
      ...net,
      forceMains: net.forceMains.map((f) =>
        f.id === updated.id ? (updated as WastewaterForceMain) : f
      ),
    };
  } else if (updated.type === 'outfall') {
    const uo = updated as WastewaterOutfall;
    next = {
      ...net,
      outfalls: net.outfalls.map((o) => (o.id === updated.id ? uo : o)),
    };
    next = recomputeConnectedLinks(next, updated.id);
  }
  return next;
}

export const WastewaterModelling: React.FC = () => {
  // Demo Model 0 is already loaded on startup -> Next Demo button starts at index 1
  const [demoIndex, setDemoIndex] = useState(1);
  const [fitBoundsTrigger, setFitBoundsTrigger] = useState(0);

  const [network, setNetwork] = useState<WastewaterNetwork>(() => ({
    ...createMunicipalWastewaterNetwork(),
    designStandard: 'CPHEEO',
  }));
  const networkRef = useRef(network);
  networkRef.current = network;

  const [activeTool, setActiveTool] = useState<ActiveWastewaterTool>('select');
  const [thematicDisplay, setThematicDisplay] = useState<WastewaterThematicDisplay>('capacity');
  const [selectedElement, setSelectedElement] = useState<WastewaterNetworkElement | null>(null);

  const [isFlexTablesOpen, setIsFlexTablesOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isSummaryModalOpen, setIsSummaryModalOpen] = useState(false);

  const [simulationSummary, setSimulationSummary] = useState<WastewaterSimulationSummary | null>(null);
  const summaryRef = useRef(simulationSummary);
  summaryRef.current = simulationSummary;

  const [isSimulating, setIsSimulating] = useState(false);
  const [isSamplingElevation, setIsSamplingElevation] = useState(false);
  const [routingMethod, setRoutingMethod] = useState<'DYNAMICWAVE' | 'KINEMATIC' | 'STEADY'>('DYNAMICWAVE');
  const [designStandard, setDesignStandard] = useState<'CPHEEO' | 'WEF_ASCE'>('CPHEEO');
  const [demSource, setDemSource] = useState<string>('User / Sample Reference Elevations');
  const [statusError, setStatusError] = useState<string | null>(null);

  const [epsHour, setEpsHour] = useState<number>(12);
  const [epsScrubActive, setEpsScrubActive] = useState<boolean>(false);

  const [profileRouteNodeIds, setProfileRouteNodeIds] = useState<string[]>([
    'MH-1',
    'MH-2',
    'MH-3',
    'MH-5',
    'MH-6',
    'WW-1',
    'OUT-1',
  ]);

  // Initial simulation on startup
  useEffect(() => {
    try {
      const { updatedNetwork, summary } = simulateWastewaterNetwork(networkRef.current);
      setNetwork(updatedNetwork);
      setSimulationSummary({ ...summary, demSource });
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Initial simulation failed');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commitNetworkChange = useCallback(
    (nextNet: WastewaterNetwork, selectedId?: string) => {
      if (summaryRef.current) {
        const { updatedNetwork, summary } = simulateWastewaterNetwork(nextNet);
        setNetwork(updatedNetwork);
        setSimulationSummary({ ...summary, demSource });
        if (selectedId) {
          setSelectedElement(findElementById(updatedNetwork, selectedId));
        }
      } else {
        setNetwork(nextNet);
        if (selectedId) {
          setSelectedElement(findElementById(nextNet, selectedId));
        }
      }
    },
    [demSource]
  );

  // Compute Hydraulics & Open Report Modal
  const handleRunSimulation = useCallback(async () => {
    setIsSimulating(true);
    setStatusError(null);
    setEpsScrubActive(false);
    try {
      const currentNet: WastewaterNetwork = {
        ...networkRef.current,
        routingMethod,
        designStandard,
      };
      const { updatedNetwork, summary } = simulateWastewaterNetwork(currentNet);
      setNetwork(updatedNetwork);
      setSimulationSummary({ ...summary, demSource });
      setIsSummaryModalOpen(true);

      if (selectedElement) {
        setSelectedElement(findElementById(updatedNetwork, selectedElement.id));
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Wastewater simulation failed');
    } finally {
      setIsSimulating(false);
    }
  }, [routingMethod, designStandard, demSource, selectedElement]);

  const handleExportExcel = useCallback(async () => {
    if (!simulationSummary) return;
    try {
      await downloadWastewaterExcel(network, { ...simulationSummary, demSource });
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Excel export failed');
    }
  }, [network, simulationSummary, demSource]);

  const handleSelectRoutingMethod = useCallback(
    (method: 'DYNAMICWAVE' | 'KINEMATIC' | 'STEADY') => {
      setRoutingMethod(method);
      setEpsScrubActive(false);
      const netWithMethod: WastewaterNetwork = {
        ...networkRef.current,
        routingMethod: method,
        designStandard,
      };
      try {
        const { updatedNetwork, summary } = simulateWastewaterNetwork(netWithMethod);
        setNetwork(updatedNetwork);
        setSimulationSummary({ ...summary, demSource });
        if (selectedElement) {
          setSelectedElement(findElementById(updatedNetwork, selectedElement.id));
        }
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : 'Routing switch failed');
      }
    },
    [designStandard, demSource, selectedElement]
  );

  const handleSelectDesignStandard = useCallback(
    (std: 'CPHEEO' | 'WEF_ASCE') => {
      setDesignStandard(std);
      setEpsScrubActive(false);
      const netWithStd: WastewaterNetwork = {
        ...networkRef.current,
        routingMethod,
        designStandard: std,
      };
      try {
        const { updatedNetwork, summary } = simulateWastewaterNetwork(netWithStd);
        setNetwork(updatedNetwork);
        setSimulationSummary({ ...summary, demSource });
        if (selectedElement) {
          setSelectedElement(findElementById(updatedNetwork, selectedElement.id));
        }
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : 'Standard recalculation failed');
      }
    },
    [routingMethod, demSource, selectedElement]
  );

  const handleApplyAutoDesign = useCallback(() => {
    if (!simulationSummary?.constraintDesignResults) return;
    setEpsScrubActive(false);
    const updated = applyAutoDesignSizing(networkRef.current, simulationSummary.constraintDesignResults);
    const { updatedNetwork, summary } = simulateWastewaterNetwork({
      ...updated,
      routingMethod,
      designStandard,
    });
    setNetwork(updatedNetwork);
    setSimulationSummary({ ...summary, demSource });
    if (selectedElement) {
      setSelectedElement(findElementById(updatedNetwork, selectedElement.id));
    }
  }, [simulationSummary, routingMethod, designStandard, demSource, selectedElement]);

  // Bulk DEM Elevation Sampling
  const handleSampleAllElevations = useCallback(async () => {
    setIsSamplingElevation(true);
    setStatusError(null);
    setEpsScrubActive(false);
    try {
      const res = await sampleAllWastewaterElevations(networkRef.current);
      const sampledSource =
        res.sampledCount > 0 && res.provider !== 'none'
          ? `Live DEM (${res.provider}, ${res.sampledCount} nodes updated)`
          : demSource;
      if (res.sampledCount > 0) {
        setDemSource(sampledSource);
      } else {
        setStatusError('Live DEM elevation lookup returned no points; existing elevations retained.');
      }
      const { updatedNetwork: simulated, summary } = simulateWastewaterNetwork({
        ...res.updatedNetwork,
        routingMethod,
        designStandard,
      });
      setNetwork(simulated);
      setSimulationSummary({ ...summary, demSource: sampledSource });
      if (selectedElement) {
        setSelectedElement(findElementById(simulated, selectedElement.id));
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'DEM elevation sampling failed');
    } finally {
      setIsSamplingElevation(false);
    }
  }, [demSource, routingMethod, designStandard, selectedElement]);

  // Element CRUD Operations
  const handleAddManhole = useCallback(
    async (lat: number, lng: number) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const newId = getNextId('MH-', curr.manholes.map((m) => m.id));
      const defaultDepth = 2.5;
      const initialRim = 171.0;

      const newManhole: WastewaterManhole = {
        id: newId,
        label: `Manhole ${newId}`,
        type: 'manhole',
        lat,
        lng,
        rimElevation: initialRim,
        invertElevation: initialRim - defaultDepth,
        depth: defaultDepth,
        diameterMm: 1000,
        population: 800,
        unitLoadingLpcd: 135,
        peakingFormula: 'harmon',
        baseDryWeatherFlowLs: 0.5,
        inflowInfiltrationLs: 0.5,
      };

      const next = { ...curr, manholes: [...curr.manholes, newManhole] };
      commitNetworkChange(next, newId);

      try {
        const elev = await sampleWastewaterGroundElevation(lat, lng);
        if (elev !== null) {
          const roundedRim = Math.round(elev * 10) / 10;
          const latest = networkRef.current;
          const patched = {
            ...latest,
            manholes: latest.manholes.map((m) =>
              m.id === newId
                ? {
                    ...m,
                    rimElevation: roundedRim,
                    invertElevation: Math.round((roundedRim - m.depth) * 10) / 10,
                  }
                : m
            ),
          };
          setDemSource('Live DEM (Open-Meteo Copernicus GLO-30)');
          commitNetworkChange(patched, newId);
        }
      } catch (err) {
        console.error('Failed to sample manhole elevation:', err);
      }
    },
    [commitNetworkChange]
  );

  const handleAddConduit = useCallback(
    (startNodeId: string, endNodeId: string) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const allNodes = [...curr.manholes, ...curr.wetWells, ...curr.outfalls];
      const start = allNodes.find((n) => n.id === startNodeId);
      const end = allNodes.find((n) => n.id === endNodeId);

      const length =
        start && end
          ? Math.max(5, calculateWastewaterDistanceM(start.lat, start.lng, end.lat, end.lng))
          : 60;

      const upInv =
        start && 'invertElevation' in start
          ? start.invertElevation
          : start && 'floorElevation' in start
          ? start.floorElevation
          : 168.0;
      const dnInv =
        end && 'invertElevation' in end
          ? end.invertElevation
          : end && 'floorElevation' in end
          ? end.floorElevation
          : 167.5;
      const lenRounded = Math.round(length * 10) / 10;
      const slope = Math.round(((upInv - dnInv) / Math.max(1, lenRounded)) * 10000) / 10000;

      const newId = getNextId('CO-', curr.conduits.map((c) => c.id));
      const newConduit: WastewaterConduit = {
        id: newId,
        label: `Conduit ${newId}`,
        type: 'conduit',
        startNodeId,
        endNodeId,
        diameterMm: 250,
        material: 'PVC',
        manningN: 0.010,
        upstreamInvertM: upInv,
        downstreamInvertM: dnInv,
        lengthM: lenRounded,
        slopeMPerM: slope,
      };

      const next = { ...curr, conduits: [...curr.conduits, newConduit] };
      commitNetworkChange(next, newId);
    },
    [commitNetworkChange]
  );

  const handleAddWetWell = useCallback(
    async (lat: number, lng: number) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const newId = getNextId('WW-', curr.wetWells.map((w) => w.id));
      const newWetWell: WastewaterWetWell = {
        id: newId,
        label: `Wet Well ${newId}`,
        type: 'wet-well',
        lat,
        lng,
        rimElevation: 171.0,
        floorElevation: 165.0,
        diameterM: 3.5,
        minWaterLevelM: 165.8,
        maxWaterLevelM: 167.5,
        alarmLevelM: 168.2,
        storageVolumeM3: 30.0,
      };

      const next = { ...curr, wetWells: [...curr.wetWells, newWetWell] };
      commitNetworkChange(next, newId);

      try {
        const elev = await sampleWastewaterGroundElevation(lat, lng);
        if (elev !== null) {
          const roundedRim = Math.round(elev * 10) / 10;
          const latest = networkRef.current;
          const patched = {
            ...latest,
            wetWells: latest.wetWells.map((w) =>
              w.id === newId
                ? {
                    ...w,
                    rimElevation: roundedRim,
                    floorElevation: Math.round((roundedRim - 6.0) * 10) / 10,
                    minWaterLevelM: Math.round((roundedRim - 5.2) * 10) / 10,
                    maxWaterLevelM: Math.round((roundedRim - 3.5) * 10) / 10,
                    alarmLevelM: Math.round((roundedRim - 2.8) * 10) / 10,
                  }
                : w
            ),
          };
          setDemSource('Live DEM (Open-Meteo Copernicus GLO-30)');
          commitNetworkChange(patched, newId);
        }
      } catch (err) {
        console.error('Error sampling wet well elevation:', err);
      }
    },
    [commitNetworkChange]
  );

  const handleAddPump = useCallback(
    (startNodeId: string, endNodeId: string) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const newId = getNextId('PMP-', curr.pumps.map((p) => p.id));
      const newPump: WastewaterPump = {
        id: newId,
        label: `Sewage Pump ${newId}`,
        type: 'pump',
        startNodeId,
        endNodeId,
        status: 'ON',
        ratedDischargeLs: 45.0,
        dynamicHeadM: 18.0,
        efficiencyPercent: 75,
        powerKw: 10.6,
      };

      const next = { ...curr, pumps: [...curr.pumps, newPump] };
      commitNetworkChange(next, newId);
    },
    [commitNetworkChange]
  );

  const handleAddPumpOnGround = useCallback(
    async (lat: number, lng: number) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const deltaLat = 0.00085;
      const wwId = getNextId('WW-', curr.wetWells.map((w) => w.id));
      const outId = getNextId('OUT-', curr.outfalls.map((o) => o.id));
      const pumpId = getNextId('PMP-', curr.pumps.map((p) => p.id));
      const fmId = getNextId('FM-', curr.forceMains.map((f) => f.id));

      const wwLat = lat - deltaLat;
      const outLat = lat + deltaLat;
      const geodesicLenM = Math.max(
        5,
        Math.round(calculateWastewaterDistanceM(wwLat, lng, outLat, lng) * 10) / 10
      );

      const ww: WastewaterWetWell = {
        id: wwId,
        label: `Lift Station ${wwId}`,
        type: 'wet-well',
        lat: wwLat,
        lng,
        rimElevation: 171.0,
        floorElevation: 165.0,
        diameterM: 3.5,
        minWaterLevelM: 165.8,
        maxWaterLevelM: 167.5,
        alarmLevelM: 168.2,
        storageVolumeM3: 30.0,
      };

      const outfall: WastewaterOutfall = {
        id: outId,
        label: `Discharge Point ${outId}`,
        type: 'outfall',
        lat: outLat,
        lng,
        invertElevation: 167.0,
        receivingWaterElevation: 167.5,
      };

      const newPump: WastewaterPump = {
        id: pumpId,
        label: `Sewage Pump ${pumpId}`,
        type: 'pump',
        startNodeId: wwId,
        endNodeId: outId,
        status: 'ON',
        ratedDischargeLs: 45.0,
        dynamicHeadM: 18.0,
        efficiencyPercent: 75,
        powerKw: 10.6,
      };

      const newFm: WastewaterForceMain = {
        id: fmId,
        label: `Force Main ${fmId}`,
        type: 'force-main',
        startNodeId: wwId,
        endNodeId: outId,
        diameterMm: 200,
        material: 'DI',
        lengthM: geodesicLenM,
        cFactor: 120,
      };

      const next = {
        ...curr,
        wetWells: [...curr.wetWells, ww],
        outfalls: [...curr.outfalls, outfall],
        pumps: [...curr.pumps, newPump],
        forceMains: [...curr.forceMains, newFm],
      };
      commitNetworkChange(next, pumpId);

      try {
        const [elevWw, elevOut] = await Promise.all([
          sampleWastewaterGroundElevation(wwLat, lng),
          sampleWastewaterGroundElevation(outLat, lng),
        ]);
        if (elevWw !== null || elevOut !== null) {
          const latest = networkRef.current;
          const patched = {
            ...latest,
            wetWells:
              elevWw !== null
                ? latest.wetWells.map((w) => {
                    if (w.id !== wwId) return w;
                    const roundedRim = Math.round(elevWw * 10) / 10;
                    return {
                      ...w,
                      rimElevation: roundedRim,
                      floorElevation: Math.round((roundedRim - 6.0) * 10) / 10,
                      minWaterLevelM: Math.round((roundedRim - 5.2) * 10) / 10,
                      maxWaterLevelM: Math.round((roundedRim - 3.5) * 10) / 10,
                      alarmLevelM: Math.round((roundedRim - 2.8) * 10) / 10,
                    };
                  })
                : latest.wetWells,
            outfalls:
              elevOut !== null
                ? latest.outfalls.map((o) => {
                    if (o.id !== outId) return o;
                    const inv = Math.round((elevOut - 1.0) * 10) / 10;
                    return {
                      ...o,
                      invertElevation: inv,
                      receivingWaterElevation: Math.round((inv + 0.5) * 10) / 10,
                    };
                  })
                : latest.outfalls,
          };
          setDemSource('Live DEM (Open-Meteo Copernicus GLO-30)');
          commitNetworkChange(patched, pumpId);
        }
      } catch (err) {
        console.error('Error sampling ground elevation for pump station:', err);
      }
    },
    [commitNetworkChange]
  );

  const handleAddForceMain = useCallback(
    (startNodeId: string, endNodeId: string) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const allNodes = [...curr.wetWells, ...curr.outfalls, ...curr.manholes];
      const start = allNodes.find((n) => n.id === startNodeId);
      const end = allNodes.find((n) => n.id === endNodeId);
      const length =
        start && end
          ? Math.max(5, calculateWastewaterDistanceM(start.lat, start.lng, end.lat, end.lng))
          : 150;

      const newId = getNextId('FM-', curr.forceMains.map((f) => f.id));
      const newFm: WastewaterForceMain = {
        id: newId,
        label: `Force Main ${newId}`,
        type: 'force-main',
        startNodeId,
        endNodeId,
        diameterMm: 200,
        material: 'DI',
        lengthM: Math.round(length * 10) / 10,
        cFactor: 120,
      };

      const next = { ...curr, forceMains: [...curr.forceMains, newFm] };
      commitNetworkChange(next, newId);
    },
    [commitNetworkChange]
  );

  const handleAddOutfall = useCallback(
    async (lat: number, lng: number) => {
      setEpsScrubActive(false);
      const curr = networkRef.current;
      const newId = getNextId('OUT-', curr.outfalls.map((o) => o.id));
      const newOutfall: WastewaterOutfall = {
        id: newId,
        label: `Outfall ${newId}`,
        type: 'outfall',
        lat,
        lng,
        invertElevation: 168.0,
        receivingWaterElevation: 168.5,
      };

      const next = { ...curr, outfalls: [...curr.outfalls, newOutfall] };
      commitNetworkChange(next, newId);

      try {
        const elev = await sampleWastewaterGroundElevation(lat, lng);
        if (elev !== null) {
          const inv = Math.round((elev - 1.0) * 10) / 10;
          const latest = networkRef.current;
          const patched = {
            ...latest,
            outfalls: latest.outfalls.map((o) =>
              o.id === newId
                ? {
                    ...o,
                    invertElevation: inv,
                    receivingWaterElevation: Math.round((inv + 0.5) * 10) / 10,
                  }
                : o
            ),
          };
          setDemSource('Live DEM (Open-Meteo Copernicus GLO-30)');
          commitNetworkChange(patched, newId);
        }
      } catch (err) {
        console.error('Error sampling outfall elevation:', err);
      }
    },
    [commitNetworkChange]
  );

  const handleUpdateElement = useCallback(
    (updated: WastewaterNetworkElement) => {
      const next = applySingleUpdate(networkRef.current, updated);
      commitNetworkChange(next, updated.id);
    },
    [commitNetworkChange]
  );

  const handleUpdateElementsBatch = useCallback(
    (updates: WastewaterNetworkElement[]) => {
      let next = networkRef.current;
      for (const u of updates) {
        next = applySingleUpdate(next, u);
      }
      commitNetworkChange(next, selectedElement?.id);
    },
    [commitNetworkChange, selectedElement?.id]
  );

  const handleDeleteElement = useCallback(
    (id: string, type: WastewaterNetworkElement['type']) => {
      setEpsScrubActive(false);
      const prev = networkRef.current;
      let next: WastewaterNetwork = prev;
      if (type === 'manhole') {
        next = {
          ...prev,
          manholes: prev.manholes.filter((m) => m.id !== id),
          conduits: prev.conduits.filter((c) => c.startNodeId !== id && c.endNodeId !== id),
          pumps: prev.pumps.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          forceMains: prev.forceMains.filter((f) => f.startNodeId !== id && f.endNodeId !== id),
        };
      } else if (type === 'conduit') {
        next = { ...prev, conduits: prev.conduits.filter((c) => c.id !== id) };
      } else if (type === 'wet-well') {
        next = {
          ...prev,
          wetWells: prev.wetWells.filter((w) => w.id !== id),
          conduits: prev.conduits.filter((c) => c.startNodeId !== id && c.endNodeId !== id),
          pumps: prev.pumps.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          forceMains: prev.forceMains.filter((f) => f.startNodeId !== id && f.endNodeId !== id),
        };
      } else if (type === 'pump') {
        next = { ...prev, pumps: prev.pumps.filter((p) => p.id !== id) };
      } else if (type === 'force-main') {
        next = { ...prev, forceMains: prev.forceMains.filter((f) => f.id !== id) };
      } else if (type === 'outfall') {
        next = {
          ...prev,
          outfalls: prev.outfalls.filter((o) => o.id !== id),
          conduits: prev.conduits.filter((c) => c.startNodeId !== id && c.endNodeId !== id),
          pumps: prev.pumps.filter((p) => p.startNodeId !== id && p.endNodeId !== id),
          forceMains: prev.forceMains.filter((f) => f.startNodeId !== id && f.endNodeId !== id),
        };
      }

      const totalNodes = next.manholes.length + next.wetWells.length + next.outfalls.length;
      if (totalNodes > 0 && summaryRef.current) {
        const { updatedNetwork, summary } = simulateWastewaterNetwork(next);
        setNetwork(updatedNetwork);
        setSimulationSummary({ ...summary, demSource });
      } else {
        setNetwork(next);
        if (totalNodes === 0) setSimulationSummary(null);
      }

      setProfileRouteNodeIds((ids) => ids.filter((nodeId) => nodeId !== id));
      if (selectedElement?.id === id) {
        setSelectedElement(null);
      }
    },
    [selectedElement, demSource]
  );

  const handleExportInp = useCallback(() => {
    const text = exportToSwmmInp(network);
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

  const handleImportInp = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      e.target.value = '';
      setStatusError(null);
      setEpsScrubActive(false);

      try {
        const text = await file.text();
        const parsed = parseSwmmInp(text, file.name);
        if (parsed.routingMethod) {
          setRoutingMethod(parsed.routingMethod);
        }
        const importedDem = `Imported SWMM .INP (${file.name})`;
        setDemSource(importedDem);
        const { updatedNetwork, summary } = simulateWastewaterNetwork({
          ...parsed,
          designStandard,
        });
        setNetwork(updatedNetwork);
        setSimulationSummary({ ...summary, demSource: importedDem });
        setSelectedElement(null);
        setProfileRouteNodeIds([]);
        setFitBoundsTrigger((c) => c + 1);
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : 'Failed to parse SWMM .INP file');
      }
    },
    [designStandard]
  );

  const handleLoadDemo = useCallback(() => {
    setStatusError(null);
    setEpsScrubActive(false);
    const idx = demoIndex % ARBITRARY_WASTEWATER_DEMOS.length;
    const demoDef = ARBITRARY_WASTEWATER_DEMOS[idx];
    setDemoIndex((prev) => prev + 1);
    const demo = {
      ...demoDef.createNetwork(),
      routingMethod,
      designStandard,
    };
    const demoDem = `Demo Reference Network (${demo.name})`;
    setDemSource(demoDem);
    const { updatedNetwork, summary } = simulateWastewaterNetwork(demo);
    setNetwork(updatedNetwork);
    setSimulationSummary({ ...summary, demSource: demoDem });
    setProfileRouteNodeIds(demoDef.defaultProfileRoute);
    setSelectedElement(null);
    setFitBoundsTrigger((c) => c + 1);
  }, [demoIndex, routingMethod, designStandard]);

  const handleClear = useCallback(() => {
    const curr = networkRef.current;
    if (
      typeof window !== 'undefined' &&
      (curr.manholes.length > 0 || curr.conduits.length > 0 || curr.wetWells.length > 0) &&
      !window.confirm('Clear all elements in the current wastewater network?')
    ) {
      return;
    }
    setEpsScrubActive(false);
    setStatusError(null);
    setNetwork({
      name: 'New Wastewater Network',
      units: 'SI',
      routingMethod,
      designStandard,
      manholes: [],
      conduits: [],
      wetWells: [],
      pumps: [],
      forceMains: [],
      outfalls: [],
    });
    setSelectedElement(null);
    setSimulationSummary(null);
    setProfileRouteNodeIds([]);
  }, [routingMethod, designStandard]);

  // Project selected 24h EPS snapshot onto displayed network when scrubber is active
  const displayNetwork = useMemo(() => {
    if (!epsScrubActive || !simulationSummary?.hourlySimulationPoints) return network;
    const pt = simulationSummary.hourlySimulationPoints[epsHour];
    if (!pt) return network;
    return {
      ...network,
      manholes: network.manholes.map((m) => {
        const waterElev = pt.manholeWaterElevs?.[m.id] ?? m.waterElevationM;
        return {
          ...m,
          waterElevationM: waterElev,
          waterDepthM:
            waterElev !== undefined ? Math.max(0, waterElev - m.invertElevation) : m.waterDepthM,
          isFlooding: waterElev !== undefined ? waterElev >= m.rimElevation : m.isFlooding,
        };
      }),
      conduits: network.conduits.map((c) => ({
        ...c,
        designFlowLs: pt.conduitFlows?.[c.id] ?? c.designFlowLs,
        flowDepthRatio: pt.conduitDepthRatios?.[c.id] ?? c.flowDepthRatio,
        isSurcharged: (pt.conduitDepthRatios?.[c.id] ?? c.flowDepthRatio ?? 0) > 1.0,
      })),
    };
  }, [network, simulationSummary, epsHour, epsScrubActive]);

  const displaySelectedElement = useMemo(() => {
    if (!selectedElement) return null;
    return findElementById(displayNetwork, selectedElement.id) || selectedElement;
  }, [displayNetwork, selectedElement]);

  const elementCounts = {
    manholes: network.manholes.length,
    conduits: network.conduits.length,
    wetWells: network.wetWells.length,
    pumps: network.pumps.length,
    outfalls: network.outfalls.length,
    forceMains: network.forceMains.length,
  };

  return (
    <div className="flex-1 h-full flex flex-col bg-[#0a0a0a] text-[#e5e7eb] overflow-hidden select-none relative">
      <WastewaterToolbar
        activeTool={activeTool}
        onSelectTool={setActiveTool}
        thematicDisplay={thematicDisplay}
        onSelectThematic={setThematicDisplay}
        routingMethod={routingMethod}
        onSelectRoutingMethod={handleSelectRoutingMethod}
        designStandard={designStandard}
        onSelectDesignStandard={handleSelectDesignStandard}
        onRunSimulation={handleRunSimulation}
        onSampleElevations={handleSampleAllElevations}
        onToggleFlexTables={() => setIsFlexTablesOpen((prev) => !prev)}
        onToggleProfile={() => setIsProfileOpen((prev) => !prev)}
        onApplyAutoDesign={handleApplyAutoDesign}
        onExportInp={handleExportInp}
        onImportInp={handleImportInp}
        onLoadDemo={handleLoadDemo}
        onClear={handleClear}
        epsHour={epsHour}
        epsScrubActive={epsScrubActive}
        onSelectEpsHour={(hr) => {
          setEpsHour(hr);
          setEpsScrubActive(true);
        }}
        onResetEpsView={() => setEpsScrubActive(false)}
        simulationSummary={simulationSummary}
        isSimulating={isSimulating}
        isSamplingElevation={isSamplingElevation}
        isFlexTablesOpen={isFlexTablesOpen}
        isProfileOpen={isProfileOpen}
        demoIndex={demoIndex}
        elementCounts={elementCounts}
      />

      {statusError && (
        <div className="px-4 py-1.5 bg-red-500/15 border-b border-red-500/30 text-red-300 text-xs font-mono flex items-center justify-between">
          <span>{statusError}</span>
          <button
            onClick={() => setStatusError(null)}
            className="text-red-200 hover:text-white ml-4 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 flex overflow-hidden relative">
        <WastewaterMapViewport
          network={displayNetwork}
          summary={simulationSummary}
          activeTool={activeTool}
          thematicDisplay={thematicDisplay}
          selectedElement={displaySelectedElement}
          fitBoundsTrigger={fitBoundsTrigger}
          onSelectElement={setSelectedElement}
          onUpdateElement={handleUpdateElement}
          onUpdateElementsBatch={handleUpdateElementsBatch}
          onAddManhole={handleAddManhole}
          onAddConduit={handleAddConduit}
          onAddWetWell={handleAddWetWell}
          onAddPump={handleAddPump}
          onAddPumpOnGround={handleAddPumpOnGround}
          onAddForceMain={handleAddForceMain}
          onAddOutfall={handleAddOutfall}
          onDeleteElement={handleDeleteElement}
          onProfileRouteSelected={(nodes) => {
            setProfileRouteNodeIds(nodes);
            setIsProfileOpen(true);
          }}
        />

        {displaySelectedElement && (
          <WastewaterPropertyInspector
            element={displaySelectedElement}
            summary={simulationSummary}
            onClose={() => setSelectedElement(null)}
            onUpdateElement={handleUpdateElement}
            onDeleteElement={handleDeleteElement}
          />
        )}
      </div>

      {isFlexTablesOpen && (
        <WastewaterFlexTables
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
        <WastewaterProfileViewer
          network={displayNetwork}
          summary={simulationSummary}
          selectedRouteNodeIds={profileRouteNodeIds}
          onClose={() => setIsProfileOpen(false)}
        />
      )}

      {isSummaryModalOpen && (
        <WastewaterSimulationResultsModal
          network={network}
          summary={simulationSummary}
          onClose={() => setIsSummaryModalOpen(false)}
          onExportExcel={handleExportExcel}
          onExportInp={handleExportInp}
          onApplyAutoDesign={handleApplyAutoDesign}
        />
      )}
    </div>
  );
};
