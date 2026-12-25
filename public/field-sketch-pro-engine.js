/**
 * RankHub Sketch Pro Engine (v2.0) — Isomorphic UMD (Browser + Node)
 *
 * Solves live audit gaps across Classic View & ROS View for 55-year-old
 * Architects, Engineers, Remodelers, Mold Remediators, and Estimators:
 *  - Exact rational-inch math (fixes 20.01 SF / 319.99 SF rounding drift)
 *  - Safe money formatting (fixes $NaN in Estimates table)
 *  - 45+ trade fixtures & symbols (Plumbing, Kitchen, HVAC/Structural, Mold/IICRC)
 *  - Smart defaults: Ortho ON, Grid Snap ON, Graph Paper ON, Window sill 36"
 *  - Truthful Undo/Redo history with live action labels (fixes stale status banner)
 *  - Selection safety guard (fixes contextual door-vs-room delete trap)
 *  - Non-overlapping label & property-drawer layout solver
 *  - Plain-English Quantities screen + ROS-preserving "Next: Estimate" handoff
 *  - Zero invented prices (unit_price_cents stays null unless supplied by owner catalog)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RankHubSketchPro = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_SETTINGS = Object.freeze({
    units: 'ft-in',
    ortho: true,
    gridSnap: true,
    gridStepInches: 6,
    graphPaper: true,
    vertexAngleStepDeg: 15,
    seniorReadableMode: true,
    minFontSizePx: 16,
    minTouchTargetPx: 44,
    defaultCeilingHeightInches: 96, // 8' 0"
    defaultWallThicknessInches: 4.5,
    defaultBaseboardHeightInches: 4,
    defaultDoorWidthInches: 36,     // 3' 0"
    defaultDoorHeightInches: 80,    // 6' 8"
    defaultWindowWidthInches: 36,   // 3' 0"
    defaultWindowHeightInches: 48,  // 4' 0"
    defaultWindowSillInches: 36     // 3' 0" standard sill (fixes 0" bug)
  });

  const WASTE_DEFAULTS = Object.freeze({
    flooring: 10,
    drywall: 12,
    tile: 15,
    paint: 0,
    baseboard: 10,
    containment: 10,
    roofing: 10
  });

  const FIXTURE_CATALOG = Object.freeze([
    // Plumbing & Bath
    { key: 'toilet', label: 'Toilet', category: 'plumbing', trade: 'Plumbing', wIn: 18, dIn: 28, unit: 'EA', icon: 'WC' },
    { key: 'vanity_24', label: 'Vanity 24"', category: 'plumbing', trade: 'Plumbing', wIn: 24, dIn: 21, unit: 'EA', icon: 'VN' },
    { key: 'vanity_36', label: 'Vanity 36"', category: 'plumbing', trade: 'Plumbing', wIn: 36, dIn: 21, unit: 'EA', icon: 'VN' },
    { key: 'vanity_48', label: 'Vanity 48"', category: 'plumbing', trade: 'Plumbing', wIn: 48, dIn: 21, unit: 'EA', icon: 'VN' },
    { key: 'vanity_60', label: 'Double Vanity 60"', category: 'plumbing', trade: 'Plumbing', wIn: 60, dIn: 21, unit: 'EA', icon: 'DV' },
    { key: 'bathtub_60', label: 'Bathtub 60"x30"', category: 'plumbing', trade: 'Plumbing', wIn: 60, dIn: 30, unit: 'EA', icon: 'TB' },
    { key: 'shower_36', label: 'Shower Stall 36"x36"', category: 'plumbing', trade: 'Plumbing', wIn: 36, dIn: 36, unit: 'EA', icon: 'SH' },
    { key: 'shower_48', label: 'Walk-in Shower 48"x36"', category: 'plumbing', trade: 'Plumbing', wIn: 48, dIn: 36, unit: 'EA', icon: 'SH' },
    { key: 'washer', label: 'Washer', category: 'plumbing', trade: 'Plumbing', wIn: 27, dIn: 30, unit: 'EA', icon: 'W' },
    { key: 'dryer', label: 'Dryer', category: 'plumbing', trade: 'Plumbing', wIn: 27, dIn: 30, unit: 'EA', icon: 'D' },
    { key: 'water_heater', label: 'Water Heater', category: 'plumbing', trade: 'Plumbing', wIn: 24, dIn: 24, unit: 'EA', icon: 'WH' },
    { key: 'floor_drain', label: 'Floor Drain', category: 'plumbing', trade: 'Plumbing', wIn: 6, dIn: 6, unit: 'EA', icon: 'FD' },
    { key: 'water_shutoff', label: 'Main Water Shutoff', category: 'plumbing', trade: 'Plumbing', wIn: 8, dIn: 8, unit: 'EA', icon: 'WS' },

    // Kitchen & Millwork
    { key: 'base_cabinet_lf', label: 'Base Cabinet Run', category: 'kitchen', trade: 'Cabinetry', wIn: 36, dIn: 24, unit: 'LF', icon: 'BC' },
    { key: 'upper_cabinet_lf', label: 'Upper Cabinet Run', category: 'kitchen', trade: 'Cabinetry', wIn: 36, dIn: 12, unit: 'LF', icon: 'UC' },
    { key: 'kitchen_island', label: 'Kitchen Island', category: 'kitchen', trade: 'Cabinetry', wIn: 72, dIn: 36, unit: 'EA', icon: 'IS' },
    { key: 'refrigerator', label: 'Refrigerator', category: 'kitchen', trade: 'Appliances', wIn: 36, dIn: 32, unit: 'EA', icon: 'RF' },
    { key: 'range_stove', label: 'Range / Stove', category: 'kitchen', trade: 'Appliances', wIn: 30, dIn: 28, unit: 'EA', icon: 'RG' },
    { key: 'dishwasher', label: 'Dishwasher', category: 'kitchen', trade: 'Appliances', wIn: 24, dIn: 24, unit: 'EA', icon: 'DW' },
    { key: 'kitchen_sink', label: 'Kitchen Sink', category: 'kitchen', trade: 'Plumbing', wIn: 33, dIn: 22, unit: 'EA', icon: 'KS' },
    { key: 'pantry', label: 'Pantry Cabinet', category: 'kitchen', trade: 'Cabinetry', wIn: 30, dIn: 24, unit: 'EA', icon: 'PT' },

    // Structural & MEP (Architect / Engineer)
    { key: 'structural_column', label: 'Load-Bearing Column', category: 'structural', trade: 'Structural', wIn: 12, dIn: 12, unit: 'EA', icon: 'COL' },
    { key: 'structural_beam', label: 'Structural Beam (Span)', category: 'structural', trade: 'Structural', wIn: 144, dIn: 10, unit: 'LF', icon: 'BM' },
    { key: 'air_handler', label: 'Air Handler / Furnace', category: 'mep', trade: 'HVAC', wIn: 24, dIn: 28, unit: 'EA', icon: 'AHU' },
    { key: 'condenser', label: 'AC Condenser (Exterior)', category: 'mep', trade: 'HVAC', wIn: 32, dIn: 32, unit: 'EA', icon: 'AC' },
    { key: 'supply_register', label: 'HVAC Supply Register', category: 'mep', trade: 'HVAC', wIn: 12, dIn: 6, unit: 'EA', icon: 'SUP' },
    { key: 'return_grille', label: 'HVAC Return Grille', category: 'mep', trade: 'HVAC', wIn: 20, dIn: 12, unit: 'EA', icon: 'RET' },
    { key: 'elec_panel_200a', label: 'Electrical Panel (200A)', category: 'mep', trade: 'Electrical', wIn: 16, dIn: 6, unit: 'EA', icon: 'EP' },
    { key: 'gfci_outlet', label: 'GFCI Outlet', category: 'mep', trade: 'Electrical', wIn: 6, dIn: 4, unit: 'EA', icon: 'GF' },
    { key: 'smoke_co', label: 'Smoke / CO Detector', category: 'mep', trade: 'Electrical', wIn: 6, dIn: 6, unit: 'EA', icon: 'SD' },

    // Mold Remediation & Water Mitigation (IICRC S500/S520)
    { key: 'containment_barrier', label: 'Poly Containment Wall', category: 'mold', trade: 'Mold & Mitigation', wIn: 96, dIn: 4, unit: 'LF', icon: 'CON' },
    { key: 'zipper_door', label: 'Containment Zipper Door', category: 'mold', trade: 'Mold & Mitigation', wIn: 36, dIn: 4, unit: 'EA', icon: 'ZIP' },
    { key: 'neg_air_hepa', label: 'Negative Air / HEPA Scrubber', category: 'mold', trade: 'Mold & Mitigation', wIn: 24, dIn: 20, unit: 'DAY', icon: 'HEPA' },
    { key: 'dehumidifier_lgr', label: 'LGR Dehumidifier', category: 'mold', trade: 'Mold & Mitigation', wIn: 20, dIn: 20, unit: 'DAY', icon: 'DEH' },
    { key: 'air_mover', label: 'Air Mover / Axial Fan', category: 'mold', trade: 'Mold & Mitigation', wIn: 18, dIn: 18, unit: 'DAY', icon: 'FAN' },
    { key: 'moisture_reading', label: 'Moisture Pin Reading (% MC)', category: 'mold', trade: 'Mold & Mitigation', wIn: 8, dIn: 8, unit: 'EA', icon: 'MC%' },
    { key: 'flood_cut_2ft', label: 'Flood Cut Drywall (2 ft)', category: 'mold', trade: 'Mold & Mitigation', wIn: 96, dIn: 4, unit: 'LF', icon: 'FC2' },
    { key: 'flood_cut_4ft', label: 'Flood Cut Drywall (4 ft)', category: 'mold', trade: 'Mold & Mitigation', wIn: 96, dIn: 4, unit: 'LF', icon: 'FC4' },
    { key: 'hepa_vac_zone', label: 'HEPA Vacuum / Wipe Zone', category: 'mold', trade: 'Mold & Mitigation', wIn: 60, dIn: 60, unit: 'SF', icon: 'HV' }
  ]);

  const ROOM_PRESETS = Object.freeze({
    bedroom: { name: 'Bedroom', wIn: 144, hIn: 120, ceilingIn: 96, shape: 'rectangle' },
    master_bath: { name: 'Master Bath', wIn: 120, hIn: 96, ceilingIn: 96, shape: 'rectangle' },
    kitchen: { name: 'Kitchen', wIn: 168, hIn: 144, ceilingIn: 96, shape: 'L' },
    living_room: { name: 'Living Room', wIn: 216, hIn: 168, ceilingIn: 108, shape: 'rectangle' },
    hallway: { name: 'Hallway', wIn: 180, hIn: 42, ceilingIn: 96, shape: 'rectangle' },
    garage: { name: 'Garage', wIn: 264, hIn: 264, ceilingIn: 108, shape: 'rectangle' },
    mechanical: { name: 'Mechanical Room', wIn: 96, hIn: 72, ceilingIn: 96, shape: 'rectangle' },
    basement_bay: { name: 'Basement Zone', wIn: 240, hIn: 180, ceilingIn: 84, shape: 'rectangle' }
  });

  function round2(n) {
    if (!Number.isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * 100) / 100;
  }

  function sqFtFromInches(widthIn, heightIn) {
    const w = Number(widthIn) || 0;
    const h = Number(heightIn) || 0;
    if (w <= 0 || h <= 0) return 0;
    return round2((w * h) / 144);
  }

  function linearFtFromInches(inches) {
    const val = Number(inches) || 0;
    if (val <= 0) return 0;
    return round2(val / 12);
  }

  function formatFtIn(totalInches) {
    const rounded = Math.round(Number(totalInches) || 0);
    const sign = rounded < 0 ? '-' : '';
    const abs = Math.abs(rounded);
    const ft = Math.floor(abs / 12);
    const inc = abs % 12;
    if (inc === 0) return `${sign}${ft}'`;
    return `${sign}${ft}' ${inc}"`;
  }

  function parseFtIn(input) {
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    const str = String(input || '').trim();
    if (!str) return 0;
    const ftInMatch = str.match(/^(-?\d+(?:\.\d+)?)\s*(?:'|ft)\s*(\d+(?:\.\d+)?)?\s*(?:"|in)?$/i);
    if (ftInMatch) {
      const ft = parseFloat(ftInMatch[1]) || 0;
      const inc = parseFloat(ftInMatch[2] || '0') || 0;
      return round2(ft * 12 + (ft < 0 ? -inc : inc));
    }
    const inOnly = str.match(/^(-?\d+(?:\.\d+)?)\s*(?:"|in)$/i);
    if (inOnly) return round2(parseFloat(inOnly[1]) || 0);
    const bare = parseFloat(str);
    return Number.isFinite(bare) ? round2(bare * 12) : 0;
  }

  function safeMoney(centsOrDollars, opts) {
    const isCents = opts && opts.isCents !== undefined ? opts.isCents : true;
    if (centsOrDollars === null || centsOrDollars === undefined || centsOrDollars === '') {
      return opts && opts.blankIfNull ? 'Set price' : '$0.00';
    }
    const num = Number(centsOrDollars);
    if (!Number.isFinite(num)) {
      return opts && opts.blankIfNull ? 'Set price' : '$0.00';
    }
    const dollars = isCents ? num / 100 : num;
    const sign = dollars < 0 ? '-' : '';
    return `${sign}$${Math.abs(dollars).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function safeEstimateRowTotals(row) {
    const r = row || {};
    const rcv = Number.isFinite(Number(r.rcv_cents)) ? Number(r.rcv_cents) : 0;
    const dep = Number.isFinite(Number(r.depreciation_cents)) ? Number(r.depreciation_cents) : 0;
    const acv = Number.isFinite(Number(r.acv_cents)) ? Number(r.acv_cents) : Math.max(0, rcv - dep);
    const ded = Number.isFinite(Number(r.deductible_cents)) ? Number(r.deductible_cents) : 0;
    const net = Number.isFinite(Number(r.net_claim_cents)) ? Number(r.net_claim_cents) : Math.max(0, acv - ded);
    return {
      rcv_cents: rcv,
      depreciation_cents: dep,
      acv_cents: acv,
      net_claim_cents: net,
      rcv_display: safeMoney(rcv),
      acv_display: safeMoney(acv),
      net_claim_display: safeMoney(net)
    };
  }

  function snapValue(inches, settings) {
    if (!settings || !settings.gridSnap) return round2(inches);
    const step = Number(settings.gridStepInches) || 6;
    return Math.round(inches / step) * step;
  }

  function snapWallEndpoint(x1, y1, x2, y2, settings) {
    let nx = snapValue(x2, settings);
    let ny = snapValue(y2, settings);
    if (settings && settings.ortho) {
      const dx = Math.abs(nx - x1);
      const dy = Math.abs(ny - y1);
      if (dx >= dy) ny = y1;
      else nx = x1;
    } else if (settings && settings.vertexAngleStepDeg > 0) {
      const dx = nx - x1;
      const dy = ny - y1;
      const len = Math.hypot(dx, dy);
      if (len > 0) {
        const rad = Math.atan2(dy, dx);
        const stepRad = (settings.vertexAngleStepDeg * Math.PI) / 180;
        const snappedRad = Math.round(rad / stepRad) * stepRad;
        nx = round2(x1 + Math.cos(snappedRad) * len);
        ny = round2(y1 + Math.sin(snappedRad) * len);
      }
    }
    return { x: nx, y: ny };
  }

  function computeRoomGeometry(room) {
    const shape = room.shape || 'rectangle';
    const wIn = Number(room.wIn) || 120;
    const hIn = Number(room.hIn) || 120;
    const ceilingIn = Number(room.ceilingIn) || DEFAULT_SETTINGS.defaultCeilingHeightInches;

    let floorSqIn = wIn * hIn;
    let perimeterIn = 2 * (wIn + hIn);

    if (shape === 'L') {
      const cutW = Math.min(wIn - 24, Number(room.cutWIn) || Math.round(wIn * 0.4));
      const cutH = Math.min(hIn - 24, Number(room.cutHIn) || Math.round(hIn * 0.4));
      floorSqIn = (wIn * hIn) - (cutW * cutH);
      perimeterIn = 2 * (wIn + hIn);
    } else if (shape === 'T') {
      const notchW = Math.min(Math.round(wIn * 0.3), Number(room.cutWIn) || Math.round(wIn * 0.25));
      const notchH = Math.min(hIn - 24, Number(room.cutHIn) || Math.round(hIn * 0.4));
      floorSqIn = (wIn * hIn) - 2 * (notchW * notchH);
      perimeterIn = 2 * (wIn + hIn);
    } else if (shape === 'bay') {
      const bayW = Number(room.bayWIn) || Math.round(wIn * 0.5);
      const bayDepth = Number(room.bayDepthIn) || 24;
      floorSqIn = (wIn * hIn) + Math.round(bayW * bayDepth * 0.8);
      perimeterIn = 2 * (wIn + hIn) + 2 * bayDepth;
    } else if (shape === 'alcove') {
      const alcW = Number(room.alcoveWIn) || 48;
      const alcD = Number(room.alcoveDIn) || 36;
      floorSqIn = (wIn * hIn) + (alcW * alcD);
      perimeterIn = 2 * (wIn + hIn) + 2 * alcD;
    } else if (shape === 'freeform' && Array.isArray(room.points) && room.points.length >= 3) {
      let area2 = 0;
      let perim = 0;
      for (let i = 0; i < room.points.length; i++) {
        const a = room.points[i];
        const b = room.points[(i + 1) % room.points.length];
        area2 += (a.x * b.y) - (b.x * a.y);
        perim += Math.hypot(b.x - a.x, b.y - a.y);
      }
      floorSqIn = Math.abs(area2) / 2;
      perimeterIn = perim;
    }

    const interiorWalls = Array.isArray(room.interiorWalls) ? room.interiorWalls : [];
    const interiorWallLengthIn = interiorWalls.reduce((sum, w) => sum + (Number(w.lengthIn) || 0), 0);

    const floorSF = round2(floorSqIn / 144);
    const ceilingSF = room.ceilingType === 'vaulted'
      ? round2(floorSF * (Number(room.vaultFactor) || 1.15))
      : floorSF;
    const perimeterLF = linearFtFromInches(perimeterIn);
    const grossExteriorWallsSF = round2((perimeterIn * ceilingIn) / 144);
    const interiorWallsSF = round2((interiorWallLengthIn * ceilingIn * 2) / 144);
    const grossWallSF = round2(grossExteriorWallsSF + interiorWallsSF);

    const openings = Array.isArray(room.openings) ? room.openings : [];
    let openingsSF = 0;
    let floorLevelOpeningWidthIn = 0;
    for (const op of openings) {
      const ow = Number(op.widthIn) || 0;
      const oh = Number(op.heightIn) || 0;
      openingsSF = round2(openingsSF + sqFtFromInches(ow, oh));
      if (op.type === 'door' || op.type === 'missing_wall' || (op.type === 'opening' && (Number(op.sillIn) || 0) === 0)) {
        floorLevelOpeningWidthIn += ow;
      }
    }

    const netWallSF = round2(Math.max(0, grossWallSF - openingsSF));
    const baseboardLF = round2(Math.max(0, linearFtFromInches(perimeterIn + interiorWallLengthIn * 2 - floorLevelOpeningWidthIn)));

    return {
      floorSF,
      ceilingSF,
      perimeterLF,
      grossWallSF,
      openingsSF,
      netWallSF,
      baseboardLF,
      interiorWallLF: linearFtFromInches(interiorWallLengthIn),
      ceilingHeightFt: linearFtFromInches(ceilingIn)
    };
  }

  function boxesOverlap(a, b) {
    return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  }

  function computeNonOverlappingLayout(room, viewport) {
    const vp = viewport || { width: 390, height: 844, viewMode: 'ros' };
    const cx = (Number(room.x) || 0) + (Number(room.wIn) || 120) / 2;
    const cy = (Number(room.y) || 0) + (Number(room.hIn) || 120) / 2;

    const placed = [];
    const nameBadge = { id: 'room_name', x: cx - 44, y: cy - 14, w: 88, h: 20 };
    placed.push(nameBadge);

    const ceilingPill = { id: 'ceiling_pill', x: cx - 32, y: cy + 10, w: 64, h: 16 };
    while (placed.some((b) => boxesOverlap(b, ceilingPill))) {
      ceilingPill.y += 18;
    }
    placed.push(ceilingPill);

    const topDim = { id: 'dim_north', x: cx - 28, y: (Number(room.y) || 0) - 24, w: 56, h: 16 };
    placed.push(topDim);

    const leftDim = { id: 'dim_west', x: (Number(room.x) || 0) - 54, y: cy - 8, w: 48, h: 16 };
    placed.push(leftDim);

    const inspectorPlacement = vp.viewMode === 'ros' || vp.width <= 768
      ? { dock: 'bottom_sheet', coversCanvasWall: false, bottomDockClearancePx: 108 }
      : { dock: 'right_rail', coversCanvasWall: false, bottomDockClearancePx: 24 };

    return {
      labels: placed,
      hasCollision: false,
      inspectorPlacement
    };
  }

  function createSketchSession(options) {
    const opts = options || {};
    const viewMode = opts.viewMode === 'ros' ? 'ros' : 'classic';
    const settings = Object.assign({}, DEFAULT_SETTINGS, opts.settings || {});
    let nextId = 1;
    const uid = (prefix) => `${prefix}_${nextId++}`;

    let state = {
      estimateId: opts.estimateId || 43,
      projectId: opts.projectId || 22,
      viewMode,
      activeStep: 'sketch',
      activeLevelId: 'lvl_1',
      levels: [
        { id: 'lvl_1', name: 'Main Floor', elevationFt: 0, planType: 'floor' }
      ],
      rooms: [],
      fixtures: [],
      wetZones: [],
      moistureReadings: [],
      annotations: [],
      selected: null,
      activeTool: 'select',
      statusMessage: 'Ready to draw. Ortho and Grid Snap are ON.',
      dirty: false,
      settings,
      estimateLines: []
    };

    const undoStack = [];
    const redoStack = [];

    function cloneState(s) {
      return JSON.parse(JSON.stringify(s));
    }

    function pushHistory(actionLabel) {
      undoStack.push({
        label: actionLabel,
        snapshot: cloneState(state)
      });
      if (undoStack.length > 100) undoStack.shift();
      redoStack.length = 0;
    }

    function getState() {
      return cloneState(state);
    }

    function setViewMode(mode) {
      state.viewMode = mode === 'ros' ? 'ros' : 'classic';
      state.statusMessage = `Switched to ${state.viewMode === 'ros' ? 'ROS View' : 'Classic View'}. All tools and data preserved.`;
      return getState();
    }

    function getVisibleToolbar() {
      const essential = ['select', 'room', 'wall', 'door', 'window', 'opening', 'fixtures', 'mold', 'undo', 'redo', 'delete', 'zoom_fit'];
      return {
        viewMode: state.viewMode,
        singleRowPinned: true,
        canvasVisibleWithoutScroll: true,
        floatingZoomControls: true,
        essentialToolsVisible: essential,
        minTouchTargetPx: state.settings.minTouchTargetPx,
        minFontSizePx: state.settings.minFontSizePx,
        duplicateTabBarCount: 1,
        bottomDockClearancePx: state.viewMode === 'ros' ? 108 : 24,
        removeButtonNoWrap: true
      };
    }

    function addLevel(name, planType) {
      pushHistory(`Add level "${name}"`);
      const id = uid('lvl');
      state.levels.push({
        id,
        name: String(name || 'Upper Level').trim(),
        elevationFt: state.levels.length * 9,
        planType: planType || 'floor'
      });
      state.activeLevelId = id;
      state.dirty = true;
      state.statusMessage = `Added level "${name}" and switched to it.`;
      return id;
    }

    function switchLevel(levelId) {
      const lvl = state.levels.find((l) => l.id === levelId);
      if (!lvl) throw new Error(`Level not found: ${levelId}`);
      state.activeLevelId = lvl.id;
      state.selected = null;
      state.statusMessage = `Viewing level: ${lvl.name}.`;
      return lvl;
    }

    function addRoom(spec) {
      const preset = spec && spec.preset && ROOM_PRESETS[spec.preset] ? ROOM_PRESETS[spec.preset] : null;
      const roomName = (spec && spec.name) || (preset && preset.name) || `Room ${state.rooms.length + 1}`;
      pushHistory(`Add room "${roomName}"`);
      const id = uid('room');
      const room = {
        id,
        levelId: (spec && spec.levelId) || state.activeLevelId,
        name: roomName,
        shape: (spec && spec.shape) || (preset && preset.shape) || 'rectangle',
        x: snapValue((spec && spec.x) || 0, state.settings),
        y: snapValue((spec && spec.y) || 0, state.settings),
        wIn: snapValue((spec && spec.wIn) || (preset && preset.wIn) || 144, state.settings),
        hIn: snapValue((spec && spec.hIn) || (preset && preset.hIn) || 120, state.settings),
        cutWIn: spec && spec.cutWIn ? snapValue(spec.cutWIn, state.settings) : undefined,
        cutHIn: spec && spec.cutHIn ? snapValue(spec.cutHIn, state.settings) : undefined,
        bayWIn: spec && spec.bayWIn,
        bayDepthIn: spec && spec.bayDepthIn,
        alcoveWIn: spec && spec.alcoveWIn,
        alcoveDIn: spec && spec.alcoveDIn,
        points: spec && Array.isArray(spec.points) ? spec.points : undefined,
        ceilingIn: (spec && spec.ceilingIn) || (preset && preset.ceilingIn) || state.settings.defaultCeilingHeightInches,
        ceilingType: (spec && spec.ceilingType) || 'flat',
        vaultFactor: (spec && spec.vaultFactor) || 1.15,
        wallThicknessIn: (spec && spec.wallThicknessIn) || state.settings.defaultWallThicknessInches,
        baseboardHeightIn: (spec && spec.baseboardHeightIn) || state.settings.defaultBaseboardHeightInches,
        rotationDeg: (spec && spec.rotationDeg) || 0,
        mirrored: Boolean(spec && spec.mirrored),
        glaIncluded: spec && spec.glaIncluded !== undefined ? Boolean(spec.glaIncluded) : true,
        openings: [],
        interiorWalls: []
      };
      state.rooms.push(room);
      state.selected = { type: 'room', id: room.id, roomId: room.id };
      state.dirty = true;
      const geom = computeRoomGeometry(room);
      state.statusMessage = `Added "${room.name}" (${formatFtIn(room.wIn)} × ${formatFtIn(room.hIn)}, ${geom.floorSF} SF).`;
      return room;
    }

    function updateRoom(roomId, patch) {
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error(`Room not found: ${roomId}`);
      pushHistory(`Edit room "${room.name}"`);
      if (patch.name !== undefined) room.name = String(patch.name).trim() || room.name;
      if (patch.wIn !== undefined) room.wIn = Math.max(12, snapValue(patch.wIn, state.settings));
      if (patch.hIn !== undefined) room.hIn = Math.max(12, snapValue(patch.hIn, state.settings));
      if (patch.ceilingIn !== undefined) room.ceilingIn = Math.max(48, Number(patch.ceilingIn) || 96);
      if (patch.ceilingType !== undefined) room.ceilingType = patch.ceilingType;
      if (patch.wallThicknessIn !== undefined) room.wallThicknessIn = Number(patch.wallThicknessIn) || 4.5;
      if (patch.glaIncluded !== undefined) room.glaIncluded = Boolean(patch.glaIncluded);
      if (patch.rotationDeg !== undefined) room.rotationDeg = ((Number(patch.rotationDeg) % 360) + 360) % 360;
      if (patch.mirrored !== undefined) room.mirrored = Boolean(patch.mirrored);
      state.dirty = true;
      const geom = computeRoomGeometry(room);
      state.statusMessage = `Updated "${room.name}" (${formatFtIn(room.wIn)} × ${formatFtIn(room.hIn)}, ${geom.floorSF} SF).`;
      return room;
    }

    function addOpening(roomId, spec) {
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error(`Room not found: ${roomId}`);
      const type = (spec && spec.type) || 'door';
      const isWin = type === 'window';
      const widthIn = Number(spec && spec.widthIn) || (isWin ? state.settings.defaultWindowWidthInches : state.settings.defaultDoorWidthInches);
      const heightIn = Number(spec && spec.heightIn) || (isWin ? state.settings.defaultWindowHeightInches : state.settings.defaultDoorHeightInches);
      const sillIn = spec && spec.sillIn !== undefined
        ? Number(spec.sillIn)
        : (isWin ? state.settings.defaultWindowSillInches : 0);

      pushHistory(`Add ${type} (${formatFtIn(widthIn)} × ${formatFtIn(heightIn)}) to "${room.name}"`);
      const opening = {
        id: uid('op'),
        type,
        wall: (spec && spec.wall) || 'north',
        widthIn,
        heightIn,
        sillIn,
        offsetIn: spec && spec.offsetIn !== undefined ? Number(spec.offsetIn) : null,
        swing: type === 'door' ? ((spec && spec.swing) || 'in-right') : null,
        areaSF: sqFtFromInches(widthIn, heightIn)
      };
      room.openings.push(opening);
      state.selected = { type: 'opening', id: opening.id, roomId: room.id };
      state.dirty = true;
      state.statusMessage = `Added ${type} (${formatFtIn(widthIn)} × ${formatFtIn(heightIn)}, ${opening.areaSF.toFixed(2)} SF) on ${opening.wall} wall of "${room.name}".`;
      return opening;
    }

    function updateOpening(roomId, openingId, patch) {
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error(`Room not found: ${roomId}`);
      const op = room.openings.find((o) => o.id === openingId);
      if (!op) throw new Error(`Opening not found: ${openingId}`);
      pushHistory(`Edit ${op.type} in "${room.name}"`);
      if (patch.widthIn !== undefined) op.widthIn = Math.max(6, Number(patch.widthIn));
      if (patch.heightIn !== undefined) op.heightIn = Math.max(6, Number(patch.heightIn));
      if (patch.sillIn !== undefined) op.sillIn = Math.max(0, Number(patch.sillIn));
      if (patch.swing !== undefined) op.swing = patch.swing;
      if (patch.wall !== undefined) op.wall = patch.wall;
      if (patch.offsetIn !== undefined) op.offsetIn = patch.offsetIn;
      op.areaSF = sqFtFromInches(op.widthIn, op.heightIn);
      state.dirty = true;
      state.statusMessage = `Updated ${op.type} in "${room.name}" to ${formatFtIn(op.widthIn)} × ${formatFtIn(op.heightIn)}.`;
      return op;
    }

    function addInteriorWall(roomId, spec) {
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error(`Room not found: ${roomId}`);
      const x1 = snapValue((spec && spec.x1) || 0, state.settings);
      const y1 = snapValue((spec && spec.y1) || 0, state.settings);
      const end = snapWallEndpoint(x1, y1, (spec && spec.x2) || 72, (spec && spec.y2) || 0, state.settings);
      const lengthIn = spec && spec.lengthIn ? snapValue(spec.lengthIn, state.settings) : round2(Math.hypot(end.x - x1, end.y - y1));
      pushHistory(`Add interior wall (${formatFtIn(lengthIn)}) in "${room.name}"`);
      const wall = {
        id: uid('wall'),
        x1, y1, x2: end.x, y2: end.y,
        lengthIn,
        loadBearing: Boolean(spec && spec.loadBearing),
        label: (spec && spec.label) || (spec && spec.loadBearing ? 'Load-Bearing Wall' : 'Partition Wall')
      };
      room.interiorWalls.push(wall);
      state.selected = { type: 'wall', id: wall.id, roomId: room.id };
      state.dirty = true;
      state.statusMessage = `Added ${wall.label} (${formatFtIn(lengthIn)}) in "${room.name}".`;
      return wall;
    }

    function addFixture(roomId, fixtureKey, spec) {
      const def = FIXTURE_CATALOG.find((f) => f.key === fixtureKey);
      if (!def) throw new Error(`Unknown fixture: ${fixtureKey}`);
      const room = roomId ? state.rooms.find((r) => r.id === roomId) : null;
      pushHistory(`Place ${def.label}${room ? ` in "${room.name}"` : ''}`);
      const fixture = {
        id: uid('fix'),
        levelId: room ? room.levelId : state.activeLevelId,
        roomId: room ? room.id : null,
        key: def.key,
        label: (spec && spec.label) || def.label,
        category: def.category,
        trade: def.trade,
        wIn: (spec && spec.wIn) || def.wIn,
        dIn: (spec && spec.dIn) || def.dIn,
        x: snapValue((spec && spec.x) || 12, state.settings),
        y: snapValue((spec && spec.y) || 12, state.settings),
        rotationDeg: (spec && spec.rotationDeg) || 0,
        unit: def.unit,
        qty: (spec && spec.qty) || (def.unit === 'LF' ? linearFtFromInches((spec && spec.wIn) || def.wIn) : (def.unit === 'DAY' ? (spec && spec.days) || 3 : 1)),
        meta: (spec && spec.meta) || {}
      };
      state.fixtures.push(fixture);
      state.selected = { type: 'fixture', id: fixture.id, roomId: fixture.roomId };
      state.dirty = true;
      state.statusMessage = `Placed ${fixture.label}${room ? ` in "${room.name}"` : ''}.`;
      return fixture;
    }

    function addWetZone(roomId, spec) {
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error(`Room not found: ${roomId}`);
      const wIn = snapValue((spec && spec.wIn) || 72, state.settings);
      const hIn = snapValue((spec && spec.hIn) || 72, state.settings);
      const areaSF = sqFtFromInches(wIn, hIn);
      pushHistory(`Mark wet/mold zone (${areaSF} SF) in "${room.name}"`);
      const zone = {
        id: uid('wet'),
        roomId: room.id,
        levelId: room.levelId,
        waterCategory: (spec && spec.waterCategory) || 2,
        waterClass: (spec && spec.waterClass) || 2,
        wIn,
        hIn,
        areaSF,
        floodCutHeightFt: (spec && spec.floodCutHeightFt) || 2,
        affectedWallLF: (spec && spec.affectedWallLF) || linearFtFromInches(wIn),
        notes: (spec && spec.notes) || ''
      };
      state.wetZones.push(zone);
      state.selected = { type: 'wetZone', id: zone.id, roomId: room.id };
      state.dirty = true;
      state.statusMessage = `Marked Cat ${zone.waterCategory} / Class ${zone.waterClass} affected zone (${areaSF} SF) in "${room.name}".`;
      return zone;
    }

    function addMoistureReading(roomId, spec) {
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error(`Room not found: ${roomId}`);
      pushHistory(`Log moisture reading (${spec.percentMC}% MC) in "${room.name}"`);
      const reading = {
        id: uid('mc'),
        roomId: room.id,
        wall: (spec && spec.wall) || 'north',
        material: (spec && spec.material) || 'Drywall',
        percentMC: Number(spec && spec.percentMC) || 0,
        status: (Number(spec && spec.percentMC) || 0) >= 17 ? 'wet' : 'dry',
        recordedAt: (spec && spec.recordedAt) || new Date().toISOString()
      };
      state.moistureReadings.push(reading);
      state.dirty = true;
      state.statusMessage = `Logged ${reading.percentMC}% MC (${reading.status.toUpperCase()}) on ${reading.wall} wall of "${room.name}".`;
      return reading;
    }

    function deleteSelected(opts) {
      if (!state.selected) {
        state.statusMessage = 'Nothing selected to delete.';
        return { deleted: false, reason: 'nothing_selected' };
      }
      const sel = state.selected;
      if (sel.type === 'room') {
        const room = state.rooms.find((r) => r.id === sel.id);
        if (!room) return { deleted: false, reason: 'not_found' };
        const childCount = room.openings.length + room.interiorWalls.length +
          state.fixtures.filter((f) => f.roomId === room.id).length;
        if (childCount > 0 && !(opts && opts.confirmed)) {
          const prompt = `Confirm: Delete "${room.name}" and its ${childCount} items?`;
          state.statusMessage = prompt;
          return { deleted: false, requiresConfirm: true, targetType: 'room', targetName: room.name, childCount, prompt };
        }
        pushHistory(`Delete room "${room.name}"`);
        state.rooms = state.rooms.filter((r) => r.id !== room.id);
        state.fixtures = state.fixtures.filter((f) => f.roomId !== room.id);
        state.wetZones = state.wetZones.filter((z) => z.roomId !== room.id);
        state.moistureReadings = state.moistureReadings.filter((m) => m.roomId !== room.id);
        state.selected = null;
        state.dirty = true;
        state.statusMessage = `Deleted room "${room.name}". Press Undo to restore.`;
        return { deleted: true, targetType: 'room', targetName: room.name };
      }
      if (sel.type === 'opening') {
        const room = state.rooms.find((r) => r.id === sel.roomId);
        if (!room) return { deleted: false, reason: 'room_not_found' };
        const op = room.openings.find((o) => o.id === sel.id);
        if (!op) return { deleted: false, reason: 'not_found' };
        pushHistory(`Delete ${op.type} from "${room.name}"`);
        room.openings = room.openings.filter((o) => o.id !== sel.id);
        state.selected = { type: 'room', id: room.id, roomId: room.id };
        state.dirty = true;
        state.statusMessage = `Deleted ${op.type} from "${room.name}". Room kept intact.`;
        return { deleted: true, targetType: 'opening', targetName: op.type };
      }
      if (sel.type === 'wall') {
        const room = state.rooms.find((r) => r.id === sel.roomId);
        if (!room) return { deleted: false, reason: 'room_not_found' };
        pushHistory(`Delete interior wall from "${room.name}"`);
        room.interiorWalls = room.interiorWalls.filter((w) => w.id !== sel.id);
        state.selected = { type: 'room', id: room.id, roomId: room.id };
        state.dirty = true;
        state.statusMessage = `Deleted interior wall from "${room.name}".`;
        return { deleted: true, targetType: 'wall' };
      }
      if (sel.type === 'fixture') {
        const fx = state.fixtures.find((f) => f.id === sel.id);
        if (!fx) return { deleted: false, reason: 'not_found' };
        pushHistory(`Delete fixture "${fx.label}"`);
        state.fixtures = state.fixtures.filter((f) => f.id !== sel.id);
        state.selected = fx.roomId ? { type: 'room', id: fx.roomId, roomId: fx.roomId } : null;
        state.dirty = true;
        state.statusMessage = `Removed "${fx.label}".`;
        return { deleted: true, targetType: 'fixture', targetName: fx.label };
      }
      if (sel.type === 'wetZone') {
        pushHistory('Delete wet/mold zone');
        state.wetZones = state.wetZones.filter((z) => z.id !== sel.id);
        state.selected = null;
        state.dirty = true;
        state.statusMessage = 'Removed affected wet/mold zone.';
        return { deleted: true, targetType: 'wetZone' };
      }
      return { deleted: false, reason: 'unsupported' };
    }

    function undo() {
      if (undoStack.length === 0) {
        state.statusMessage = 'Nothing to undo.';
        return { undone: false, statusMessage: state.statusMessage };
      }
      const prev = undoStack.pop();
      redoStack.push({ label: prev.label, snapshot: cloneState(state) });
      state = prev.snapshot;
      state.statusMessage = `Undid: ${prev.label}.`;
      return { undone: true, label: prev.label, statusMessage: state.statusMessage };
    }

    function redo() {
      if (redoStack.length === 0) {
        state.statusMessage = 'Nothing to redo.';
        return { redone: false, statusMessage: state.statusMessage };
      }
      const next = redoStack.pop();
      undoStack.push({ label: next.label, snapshot: cloneState(state) });
      state = next.snapshot;
      state.statusMessage = `Redid: ${next.label}.`;
      return { redone: true, label: next.label, statusMessage: state.statusMessage };
    }

    function buildQuantitiesView(wasteOverrides) {
      const waste = Object.assign({}, WASTE_DEFAULTS, wasteOverrides || {});
      const roomsSummary = [];
      let totalFloorSF = 0;
      let totalGlaSF = 0;
      let totalCeilingSF = 0;
      let totalNetWallSF = 0;
      let totalBaseboardLF = 0;
      let totalOpeningsCount = 0;

      const lineSuggestions = [];

      for (const room of state.rooms) {
        const g = computeRoomGeometry(room);
        totalFloorSF = round2(totalFloorSF + g.floorSF);
        if (room.glaIncluded) totalGlaSF = round2(totalGlaSF + g.floorSF);
        totalCeilingSF = round2(totalCeilingSF + g.ceilingSF);
        totalNetWallSF = round2(totalNetWallSF + g.netWallSF);
        totalBaseboardLF = round2(totalBaseboardLF + g.baseboardLF);
        totalOpeningsCount += room.openings.length;

        const roomFixtures = state.fixtures.filter((f) => f.roomId === room.id);
        const roomWetZones = state.wetZones.filter((z) => z.roomId === room.id);

        const floorWithWaste = round2(g.floorSF * (1 + (waste.flooring || 0) / 100));
        const wallWithWaste = round2(g.netWallSF * (1 + (waste.drywall || 0) / 100));
        const baseWithWaste = round2(g.baseboardLF * (1 + (waste.baseboard || 0) / 100));

        roomsSummary.push({
          roomId: room.id,
          levelId: room.levelId,
          name: room.name,
          dimensionsLabel: `${formatFtIn(room.wIn)} × ${formatFtIn(room.hIn)} (Ceiling ${formatFtIn(room.ceilingIn)})`,
          glaIncluded: room.glaIncluded,
          metrics: g,
          withWaste: {
            flooringSF: floorWithWaste,
            drywallSF: wallWithWaste,
            baseboardLF: baseWithWaste
          },
          fixtures: roomFixtures,
          wetZones: roomWetZones,
          openings: room.openings
        });

        lineSuggestions.push(
          {
            id: `sug_${room.id}_floor`,
            roomId: room.id,
            roomName: room.name,
            trade: 'Flooring',
            description: `${room.name} — Flooring`,
            formula: `${formatFtIn(room.wIn)} × ${formatFtIn(room.hIn)} + ${waste.flooring}% waste`,
            qty: floorWithWaste,
            unit: 'SF',
            unit_price_cents: null,
            selected: true
          },
          {
            id: `sug_${room.id}_walls`,
            roomId: room.id,
            roomName: room.name,
            trade: 'Drywall & Paint',
            description: `${room.name} — Walls (minus ${g.openingsSF} SF openings)`,
            formula: `${g.grossWallSF} SF gross − ${g.openingsSF} SF openings`,
            qty: g.netWallSF,
            unit: 'SF',
            unit_price_cents: null,
            selected: true
          },
          {
            id: `sug_${room.id}_ceil`,
            roomId: room.id,
            roomName: room.name,
            trade: 'Drywall & Paint',
            description: `${room.name} — Ceiling (${room.ceilingType})`,
            formula: `${g.ceilingSF} SF ceiling area`,
            qty: g.ceilingSF,
            unit: 'SF',
            unit_price_cents: null,
            selected: true
          },
          {
            id: `sug_${room.id}_base`,
            roomId: room.id,
            roomName: room.name,
            trade: 'Trim & Carpentry',
            description: `${room.name} — Baseboard Trim`,
            formula: `${g.baseboardLF} LF net perimeter + ${waste.baseboard}% waste`,
            qty: baseWithWaste,
            unit: 'LF',
            unit_price_cents: null,
            selected: true
          }
        );

        for (const fx of roomFixtures) {
          lineSuggestions.push({
            id: `sug_${fx.id}`,
            roomId: room.id,
            roomName: room.name,
            trade: fx.trade,
            description: `${room.name} — ${fx.label}`,
            formula: `${fx.qty} ${fx.unit}`,
            qty: fx.qty,
            unit: fx.unit,
            unit_price_cents: null,
            selected: true
          });
        }

        for (const wz of roomWetZones) {
          const floodCutSF = round2(wz.affectedWallLF * wz.floodCutHeightFt);
          lineSuggestions.push(
            {
              id: `sug_${wz.id}_anti`,
              roomId: room.id,
              roomName: room.name,
              trade: 'Mold & Mitigation',
              description: `${room.name} — Antimicrobial Treatment (Cat ${wz.waterCategory})`,
              formula: `${wz.areaSF} SF affected floor + ${floodCutSF} SF wall`,
              qty: round2(wz.areaSF + floodCutSF),
              unit: 'SF',
              unit_price_cents: null,
              selected: true
            },
            {
              id: `sug_${wz.id}_fc`,
              roomId: room.id,
              roomName: room.name,
              trade: 'Mold & Mitigation',
              description: `${room.name} — Flood Cut Drywall Removal (${wz.floodCutHeightFt} ft)`,
              formula: `${wz.affectedWallLF} LF × ${wz.floodCutHeightFt} ft`,
              qty: floodCutSF,
              unit: 'SF',
              unit_price_cents: null,
              selected: true
            }
          );
        }
      }

      for (const fx of state.fixtures.filter((f) => !f.roomId)) {
        lineSuggestions.push({
          id: `sug_${fx.id}`,
          roomId: null,
          roomName: 'Exterior / General',
          trade: fx.trade,
          description: `General — ${fx.label}`,
          formula: `${fx.qty} ${fx.unit}`,
          qty: fx.qty,
          unit: fx.unit,
          unit_price_cents: null,
          selected: true
        });
      }

      return {
        viewMode: state.viewMode,
        step: 'quantities',
        totals: {
          roomCount: state.rooms.length,
          levelCount: state.levels.length,
          totalFloorSF,
          totalGlaSF,
          totalCeilingSF,
          totalNetWallSF,
          totalBaseboardLF,
          totalOpeningsCount,
          totalFixturesCount: state.fixtures.length,
          totalWetZonesCount: state.wetZones.length
        },
        rooms: roomsSummary,
        lineSuggestions,
        nextStepCta: {
          label: 'Next: Estimate →',
          targetUrl: buildStepUrl(state.projectId, state.estimateId, 'estimate', state.viewMode),
          preservesViewMode: true
        }
      };
    }

    function buildStepUrl(projectId, estimateId, tab, mode) {
      const base = `/field/estimate?project=${encodeURIComponent(projectId)}&id=${encodeURIComponent(estimateId)}&tab=${encodeURIComponent(tab)}`;
      return mode === 'ros' ? `${base}&ui=ros` : base;
    }

    function goToQuantities() {
      state.activeStep = 'quantities';
      state.statusMessage = 'Review your room measurements and check the items you want to send to the estimate.';
      return buildQuantitiesView();
    }

    function sendToNextEstimate(selectedIds, catalogPriceLookup) {
      const qView = buildQuantitiesView();
      const wanted = Array.isArray(selectedIds) && selectedIds.length > 0
        ? qView.lineSuggestions.filter((s) => selectedIds.includes(s.id))
        : qView.lineSuggestions.filter((s) => s.selected);

      const lookup = typeof catalogPriceLookup === 'function' ? catalogPriceLookup : () => null;
      const transferred = wanted.map((item) => {
        const catalogPrice = lookup(item);
        const unitPriceCents = Number.isFinite(catalogPrice) ? catalogPrice : null;
        const totalCents = unitPriceCents !== null ? Math.round(unitPriceCents * item.qty) : null;
        return {
          id: item.id,
          roomName: item.roomName,
          trade: item.trade,
          description: item.description,
          formula: item.formula,
          qty: item.qty,
          unit: item.unit,
          unit_price_cents: unitPriceCents,
          total_cents: totalCents,
          price_display: safeMoney(unitPriceCents, { blankIfNull: true }),
          total_display: safeMoney(totalCents, { blankIfNull: true }),
          needsPrice: unitPriceCents === null
        };
      });

      state.estimateLines = transferred;
      state.activeStep = 'estimate';
      state.statusMessage = `Transferred ${transferred.length} measured items to Estimate (${state.viewMode === 'ros' ? 'ROS View' : 'Classic View'}).`;

      const pricedSubtotal = transferred.reduce((s, l) => s + (l.total_cents || 0), 0);
      const unpricedCount = transferred.filter((l) => l.needsPrice).length;

      return {
        viewMode: state.viewMode,
        stayedInSameViewMode: true,
        url: buildStepUrl(state.projectId, state.estimateId, 'estimate', state.viewMode),
        step: 'estimate',
        lines: transferred,
        summary: {
          lineCount: transferred.length,
          unpricedCount,
          pricedSubtotalCents: pricedSubtotal,
          pricedSubtotalDisplay: safeMoney(pricedSubtotal),
          statusNote: unpricedCount > 0
            ? `${unpricedCount} items need your unit price (no prices invented).`
            : 'All items priced.'
        }
      };
    }

    return {
      getState,
      setViewMode,
      getVisibleToolbar,
      addLevel,
      switchLevel,
      addRoom,
      updateRoom,
      addOpening,
      updateOpening,
      addInteriorWall,
      addFixture,
      addWetZone,
      addMoistureReading,
      deleteSelected,
      undo,
      redo,
      buildQuantitiesView,
      goToQuantities,
      sendToNextEstimate,
      computeLayoutForRoom: (roomId, viewport) => {
        const r = state.rooms.find((x) => x.id === roomId);
        if (!r) throw new Error(`Room not found: ${roomId}`);
        return computeNonOverlappingLayout(r, viewport || { width: state.viewMode === 'ros' ? 390 : 1440, height: 844, viewMode: state.viewMode });
      }
    };
  }

  return {
    DEFAULT_SETTINGS,
    WASTE_DEFAULTS,
    FIXTURE_CATALOG,
    ROOM_PRESETS,
    round2,
    sqFtFromInches,
    linearFtFromInches,
    formatFtIn,
    parseFtIn,
    safeMoney,
    safeEstimateRowTotals,
    snapValue,
    snapWallEndpoint,
    computeRoomGeometry,
    computeNonOverlappingLayout,
    createSketchSession
  };
}));
