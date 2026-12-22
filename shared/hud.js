'use strict';
/**
 * The drawing engine, shared by every bimmer-lab app that draws through cluster-render
 * (robertnisipeanu/idrive-apps, native/cluster-render): it connects, builds the active layout's layers in
 * the active theme (one effect layer per shader widget, the image widgets packed into sheets, below), and
 * keeps live widgets updated from the kit's car.js.
 * Started by an app's main.js with the kit's ctx (settings, signals, log, spec, dataDir).
 * It lives in the repo's shared/ folder; app.json "shared" ships it with each app.
 *
 * Which display: app.json config.target, "hud" (800x480, the windshield HUD; the default) or
 * "panel" (1920x720, the whole instrument cluster, drawn over BMW's own gauges).
 * config.statusName names it on the status row ("HUD", "Cluster").
 * Which layout: with the "byMode" setting on and the car's drive mode known (FES
 * statusFESVehicleDynamicSwitchHMI), the "inComfort" / "inSport" / "inEco" setting; otherwise "hudLayout".
 * The layout name "off" draws nothing, so BMW's own HUD or cluster shows (and the other app can have the
 * shared scene: cluster-render never shows the HUD and the cluster panel at once).
 * The colour theme is the layout's own "theme" when it has one (the cluster themes), else the "hudTheme"
 * setting (auto = Night after sunset).
 *
 * Effect shaders: cluster-render's v_uv has (0,0) at the TOP-left (PROTOCOL.md; confirmed on the car,
 * Nov 4 2026, when a box's header strip drew at the bottom). The bench draws the same way.
 *
 * Layer packing (Nov 5 2026): the car observations showed that Apex Dash should stay within 8 layers per
 * connection and 32 across its planned connections; these are conservative app operating budgets. The
 * currently inspected upstream cluster-render protocol documents higher hard ceilings (64 per client,
 * 96 total), but the exact renderer build installed on the car has not been identified. So the image widgets
 * (text, scale, stripe, badge, gridlabels, icon, swatchimg) are
 * packed into SHEETS, one image layer per sheet, instead of one layer each. Widgets are grouped by
 * (class, z) and placed in file order: a widget goes into the first sheet of its group opened after every
 * earlier layer or widget its rect intersects (so an image widget never clobbers one it overlaps, and
 * file order still decides what is on top) AND whose union box with it stays within the sheet size limit,
 * else a new sheet is opened. A sheet's rect is the union box of its members (iw/ih that size). On create
 * every member is painted into a local buffer and the sheet is sent whole once (a 1920x720 RGBA whole write
 * is 5,529,600 bytes, under the 5,529,664 message limit; the client keeps its own whole copy); after that
 * every member update is a dirty rect of the sheet, translated by the sheet's offset (_blit; gridlabels
 * keeps its small-rects path). Effect widgets are one layer each, as before. An image widget with
 * "own": true gets its own layer as before (the calibration probes use it to count how many layers the car
 * draws).
 * Sheet size vs layer count: a rebuild re-sends every sheet whole, through the car's upload budget (floor
 * 2000 KB/s, ceiling 5500, the HUD gets at most half), so sheets are kept small: the limit starts at a
 * quarter of the target area (345,600 px on the panel, 96,000 on the HUD). If that needs more than
 * LAYER_BUDGET (8) layers in all (effects + own + sheets), the limit is doubled and the layout re-planned,
 * up to unlimited; if even unlimited needs more than 8, a warning says so and the layout is drawn anyway.
 * The rebuild log line names the layout, widget and layer counts, the limit used and the bytes of the
 * whole-sheet writes; the status row names the layer count, not the widget count; and two seconds after a
 * rebuild cluster-render's own status text is asked for and logged.
 *
 * Widget types (hud/layouts/*.json, or <data>/layouts/ overrides, see layouts.js):
 *   text      image layer; template tokens below, a font from hud/fonts, colour role
 *   scale     image layer; the shift bar's rpm numbers (0 .. bar max / 1000), evenly spread
 *   stripe    image layer; the M tricolour stripe
 *   shiftbar  effect layer; shaders.js shiftbar, lit by rpm, zones from the redline
 *   arc       effect layer; shaders.js arc, lit by a signal between min and max
 *   revbar    effect layer; shaders.js revbar, the G20-style slanted rev bar (Redline layout):
 *             "barH" bar height, "top" room for the marks above it, "slant" px, "over" rpm past the
 *             redline's thousand the scale runs to (1000: a 7000 redline gives 0..8)
 *   lights    effect layer; shaders.js lights, shift lights filling from "from" rpm (3000) up to the shift point
 *   badge     image layer; a rounded tag with text: "tone" verdict (the last shift's grade colour) or cold
 *   fill      effect layer; a solid colour (role "color", default "bg") over the whole widget, with an
 *             optional see-through "hole": [x, y, w, h] in target px, cut only while the bool setting
 *             "holeWhen" is on (true: always; the cluster's map window), shrunk by "holeInset" px on every side (6) with
 *             "holeRadius" px corners (28), so BMW's own cluster doesn't peek out at the window's corners.
 *             Opaque fill hides BMW's gauges under it.
 *   box       effect layer; a framed box: "fill" and "line" roles, "border" px, "radius" px, and a
 *             header strip "head" px tall in role "headColor" (its label is a text widget on top)
 *   mdash     effect layer; the M theme's whole backdrop (shaders.js mdash): "card" [x, yBottom, rBottom, rTop] (the
 *             left card, traced off the M8 photo: outer edge x, bottom y, the big round at the bottom outer corner, the
 *             rounding where the top curve meets the outer edge; the right card is its mirror), "cardTop" [a, b, c] (the
 *             card's top edge, y = a x^2 + b x + c), "cardCutR" [cx, cy, r] (the right card's lower outer corner cut on
 *             that circle, in the mirrored left frame), "cardFill" 0..1 (grey level, 0 = black: outline only), "blade" { xm, ym,
 *             kTop, kBot, round } (the left rev blade's outer edge, as mtach; the card ends "bladeGap" px before it),
 *             "line" [x0, y, x1, cap], "tyres" [cx, cy, scale] (the tyre block's car glyph and dividers; the eight
 *             readouts are text widgets with {{tyreP:FL}} .. {{tyreT:RR}} and {{u:pressure}}), "gaugeL" / "gaugeR" { cx, cy, r, (a dial as the M8's: a thin glass bracket whose outer edge is the circle cx, cy, r, lit from the bottom up to the value, drawn over the card; the right one is the left one's mirror)
 *             signal, min, max }, "mark" [x, y, scale], "segbars" [{ x, y, w, h, max, signal } x up to 4] (the
 *             setup level bars, "segSlant" px; the segment at round(signal) is red). Positions in target px.
 *   mtach     effect layer; the M rev bar: "side" left|right, "max" rpm, and in target px for the LEFT bar
 *             "y0" (0 rpm), "y8" (max), "ym" (the bend), "xm" (outer edge x at the bend; the right bar gives
 *             its own, mirrored), "kTop" / "kBot" (x per y px above / below the bend), "round", "wBot" / "wTop" / "wBend"
 *   sdash     effect layer; the whole Sport theme (shaders.js sdash): "geo" [yTop, yBend, yBottom, xBend] and
 *             "k" [above, below, round] for the left bracket's outer line (the right one is mirrored), "band"
 *             width, "inner" (the inner line's distance from the outer one), "scale" [y of 0, y of the top mark],
 *             "ticks" [speed, rpm], "rpmMax" (speed follows SPEED_SCALE), "fuelSeg" / "oilSeg" [fullX, fullY,
 *             emptyX, emptyY], "strip" [left end x, y, h, slant], "topEnd" x; the middle is black, and the map
 *             window is cut see-through while "holeWhen" is on ("hole", "holeInset", "holeRadius" as fill)
 *   segbar    effect layer; "max" segments, the first round(signal) lit (e.g. "setupLevel:engine"), "slant" px
 *   icon      image layer; a line icon from icons.js ("icon": gauge, shock, wheel, cog, stack, therm, oilcan, fuel)
 *   arc also takes "start" and "sweep" in degrees (clockwise from 12 o'clock; negative = anticlockwise)
 *   grid      calibration: effect layer of lines every "step" px (brighter every "major" steps)
 *   gridlabels  calibration: image layer, "x/y" at every "step" px (only the labels are uploaded)
 *   swatch    calibration: effect layer (calibration.js SWATCH), "steps" (11) grey steps 0..1 over the top
 *             half, four dark test colours over the bottom half
 *   swatchimg calibration: image layer, the identical picture painted into pixels (calibration.js
 *             swatchImage), so a photo of the two strips shows how the effect and image paths differ
 *   atext     effect layer (shaders.js atext): text drawn by the GPU from a glyph atlas, the probe for the path
 *             that needs no pixel writes. The font's glyphs go up once per connection as an R8 asset (one byte a
 *             pixel, not a layer, shared by every atext widget on that font); the widget is "cells" equal cells
 *             across its width ("w" / cells wide each; the glyphs keep their shape when w = cells x the font's
 *             widest advance and h = its cell height, logged at creation), and a new value is one uniform
 *             message of glyph codes. "text" tokens as text, "font", "color" role, "align" left | right | center.
 *             Up to 32 cells; only the characters the font has.
 * Any image widget: "own": true gives it its own image layer instead of a place in a packed sheet (above).
 * Any widget: "conn": 0..3 puts its layer (or its sheet) on that connection to cluster-render. The 8-layer limit
 *   is per connection, so a second socket from the same app gets another 8 (DukeAPenguin saw 28 layers over four
 *   sockets on his car, Nov 5 2026; the calibration grids probe it here: L5..L16 on connections 2..4). 0 (the
 *   default) is the app's own connection; a layout never asks for more than it needs, each extra one is opened
 *   on first use and named <app id>_<n>. Sheets never span connections.
 * Pixel memory: cluster-render has 16 MiB for every app's images together and counts each image twice
 *   (Compositor::add_image; a layer past it is refused with "the service's pixel memory is full"), so every
 *   image layer costs w*h*8 bytes. The rebuild log and the status row say what a layout costs.
 * Text and badge updates send up to 16 separate rectangles around pixels that changed since the last paint
 *   (changes() below, after PenguinDukeYDAuto/idrive7-EVAHUD's eva_canvas.js, MIT): a 3-digit readout
 *   that goes 123 -> 124 sends its last digit, not the widget.
 *   boxes     effect layer; the GT3 dash's frame in ONE layer (shaders.js boxes; the car draws only a few effect
 *             layers): the background (role "color", default "bg") with the optional map "hole" as fill, and up to
 *             12 framed boxes "boxes": [{ id, x, y, w, h (target px), head (header strip px), border (2), radius
 *             (0), headColor "accent" (else the "head" role), toggle }]. Roles "fill" (panel), "line", "head",
 *             "accent" for all of them; the labels are text widgets on top. Sent as array uniforms (vec4 x 12).
 * Any widget: "toggle": "<bool setting>" hides it when that setting is off, "!<setting>" when it is on,
 * "<choice setting>=<value>" shows it only while that choice is picked (also with "!");
 * "themes": [...] shows it only in those themes. Text "color2": a second role, the colour at the bottom
 * of the box (a top-to-bottom gradient, the chrome look). Text: "hotWhen": "now" turns it the shift red
 * at the shift point; "coldWhen": "cold" turns it blue while the cold guard lowers the shift point.
 * scale: "over" as revbar; "redFrom": true draws the numbers from the redline on in red.
 * lights: "count" (12), "from" rpm (3000) where the first light comes on, "tail" (0): the last "tail" lights are blue
 *   (the GT3 look); "round": true for dots;
 * "off" the alpha of an unlit light (0.14).
 * Text "colorBy": "verdict" colours it by the last shift's grade. Text "near": ["speed" | "rpm", i] turns it
 * "nearColor" (fg) while scale label i is the one nearest the value (BMW lights up the label by the needle).
 *
 * rpm is smoothed (a 120 ms filter, and the readout moves in 50 rpm steps only when it changes by 40 or
 * more), so idle wobble doesn't show, as on BMW's own tach. Shift scoring uses the raw rpm.
 * Boost: FES displayBoostPressure while it's valid, else (app.json config.dme) the engine unit over
 * read-only UDS, absolute pressure minus outside air pressure, as cauliflowermossgrape's car_vitals does.
 *
 * Text tokens: {{speed}} {{u:speed}} {{oil}} {{coolant}} {{boost}} {{u:boost}} {{rpm}}
 * {{gear}} (P / R / N, D3 / S3 / M3 by the shifter programme, or just 3 when the selector position is unknown), {{gearnum}} (3, or P / R / N)
 * {{spd:<i>}} (speed scale label i of SPEED_SCALE: 0..200 mph, 0..320 km/h) {{range}} {{u:distLc}} (mi, km) {{ambient}} (outside, signed: +75) {{u:speedLc}} (mph, km/h) {{ampmLc}} (am, pm) {{torque}} {{u:torque}} (lb-ft, Nm) {{torquePct}} {{powerPct}} (% of config.engine's peak) {{boostHi}} {{boostMid}}
 * (gauge labels for 1.4 / 0.7 bar in the display unit) {{stage}} (P R N, D / S / M by the shifter programme) {{gearInD}} (gear number while in D) {{mode}} (COMFORT, SPORT, SPORT PLUS, SPORT INDIVIDUAL, ECO PRO, ...)
 * {{temp:<deg C>}} (that temperature in the display unit, °F rounded to 10, for gauge labels) {{setup:engine|chassis|steering|gearbox}} (what that part is set to in the drive mode now)
 * {{time}} {{ampm}} {{u:temp}} (°F / °C) {{gLat}} {{gLong}} (g, 2 decimals) {{signal:<car.data() key>}} (raw, 1 decimal).
 * Redline (shift_score.js): {{rpm10}} (rpm to 10) {{shiftAt}} {{lastShift}} {{lastGears}} (4 > 5)
 * {{verdict}} {{shiftPrompt}} (SHIFT at the shift point) {{coldNote}} (only while the oil is cold).
 * Units follow the "units" setting: us = mph, °F, psi; metric = km/h, °C, bar.
 *
 * Boost is a PUSH signal, not a diagnostic poll: tracing cauliflowermossgrape's
 * car_vitals showed its boost reading is de.bmw.infotainment.drivingexcitement.FES /
 * statusSwitchDriveDynamicSport2.displayBoostPressure, factor 0.01, offset 0,
 * invalid 255. car_vitals itself treats that field as unreliable on some cars, so
 * whether this X3 fills it is checked on the first drive. Reported here in bar.
 *
 * Never throws out of a timer or event: the kit turns an uncaught exception into an
 * app exit, and on the car a second unexpected exit uninstalls the app.
 */
const fs = require('fs');
const changes = require('./dirty_rects');
const { ClusterRender, DEFAULT_PATH } = require('./cluster_render_client.js');
const DCSM2Watchdog = require('./dcsm2_watchdog');
const DCSM2Recovery = require('./dcsm2_recovery');
const createSafetyController = require('./safety_controller');
const StagedBuild = require('./staged_build');
const LayoutGeneration = require('./layout_generation');
const RendererInventory = require('./renderer_inventory');
const VehicleGate = require('./vehicle_gate');
const E39Boot = require('./e39_boot');
const EngineSignals = require('./kit/engine_signals');
const Layouts = require('./layouts');
const { THEMES, M_STRIPE, LIGHTS, VERDICT, color } = require('./hud_themes');
const ShiftScore = require('./shift_score');
const sun = require('./sun');
const textRaster = require('./hud_text');
const { paintIcon } = require('./icons');
const shaders = require('./shaders');
const calibration = require('./calibration');
const NeedleMotion = require('./needle_motion');
const Car = require('./kit/car');

// the widget types drawn as pixels (image layers, packed into sheets unless "own": true); the rest are shaders
const IMAGE_TYPES = { text: true, scale: true, stripe: true, badge: true, gridlabels: true, icon: true, swatchimg: true };
const E39_BOOT_TYPES = {
    e39panel: true, e39dial_fuel: true, e39dial_coolant: true, e39dial_speed: true, e39dial_tach: true,
    e39indicators: true, e39strip: true, e39needle_speed: true, e39needle_tach: true, e39needle_side: true,
};
const STATUS_ASK_MS = 2000;      // after a rebuild: ask cluster-render for its own status text
const LAYER_BUDGET = 8;          // conservative Apex Dash per-connection budget from on-car observations
const MAX_CONN = 4;              // connections a layout may ask for ("conn"): 32-layer Apex Dash operating budget
const PIXEL_BYTES = 16 * 1024 * 1024;   // cluster-render's pixel memory for every app's images together (CompositorLimits.pixel_bytes)
const SHEET_AREA_FRAC = 4;       // the first sheet size limit: 1/4 of the target area (see the header)
const TICK_MS = 33;              // 30 Hz: smooth analog needles aligned with MGU KOMBI frame cadence
const TEXT_MS = 200;             // text re-draws at most 5 times a second (what BMW's own readouts do)
const DEFAULT_LOCATION = { lat: 35.2271, lon: -80.8431 }; // Charlotte, NC: for the Auto theme's sunset
const TARGET_SIZES = { hud: [800, 480], panel: [1920, 720] };
const MODE_KEY = { comfort: 'inComfort', sport: 'inSport', eco: 'inEco' };
const TYRE_CORNERS = ['FL', 'FR', 'RL', 'RR'];
// the car's display units (Vehicle statusNewCurrentUnitsStatusExt, as BMW's own x_call reads them; car_vitals, MIT)
const PRESS_UNITS = { 1: 'BAR', 2: 'KPA', 3: 'PSI' }, TEMP_UNITS = { 1: 'C', 2: 'F' };
const PRESS_TO_BAR = { BAR: 1, KPA: 0.01, PSI: 1 / 14.5038 };
const unitName = (map, v) => map[v] || (Object.values(map).indexOf(v) >= 0 ? v : null);
// MDrive dataDisplayGearbox.displayProgramGearbox: the programme the cluster shows next to the gear (car_vitals, MIT)
const PROGRAMS = { S_MINUS_PROGRAMM: 'S', M_MINUS_PROGRAMM: 'M', 1: 'S', 2: 'M' };
const MODE_NAME = { comfort: 'Comfort', sport: 'Sport', eco: 'Eco Pro' };
const FRESH_MS = 3000;
// BMW's speed scale: even steps to 120 mph (180 km/h), then wider ones to 200 mph (320 km/h)
const SPEED_SCALE = { us: [0, 20, 40, 60, 80, 100, 120, 160, 200], metric: [0, 30, 60, 90, 120, 150, 180, 250, 320] };
/** speed (display unit) -> 0..1 along a scale of evenly spaced labels */
function scaleFrac(v, marks) {
    if (!(v > 0)) return 0;
    for (let i = 1; i < marks.length; i++) if (v <= marks[i]) return (i - 1 + (v - marks[i - 1]) / (marks[i] - marks[i - 1])) / (marks.length - 1);
    return 1;
}           // a boost reading older than this is not used

/**
 * The drive mode from FES statusFESVehicleDynamicSwitchHMI.actualValueModeDrivingExperience: names or wire
 * numbers (cauliflowermossgrape's live_data signals.js, MIT): 1 Sport, 2 Sport+, 3 Sport individual,
 * 4 Comfort, 5 Comfort+, 6 Comfort individual, 7 Eco Pro, 8 Eco Pro+, 9 Eco Pro individual, 10 Adaptive.
 */
/** The mode's variant: 'plus' (Sport+ / Comfort+ / Eco Pro+: wire 2, 5, 8, or PLUS / EXPERT in the name), 'individual'
 *  (wire 3, 6, 9, or INDIVID in the name), else null. */
function driveVariantOf(raw) {
    const v = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
    if (typeof v === 'number') return v === 2 || v === 5 || v === 8 ? 'plus' : v === 3 || v === 6 || v === 9 ? 'individual' : null;
    if (typeof v !== 'string') return null;
    return /PLUS|EXPERT/i.test(v) ? 'plus' : /INDIVID/i.test(v) ? 'individual' : null;
}

/** The M theme's setup rows: what each part is set to in a drive mode (they follow the mode buttons). */
const SETUP = {
    eco:       { engine: 'EFFICIENT', chassis: 'COMFORT', steering: 'COMFORT', gearbox: 'EFFICIENT' },
    comfort:   { engine: 'COMFORT', chassis: 'COMFORT', steering: 'COMFORT', gearbox: 'COMFORT' },
    sport:     { engine: 'SPORT', chassis: 'SPORT', steering: 'SPORT', gearbox: 'SPORT' },
    sportplus: { engine: 'SPORT PLUS', chassis: 'SPORT', steering: 'SPORT', gearbox: 'SPORT PLUS' },
    // the car reports only that an Individual setup is on, not what each part is set to (no signal found yet)
    individual: { engine: 'INDIVIDUAL', chassis: 'INDIVIDUAL', steering: 'INDIVIDUAL', gearbox: 'INDIVIDUAL' },
};
const SETUP_LEVEL = { EFFICIENT: 1, COMFORT: 1, SPORT: 2, 'SPORT PLUS': 3, INDIVIDUAL: 0 };

function driveModeOf(raw) {
    let v = raw;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) v = Number(v.trim());
    if (typeof v === 'number') {
        if (v >= 1 && v <= 3) return 'sport';
        if (v >= 7 && v <= 9) return 'eco';
        if ((v >= 4 && v <= 6) || v === 10) return 'comfort';
        return null;
    }
    if (typeof v !== 'string') return null;
    const u = v.trim().toUpperCase();
    if (u.indexOf('SPORT') === 0) return 'sport';
    if (u.indexOf('ECO') === 0) return 'eco';
    if (u.indexOf('COMFORT') === 0 || u.indexOf('ADAPTIVE') === 0) return 'comfort';
    return null;
}

function rgb(c) { return [c[0] / 255, c[1] / 255, c[2] / 255]; }

function rgba(c) { return [c[0] / 255, c[1] / 255, c[2] / 255, (c[3] === undefined ? 255 : c[3]) / 255]; }
function isNum(v) { return typeof v === 'number' && isFinite(v); }

class HudApp {
    constructor(ctx) {
        this.ctx = ctx;
        this.log = ctx.log;
        this.config = (ctx.spec && ctx.spec.config) || {};
        this.location = this.config.location || DEFAULT_LOCATION;
        // HUD_CLUSTER_SOCKET: the Mac bench's fake cluster-render; never set on the car
        this.socketPath = process.env.HUD_CLUSTER_SOCKET || this.config.socketPath || DEFAULT_PATH;
        this.clients = [];               // the connections to cluster-render: [0] the app's own, more for "conn" widgets
        this.renderStats = { frames: 0, diffChecks: 0, unchangedWidgets: 0, imageFrames: 0,
            fullFrames: 0, dirtyFrames: 0, dirtyRects: 0, pixels: 0, pixelBytes: 0, fullPixelBytes: 0, wireBytes: 0, backpressureWrites: 0, backpressureTicks: 0, replayFrames: 0,
            rasterCalls: 0, rasterMs: 0, rasterMaxUs: 0, textRasterCalls: 0, badgeRasterCalls: 0,
            diffMs: 0, diffMaxUs: 0, diffCalls: 0 };
        this.started = false;
        this.stopped = false;
        this.safetyTripped = false;
        this.rendererQuarantine = '';    // latched when cluster-render 0.9.x quarantines this app
        this.fpsCap = 0;                 // optional fps throttle from cluster-render 0.9.x
        this._lastTickPaint = 0;
        // Event guards are installed while the first renderer client is created,
        // so the controller must exist before _clientAt(0) wires those events.
        this.safety = createSafetyController({
            log: this.log,
            errorLimit: 5,
            errorWindowMs: 10000,
            onTrip: (incident) => this._onSafetyTrip(incident),
        });
        // DCSM2 recovery has its own short-window strike policy; generic app errors remain separate.
        this.dcsm2Recovery = new DCSM2Recovery(require('path').join(ctx.dataDir, 'dcsm2_quarantine.json'), this.log);
        this.dcsm2RetryDelayMs = 0;
        this.dcsm2RetryTimer = null;
        // Remember confirmed provider availability across temporary socket outages.
        this.dcsm2WasAvailable = false;
        this.layerStates = new Map();    // "<conn>:<ref>" -> { state, reason } from cluster-render
        this.client = this._clientAt(0);
        this.target = TARGET_SIZES[this.config.target] ? this.config.target : 'hud';
        this.dcsm2 = new DCSM2Watchdog(this.client, (state, reason, previous) => {
            if (this.stopped || this.safetyTripped || this.rendererQuarantine) return;
            if (state === 'available') {
                this.dcsm2WasAvailable = true;
                this.log.info('DCSM2 available; display rendering may proceed');
                this.clients.forEach((c) => c.restoreVisibility());
                this._resumeBuildAfterGates();
                if (this.deferredRebuild) this._scheduleDCSM2Rebuild();
                else if (this.activeName === null || (this.widgets.size === 0 && this.activeName !== 'off')) this._rebuild();
                else this._status();
            } else {
                // Unknown health is not proof of provider loss, but an overlay
                // must not remain visible while its display provider is unverified.
                if (previous === 'available') {
                    this.clients.forEach((client) => client.suspendVisibility());
                    if (state === 'unknown') this._pauseBuildForDCSM2();
                }
                this.log.warn('DCSM2 ' + state + (reason ? ': ' + reason : '') + (previous ? ' (was ' + previous + ')' : ''));
                // A confirmed provider loss is different from a socket disconnect:
                // stop publishing and release the last panel scene so stale gauges
                // are not intentionally left as Apex Dash's active display.
                if (state === 'unavailable' && this.dcsm2WasAvailable) {
                    this.dcsm2WasAvailable = false;
                    if (this.dcsm2RetryTimer) {
                        clearTimeout(this.dcsm2RetryTimer);
                        this.dcsm2RetryTimer = null;
                    }
                    this.dcsm2RetryLayout = null;
                    const lostLayout = this.activeName || (this.build && (this.build.layoutKey || this.build.layout));
                    const recovery = this.dcsm2Recovery.onLoss(lostLayout, Date.now());
                    if (recovery.rapid) {
                        const incident = new Error('DCSM2 lost ' + (recovery.layout || 'active layout') +
                            ' within ' + DCSM2Recovery.RAPID_LOSS_MS + ' ms of display (' +
                            recovery.strikes + '/' + DCSM2Recovery.STRIKE_LIMIT + ' strikes in ' +
                            Math.round(DCSM2Recovery.STRIKE_WINDOW_MS / 1000) + ' s)');
                        this.log.error(incident.message);
                        this.safety.record('DCSM2 rapid layout loss', incident);
                    }
                    this.dcsm2RetryDelayMs = recovery.delayMs;
                    const hadLayout = !!(this.build || this.widgets.size || this.sheets.length ||
                        (this.activeName && this.activeName !== 'off'));
                    if (recovery.quarantined) {
                        this._quarantineDCSM2Layout(recovery.layout, this.dcsm2Recovery.getQuarantine(recovery.layout));
                    } else if (hadLayout) {
                        this.log.error('DCSM2 became unavailable; releasing the active panel layout; retry in ' +
                            Math.round(recovery.delayMs / 1000) + ' s');
                        this.deferredRebuild = true;
                        this.activeName = null;
                        this.problem = 'DCSM2 unavailable; waiting to rebuild the panel';
                        this._dropLayoutLayers();
                    }
                }
                this._status();
            }
        }, this.log);
        this.size = TARGET_SIZES[this.target];
        this.label = this.config.statusName || 'HUD';
        this.layoutTheme = null;         // the active layout's own theme, if it has one
        this.layouts = new Layouts(ctx.dataDir, this.log, this.size);
        this.widgets = new Map();        // widget.id -> { w, ref, sheet | null, last, lastPaint }
        this.build = null;              // serial renderer-confirmed layout build transaction
        this.sheets = [];                // the packed image layers: { ref, klass, z, x, y, w, h, members, buf }
        this.boostFes = null; this.boostFesAt = 0; this.boostFesFirst = null; this.boostFesMoved = false; // verified sport-display boost
        this.boostDme = null; this.boostDmeAt = 0;    // bar, from the engine unit (fallback)
        this.needsBoost = false;         // a shown widget uses boost (the engine unit is only asked then)
        this.driveMode = null;           // 'comfort' | 'sport' | 'eco', once the car has said
        this.driveVariant = null;        // 'plus' (Sport+ / Comfort+ / Eco Pro+), 'individual', or null
        this.carUnits = { press: null, temp: null, psiSeen: false };   // the car's display units, for the TPMS values
        this.program = null;             // 'S' / 'M' from the MDrive gearbox display, else null (D)
        this.fuelL = null; this.rangeKm = null; this.ambient = null;   // KombiIF tank / range, outside temperature
        this.tyres = { p: {}, t: {} };                                  // TPMS pressure (bar) and temperature (C) per corner FL FR RL RR
        this.activeName = null;          // the layout shown now ('off' = nothing)
        this.vehicleOff = false;
        this.deferredRebuild = false;
        this.vehicleOffLogged = false;
        this.pixelBytes = 0;             // what the layout's image layers and glyph atlases cost of cluster-render's pixel memory
        this.atlases = new Map();        // "<conn>:<font>" -> { ref, c, ci, cols, rows, cellW, cellH, chars, bytes }: R8 assets, kept across rebuilds
        this.targetState = null;         // latest cluster-render target diagnostics
        this.rendererInventory = null;   // latest parsed status snapshot; pixel allocation may still be unknown
        this.rpmF = null; this.rpmNeedleF = null; this.rpmShown = null; this.lastTickT = 0;
        this.needleMotion = new NeedleMotion();
        this.e39DistKm = 0; this.e39Cons = null; this.e39WearKm = 0;
        this.e39PeakG = null; this.e39Vmax = 0;
        this.e39Sprint = { state: 'armed', startT: 0, lastSec: null, bestSec: null };
        this.cbs = { km: null, color: 0, kind: 'oil' }; // live BMW CBS from KombiInterface_2
        this.e39Boot = new E39Boot(require('path').join(ctx.dataDir, 'e39_boot_state.json'), this.log, this.setting('e39Startup') || 'boot');
        this._frameData = null;
        this.themeName = null;
        this.flash = false;
        this.problem = null;             // why nothing shows (a bad layout), for the status line
        this.statusListeners = [];
        this.lastStatus = null;

        try {
            this._setupVehicleData();
            this.layouts.onChange(() => this._rebuild());
            ctx.settings.onChange((key) => { if (key !== 'demo') this._rebuild(); else this._status(); });
        } catch (error) {
            // A constructor failure still owns resources created earlier in the
            // constructor (notably the layout watcher and vehicle subscriptions).
            try { this.stop(); }
            catch (cleanupError) {
                this.log.warn('partial HUD constructor cleanup: ' + (cleanupError && cleanupError.message || cleanupError));
            }
            throw error;
        }
    }

    /** A setting's value, or its default when the saved value isn't one the schema allows. */
    setting(key) {
        const s = this.ctx.settings.item(key);
        const v = this.ctx.settings.get(key);
        if (!s) return v;
        const ok = s.type === 'bool' ? typeof v === 'boolean'
            : s.type === 'choice' ? (s.options || []).some((o) => o[0] === v)
                : s.type === 'number' ? isNum(v) && (!s.steps || s.steps.indexOf(v) >= 0) : true;
        return ok ? v : s.default;
    }

    _setupVehicleData() {
        const extra = {
            // fuel and range (cauliflowermossgrape's live_data, MIT): litres (255 = none) and km (4095 = none)
            'de.bmw.infotainment.KombiIF': {
                statusRangeTankStatus: (v) => {
                    const f = v && v.fluidLevelFuelTank, r = v && v.range;
                    this.fuelL = isNum(f) && f >= 0 && f < 255 ? f : null;
                    this.rangeKm = isNum(r) && r >= 0 && r < 4095 ? r : null;
                },
            },
            // BMW Condition Based Service (CBS) from KombiInterface_2 (as in Engine Care): oil & vehicle check countdown
            'de.bmw.infotainment.KombiInterface_2': {
                $pollMs: 60000,
                cbsDataServiceList: (v) => {
                    const arr = Array.isArray(v) ? v : (v && (v.cbsDataServiceList || v.value)) || [];
                    for (let i = 0; i < arr.length; i++) {
                        const s = arr[i] && (arr[i].cBSIdentifier !== undefined ? arr[i] : arr[i].value) || {};
                        if (s.cBSIdentifier === 1 || s.cBSIdentifier === 3 || s.cBSIdentifier === 4) {
                            const way = String(s.cBSServiceWay || '');
                            const m = way.replace(/\./g, '').match(/-?\d+/);
                            const km = m ? Number(m[0]) : null;
                            const col = typeof s.cBSColor === 'number' ? s.cBSColor : (/RED|1/.test(String(s.cBSColor)) ? 1 : /YELLOW|ORANGE|2|4/.test(String(s.cBSColor)) ? 2 : 0);
                            this.cbs = { km, color: col, kind: s.cBSIdentifier === 1 ? 'oil' : 'insp' };
                            if (col > 0 || (isNum(km) && km <= 2000)) break;
                        }
                    }
                },
                cbsDataSBA: (v) => {
                    if (!v || isNum(this.cbs.km)) return;
                    const s = (v && v.cBSDataSBADistance !== undefined) ? v : (v && v.value) || {};
                    const way = String(s.cBSDataSBADistance || '');
                    const m = way.replace(/\./g, '').match(/-?\d+/);
                    if (m) {
                        const col = typeof s.cBSDataSBAColor === 'number' ? s.cBSDataSBAColor : (/RED|1/.test(String(s.cBSDataSBAColor)) ? 1 : /YELLOW|ORANGE|2|4/.test(String(s.cBSDataSBAColor)) ? 2 : 0);
                        const txt = String(s.cBSDataSBAText || '');
                        this.cbs = { km: Number(m[0]), color: col, kind: /oil|oel|motor/i.test(txt) ? 'oil' : 'insp' };
                    }
                },
            },
            // tyre pressure and temperature per corner, in the car's own display units (_tyreBar / _tyreC).
            // The car never notifies these (BMW's own x_call only ever reads them), so they are polled.
            'de.bmw.infotainment.vehicle.TPMS': {
                $pollMs: 10000,
                statusTyrePressure: (v) => TYRE_CORNERS.forEach((k) => { this.tyres.p[k] = this._tyreBar(v && v['actualValuePressureTyre' + k + 'H']); }),
                statusTyreTemperature: (v) => TYRE_CORNERS.forEach((k) => { this.tyres.t[k] = this._tyreC(v && v['actualValueTemperatureTyre' + k + 'H']); }),
            },
            // the car's display units: the TPMS reports pressure as 0.1 x raw in the car's pressure unit and temperature
            // as the car's degrees + 40 (car_vitals, MIT; a car set to psi / F showed 32 psi as 464 psi until this was read)
            'de.bmw.infotainment.vehicle.Vehicle': {
                statusNewCurrentUnitsStatusExt: (v) => {
                    const press = unitName(PRESS_UNITS, v && v.unitOfMeasurementAirPressure), temp = unitName(TEMP_UNITS, v && v.unitOfMeasurementTemperature);
                    if (press === this.carUnits.press && temp === this.carUnits.temp) return;
                    this.carUnits.press = press; this.carUnits.temp = temp;
                    this.log.info('car units: pressure ' + (press || '?') + ', temperature ' + (temp || '?'));
                },
            },
            // S / M next to the gear: the gearbox status carries no programme on some cars, the M drive display does
            'de.bmw.infotainment.misc.MDrive': {
                dataDisplayGearbox: (v) => { this.program = PROGRAMS[v && v.displayProgramGearbox] || null; },
            },
            // outside temperature: raw * 0.5 - 40 deg C, 255 = none (car_vitals, MIT)
            'de.bmw.infrastructure.EnvironmentalInformation': {
                ExteriorTemperature: (v) => {
                    const t = v && v.temperatureExterior;
                    this.ambient = isNum(t) && t !== 255 ? t * 0.5 - 40 : null;
                },
            },
            'de.bmw.infotainment.drivingexcitement.FES': {
                statusSwitchDriveDynamicSport2: (v) => {
                    const raw = v && v.displayBoostPressure;
                    const pressure = EngineSignals.boostBar(raw, this.carUnits.press);
                    if (pressure === null) return;
                    // Redline's validation: a static initial value can be an uninitialised
                    // placeholder. Trust this source only after it has actually moved.
                    if (this.boostFesFirst === null) this.boostFesFirst = raw;
                    else if (raw !== this.boostFesFirst) this.boostFesMoved = true;
                    this.boostFes = pressure;
                    this.boostFesAt = Date.now();
                },
                // the HMI's sport display: power and torque in % of the car's maximum (car_vitals, MIT); 255 = none
                statusVehicleDynamicEngine: (v) => {
                    const p = v && v.displaySportEnginePower, t = v && v.displaySportEngineTorque;
                    this.sportPower = isNum(p) && p >= 0 && p <= 150 ? p : null;
                    this.sportTorque = isNum(t) && t >= 0 && t <= 150 ? t : null;
                    this.sportAt = Date.now();
                },
                statusFESVehicleDynamicSwitchHMI: (v) => {
                    const raw = v && v.actualValueModeDrivingExperience;
                    const m = driveModeOf(raw), variant = m ? driveVariantOf(raw) : null;
                    if (!m || (m === this.driveMode && variant === this.driveVariant)) return;
                    this.log.info('drive mode ' + MODE_NAME[m] + (variant ? ' ' + variant : '') + ' (' + raw + ')');
                    this.driveMode = m; this.driveVariant = variant;
                    if (this._layoutName() !== this.activeName) this._rebuild(); else this._status();
                },
            },
        };
        this.car = new Car(this.ctx, ['rpm', 'speed', 'temps', 'accel', 'gear', 'torque', 'condition'], extra);
        this.car.onSample((data, at) => this.needleMotion.sample(data, at), () => { this.needleMotion.reset(); this.rpmNeedleF = null; });
        this.car.setRedline(this.setting('redline'));
        this.score = new ShiftScore(this.car, () => ({
            redline: this.setting('redline'), shiftBefore: this.setting('shiftBefore'), coldGuard: this.setting('coldGuard'),
            coldLimit: this.config.engine && this.config.engine.coldLimitRpm,
        }), this.log);
    }

    /**
     * Connection i to cluster-render, made on first use: 0 is the app's own (named after the app); a widget's
     * "conn" asks for 1..3, named <app id>_2 .. _4, each with its own 8 layers. Layers made before a connection
     * is up are replayed by the client when it connects.
     */
    _clientAt(i) {
        while (this.clients.length <= i) {
            const ci = this.clients.length;
            const c = new ClusterRender(ci ? this.ctx.spec.id + '_' + (ci + 1) : this.ctx.spec.id, this.socketPath);
            // Apex Dash owns only the panel and must re-check DCSM2 before replay
            // makes an old panel frame visible again.
            c.deferReplayVisibility = true;
            this.clients.push(c);
            this._wireClientEvents(c, ci);
            if (this.started) { this.log.info('connection ' + (ci + 1) + ' to cluster-render'); c.connect(); }
        }
        return this.clients[i];
    }

    _wireClientEvents(c, ci) {
        const tag = ci ? ' [connection ' + (ci + 1) + ']' : '';
        const guard = (event, fn) => this.safety.guard('cluster-render ' + event + tag, fn);
        c.on('socket-error', guard('socket-error', (error) => {
            this.log.warn('cluster-render socket error' + tag + ': ' + (error && error.message || error));
        }));
        c.on('ready', guard('ready', () => {
            this.log.info('cluster-render ready' + tag + ' (backend=' + c.backend + ')');
            if (this.stopped || this.safetyTripped || this.rendererQuarantine) return;
            this._resumeBuildForConnection(ci);
            if (this.dcsm2.state === 'available') c.restoreVisibility();
            if (ci === 0) this.dcsm2.connected();
            else this._status();
        }));
        c.on('disconnected', guard('disconnected', () => {
            this.log.warn('cluster-render disconnected' + tag + ', client will retry');
            if (ci === 0) this.rendererInventory = null;
            this._pauseBuildForConnection(ci);
            if (ci === 0) this.dcsm2.disconnected();
            else this._status();
        }));
        c.on('pixels-written', guard('pixels-written', (ev) => {
            if (ev.kind !== 'image') return;
            const s = this.renderStats;
            s.imageFrames++;
            if (ev.full) s.fullFrames++;
            else { s.dirtyFrames++; s.dirtyRects += ev.rectCount; }
            s.pixels += ev.pixels;
            s.pixelBytes += ev.pixelBytes;
            s.fullPixelBytes += ev.fullPixelBytes || ev.pixelBytes;
            s.wireBytes += ev.wireBytes;
            if (ev.backpressure) s.backpressureWrites++;
            if (ev.replay) s.replayFrames++;
        }));
        c.on('diagnostic', guard('diagnostic', (ev) => {
            if (ev.ev === 'target' || ev.ev === 'error' || ev.ev === 'quarantine' || (ev.ev === 'layer' && ev.state !== 'shown')) {
                let raw;
                try { raw = JSON.stringify(ev); } catch (e) { raw = String(ev); }
                this.log.warn('cluster-render raw event' + tag + ': ' + raw);
            }
        }));
        c.on('quarantine', guard('quarantine', (reason) => {
            if (!reason) return;
            this.log.error('cluster-render quarantined app' + tag + ': ' + reason);
            this.rendererQuarantine = reason;
            if (this.dcsm2RetryTimer) {
                clearTimeout(this.dcsm2RetryTimer);
                this.dcsm2RetryTimer = null;
            }
            this.dcsm2RetryLayout = null;
            this.deferredRebuild = false;
            this.activeName = null;
            this.problem = 'stopped by renderer (quarantine): ' + reason;
            this._dropLayoutLayers();
            this._status();
        }));
        c.on('fps_cap', guard('fps_cap', (fps, app) => {
            let minFps = 0;
            this.clients.forEach((cl) => {
                if (cl.fpsCap > 0 && (!minFps || cl.fpsCap < minFps)) minFps = cl.fpsCap;
            });
            this.fpsCap = minFps;
            this.log.info('cluster-render fps_cap' + tag + ': ' + (fps > 0 ? fps + ' fps' : 'cleared') +
                (app ? ' (app=' + app + ')' : ''));
        }));
        c.on('layer', guard('layer', (ref, state, reason) => {
            this.log.info('cluster-render layer event' + tag + ': ref ' + ref + ' ' + state + (reason ? ' (' + reason + ')' : ''));
            const key = ci + ':' + ref;
            const old = this.layerStates.get(key);
            this.layerStates.set(key, { state, reason });
            this._buildLayerEvent(ci, ref, state, reason);
            if (state === 'error') this.safety.record('renderer layer ' + ref, new Error(reason || 'layer error'));
            if (state === 'error' || ((state === 'waiting' || state === 'stalled') && (!old || old.state !== state))) {
                const w = this._widgetOf(ci, ref);
                this.log.warn('layer ' + ref + tag + (w ? ' (' + w + ')' : '') + ' ' + state + (reason ? ': ' + reason : ''));
            }
            this._statusSoon();
        }));
        c.on('target', guard('target', (name, state, holder, reason, guideDisabled, rendering, retryInMs, disabled) => {
            // Target ownership/availability is not a DCSM2 provider-health signal.
            // DCSM2 state is taken only from the explicit status line.
            if (name !== this.target) return;
            this.targetState = { state, holder, reason, guideDisabled: !!guideDisabled,
                rendering: rendering || 'none', retryInMs: retryInMs, disabled: !!disabled, connection: ci + 1 };
            this.log.info('target ' + name + tag + ' ' + state +
                (holder ? ' (holder ' + holder + ')' : '') +
                ' rendering=' + (rendering || 'none') +
                (guideDisabled ? ' guide_disabled' : '') +
                (disabled ? ' disabled' : '') +
                (retryInMs !== null && retryInMs !== undefined ? ' retry_in_ms=' + retryInMs : '') +
                (reason ? ': ' + reason : ''));
            this._statusSoon();
        }));
        c.on('refused', guard('refused', (op, ref, reason) => {
            const w = this._widgetOf(ci, ref);
            this.log.warn('refused ' + op + ' on ' + ref + tag + (w ? ' (' + w + ')' : '') + ': ' + reason);
            this.safety.record('renderer refused ' + op, new Error(reason || 'operation refused'));
            if (!this.refused) this.refused = (w || op) + ': ' + reason;
            this._statusSoon();
        }));
        c.on('budget', guard('budget', (capKb, maxKb, reason) =>
            this.log.info('budget' + tag + ' ' + capKb + '/' + maxKb + ' kb/s (' + reason + ')')));
        c.on('status', guard('status', (text) => {
            if (ci === 0) {
                this.dcsm2.status(text);
                const parsed = RendererInventory.parseStatus(text);
                this.rendererInventory = parsed.complete ? { at: Date.now(), data: parsed } : null;
            }
            this.log.info('cluster-render status: ' + text);
        }));
    }

    start() {
        if (this.started || this.stopped) return;
        this.log.info('connecting to cluster-render at ' + this.socketPath);
        this.started = true;
        this.clients.forEach((c) => c.connect());
        this.tickTimer = setInterval(() => this._guard('tick', () => this._tick()), TICK_MS);
        // Auto theme: check for sunrise / sunset once a minute; the status line too
        this.themeTimer = setInterval(() => this._guard('theme check', () => {
            if (this._themeName() !== this.themeName) this._rebuild();
            this._status();
        }), 60000);
        this.statusTimer = setInterval(() => this._guard('status', () => this._status()), 5000);
        this.renderStatsTimer = setInterval(() => this._guard('render stats', () => this._logRenderStats()), 30000);
        this._status();
        this._startDme();
    }

    _recordRasterTime(kind, started) {
        const elapsed = process.hrtime(started);
        const us = elapsed[0] * 1000000 + elapsed[1] / 1000;
        const s = this.renderStats;
        s.rasterCalls++;
        s.rasterMs += us / 1000;
        if (us > s.rasterMaxUs) s.rasterMaxUs = us;
        if (kind === 'text') s.textRasterCalls++;
        else if (kind === 'badge') s.badgeRasterCalls++;
    }

    /** Log bounded 30-second rendering counters; byte totals are frames accepted by socket.write. */
    _logRenderStats() {
        const s = this.renderStats;
        if (!s.frames && !s.imageFrames && !s.diffChecks && !s.backpressureTicks) return;
        const unchangedPct = s.diffChecks ? (100 * s.unchangedWidgets / s.diffChecks).toFixed(1) : '0.0';
        const diffAvgUs = s.diffCalls ? (s.diffMs * 1000 / s.diffCalls).toFixed(1) : '0.0';
        const savedPct = s.fullPixelBytes ? (100 * (1 - s.pixelBytes / s.fullPixelBytes)).toFixed(1) : '0.0';
        this.log.info('[render-stats] 30s panel ticks=' + s.frames +
            ', image diffs=' + s.diffChecks + ', unchanged=' + s.unchangedWidgets + ' (' + unchangedPct + '%)' +
            ', image frames sent=' + s.imageFrames + ' (full=' + s.fullFrames + ', dirty=' + s.dirtyFrames +
            ', rects=' + s.dirtyRects + ')' +
            ', changed pixels=' + s.pixels + ', pixel bytes=' + s.pixelBytes +
            ', full-frame baseline=' + s.fullPixelBytes + ', pixel savings=' + savedPct + '%' +
            ', socket.write bytes=' + s.wireBytes + ', backpressure writes=' + s.backpressureWrites +
            ', backpressure-paused ticks=' + s.backpressureTicks + ', renderer replay frames=' + s.replayFrames +
            ', CPU raster=' + s.rasterMs.toFixed(2) + ' ms (' + s.rasterCalls + ' calls, max=' + s.rasterMaxUs.toFixed(0) + ' us)' +
            ', text=' + s.textRasterCalls + ', badge=' + s.badgeRasterCalls +
            ', CPU diff=' + s.diffMs.toFixed(2) + ' ms (' + s.diffCalls + ' calls, avg=' + diffAvgUs + ' us, max=' + s.diffMaxUs.toFixed(0) + ' us)');
        Object.keys(s).forEach((key) => { s[key] = 0; });
    }

    /** Boost from the engine unit when the verified sport-display value isn't fresh. */
    _startDme() {
        if (this.stopped) return;
        const dme = this.config.dme;
        if (!dme || !Array.isArray(dme.boost) || !dme.boost.length) return;
        let rd = null, busy = false, baro = 101.3, baroAt = 0;
        let failures = 0, lastFailureAt = 0;
        const ecu = dme.ecu || 18;
        try {
            const { ReadOnlyDiag } = require('./kit/readonly-diag');
            // Use the shared read-only UDS scheduler: it paces TASU traffic,
            // retries transport-busy responses, and suppresses silent ECUs.
            const link = new ReadOnlyDiag(this.ctx.signals, this.log);
            this.dmeLink = link;
            Promise.resolve().then(() => link.init())
                .catch((e) => this.log.info('engine unit link not available: ' + (e && e.message || e)));
            rd = new DidReader(link, { ecu });
        } catch (e) {
            this.log.info('engine unit boost off: ' + (e && e.message || e));
            return;
        }
        this.dmeTimer = setInterval(() => this._guard('engine unit boost', () => {
            const now = Date.now();
            if (this.stopped || busy || !this.needsBoost || this._data().demo ||
                EngineSignals.boostFresh(this.boostFesMoved, this.boostFesAt, now)) return;
            // A proxy alone is not proof that the ECU can currently answer.
            if (!this.dmeLink || !this.dmeLink.ready || !this.dmeLink.available) return;
            if (failures >= 3) {
                if (now - lastFailureAt < 60000) return;
                this.dmeLink.wake(ecu);
            }
            busy = true;
            (async () => {
                if (now - baroAt > 60000 && Array.isArray(dme.baro)) {
                    const b = await rd.value('baro', dme.baro);
                    if (this.stopped) return;
                    if (isNum(b)) baro = b;
                    baroAt = Date.now();
                }
                if (this.stopped) return;
                const m = await rd.value('boost', dme.boost);
                if (this.stopped) return;
                if (isNum(m) && m >= 20 && m <= 600) {
                    this.boostDme = (m - baro) / 100;
                    this.boostDmeAt = Date.now();
                    failures = 0;
                    lastFailureAt = 0;
                } else {
                    failures++;
                    lastFailureAt = Date.now();
                    if (failures === 3) this.log.info('engine unit boost: no valid pressure response; retrying after 60 s');
                }
            })().catch((e) => {
                failures++;
                lastFailureAt = Date.now();
                if (failures === 3) this.log.info('engine unit boost: repeated read failures; retrying after 60 s');
                else this.log.info('engine unit boost: ' + (e && e.message || e));
            }).then(() => { busy = false; });
        }), 1000);
    }

    stop() {
        if (this.stopped) return;
        this.stopped = true;
        this.started = false;
        this.dcsm2.stop();
        clearTimeout(this.dcsm2RetryTimer);
        this.dcsm2RetryTimer = null;
        this.dcsm2RetryLayout = null;
        clearInterval(this.tickTimer);
        clearInterval(this.themeTimer);
        clearInterval(this.statusTimer);
        clearInterval(this.renderStatsTimer);
        clearInterval(this.dmeTimer);
        clearTimeout(this.statusAskT);
        clearTimeout(this._statusT);
        this._statusT = null;
        clearTimeout(this.offStatusT1);
        clearTimeout(this.offStatusT2);
        this.statusAskT = this.offStatusT1 = this.offStatusT2 = null;
        this.clients.forEach((c) => c.close());
        if (this.dmeLink && typeof this.dmeLink.stop === 'function') {
            const shutdown = this.dmeLink.stop();
            if (shutdown && typeof shutdown.catch === 'function') shutdown.catch((e) => this.log.warn('TASU shutdown: ' + (e && e.message || e)));
            this.dmeLink = null;
        }
        if (this.layouts && typeof this.layouts.stop === 'function') this.layouts.stop();
        if (this.car && typeof this.car.stop === 'function') this.car.stop();
        this.atlases.clear();
    }

    /**
     * The glyph atlas of a font on a connection: an R8 asset of the font's characters in equal cells (cols x
     * rows), made on first use and kept while the connection lives (the client re-sends it by itself after a
     * reconnect). A widget's effect layer samples it; nothing is drawn by the asset itself.
     */
    _atlas(fontName, ci) {
        const key = ci + ':' + fontName;
        if (this.atlases.has(key)) return this.atlases.get(key);
        const font = textRaster.loadFont(fontName), glyphs = font.metrics.glyphs;
        const chars = Object.keys(glyphs).filter((ch) => ch.length === 1 && ch >= ' ' && ch <= '~').sort().slice(0, 64);
        if (!chars.length) throw new Error('font "' + fontName + '" has no printable glyphs for an atlas');
        const cellW = Math.max(1, Math.ceil(Math.max.apply(null, chars.map((ch) => glyphs[ch].advance)))) + 2;
        const cellH = font.metrics.cellHeight;
        const cols = Math.max(1, Math.min(16, Math.floor(2048 / cellW))), rows = Math.ceil(chars.length / cols);
        const w = cols * cellW, h = rows * cellH;
        const buf = Buffer.alloc(w * h, 0);
        chars.forEach((ch, i) => {
            const cell = textRaster.mask(cellW, cellH, ch, { font: fontName, align: 'center' });
            const cx = (i % cols) * cellW, cy = Math.floor(i / cols) * cellH;
            for (let y = 0; y < cellH; y++) cell.copy(buf, (cy + y) * w + cx, y * cellW, (y + 1) * cellW);
        });
        const c = this._clientAt(ci);
        const ref = c.asset({ target: this.target, format: 'r8', w, h, sampling: 'bilinear' });
        if (!ref) throw new Error('font "' + fontName + '": atlas asset refused (' + w + 'x' + h + ')');
        c.pixels(ref, null, buf);
        const a = { ref, c, ci, cols, rows, cellW, cellH, chars, bytes: w * h * 2 };
        this.atlases.set(key, a);
        this.log.info('glyph atlas "' + fontName + '"' + (ci ? ' on connection ' + (ci + 1) : '') + ': ' + chars.length + ' glyphs in ' +
            cellW + 'x' + cellH + ' cells, ' + w + 'x' + h + ' R8 asset, ' + mib(a.bytes) + ' of pixel memory');
        return a;
    }

    _atlasBytes() {
        let n = 0;
        this.atlases.forEach((a) => { n += a.bytes; });
        return n;
    }

    /** The glyph codes of a text in an atlas widget's cells, aligned; -1 is an empty cell. */
    _atlasCodes(x, s) {
        const a = x.atlas, n = x.cells, text = String(s).slice(0, n);
        const pad = n - text.length, w = x.w;
        const lead = w.align === 'right' ? pad : w.align === 'center' ? Math.floor(pad / 2) : 0;
        const codes = [];
        for (let i = 0; i < 32; i++) {
            const j = i - lead;
            const ch = j >= 0 && j < text.length ? text[j] : null;
            const k = ch === null ? -1 : a.chars.indexOf(ch);
            codes.push(i < n && ch !== null ? (k < 0 ? a.chars.indexOf(' ') : k) : -1);
        }
        return codes;
    }

    _guard(what, fn) {
        if (this.safety && this.safety.tripped()) return;
        const guarded = this.safety ? this.safety.guard('hud ' + what, fn) : fn;
        guarded();
    }

    /** A latched safety stop: remove our overlay and require an app restart to resume. */
    _onSafetyTrip(incident) {
        if (this.safetyTripped) return;
        this.safetyTripped = true;
        this.deferredRebuild = false;
        this.problem = 'SAFETY STOP: ' + incident.count + ' errors / ' + (incident.windowMs / 1000) + ' s; restart app to resume';
        this.log.error('[safety] quiescing updates and dropping Apex Dash layers; last error: ' + (incident.lastError && incident.lastError.name || 'unknown'));
        // A latched stop must not be undone by a later DCSM2/renderer ready event.
        this.dcsm2.stop();
        ['tickTimer', 'themeTimer', 'statusTimer', 'renderStatsTimer', 'dmeTimer'].forEach((key) => {
            if (this[key]) clearInterval(this[key]);
            this[key] = null;
        });
        ['statusAskT', '_statusT', 'offStatusT1', 'offStatusT2'].forEach((key) => {
            if (this[key]) clearTimeout(this[key]);
            this[key] = null;
        });
        if (this.layouts && typeof this.layouts.stop === 'function') this.layouts.stop();
        if (this.car && typeof this.car.stop === 'function') this.car.stop();
        if (this.dmeLink && typeof this.dmeLink.stop === 'function') {
            const shutdown = this.dmeLink.stop();
            if (shutdown && typeof shutdown.catch === 'function') shutdown.catch((e) =>
                this.log.warn('[safety] TASU shutdown: ' + (e && e.message || e)));
            this.dmeLink = null;
        }
        try { this._dropLayoutLayers(); } catch (e) {
            this.log.error('[safety] layer drop failed: ' + (e && e.stack || e));
        }
        // Font atlases are no longer sampled after layout layers are dropped.
        this.atlases.forEach((atlas) => {
            try { atlas.c.drop(atlas.ref); }
            catch (e) { this.log.warn('[safety] atlas release failed: ' + (e && e.message || e)); }
        });
        this.atlases.clear();
        this.activeName = null;
        this.clients.forEach((c, ci) => {
            try { if (c.ready) { this.log.info('[safety] requesting renderer status on connection ' + (ci + 1)); c.status(); } }
            catch (e) { this.log.warn('[safety] renderer status request failed: ' + (e && e.message || e)); }
        });
        this._status();
    }

    /* ---------------- status line (the center screen's first row) ---------------- */

    /** fn(text) whenever the status line changes. */
    onStatus(fn) { this.statusListeners.push(fn); if (this.lastStatus) fn(this.lastStatus); }

    /** The layout name to show now: per drive mode when that's on and known, else the plain setting. */
    _layoutName() {
        if (this.setting('byMode') === true && this.driveMode && MODE_KEY[this.driveMode]) {
            const v = this.setting(MODE_KEY[this.driveMode]);
            if (v) return v;
        }
        return this.setting('hudLayout');
    }

    _layoutLabel(name) {
        const lay = this.ctx.settings.item('hudLayout');
        const o = lay && (lay.options || []).find((x) => x[0] === name);
        return o ? o[1] : name;
    }

    /** The first widget on that layer, for the logs; a sheet is named by its first member plus how many more it holds. */
    _widgetOf(ci, ref) {
        let id = null, n = 0;
        this.widgets.forEach((x) => { if (x.ci === ci && x.ref === ref) { if (!id) id = x.w.id; n++; } });
        return n > 1 ? id + ' +' + (n - 1) : id;
    }

    /** Every layer of the layout now (effects, sheets and own image layers), each once: { c, ci, ref, key }. */
    _layerRefs() {
        const refs = [], seen = {};
        this.widgets.forEach((x) => {
            const key = x.ci + ':' + x.ref;
            if (!seen[key]) { seen[key] = true; refs.push({ c: x.c, ci: x.ci, ref: x.ref, key }); }
        });
        return refs;
    }

    /** How many connections the layout now uses. */
    _connCount() {
        const seen = {};
        this.widgets.forEach((x) => { seen[x.ci] = true; });
        return Object.keys(seen).length;
    }

    /** The connection a widget asks for ("conn", 0..3; 0 the app's own). */
    _connOf(w) {
        const n = isNum(w.conn) ? Math.floor(w.conn) : 0;
        return Math.max(0, Math.min(MAX_CONN - 1, n));
    }

    /** Layers per connection in a plan: [n on connection 1, n on 2, ...]. */
    _connCounts(plan) {
        const counts = [];
        plan.forEach((e) => { counts[e.conn] = (counts[e.conn] || 0) + 1; });
        for (let i = 0; i < counts.length; i++) counts[i] = counts[i] || 0;
        return counts;
    }

    _layerCount(n) { return n === 1 ? '1 layer' : n + ' layers'; }

    _statusSoon() {
        if (this.stopped || this._statusT) return;
        this._statusT = setTimeout(() => { this._statusT = null; this._guard('status', () => this._status()); }, 500);
    }

    /** ", 3 of 5 layers drawn (2 waiting: <reason>)" while some layers aren't shown; "" when all are. Counts layers, not widgets. */
    _drawnNote() {
        const ts = this.targetState;
        if (ts && (ts.state === 'waiting' || ts.state === 'parked') && ts.holder) {
            return ts.holder === 'foreign' ? ', waiting: another app has this display' : ', waiting: BMW is using this display';
        }
        const refused = this.refused ? ', refused ' + this.refused : '';
        const refs = this._layerRefs();
        if (!refs.length) return refused;
        let shown = 0, why = null, whyN = 0;
        refs.forEach((r) => {
            const st = this.layerStates.get(r.key);
            if (st && st.state === 'shown') shown++;
            else if (st) { whyN++; if (!why) why = st.state + (st.reason ? ': ' + st.reason : ''); }
        });
        if (shown === refs.length || (!why && !shown)) return refused;
        return ', ' + shown + ' of ' + this._layerCount(refs.length) + ' drawn' + (why ? ' (' + whyN + ' ' + why + ')' : '') + refused;
    }

    statusText() {
        if (this.safetyTripped || (this.safety && this.safety.tripped())) return this.label + ': ' + (this.problem || 'SAFETY STOP; restart app to resume');
        if (this.problem) return this.label + ': ' + this.problem;
        if (!this.client.ready) {
            let there = false;
            try { there = fs.existsSync(this.socketPath); } catch (e) { /* treat as missing */ }
            return there ? this.label + ': connecting to cluster-render' : this.label + ' off: cluster-render is not installed or not running';
        }
        if (this._layoutName() !== 'off' && this.dcsm2.state !== 'available') {
            return this.label + ': ' + (this.dcsm2.state === 'unavailable'
                ? 'waiting for DCSM2 recovery' : 'checking DCSM2 availability');
        }
        const byMode = this.setting('byMode') === true;
        const mode = byMode ? (this.driveMode ? ' (' + MODE_NAME[this.driveMode] + ')' : ' (drive mode not seen yet)') : '';
        const what = this.target === 'panel' ? 'cluster' : 'HUD';
        if (this.activeName === 'off') return this.label + ' off' + mode + ": BMW's own " + what + ' shows';
        const name = this._layoutLabel(this.activeName);
        const d = this._data();
        const demo = d.demo ? ', demo data' : '';
        const drawn = this._drawnNote();
        const conns = this._connCount();
        const layers = ', ' + this._layerCount(this._layerRefs().length) + (conns > 1 ? ' on ' + conns + ' connections' : '')
            + (this.pixelBytes ? ', ' + mib(this.pixelBytes) + ' of 16 MiB pixels' : '');
        if (this.layoutTheme) return this.label + ' on' + mode + ': ' + name + ' theme' + layers + demo + drawn;
        const theme = THEMES[this.themeName] ? THEMES[this.themeName].name : this.themeName;
        const auto = this.setting('hudTheme') === 'auto' ? ' (Auto)' : '';
        return this.label + ' on' + mode + ': ' + name + ' layout, ' + theme + ' theme' + auto + layers + demo + drawn;
    }

    _status() {
        const s = this.statusText();
        if (s === this.lastStatus) return;
        this.lastStatus = s;
        this.statusListeners.forEach((fn) => { try { fn(s); } catch (e) { this.log.warn('status listener: ' + e); } });
    }

/* ---------------- theme, units, values ---------------- */

    _data() {
        // One telemetry snapshot per HUD tick avoids repeated object copies and keeps gauges
        // in the same frame on the same signal sample.
        return this._frameData || this.car.data();
    }

    _themeName() {
        if (this.layoutTheme) return this.layoutTheme;
        const t = this.setting('hudTheme');
        if (t !== 'auto') return t;
        return sun.isNight(Date.now(), this.location.lat, this.location.lon) ? 'night' : this.setting('dayTheme');
    }

    _barMax(w) { return Math.ceil(this.setting('redline') / 1000) * 1000 + ((w && w.over) || 0); }

    /** The shift point now ({ rpm, cold }) and whether the rpm is at or past it. */
    _shift() {
        const d = this._data();
        const sp = this.score.shiftPoint(d.oil);
        const rpm = isNum(this.rpmF) ? this.rpmF : d.rpm;
        sp.now = isNum(rpm) && rpm >= sp.rpm;
        sp.oilCold = isNum(d.oil) && d.oil < 80;
        return sp;
    }

    /** Boost in bar: the sport display's value while fresh, else the engine unit's, else null. */
    _boost() {
        const now = Date.now();
        if (EngineSignals.boostFresh(this.boostFesMoved, this.boostFesAt, now) && isNum(this.boostFes)) return this.boostFes;
        if (isNum(this.boostDme) && now - this.boostDmeAt < FRESH_MS) return this.boostDme;
        return null;
    }

    /** A tyre's pressure ('p', bar) or temperature ('t', C) at corner FL FR RL RR; steady made-up values on the demo drive. */
    /** A TPMS pressure raw (0.1 x the car's unit, 65532 and up = none) in bar: by the car's unit when known, else by the
     *  unit whose plausible tyre pressures the value falls in (bar 0.5-6, psi 7-60, kPa 60-600; psi also means F). */
    _tyreBar(raw) {
        if (!isNum(raw) || raw < 0 || raw >= 65532) return null;
        const v = raw / 10, k = PRESS_TO_BAR[this.carUnits.press];
        if (k) return v * k;
        if (v >= 0.5 && v <= 6) return v;
        if (v >= 7 && v < 60) { this.carUnits.psiSeen = true; return v / 14.5038; }
        if (v >= 60 && v <= 600) return v / 100;
        return v;
    }

    /** A TPMS temperature raw (the car's degrees + 40, 65535 = none) in C (the car sends F when set to F). */
    _tyreC(raw) {
        if (!isNum(raw) || raw < 0 || raw >= 65535) return null;
        const v = raw - 40, f = this.carUnits.temp ? this.carUnits.temp === 'F' : this.carUnits.psiSeen;
        return f ? (v - 32) * 5 / 9 : v;
    }

    /** The shifter programme letter next to the gear: S or M from the M drive display, else from the gearbox status, else D. */
    _program(d) {
        const p = this.program || d.program;
        return p === 'S' || p === 'M' ? p : 'D';
    }

    _tyre(kind, corner) {
        const v = this.tyres[kind][corner];
        if (isNum(v)) return v;
        if (!this._data().demo) return null;
        const rear = corner === 'RL' || corner === 'RR';
        return kind === 'p' ? (rear ? 2.5 : 2.3) : (rear ? 27 : 24);
    }

    _raw(name) {
        if (name === 'boost') return this._boost();
        if (name === 'rpm' && isNum(this.rpmF)) return this.rpmF;
        if (name === 'fuel' || name === 'range' || name === 'ambient') {
            // the kit's demo drive has none of these: made-up but steady values while it runs
            const demo = this._data().demo;
            if (name === 'fuel') return isNum(this.fuelL) ? Math.min(1, this.fuelL / (this.config.tankLitres || 65)) : demo ? 0.62 : null;
            if (name === 'range') return isNum(this.rangeKm) ? this.rangeKm : demo ? 368 : null;
            return isNum(this.ambient) ? this.ambient : demo ? 24 : null;
        }
        if (name === 'torquePct' || name === 'powerPct') {
            // the car's own sport display % while it sends one, else from crank torque and this vehicle's
            // rated torque/power in app.json config.engine.
            if (Date.now() - (this.sportAt || 0) < FRESH_MS) {
                const v = name === 'powerPct' ? this.sportPower : this.sportTorque;
                if (isNum(v)) return v;
            }
            const e = this.config.engine || {}, d = this._data();
            if (!isNum(d.torque)) return null;
            if (name === 'torquePct') return Math.max(0, d.torque) / (e.torqueNm || 500) * 100;
            return isNum(d.rpm) && e.powerKw > 0 ? Math.max(0, d.torque) * d.rpm / 9549 / e.powerKw * 100 : null;
        }
        if (name.indexOf('setupLevel:') === 0) { const s = this._setup(); return s ? SETUP_LEVEL[s[name.slice(11)]] || 0 : 0; }
        const d = this._data();
        return Object.prototype.hasOwnProperty.call(d, name) ? d[name] : null;
    }

    /** Where the red and orange marks start on a rev scale that ends at `max` rpm, as fractions 0..1: red from the
     *  redline, but always covering at least the last 500 rpm (also works when the diesel scale ends at 5000),
     *  orange over the 700 rpm before the red. */
    _redMarks(max) {
        const redFrom = Math.min(this.setting('redline'), max - 500) / max;
        return [redFrom, redFrom - 700 / max];
    }

    /** The scale label nearest the value now: 'speed' (SPEED_SCALE index) or 'rpm' (thousands); null without data. */
    _nearMark(kind) {
        if (kind === 'rpm') { const r = this._raw('rpm'); return isNum(r) ? Math.round(r / 1000) : null; }
        const v = this._raw('speed');
        if (!isNum(v)) return null;
        const us = this.setting('units') === 'us';
        return Math.round(scaleFrac(us ? v * 0.621371 : v, SPEED_SCALE[us ? 'us' : 'metric']) * 8);
    }

    /** The setup rows for the drive mode now, or null before the car has said. */
    _setup() {
        if (!this.driveMode) return null;
        if (this.driveVariant === 'individual') return SETUP.individual;
        return SETUP[this.driveMode === 'sport' && this.driveVariant === 'plus' ? 'sportplus' : this.driveMode];
    }

    /** {{token}} -> display text. */
    _token(tok) {
        const us = this.setting('units') === 'us';
        const fix = (v, n) => (isNum(v) ? v.toFixed(n) : '--');
        if (tok.indexOf('gearCell:') === 0) {
            const target = tok.slice(9);
            const d = this._data();
            const stg = d.stage === 'P' || d.stage === 'R' || d.stage === 'N' ? d.stage : this._program(d);
            const gr = (d.stage === 'P' || d.stage === 'R' || d.stage === 'N') ? '' : (isNum(d.gear) && d.gear >= 1 && d.gear <= 8 ? String(Math.round(d.gear)) : (d.demo ? '1' : ''));
            return target === stg || target === gr ? target : '';
        }
        if (tok.indexOf('tyreP:') === 0) { const v = this._tyre('p', tok.slice(6)); return isNum(v) ? (us ? fix(v * 14.5038, 0) : fix(v, 1)) : '--'; }
        if (tok.indexOf('tyreT:') === 0) { const v = this._tyre('t', tok.slice(6)); return isNum(v) ? String(Math.round(us ? v * 9 / 5 + 32 : v)) : '--'; }
        switch (tok) {
            case 'u:pressure': return us ? 'psi' : 'bar';
            case 'speed': { const v = this._raw('speed'); return fix(isNum(v) ? (us ? v * 0.621371 : v) : v, 0); }
            case 'u:speed': return us ? 'MPH' : 'KM/H';
            case 'oil': case 'coolant': { const v = this._raw(tok); return fix(isNum(v) ? (us ? v * 9 / 5 + 32 : v) : v, 0); }
            case 'boost': { const v = this._raw('boost'); return us ? fix(isNum(v) ? v * 14.5038 : v, 1) : fix(v, 2); }
            case 'u:boost': return us ? 'PSI' : 'BAR';
            case 'u:temp': return us ? '°F' : '°C';
            case 'u:speedLc': return us ? 'mph' : 'km/h';
            case 'u:distLc': return us ? 'mi' : 'km';
            case 'range': { const v = this._raw('range'); return fix(isNum(v) ? (us ? v * 0.621371 : v) : v, 0); }
            case 'ambient': {
                const v = this._raw('ambient');
                if (!isNum(v)) return '--';
                const n = Math.round(us ? v * 9 / 5 + 32 : v);
                return (n > 0 ? '+' : '') + n;
            }
            case 'e39Odo': {
                if (!this._data().demo) return '------'; // no odometer source is subscribed by this app
                const odo = Math.floor(105432 + (us ? this.e39DistKm * 0.621371 : this.e39DistKm));
                return String(odo % 1000000).padStart(6, '0');
            }
            case 'e39Trip': {
                const tr = (us ? this.e39DistKm * 0.621371 : this.e39DistKm) % 1000;
                return tr.toFixed(1).padStart(5, '0');
            }
            case 'e39GearBg': {
                const gCount = this.setting('e39Gears') || '8';
                if (gCount === '7') return '1234567 ';
                if (gCount === '6') return '123456  ';
                return '12345678';
            }
            case 'e39Amb': {
                const v = this._raw('ambient');
                if (!isNum(v)) return '--';
                const t = us ? v * 9 / 5 + 32 : v;
                const r = Math.round(t * 2) / 2;
                const s = (r >= 0 ? '+' : '-') + Math.abs(r).toFixed(1) + (us ? '°F' : '°C');
                return s;
            }
            case 'e39Obc': {
                const now = Date.now();
                const bootElapsed = this.e39Boot.elapsed(now);
                const bootDt = bootElapsed === null ? -1 : bootElapsed / 1000.0;
                const animSetting = this.setting('e39Startup') || 'boot';
                if (animSetting !== 'off' && bootDt >= 0 && bootDt < 7.0) {
                    // Phase 1 (0.0 .. 2.6s): CHECK, CONTROL, OK (synchron zum Nadeltest)
                    if (bootDt < 0.8) {
                        return '     CHECK          ';
                    }
                    if (bootDt < 1.6) {
                        return '        CONTROL     ';
                    }
                    if (bootDt < 2.6) {
                        return '  CHECK CONTROL OK  ';
                    }
                    // Phase 2 (2.6 .. 4.8s): kurz animierter Text mit /// M-POWER
                    if (bootDt < 4.8) {
                        const st = bootDt - 2.6;
                        if (st < 0.45) return '        /// M-POWER ';
                        if (st < 0.90) return '    /// M-POWER     ';
                        return Math.floor(st * 4) % 2 === 0
                            ? '    /// M-POWER     '
                            : ' >> /// M-POWER <<  ';
                    }
                    // Phase 3 (4.8 .. 7.0s): MARKO DEV
                    if (bootDt < 7.0) {
                        const st = bootDt - 4.8;
                        if (st < 0.7) return '     MARKO DEV      ';
                        return Math.floor(st * 3) % 2 === 0
                            ? '   * MARKO DEV *    '
                            : '  -- MARKO DEV --   ';
                    }
                }
                const rpm = this._raw('rpm');
                const oil = this._raw('oil');
                const cool = this._raw('coolant');
                const sp = this._raw('speed');
                const rng = this._raw('range');
                const trq = this._raw('torque');
                const bst = this._raw('boost');
                const lim = this._e39LimitRpm();
                const rDisp = isNum(this.rpmShown) ? this.rpmShown : (isNum(rpm) ? Math.round(rpm / 50) * 50 : 0);
                if (isNum(rpm) && rpm >= this.setting('redline')) {
                    return Math.floor(Date.now() / 250) % 2 === 0
                        ? '! DREHZAHLBEGRENZER'
                        : 'SCHALTEN  ' + String(rDisp).padStart(4, ' ') + ' /MIN';
                }
                if (isNum(rpm) && isNum(oil) && oil < 80 && rpm >= lim) {
                    return 'OEL KALT   MAX ' + String(lim);
                }
                if (isNum(rpm) && rpm >= lim) {
                    return 'VORWARNFELD ' + String(rDisp) + '/MIN';
                }
                if (isNum(cool) && cool >= 115) {
                    return '! KUEHLWASSER ' + String(Math.round(cool)) + '°C';
                }
                const obcMode = this.setting('e39ObcMode') || 'auto';
                const modes = ['range', 'temps', 'power', 'tpms', 'gforce', 'boost', 'sprint', 'cons'];
                const pick = obcMode !== 'auto' && modes.indexOf(obcMode) >= 0 ? obcMode : modes[Math.floor(Date.now() / 3500) % modes.length];
                if (pick === 'range') {
                    const rv = isNum(rng) ? String(Math.round(us ? rng * 0.621371 : rng)).padStart(3, ' ') : '---';
                    const fl = isNum(this.fuelL) ? String(Math.round(this.fuelL)).padStart(2, ' ') : '--';
                    return 'TANK ' + fl + 'L  RW ' + rv + (us ? ' MI' : ' KM');
                }
                if (pick === 'temps') {
                    const unit = us ? 'F' : 'C';
                    const ov = isNum(oil) ? String(Math.round(us ? oil * 9 / 5 + 32 : oil)).padStart(3, ' ') : '---';
                    const cv = isNum(cool) ? String(Math.round(us ? cool * 9 / 5 + 32 : cool)).padStart(3, ' ') : '---';
                    return 'OEL ' + ov + '°' + unit + '  KW ' + cv + '°' + unit;
                }
                if (pick === 'power') {
                    if (!isNum(trq) || !isNum(rpm)) return 'M-POWER  ---PS  ---NM';
                    const nm = Math.round(Math.max(0, trq));
                    const ps = Math.round((nm * rpm) / 9549 * 1.35962);
                    return 'M-POWER ' + String(ps).padStart(3, ' ') + 'PS ' + String(nm).padStart(3, ' ') + 'NM';
                }
                if (pick === 'tpms') {
                    const pf = this._tyre('p', 'FL'), pr = this._tyre('p', 'RL'), tf = this._tyre('t', 'FL');
                    const p1 = isNum(pf) ? pf.toFixed(1) : '--.-', p2 = isNum(pr) ? pr.toFixed(1) : '--.-';
                    const t1 = isNum(tf) ? String(Math.round(tf)).padStart(2, ' ') : '--';
                    return 'RDK ' + p1 + '/' + p2 + 'B   ' + t1 + '°C';
                }
                if (pick === 'gforce') {
                    const glat = this._raw('gLat'), glon = this._raw('gLong');
                    if (!isNum(glat) && !isNum(glon)) return 'G-KRAFT --G M--G';
                    const gNow = Math.min(2.5, Math.hypot(glat || 0, glon || 0));
                    const peak = isNum(this.e39PeakG) ? this.e39PeakG.toFixed(2) : '--';
                    return 'G-KRAFT ' + gNow.toFixed(2) + 'G M' + peak;
                }
                if (pick === 'boost') {
                    return isNum(bst) ? 'LADEDRUCK  +' + Math.max(0, bst).toFixed(2) + ' BAR' : 'LADEDRUCK  -- BAR';
                }
                if (pick === 'sprint') {
                    if (this.e39Sprint.state === 'running') {
                        const el = Math.min(99.9, (Date.now() - this.e39Sprint.startT) / 1000);
                        return '0-100 LAEUFT  ' + el.toFixed(1).padStart(4, ' ') + 'S';
                    }
                    return '0-100 KM/H    ' + (isNum(this.e39Sprint.lastSec) ? this.e39Sprint.lastSec.toFixed(1).padStart(4, ' ') : '--.-') + ' S';
                }
                const sv = isNum(sp) ? Math.round(us ? sp * 0.621371 : sp) : 0;
                return 'VERBR~ ' + (isNum(this.e39Cons) ? this.e39Cons.toFixed(1).padStart(4, ' ') : '--.-') + 'L  ' + String(sv).padStart(3, ' ') + 'KMH';
            }
            case 'e39Tele1':
            case 'e39Tele2': {
                const isRow1 = tok === 'e39Tele1';
                const rpm = this._raw('rpm'), sp = this._raw('speed'), trq = this._raw('torque'), bst = this._raw('boost');
                const oil = this._raw('oil'), cool = this._raw('coolant');
                const rMode = this.setting('e39RightBox') || 'auto';
                const slots = ['telemetry', 'tpms', 'temps', 'sprint'];
                const view = rMode !== 'auto' && slots.indexOf(rMode) >= 0 ? rMode : slots[Math.floor(Date.now() / 3500) % slots.length];
                if (view === 'tpms') {
                    const pfl = this._tyre('p', 'FL'), pfr = this._tyre('p', 'FR');
                    const prl = this._tyre('p', 'RL'), prr = this._tyre('p', 'RR');
                    if (isRow1) return 'VL ' + (isNum(pfl) ? pfl.toFixed(1) : '--.-') + 'B  VR ' + (isNum(pfr) ? pfr.toFixed(1) : '--.-') + 'B';
                    return 'HL ' + (isNum(prl) ? prl.toFixed(1) : '--.-') + 'B  HR ' + (isNum(prr) ? prr.toFixed(1) : '--.-') + 'B';
                }
                if (view === 'temps') {
                    const tfl = this._tyre('t', 'FL'), trl = this._tyre('t', 'RL');
                    if (isRow1) return 'REIFEN ' + (isNum(tfl) ? Math.round(tfl) : '--') + '°/' + (isNum(trl) ? Math.round(trl) : '--') + '°C';
                    const ov = isNum(oil) ? String(Math.round(oil)).padStart(3, ' ') : '---';
                    const cv = isNum(cool) ? String(Math.round(cool)).padStart(3, ' ') : '---';
                    return 'OEL ' + ov + '° KW ' + cv + '°';
                }
                if (view === 'sprint') {
                    if (isRow1) return '0-100:     ' + (isNum(this.e39Sprint.lastSec) ? this.e39Sprint.lastSec.toFixed(1).padStart(4, ' ') : '--.-') + ' S';
                    const vm = Math.max(this.e39Vmax, isNum(sp) ? sp : 0);
                    return 'V-MAX   ' + (vm > 0 ? String(Math.round(vm)).padStart(3, ' ') : '---') + ' KM/H';
                }
                // Default 'telemetry': Row 1 = Power + Torque, Row 2 = Boost + G-Force
                if (isRow1) {
                    if (!isNum(trq) || !isNum(rpm)) return '---PS  ---NM  20D';
                    const nm = Math.round(Math.max(0, trq));
                    const ps = Math.round((nm * rpm) / 9549 * 1.35962);
                    return String(ps).padStart(3, ' ') + 'PS  ' + String(nm).padStart(3, ' ') + 'NM  20D';
                }
                const glat = this._raw('gLat'), glon = this._raw('gLong');
                const gNow = isNum(glat) || isNum(glon) ? Math.min(2.5, Math.hypot(glat || 0, glon || 0)).toFixed(2) + 'G' : '--G';
                const boostText = isNum(bst) && bst > 0.02 ? '+' + bst.toFixed(1) + 'B' : '--B';
                return boostText + '  G:' + gNow;
            }
            case 'u:torque': return us ? 'lb-ft' : 'Nm';
            case 'torque': { const v = this._raw('torque'); return fix(isNum(v) ? (us ? v * 0.737562 : v) : v, 0); }
            case 'torquePct': case 'powerPct': { const v = this._raw(tok); return isNum(v) ? String(Math.min(100, Math.round(v))) : '--'; }
            case 'boostHi': return us ? '20' : '1.4';
            case 'boostMid': return us ? '10' : '0.7';
            case 'ampmLc': return this._token('ampm').toLowerCase();
            case 'gLat': case 'gLong': { const v = this._raw(tok); return isNum(v) ? Math.abs(v).toFixed(2) : '--'; }
            case 'rpm': case 'rpm10': return isNum(this.rpmShown) ? String(this.rpmShown) : (tok === 'rpm' ? '--' : '----');
            case 'shiftAt': return String(this._shift().rpm);
            case 'lastShift': return this.score.last ? String(this.score.last.rpm) : '--';
            case 'lastGears': { const l = this.score.last; return l && l.from !== '?' ? l.from + ' > ' + l.to : ''; }
            case 'verdict': return this.score.last ? this.score.last.verdict : '';
            case 'shiftPrompt': return this._shift().now ? 'SHIFT' : '';
            case 'coldNote': {
                const sp = this._shift();
                if (!sp.oilCold) return '';
                return sp.cold ? 'COLD · LIMIT ' + sp.rpm : 'OIL COLD · GO EASY';
            }
            case 'fuelPct': {        // tank level in %, '--' until the car has said
                const f = this._raw('fuel');
                return isNum(f) ? String(Math.round(f * 100)) : '--';
            }
            case 'gearnum': {
                const d = this._data();
                if (d.stage === 'P' || d.stage === 'R' || d.stage === 'N') return d.stage;
                return isNum(d.gear) && d.gear > 0 ? String(d.gear) : (d.gear === 0 ? 'N' : '-');
            }
            case 'stage': {          // the selector letter alone: P R N, or D / S / M by the shifter programme
                const d = this._data();
                return d.stage === 'D' || (!d.stage && isNum(d.gear) && d.gear > 0) ? this._program(d) : (d.stage || '-');
            }
            case 'gearInD': {        // the gear number while driving, else nothing (the M "2D")
                const d = this._data();
                return (d.stage === 'D' || (!d.stage && isNum(d.gear))) && isNum(d.gear) && d.gear > 0 ? String(d.gear) : '';
            }
            case 'mode': {
                if (!this.driveMode) return '';
                const base = this.driveMode === 'sport' ? 'SPORT' : this.driveMode === 'eco' ? 'ECO PRO' : 'COMFORT';
                return base + (this.driveVariant === 'plus' ? ' PLUS' : this.driveVariant === 'individual' ? ' INDIVIDUAL' : '');
            }
            case 'gear': {
                const d = this._data();
                if (d.stage === 'P' || d.stage === 'R' || d.stage === 'N') return d.stage;
                const g = isNum(d.gear) && d.gear > 0 ? String(d.gear) : '';
                return d.stage === 'D' ? this._program(d) + g : g;
            }
            case 'time': case 'ampm': {
                const now = this._now();
                const h = now.getHours(), m = now.getMinutes();
                if (tok === 'ampm') return this.setting('clock') === '12h' ? (h < 12 ? 'AM' : 'PM') : '';
                if (this.setting('clock') === '24h') return pad2(h) + ':' + pad2(m);
                return ((h % 12) || 12) + ':' + pad2(m);
            }
            default:
                if (tok.indexOf('spd:') === 0) { const v = SPEED_SCALE[us ? 'us' : 'metric'][Number(tok.slice(4))]; return v === undefined ? '' : String(v); }   // speed scale labels
                if (tok.indexOf('temp:') === 0) { const c = Number(tok.slice(5)); return isNum(c) ? String(us ? Math.round((c * 9 / 5 + 32) / 10) * 10 : Math.round(c)) : '--'; }   // gauge labels: °F to the 10
                if (tok.indexOf('setup:') === 0) { const s = this._setup(); return s ? s[tok.slice(6)] || '' : '--'; }
                if (tok.indexOf('signal:') === 0) { const v = this._raw(tok.slice(7)); return isNum(v) ? (Math.round(v * 10) / 10).toString() : '--'; }
                return '{{' + tok + '}}';
        }
    }

    /** Local time. config.utcOffsetMinutes overrides the unit's own time zone if that turns out wrong on the car. */
    _now() {
        let off = this.config.utcOffsetMinutes;
        const tz = this.setting('utcOffset');   // optional "Clock time zone" setting (Apex Dash); 'auto' or missing = unit clock
        if (tz !== undefined && tz !== null && tz !== 'auto' && isNum(Number(tz))) off = Number(tz);
        if (!isNum(off)) return new Date();
        const d = new Date(Date.now() + off * 60000);
        return { getHours: () => d.getUTCHours(), getMinutes: () => d.getUTCMinutes() };
    }

    _resolve(template) { return String(template).replace(/\{\{([a-zA-Z0-9:]+)\}\}/g, (_, t) => this._token(t)); }

    /* ---------------- layers ---------------- */

    _rebuild() {
        if (this.stopped || this.safetyTripped || this.rendererQuarantine || (this.safety && this.safety.tripped())) return;
        this._guard('rebuild', () => this._rebuildInner());
        this._status();
    }

    /** Keep a provider recovery from immediately rebuilding a layout that just lost DCSM2. */
    _scheduleDCSM2Rebuild() {
        if (this.stopped || this.rendererQuarantine || !this.deferredRebuild || this.dcsm2RetryTimer) return;
        const name = this._layoutName();
        if (this.dcsm2RetryTimer) {
            if (name === this.dcsm2RetryLayout) return; // unrelated setting changes must not bypass the recovery backoff
            clearTimeout(this.dcsm2RetryTimer);
            this.dcsm2RetryTimer = null;
            this.dcsm2RetryLayout = null;
            this.deferredRebuild = false; // a deliberate layout change is not a retry of the failed layout
        }
        const quarantine = name !== 'off' && this.dcsm2Recovery.getQuarantine(name);
        if (quarantine) {
            this._quarantineDCSM2Layout(name, quarantine);
            return;
        }
        const delay = Math.max(0, this.dcsm2RetryDelayMs || 0);
        this.dcsm2RetryLayout = name;
        this.log.warn('DCSM2 recovered; rebuilding layout in ' + Math.round(delay / 1000) + ' s');
        this.dcsm2RetryTimer = setTimeout(() => {
            this.dcsm2RetryTimer = null;
            this.dcsm2RetryLayout = null;
            if (this.stopped || this.rendererQuarantine || !this.deferredRebuild) return;
            if (this.dcsm2.state !== 'available' || !this.client.ready) return;
            const selected = this._layoutName();
            const saved = selected !== 'off' && this.dcsm2Recovery.getQuarantine(selected);
            if (saved) {
                this._quarantineDCSM2Layout(selected, saved);
                return;
            }
            this.deferredRebuild = false;
            this._rebuild();
        }, delay);
        this._status();
    }

    /** Quarantine is persistent and deliberately leaves BMW's native cluster visible. */
    _quarantineDCSM2Layout(name, record) {
        if (this.dcsm2RetryTimer) {
            clearTimeout(this.dcsm2RetryTimer);
            this.dcsm2RetryTimer = null;
        }
        this.dcsm2RetryLayout = null;
        this.deferredRebuild = false;
        this.activeName = 'off';
        this.problem = 'layout "' + name + '" quarantined after repeated rapid DCSM2 loss; select another layout';
        this.layoutTheme = null;
        this.log.error(this.problem + (record && record.reason ? ' (' + record.reason + ')' : ''));
        this._dropLayoutLayers();
        this._status();
    }

    _rebuildInner() {
        if (this.safetyTripped || this.rendererQuarantine || (this.safety && this.safety.tripped())) return;
        if (!this.client.ready) return; // the 'ready' handler calls us again
        const name = this._layoutName();
        const quarantine = name !== 'off' && this.dcsm2Recovery.getQuarantine(name);
        if (quarantine) {
            this._quarantineDCSM2Layout(name, quarantine);
            return;
        }
        const vehicle = this._vehicleGate(this.car.data());
        if (name !== 'off' && vehicle.hold) {
            this._holdForVehicle(vehicle);
            return;
        }
        if (name !== 'off' && this.dcsm2.state !== 'available') {
            this.deferredRebuild = true;
            return;
        }
        this.deferredRebuild = false;
        this.vehicleOff = false;
        this.vehicleOffLogged = false;
        clearTimeout(this.statusAskT); this.statusAskT = null;
        clearTimeout(this.offStatusT1); this.offStatusT1 = null;
        clearTimeout(this.offStatusT2); this.offStatusT2 = null;
        this.car.setRedline(this.setting('redline'));
        this.activeName = name;
        if (name === 'off') {
            this._dropLayoutLayers();
            this.problem = null; this.layoutTheme = null; this.needsBoost = false;
            this.log.info('off: nothing drawn, BMW\'s own ' + (this.target === 'panel' ? 'cluster' : 'HUD') + ' shows');
            // Query every renderer connection after layer drops, then after the 3 s target linger expires.
            const askStatus = (phase) => {
                this.clients.forEach((c, ci) => {
                    if (!c.ready) {
                        this.log.info('off status ' + phase + ' [connection ' + (ci + 1) + ']: client not ready');
                        return;
                    }
                    this.log.info('off status request ' + phase + ' [connection ' + (ci + 1) + ']');
                    c.status();
                });
            };
            this.offStatusT1 = setTimeout(() => {
                this.offStatusT1 = null;
                this._guard('off status after drop', () => askStatus('after-drop'));
            }, 150);
            this.offStatusT2 = setTimeout(() => {
                this.offStatusT2 = null;
                this._guard('off status after linger', () => askStatus('after-linger'));
            }, 3800);
            return;
        }
        let layout;
        try { layout = this.layouts.load(name); } catch (e) {
            this._dropLayoutLayers();
            this.problem = e.message;
            this.log.warn('layout "' + name + '" unusable (' + e.message + '); showing nothing');
            return;
        }
        this.problem = null;
        this.layoutTheme = layout.theme && THEMES[layout.theme] ? layout.theme : null;
        this.themeName = this._themeName();
        this.theme = THEMES[this.themeName] || THEMES.classic;
        this.log.info('layout "' + layout.name + '", theme ' + this.theme.name + (this.layoutTheme ? '' : ' (' + this.setting('hudTheme') + ')'));
        const shown = layout.widgets.filter((w) => !(w.toggle && !this._toggleOn(w.toggle)) && !(w.themes && w.themes.indexOf(this.themeName) < 0));
        this.needsBoost = /boost/.test(JSON.stringify(shown));
        // plan the layers first (a sheet's size is only known once every member is placed), then make them
        // in that order: within a class and z, cluster-render puts the newer layer on top. Small sheets
        // first; a bigger limit only when the layer budget needs it (see the header).
        const area = this.size[0] * this.size[1];
        const over = (p) => this._connCounts(p).some((k) => k > LAYER_BUDGET);
        let maxPx = Math.floor(area / SHEET_AREA_FRAC), plan = this._plan(shown, maxPx);
        while (over(plan) && maxPx !== Infinity) {
            maxPx = maxPx * 2 >= area ? Infinity : maxPx * 2;
            plan = this._plan(shown, maxPx);
        }
        let effects = 0, own = 0, sheets = 0, bytes = 0, px = 0;
        plan.forEach((e) => {
            if (e.kind === 'sheet') { sheets++; bytes += e.w * e.h * 4; px += e.w * e.h * 8; }
            else {
                if (IMAGE_TYPES[e.w.type]) { own++; px += e.w.w * e.w.h * 8; } else effects++;
            }
        });
        if (this.safetyTripped || this.rendererQuarantine || (this.safety && this.safety.tripped())) return;
        const atlasBytes = this._atlasBytes();
        px += atlasBytes;
        // The renderer's status snapshot enumerates global layer/asset counts, but
        // omits image-layer dimensions and current mesh geometry bytes. Use it only
        // as a lower-bound layer inventory; unknown pixel memory still fails closed.
        const activeImageBytes = {};
        this.widgets.forEach((x) => {
            if (!x.sheet && IMAGE_TYPES[x.w.type]) activeImageBytes[x.ci + ':' + x.ref] = x.w.w * x.w.h * 8;
        });
        this.sheets.forEach((s) => { activeImageBytes[s.ci + ':' + s.ref] = s.w * s.h * 8; });
        const activeRefs = this._layerRefs().map((r) => ({ ci: r.ci, imageBytes: activeImageBytes[r.key] || 0 }));
        const activeMeasure = LayoutGeneration.measureRefs(activeRefs);
        const candidateMeasure = LayoutGeneration.measurePlan(plan, IMAGE_TYPES);
        const inventory = this.rendererInventory && Date.now() - this.rendererInventory.at <= 10000
            ? this.rendererInventory.data : null;
        const externalLayers = inventory ? Math.max(0, inventory.layerCount - activeMeasure.layers) : 0;
        const overlap = LayoutGeneration.assessOverlap(
            activeMeasure,
            candidateMeasure,
            { perClient: LAYER_BUDGET, totalLayers: MAX_CONN * LAYER_BUDGET, pixelBytes: PIXEL_BYTES,
                layerInventoryComplete: !!inventory, externalLayers: externalLayers, sharedAssetBytes: atlasBytes, rendererInventoryComplete: false }
        );
        this.log.info('layout transition: ' + (overlap.allowed ? 'make-before-break resource gate passed' :
            'safe rebuild required (' + overlap.reason + ')'));
        // Resource measurement must happen before releasing the active generation.
        // The layer inventory is now visible, but pixel allocation remains incomplete; keep the established safe rebuild.
        this._dropLayoutLayers();
        this.pixelBytes = px;
        const n = plan.length, counts = this._connCounts(plan);
        this.log.info('layout "' + layout.name + '": ' + shown.length + ' widgets, ' + this._layerCount(n) + ' (' + effects + ' effects, ' +
            sheets + ' image sheets' + (own ? ', ' + own + ' own image layers' : '') + ')' +
            (counts.length > 1 ? ' on ' + counts.length + ' connections (' + counts.join(' + ') + ')' : '') + ', sheet limit ' +
            (maxPx === Infinity ? 'unlimited' : maxPx + ' px') + ', whole-sheet writes ' + bytes + ' bytes, pixel memory ' + mib(px) + ' of 16 MiB' +
            (atlasBytes ? ' (' + this.atlases.size + ' glyph atlas' + (this.atlases.size > 1 ? 'es' : '') + ' ' + mib(atlasBytes) + ')' : ''));
        counts.forEach((k, ci) => {
            if (k > LAYER_BUDGET) this.log.warn('layout "' + layout.name + '" needs ' + k + ' layers on connection ' + (ci + 1) + ', cluster-render draws at most ' + LAYER_BUDGET + ' per connection');
        });
        if (px > PIXEL_BYTES) this.log.warn('layout "' + layout.name + '" needs ' + mib(px) + ' of pixel memory; cluster-render has 16 MiB for every app together (each image counts twice)');
        const buildStarted = Date.now();
        // Record the layout build attempt before stage 1 is sent so an early KOMBI/DCSM2 crash
        // still counts as a rapid loss and triggers quarantine instead of looping indefinitely.
        this.dcsm2Recovery.noteAttempt(name, buildStarted);
        this.build = { plan: plan, index: 0, current: null, timer: null, deadlineAt: 0, remainingMs: 45000,
            waitingConnection: null, waitingDCSM2: false, layout: layout.name, layoutKey: name, started: buildStarted };
        this.log.info('layout build: staged transaction started (' + plan.length + ' renderer stages)');
        this._buildNext();
    }

    /** Image widgets that never repaint after initial sheet creation may share a sheet even when their rects overlap. */
    _isStaticImageWidget(w) {
        if (!w || !IMAGE_TYPES[w.type]) return false;
        if (w.type === 'badge') return false;
        if (w.type !== 'text') return true;
        if (String(w.text || '').indexOf('{{') >= 0) return false;
        if (w.colorBy || w.near || w.warn || w.hotWhen || w.coldWhen) return false;
        if (w.id === 'v2_svc_1' || w.id === 'v2_svc_2') return false;
        if (w.id && (w.id.indexOf('v2_prnd_g_') === 0 || w.id.indexOf('v2_gr_g_') === 0)) return false;
        return true;
    }

    /**
     * The layers of a layout, in the order to make them: { kind: 'layer', w } for an effect or an "own"
     * image widget, { kind: 'sheet', klass, z, x, y, w, h, members } for a packed image layer. Widgets are
     * taken in file order; an image widget joins the first sheet of its (class, z) group that preserves
     * file-order stacking (overlapping static image widgets may share a sheet because _blit alpha-composites
     * them in file order on initial sheet creation and they never repaint) and whose union box with it stays
     * within maxPx pixels, else a new sheet is opened at the end.
     */
    _plan(widgets, maxPx) {
        const plan = [];
        const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        const union = (s, w) => {
            const x = Math.min(s.x, w.x), y = Math.min(s.y, w.y);
            return { x, y, w: Math.max(s.x + s.w, w.x + w.w) - x, h: Math.max(s.y + s.h, w.y + w.h) - y };
        };
        widgets.forEach((w) => {
            const klass = w.class || 'content', z = w.z || 0, conn = this._connOf(w);
            if (!IMAGE_TYPES[w.type] || w.own === true) { plan.push({ kind: 'layer', w, klass, z, conn }); return; }
            const wStatic = this._isStaticImageWidget(w);
            let minIndex = 0;
            plan.forEach((e, i) => {
                if (e.klass !== klass || e.z !== z || e.conn !== conn) return;
                if (e.kind === 'layer') {
                    if (hit(e.w, w)) minIndex = Math.max(minIndex, i + 1);
                    return;
                }
                let hitAny = false, hitDynamic = false;
                for (let k = 0; k < e.members.length; k++) {
                    if (!hit(e.members[k], w)) continue;
                    hitAny = true;
                    if (!wStatic || !this._isStaticImageWidget(e.members[k])) { hitDynamic = true; break; }
                }
                if (hitDynamic) minIndex = Math.max(minIndex, i + 1);
                else if (hitAny) minIndex = Math.max(minIndex, i);
            });
            let sheet = null, box = null;
            for (let i = minIndex; i < plan.length && !sheet; i++) {
                const s = plan[i];
                if (s.kind !== 'sheet' || s.klass !== klass || s.z !== z || s.conn !== conn) continue;
                const u = union(s, w);
                if (u.w * u.h <= maxPx) { sheet = s; box = u; }
            }
            if (!sheet) { sheet = { kind: 'sheet', klass, z, conn, x: w.x, y: w.y, w: w.w, h: w.h, members: [], ref: 0, c: null, ci: conn, buf: null }; plan.push(sheet); }
            else { sheet.x = box.x; sheet.y = box.y; sheet.w = box.w; sheet.h = box.h; }
            sheet.members.push(w);
        });
        return plan;
    }

    /** Create exactly one planned layer, keep it hidden, then wait for renderer confirmation. */
    _buildNext() {
        const b = this.build;
        if (!b || this.stopped || this.safetyTripped || this.rendererQuarantine) return;
        if (b.index >= b.plan.length) {
            this.build = null;
            clearTimeout(this.statusAskT);
            this.statusAskT = setTimeout(() => {
                this.statusAskT = null;
                this._guard('status request', () => this.client.status());
            }, STATUS_ASK_MS);
            const counts = this._connCounts(b.plan);
            const renderersReady = counts.every((count, ci) => !count || !!(this.clients[ci] && this.clients[ci].ready));
            if (renderersReady && this.dcsm2.state === 'available') {
                this.dcsm2Recovery.noteShown(b.layoutKey || b.layout, Date.now());
            }
            const hasE39BootWidgets = Array.from(this.widgets.values()).some((x) => !!E39_BOOT_TYPES[x.w.type]);
            const layoutReady = hasE39BootWidgets && renderersReady && this.dcsm2.state === 'available';
            this.e39Boot.setLayoutReady(layoutReady);
            this.log.info('layout build: all ' + b.plan.length + ' stages shown in ' + (Date.now() - b.started) + ' ms' +
                (layoutReady ? '; all renderer connections and DCSM2 ready' : '; readiness gate still closed'));
            this._status();
            return;
        }
        const e = b.plan[b.index];
        try {
            if (e.kind === 'sheet') this._createSheet(e);
            else this._create(e.w, null);
        } catch (err) {
            this._abortBuild('stage ' + (b.index + 1) + ' creation failed: ' + (err && err.message || err));
            this.safety.record('staged layout build', err);
            return;
        }
        const x = e.kind === 'sheet' ? null : this.widgets.get(e.w.id);
        const ref = e.kind === 'sheet' ? e.ref : (x && x.ref);
        const c = e.kind === 'sheet' ? e.c : (x && x.c);
        const ci = e.kind === 'sheet' ? e.ci : (x && x.ci);
        if (!ref || !c) {
            this._abortBuild('stage ' + (b.index + 1) + ' did not create a renderer layer');
            return;
        }
        b.current = { ref: ref, c: c, ci: ci, phase: 'hidden', index: b.index };
        // A stage's confirmation timeout counts only while its renderer connection is ready.
        // Initial connection setup and service restarts must not consume the 45 s stage budget.
        b.remainingMs = 45000;
        if (c.ready) this._armBuildTimeout(b);
        else {
            b.waitingConnection = ci;
            this.log.info('layout build: stage ' + (b.index + 1) + ' waiting for connection ' + (ci + 1) + ' to become ready');
        }
        this.log.info('layout build: stage ' + (b.index + 1) + '/' + b.plan.length + ' created hidden, waiting for renderer [connection ' + (ci + 1) + ', ref ' + ref + ']');
    }

    /** Arm the current stage timeout only while its renderer connection is ready. */
    _armBuildTimeout(b) {
        if (!b || this.build !== b || !b.current || b.timer || b.waitingConnection !== null) return;
        if (this.dcsm2.state !== 'available') {
            b.waitingDCSM2 = true;
            return;
        }
        const ms = StagedBuild.resume(b, Date.now());
        b.timer = setTimeout(() => {
            if (this.build === b && b.current) this._abortBuild('timeout waiting for renderer confirmation at stage ' +
                (b.index + 1) + ' (' + b.current.phase + ')');
        }, ms);
    }

    /** Pause the deadline while the active stage's renderer connection is offline. */
    _pauseBuildForConnection(ci) {
        const b = this.build;
        if (!b || !b.current || b.current.ci !== ci) return;
        if (b.timer) {
            StagedBuild.pause(b, Date.now());
            clearTimeout(b.timer);
            b.timer = null;
        }
        b.waitingConnection = ci;
        this.log.warn('layout build: paused stage ' + (b.index + 1) + ' while connection ' + (ci + 1) + ' reconnects');
    }

    /** Resume the remaining stage budget after hello/replay on the same connection. */
    _resumeBuildForConnection(ci) {
        const b = this.build;
        if (!b || !b.current || b.waitingConnection !== ci) return;
        b.waitingConnection = null;
        this.log.info('layout build: resumed stage ' + (b.index + 1) + ' after connection ' + (ci + 1) + ' recovery');
        this._resumeBuildAfterGates();
    }

    /** Pause stage confirmations while DCSM2 is unknown after a primary connection loss. */
    _pauseBuildForDCSM2() {
        const b = this.build;
        if (!b || !b.current) return;
        if (b.timer) {
            StagedBuild.pause(b, Date.now());
            clearTimeout(b.timer);
            b.timer = null;
        }
        b.waitingDCSM2 = true;
        this.log.warn('layout build: paused stage ' + (b.index + 1) + ' while DCSM2 availability is checked');
    }

    /** Resume only when both the renderer connection and DCSM2 health are confirmed. */
    _resumeBuildAfterGates() {
        const b = this.build;
        if (!b || !b.current || b.waitingConnection !== null || !b.current.c.ready ||
            this.dcsm2.state !== 'available') return;
        b.waitingDCSM2 = false;
        const saved = this.layerStates.get(b.current.ci + ':' + b.current.ref);
        if (saved) this._buildLayerEvent(b.current.ci, b.current.ref, saved.state, saved.reason);
        if (this.build === b && b.current) this._armBuildTimeout(b);
    }

    /** Advance only on renderer layer events; client calls and status text are not treated as acknowledgements. */
    _buildLayerEvent(ci, ref, state, reason) {
        const c = this.clients[ci];
        // During reconnect, layer-state events can arrive before retained pixels
        // have replayed. Never reveal a staged layer until both gates are open.
        if (!c || !c.ready || this.dcsm2.state !== 'available') {
            this.log.warn('layout build: ignored renderer event ref ' + ref + ' ' + state + ' (connection ready=' + !!(c && c.ready) + ', DCSM2=' + this.dcsm2.state + ')');
            return;
        }
        const b = this.build;
        const action = StagedBuild.transition(b, ci, ref, state, reason);
        if (!action) return;
        if (action.type === 'abort') {
            this._abortBuild('renderer rejected stage ' + (b.index + 1) + ': ' + action.reason);
        } else if (action.type === 'reveal') {
            this.log.info('layout build: stage ' + (b.index + 1) + ' renderer-confirmed hidden; revealing');
            try { b.current.c.set(ref, { visible: true }); }
            catch (e) { this._abortBuild('could not reveal stage ' + (b.index + 1) + ': ' + (e && e.message || e)); }
        } else if (action.type === 'shown') {
            clearTimeout(b.timer);
            b.timer = null;
            b.deadlineAt = 0;
            b.remainingMs = 45000;
            b.waitingConnection = null;
            this.log.info('layout build: stage ' + (b.index + 1) + ' confirmed shown');
            b.current = null;
            b.index++;
            this._buildNext();
        } else if (action.type === 'wait') {
            this.log.info('layout build: stage ' + (b.index + 1) + ' waiting (' + state + (reason ? ': ' + reason : '') + ')');
        }
    }

    /** A failed staged build is fail-closed: release every layer already created and do not auto-retry. */
    _abortBuild(why) {
        const b = this.build;
        if (!b) return;
        if (b.timer) clearTimeout(b.timer);
        this.build = null;
        this.problem = 'layout build stopped: ' + why;
        this.log.error(this.problem + '; releasing partial layout');
        this._dropLayoutLayers();
        this.activeName = null;
        this._status();
    }

    /** One image layer for a sheet: every member painted into a local buffer, then sent whole once. */
    _createSheet(s) {
        const c = this._clientAt(s.conn);
        const ref = c.image({ target: this.target, klass: s.klass, z: s.z, x: s.x, y: s.y, w: s.w, h: s.h, iw: s.w, ih: s.h, visible: false });
        if (!ref) { this.log.warn('sheet ' + s.klass + '/' + s.z + ' at ' + s.x + ',' + s.y + ' ' + s.w + 'x' + s.h + ': layer refused'); return; }
        s.ref = ref; s.c = c; s.ci = s.conn;
        s.buf = Buffer.alloc(s.w * s.h * 4, 0);
        this.sheets.push(s);
        // Do not swallow member-construction errors here: a partially painted sheet must never be
        // marked ready and revealed. _buildNext catches the error, aborts the transaction and drops it.
        s.members.forEach((w) => this._create(w, s));
        const buf = s.buf;
        s.buf = null;                    // from here on _blit sends dirty rects
        if (!c.pixels(ref, null, buf)) throw new Error('initial sheet pixel upload rejected (ref ' + ref + ')');
    }

    /**
     * Every pixel painter goes through here: the widget's pixels (rects in the widget's own px, or null for
     * the whole widget) to its own layer, or into its sheet: the local buffer while the sheet is being
     * filled on create, else dirty rects translated by the sheet's offset.
     */
    _blit(x, rects, buf) {
        const w = x.w, s = x.sheet;
        if (!s) { x.c.pixels(x.ref, rects, buf); return; }
        const rs = rects && rects.length ? rects : [{ x: 0, y: 0, w: w.w, h: w.h }];
        const dx = w.x - s.x, dy = w.y - s.y;
        const moved = rs.map((r) => ({ x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }));
        if (!s.buf) { s.c.pixels(s.ref, moved, buf); return; }
        let off = 0;
        const dst = s.buf;
        moved.forEach((r) => {
            for (let y = 0; y < r.h; y++) {
                const rowDst = ((r.y + y) * s.w + r.x) * 4;
                for (let px = 0; px < r.w; px++) {
                    const si = off + px * 4;
                    const sa = buf[si + 3];
                    if (sa === 0) continue;
                    const di = rowDst + px * 4;
                    const da = dst[di + 3];
                    if (sa === 255 || da === 0) {
                        dst[di] = buf[si];
                        dst[di + 1] = buf[si + 1];
                        dst[di + 2] = buf[si + 2];
                        dst[di + 3] = sa;
                    } else {
                        const saF = sa / 255, daF = da / 255, inv = 1 - saF;
                        const outA = saF + daF * inv;
                        dst[di] = Math.round((buf[si] * saF + dst[di] * daF * inv) / outA);
                        dst[di + 1] = Math.round((buf[si + 1] * saF + dst[di + 1] * daF * inv) / outA);
                        dst[di + 2] = Math.round((buf[si + 2] * saF + dst[di + 2] * daF * inv) / outA);
                        dst[di + 3] = Math.round(outA * 255);
                    }
                }
                off += r.w * 4;
            }
        });
    }

    /**
     * A whole repaint of an image widget: the first time (or while its sheet is being filled) the whole widget
     * goes up; after that only the one rectangle around the pixels that changed, or nothing at all.
     */
    _blitDiff(x, buf) {
        const w = x.w, was = x.px;
        x.px = buf;
        if (!was || (x.sheet && x.sheet.buf)) { this._blit(x, null, buf); return; }
        this.renderStats.diffChecks++;
        const diffStarted = process.hrtime();
        const c = changes(was, buf, w.w, w.h);
        const diffElapsed = process.hrtime(diffStarted);
        const diffUs = diffElapsed[0] * 1000000 + diffElapsed[1] / 1000;
        this.renderStats.diffCalls++;
        this.renderStats.diffMs += diffUs / 1000;
        if (diffUs > this.renderStats.diffMaxUs) this.renderStats.diffMaxUs = diffUs;
        if (c) this._blit(x, c.rects, c.px);
        else this.renderStats.unchangedWidgets++;
    }

    /** "key" is on while that bool setting is on; "!key" while it is off. */
    _toggleOn(t) {
        const not = t.charAt(0) === '!';
        const k = not ? t.slice(1) : t, eq = k.indexOf('=');
        const on = eq > 0 ? String(this.setting(k.slice(0, eq))) === k.slice(eq + 1) : this.setting(k) !== false;
        return not ? !on : on;
    }

    /** A widget: on its own layer (sheet null: an effect, or an image widget with "own": true), or a member of a sheet. */
    _create(w, sheet) {
        let ref, c;
        if (sheet) { ref = sheet.ref; c = sheet.c; }
        else {
            c = this._clientAt(this._connOf(w));
            const base = { target: this.target, klass: w.class || 'content', z: w.z || 0, x: w.x, y: w.y, w: w.w, h: w.h, visible: false };
            if (IMAGE_TYPES[w.type]) ref = c.image(Object.assign({ iw: w.w, ih: w.h }, base));
            else {
                const fs = w.type === 'swatch' ? calibration.SWATCH : shaders[w.type];
                ref = c.effect(Object.assign({ fs }, base));
            }
            if (!ref) { this.log.warn('widget "' + w.id + '": layer refused'); return; }
        }
        const x = { w, ref, c, ci: sheet ? sheet.ci : this._connOf(w), sheet: sheet || null, last: null, lastPaint: 0, px: null };
        this.widgets.set(w.id, x);
        const t = this.theme;
        if (w.type === 'atext') {
            const a = this._atlas(w.font, x.ci);
            x.atlas = a;
            x.cells = Math.max(1, Math.min(32, isNum(w.cells) ? Math.floor(w.cells) : Math.floor(w.w / a.cellW)));
            c.bind(ref, 'u_font', a.ref);
            c.uniform(ref, 'u_cells', [x.cells]);
            c.uniform(ref, 'u_grid', [a.cols, a.rows]);
            c.uniform(ref, 'u_color', rgba(color(t, w.color || 'fg')));
            c.uniform(ref, 'u_text', this._atlasCodes(x, ''), { type: 'vec4' });
            if (w.w !== x.cells * a.cellW || w.h !== a.cellH) {
                this.log.info('widget "' + w.id + '": ' + x.cells + ' cells of ' + (w.w / x.cells).toFixed(1) + 'x' + w.h +
                    ' px; the glyphs keep their shape at w ' + x.cells * a.cellW + ', h ' + a.cellH);
            }
        } else if (w.type === 'gridlabels') this._paintGridLabels(x);
        else if (w.type === 'icon') this._blit(x, null, paintIcon(w.icon, w.w, w.h, color(t, w.color || 'fg')));
        else if (w.type === 'e39panel' || w.type === 'e39dial_coolant' || w.type === 'e39dial_speed') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
        } else if (w.type === 'e39dial_fuel') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
            c.uniform(ref, 'u_fuelLow', [0]);
        } else if (w.type === 'e39dial_tach') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
            c.uniform(ref, 'u_ledCount', [0]);
        } else if (w.type === 'e39indicators') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
            c.uniform(ref, 'u_ind', [0, 0, 0, 0]);
            c.uniform(ref, 'u_flash', [0]);
        } else if (w.type === 'e39strip') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
            c.uniform(ref, 'u_svc', [5, 0]);
            c.uniform(ref, 'u_sel', [3, 0]);
        } else if (w.type === 'e39needle_speed' || w.type === 'e39needle_side') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
            c.uniform(ref, 'u_val', [0]);
        } else if (w.type === 'e39needle_tach') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_night', [w.night ? 1 : 0]);
            c.uniform(ref, 'u_val', [0]);
            c.uniform(ref, 'u_sub', [0]);
        } else if (w.type === 'sdash') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_geo', w.geo);
            c.uniform(ref, 'u_k', w.k);
            c.uniform(ref, 'u_w', [w.band]);
            c.uniform(ref, 'u_inner', [w.inner || w.band + 18]);
            c.uniform(ref, 'u_scale', w.scale || [w.geo[2], w.geo[0]]);
            c.uniform(ref, 'u_ticks', w.ticks);
            const [redFrom, orange] = this._redMarks(w.rpmMax || this.setting('redline'));
            c.uniform(ref, 'u_redFrom', [redFrom]);
            c.uniform(ref, 'u_orange', [orange]);
            c.uniform(ref, 'u_fuelSeg', w.fuelSeg);
            c.uniform(ref, 'u_oilSeg', w.oilSeg);
            c.uniform(ref, 'u_hole', this._hole(w));
            c.uniform(ref, 'u_holeR', [this._holeRadius(w)]);
            c.uniform(ref, 'u_strip', w.strip);
            c.uniform(ref, 'u_topEnd', [w.topEnd]);
        } else if (w.type === 'mdash') {
            const ty = w.tyres || [0, 0, 0], L = w.gaugeL || {}, R = w.gaugeR || {}, b = w.blade || {};
            const bars = Array.isArray(w.segbars) ? w.segbars.slice(0, 4) : [];
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_card', w.card || [0, 0, 0, 0]);
            c.uniform(ref, 'u_cardTop', w.cardTop || [0, 0, -99999]);
            c.uniform(ref, 'u_cardCutR', w.cardCutR || [0, 0, 0]);
            c.uniform(ref, 'u_cardFill', [isNum(w.cardFill) ? w.cardFill : 0]);
            c.uniform(ref, 'u_blade', [isNum(b.xm) ? b.xm - w.x : 99999, (b.ym || 0) - w.y, b.kTop || 0, b.kBot || 0]);
            c.uniform(ref, 'u_bladeB', [b.round || 40, isNum(w.bladeGap) ? w.bladeGap : 14]);
            c.uniform(ref, 'u_line', w.line || [0, -99, 0, 1]);
            c.uniform(ref, 'u_tyre', [ty[0] - w.x, ty[1] - w.y, ty[2] || 0]);
            c.uniform(ref, 'u_mark', w.mark || [0, 0, 0]);
            c.uniform(ref, 'u_red', rgb(t.hot));
            [0, 1, 2, 3].forEach((i) => {
                const s = bars[i];
                c.uniform(ref, 'u_seg' + i, s ? [s.x - w.x, s.y - w.y, s.w, s.h] : [0, 0, 0, 0]);
            });
            c.uniform(ref, 'u_segMax', [0, 1, 2, 3].map((i) => (bars[i] && bars[i].max) || 1));
            c.uniform(ref, 'u_segSlant', [isNum(w.segSlant) ? w.segSlant : 9]);
            x.gauges = [['u_gaugeL', L], ['u_gaugeR', R]];
            x.bars = bars;
        } else if (w.type === 'mtach') {
            const max = w.max || this.setting('redline'), [redFrom, orange] = this._redMarks(max);
            const right = w.side === 'right';
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_side', [right ? 1 : -1]);
            c.uniform(ref, 'u_geoA', [w.y0 - w.y, w.y8 - w.y, w.ym - w.y, right ? w.x + w.w - w.xm : w.xm - w.x]);
            c.uniform(ref, 'u_geoB', [w.kTop, w.kBot, w.round || 40]);
            c.uniform(ref, 'u_wid', [w.wBot, w.wTop, w.wBend || 0]);
            c.uniform(ref, 'u_ticks', [max / 1000]);
            c.uniform(ref, 'u_orange', [orange]);
            c.uniform(ref, 'u_redFrom', [redFrom]);
            c.uniform(ref, 'u_red', rgb(t.hot));
        }
        else if (w.type === 'grid') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_step', [w.step || 50]);
            c.uniform(ref, 'u_major', [w.major || 2]);
            c.uniform(ref, 'u_minor', rgba([255, 255, 255, 90]));
            c.uniform(ref, 'u_majorC', rgba([0, 255, 140, 255]));
        } else if (w.type === 'stripe') this._paintStripe(x);
        else if (w.type === 'scale') this._paintScale(x);
        else if (w.type === 'shiftbar') {
            const max = this._barMax(), red = this.setting('redline');
            const midAt = t.bar.midAt === 'shift' ? (red - 1500) / max : t.bar.midAt;
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_segs', [w.segments || 40]);
            c.uniform(ref, 'u_low', rgb(t.bar.low));
            c.uniform(ref, 'u_mid', rgb(t.bar.mid));
            c.uniform(ref, 'u_high', rgb(t.bar.high));
            c.uniform(ref, 'u_midAt', [midAt]);
            c.uniform(ref, 'u_highAt', [(red - 500) / max]);
            c.uniform(ref, 'u_track', rgba(t.track));
            c.uniform(ref, 'u_flash', [0]);
        } else if (w.type === 'arc') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_color', rgb(color(t, w.color || 'arc')));
            c.uniform(ref, 'u_track', rgba(t.track));
            c.uniform(ref, 'u_width', [w.width || 7]);
            c.uniform(ref, 'u_start', [(w.start === undefined ? 225 : w.start) * Math.PI / 180]);
            c.uniform(ref, 'u_sweep', [(w.sweep === undefined ? 270 : w.sweep) * Math.PI / 180]);
        } else if (w.type === 'segbar') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_segs', [w.max]);
            c.uniform(ref, 'u_on', rgba(color(t, w.color || 'hot')));
            c.uniform(ref, 'u_offC', rgba(color(t, 'track')));
            c.uniform(ref, 'u_slant', [w.slant || 0]);
        } else if (w.type === 'revbar') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_top', [w.top || 8]);
            c.uniform(ref, 'u_barH', [w.barH]);
            c.uniform(ref, 'u_slant', [w.slant || 12]);
            c.uniform(ref, 'u_max', [this._barMax(w)]);
            c.uniform(ref, 'u_red', [this.setting('redline')]);
            c.uniform(ref, 'u_from', rgb(t.rev.from));
            c.uniform(ref, 'u_to', rgb(t.rev.to));
            c.uniform(ref, 'u_hot', rgb(t.hot));
            c.uniform(ref, 'u_track', rgba(t.track));
            c.uniform(ref, 'u_tick', rgba(t.dim));
            c.uniform(ref, 'u_fg', rgba(t.fg));
        } else if (w.type === 'lights') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_n', [w.count || 12]);
            c.uniform(ref, 'u_tail', [w.tail || 0]);
            c.uniform(ref, 'u_round', [w.round ? 1 : 0]);
            c.uniform(ref, 'u_green', rgb(LIGHTS.green));
            c.uniform(ref, 'u_yellow', rgb(LIGHTS.yellow));
            c.uniform(ref, 'u_red', rgb(LIGHTS.red));
            c.uniform(ref, 'u_blue', rgb(LIGHTS.blue));
            c.uniform(ref, 'u_off', [w.off === undefined ? 0.14 : w.off]);
        } else if (w.type === 'fill') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_color', rgba(color(t, w.color || 'bg')));
            c.uniform(ref, 'u_hole', this._hole(w));
            c.uniform(ref, 'u_holeR', [this._holeRadius(w)]);
        } else if (w.type === 'box') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_fill', rgba(color(t, w.fill || 'panel')));
            c.uniform(ref, 'u_line', rgba(color(t, w.line || 'line')));
            c.uniform(ref, 'u_head', rgba(color(t, w.headColor || 'head')));
            c.uniform(ref, 'u_headH', [w.head || 0]);
            c.uniform(ref, 'u_border', [w.border === undefined ? 2 : w.border]);
            c.uniform(ref, 'u_radius', [w.radius || 0]);
        } else if (w.type === 'swatch') {
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_n', [w.steps || 11]);
        } else if (w.type === 'swatchimg') this._blit(x, null, calibration.swatchImage(w.w, w.h, w.steps || 11));
        else if (w.type === 'boxes') {
            // the box list goes up as two vec4 arrays (x, y, w, h and headH, border, radius, headKind), 12 slots
            const list = (Array.isArray(w.boxes) ? w.boxes : []).filter((b) => b && isNum(b.x) && isNum(b.y) && isNum(b.w) && isNum(b.h)
                && !(b.toggle && !this._toggleOn(b.toggle))).slice(0, 12);
            const rects = [], styles = [];
            for (let i = 0; i < 12; i++) {
                const b = list[i];
                rects.push(b ? b.x - w.x : 0, b ? b.y - w.y : 0, b ? b.w : 0, b ? b.h : 0);
                styles.push(b ? b.head || 0 : 0, b ? (b.border === undefined ? 2 : b.border) : 0, b ? b.radius || 0 : 0, b && b.headColor === 'accent' ? 1 : 0);
            }
            c.uniform(ref, 'u_size', [w.w, w.h]);
            c.uniform(ref, 'u_bg', rgba(color(t, w.color || 'bg')));
            c.uniform(ref, 'u_hole', this._hole(w));
            c.uniform(ref, 'u_holeR', [this._holeRadius(w)]);
            c.uniform(ref, 'u_n', [list.length]);
            c.uniform(ref, 'u_box', rects, { type: 'vec4' });
            c.uniform(ref, 'u_boxStyle', styles, { type: 'vec4' });
            c.uniform(ref, 'u_fill', rgba(color(t, w.fill || 'panel')));
            c.uniform(ref, 'u_line', rgba(color(t, w.line || 'line')));
            c.uniform(ref, 'u_head', rgba(color(t, w.head || 'head')));
            c.uniform(ref, 'u_accent', rgba(color(t, w.accent || 'accent')));
        }
        this._update(x, Date.now(), true);
    }

    /** A widget's map hole in layer px, inset by "holeInset" (6) a side, while "holeWhen" is on; else no hole. */
    _hole(w) {
        const on = w.holeWhen === true || (w.holeWhen && this.setting(w.holeWhen) === true);   // true: always cut
        const h = w.hole && on ? w.hole : null;
        if (!h) return [0, 0, 0, 0];
        const inset = isNum(w.holeInset) ? w.holeInset : 6;
        return [h[0] + inset - w.x, h[1] + inset - w.y, Math.max(0, h[2] - 2 * inset), Math.max(0, h[3] - 2 * inset)];
    }

    _holeRadius(w) { return isNum(w.holeRadius) ? w.holeRadius : 28; }

    /** BMW vehicle-state gate, ported from the newer Redline HUD shutdown fix. */
    _vehicleGate(data) { return VehicleGate.evaluate(data); }

    /** Release any active panel content whenever vehicle state is not safe to display. */
    _holdForVehicle(vehicle) { VehicleGate.hold(this, vehicle); }

    /** Drop only layout layers; keep the shared renderer connection and cached font assets alive. */
    _dropLayoutLayers() {
        if (this.e39Boot) this.e39Boot.setLayoutReady(false);
        if (this.build && this.build.timer) clearTimeout(this.build.timer);
        this.build = null;
        this.needsBoost = false;
        const refs = this._layerRefs();
        let failed = 0;
        refs.forEach((r) => {
            try { r.c.drop(r.ref); }
            catch (e) {
                failed++;
                this.log.error('drop layer ' + r.ref + ' [connection ' + (r.ci + 1) + '] failed: ' + (e && e.stack || e));
            }
        });
        if (refs.length) this.log.info('renderer release requested: ' + refs.length + ' layer(s)' + (failed ? ', ' + failed + ' drop command(s) failed' : '') + '; renderer acknowledgement is asynchronous');
        this.widgets.clear();
        this.sheets = [];
        this.pixelBytes = 0;
        this.layerStates.clear();
        this.refused = null;
        return { requested: refs.length, failed: failed };
    }

    _tick() {
        if (this.stopped || this.safetyTripped || this.rendererQuarantine || (this.safety && this.safety.tripped())) return;
        const now = Date.now();
        this._frameData = this.car.data();
        this.e39Boot.setMode(this.setting('e39Startup') || 'boot');
        const bootRefs = this._layerRefs();
        const hasE39BootWidgets = Array.from(this.widgets.values()).some((x) => !!E39_BOOT_TYPES[x.w.type]);
        const bootLayoutReady = hasE39BootWidgets && !this.build && !!this.activeName && this.activeName !== 'off' && bootRefs.length > 0 &&
            bootRefs.every((ref) => !!(ref.c && ref.c.ready)) && this.dcsm2.state === 'available';
        this.e39Boot.setLayoutReady(bootLayoutReady);
        if (!this._frameData.demo && Number.isInteger(this._frameData.condition)) this.e39Boot.onCondition(this._frameData.condition);
        try {
            const vehicle = this._vehicleGate(this._frameData);
            if (this._layoutName() !== 'off' && vehicle.hold) {
                this._holdForVehicle(vehicle);
                return;
            }
            if (!vehicle.hold && !this.dcsm2RetryTimer && (this.vehicleOff || this.deferredRebuild)) {
                this.vehicleOff = false;
                this.deferredRebuild = false;
                this.vehicleOffLogged = false;
                this._rebuild();
                return;
            }
            this._smoothRpm(now);
            if (!this.client.ready || this.dcsm2.state !== 'available') return;
            if (this.clients.some((client) => client.quarantine)) return;
            // Do not keep queuing uniforms/commands while any renderer socket is
            // backpressured. The next drain event lets the following tick resume.
            if (this.clients.some((client) => client.blocked)) {
                this.renderStats.backpressureTicks++;
                return;
            }
            if (this.fpsCap > 0) {
                const minMs = Math.floor(1000 / this.fpsCap);
                if (this._lastTickPaint && now - this._lastTickPaint < minMs) return;
            }
            this._lastTickPaint = now;
            this.renderStats.frames++;
            // shift light: blink the whole bar at 8 Hz once the rpm reaches the redline
            const rpm = this._raw('rpm');
            const flashing = isNum(rpm) && rpm >= this.setting('redline') - 150;
            this.flash = flashing ? Math.floor(now / 62.5) % 2 === 0 : false;
            this.widgets.forEach((x) => {
                if (x.c && x.c.ready && !x.c.quarantine && !this.clients.some((client) => client.blocked)) {
                    this._guard('widget ' + x.w.id, () => this._update(x, now, false));
                }
            });
        } finally {
            this._frameData = null;
        }
    }

    /** BMW-like tach: a 120 ms filter, and a readout that moves in 50 rpm steps, only by 40 rpm or more. */
    _smoothRpm(now) {
        const d = this._data();
        const raw = d.rpm;
        const dt = this.lastTickT ? Math.min(500, now - this.lastTickT) : 0;
        this.lastTickT = now;
        if (isNum(d.speed) && d.speed > 0 && dt > 0) {
            this.e39DistKm += (d.speed * dt) / 3600000;
            if (d.speed > this.e39Vmax) this.e39Vmax = d.speed;
        }
        if (isNum(d.speed)) {
            if (d.speed <= 2.0) {
                this.e39Sprint.state = 'armed';
            } else if (this.e39Sprint.state === 'armed' && d.speed > 2.0) {
                this.e39Sprint.state = 'running';
                this.e39Sprint.startT = now;
            } else if (this.e39Sprint.state === 'running' && d.speed >= 100.0) {
                const sec = Math.max(2.2, Math.min(29.9, (now - this.e39Sprint.startT) / 1000));
                this.e39Sprint.lastSec = sec;
                if (!isNum(this.e39Sprint.bestSec) || sec < this.e39Sprint.bestSec) this.e39Sprint.bestSec = sec;
                this.e39Sprint.state = 'done';
            }
        }
        if (isNum(d.gLat) || isNum(d.gLong)) {
            const gNow = Math.hypot(d.gLat || 0, d.gLong || 0);
            if (!isNum(this.e39PeakG) || gNow > this.e39PeakG) this.e39PeakG = Math.min(2.5, gNow);
        }
        if (isNum(raw) && dt > 0) {
            const engine = this.config.engine || {};
            const trq = isNum(d.torque) ? Math.max(0, d.torque) : (d.demo ? (raw / this.setting('redline')) * (engine.torqueNm || 530) : null);
            if (isNum(trq)) {
                const instCons = isNum(d.speed) && d.speed > 10
                    ? Math.min(39.5, Math.max(4.5, 6.2 + (raw / this.setting('redline')) * 11.5 + (trq / (engine.torqueNm || 530)) * 12.0))
                    : 12.8;
                this.e39Cons = isNum(this.e39Cons)
                    ? this.e39Cons + (instCons - this.e39Cons) * (1 - Math.exp(-dt / 1500))
                    : instCons;
            }
        }
        if (!isNum(raw)) { this.rpmF = null; this.rpmNeedleF = null; this.rpmShown = null; return; }
        this.rpmF = isNum(this.rpmF) ? this.rpmF + (raw - this.rpmF) * (1 - Math.exp(-dt / 120)) : raw;
        // Keep the analog tach needle responsive; the 20 ms filter only damps sample noise.
        const needleTarget = this.needleMotion.value('rpm', raw, now);
        this.rpmNeedleF = isNum(this.rpmNeedleF) ? this.rpmNeedleF + (needleTarget - this.rpmNeedleF) * (1 - Math.exp(-dt / 8)) : needleTarget;
        if (!isNum(this.rpmShown) || Math.abs(this.rpmF - this.rpmShown) >= 40) this.rpmShown = Math.max(0, Math.round(this.rpmF / 50) * 50);
    }

    /** Diesel shift warning uses the engine-profile-aware cold guard and configured redline. */
    _e39LimitRpm() {
        // Use the same engine-profile-aware cold guard as the shift indicator.
        return this.score.shiftPoint(this._raw('oil')).rpm;
    }

    /**
     * E39 Service Interval (SI) state: { green: 0..5, due: 0..2, kind: 'oil' | 'insp' }
     *  - Reads setting 'e39Service' ('auto', '5', '3', '1', 'due_oil', 'due_insp', 'overdue')
     *  - In 'auto', uses live BMW CBS (`this.cbs`) when available, else counts down with driven distance & cold-rev wear.
     */
    _e39Service() {
        const mode = this.setting('e39Service') || 'auto';
        if (mode === '5') return { green: 5, due: 0, kind: 'oil' };
        if (mode === '3') return { green: 3, due: 0, kind: 'oil' };
        if (mode === '1') return { green: 1, due: 0, kind: 'oil' };
        if (mode === 'due_oil') return { green: 0, due: 1, kind: 'oil' };
        if (mode === 'due_insp') return { green: 0, due: 1, kind: 'insp' };
        if (mode === 'overdue') return { green: 0, due: 2, kind: 'insp' };

        // Startup check: during boot / needle test (first 3.0s), show all 5 green bars like original E39 Kl. 15 check!
        const bootElapsed = this.e39Boot.elapsed(Date.now());
        if (mode === 'auto' && bootElapsed !== null && bootElapsed < 3000) {
            return { green: 5, due: 0, kind: 'oil' };
        }

        // Auto: live CBS from KombiInterface_2 if the car sent a distance
        if (isNum(this.cbs.km)) {
            const rem = this.cbs.km - this.e39DistKm;
            if (rem < 0 || this.cbs.color === 1) return { green: 0, due: 2, kind: this.cbs.kind };
            if (rem <= 1000 || this.cbs.color === 2) return { green: 0, due: 1, kind: this.cbs.kind };
            const bars = Math.max(1, Math.min(5, Math.ceil(rem / 2000)));
            return { green: bars, due: 0, kind: this.cbs.kind };
        }
        // Fallback: count down from 10,000 km interval with driven distance + thermal/cold wear
        const rem = 10000 - (this.e39DistKm + this.e39WearKm);
        if (rem < 0) return { green: 0, due: 2, kind: 'insp' };
        if (rem <= 1000) return { green: 0, due: 1, kind: 'insp' };
        const bars = Math.max(1, Math.min(5, Math.ceil(rem / 2000)));
        return { green: bars, due: 0, kind: 'oil' };
    }

    _e39Sweep(now) {
        return this.e39Boot.tick(now);
    }

    _update(x, now, force) {
        const w = x.w;
        if (w.type === 'atext') {
            if (!force && now - x.lastPaint < (w.rate || TEXT_MS)) return;
            const s = this._resolve(w.text);
            if (!force && s === x.last) return;
            x.last = s; x.lastPaint = now;
            x.c.uniform(x.ref, 'u_text', this._atlasCodes(x, s), { type: 'vec4' });
        } else if (w.type === 'text') {
            if (!force && now - x.lastPaint < (w.rate || TEXT_MS)) return;
            const s = this._resolve(w.text);
            let role = w.color || 'fg';
            if (w.colorBy === 'verdict' && this.score.last) role = VERDICT[this.score.last.verdict] || role;
            if (w.near && this._nearMark(w.near[0]) === w.near[1]) role = w.nearColor || 'fg';
            if (w.warn) {            // e.g. {"signal": "coolant", "above": 112} or {"signal": "fuel", "below": 0.15}: shift red past the limit
                const v = this._raw(w.warn.signal);
                if (isNum(v) && ((isNum(w.warn.above) && v > w.warn.above) || (isNum(w.warn.below) && v < w.warn.below))) role = 'hot';
            }
            if (w.hotWhen || w.coldWhen) {
                const sp = this._shift();
                if (w.coldWhen && sp[w.coldWhen]) role = VERDICT.COLD;
                if (w.hotWhen && sp[w.hotWhen]) role = 'hot';
            }
            let svcActive = false;
            if (w.id === 'v2_svc_1' || w.id === 'v2_svc_2') {
                const svc = this._e39Service();
                if (svc.due >= 1) {
                    svcActive = (w.id === 'v2_svc_1' && svc.kind === 'oil') || (w.id === 'v2_svc_2' && (svc.kind === 'insp' || svc.due >= 2));
                    if (svcActive) role = 'fg';
                }
            } else if (w.id && (w.id.indexOf('v2_prnd_g_') === 0 || w.id.indexOf('v2_gr_g_') === 0)) {
                const target = w.id.slice(w.id.lastIndexOf('_') + 1);
                if (this._token('gearCell:' + target) === target) role = 'ink';
            }
            const key = s + '|' + role + (svcActive ? '|1' : '');
            if (!force && key === x.last) return;
            x.last = key; x.lastPaint = now;
            const rasterStarted = process.hrtime();
            const buf = textRaster.drawText(w.w, w.h, s, {
                font: w.font, color: svcActive ? [255, 214, 150, 255] : color(this.theme, role), align: w.align, spacing: w.spacing,
                color2: svcActive ? color(this.theme, 'accent') : (w.color2 && role !== 'hot' ? color(this.theme, w.color2) : null),
                glow: svcActive ? (this.theme.glow || 0.65) : (w.glow ? this.theme.glow : 0),
            });
            this._recordRasterTime('text', rasterStarted);
            this._blitDiff(x, buf);
        } else if (w.type === 'badge') {
            if (!force && now - x.lastPaint < TEXT_MS) return;
            const s = this._resolve(w.text);
            let tone = VERDICT.COLD, fresh = false;
            if (w.tone === 'verdict' && this.score.last) {
                tone = VERDICT[this.score.last.verdict] || this.theme.fg;
                fresh = now - this.score.last.at < 2500;
            }
            const key = s + '|' + tone + '|' + fresh;
            if (!force && key === x.last) return;
            x.last = key; x.lastPaint = now;
            const rasterStarted = process.hrtime();
            const badge = this._paintBadge(w, s, tone, fresh);
            this._recordRasterTime('badge', rasterStarted);
            this._blitDiff(x, badge);
        } else if (w.type === 'shiftbar') {
            const rpm = this._raw('rpm');
            const segs = w.segments || 40;
            const v = isNum(rpm) ? Math.min(1, Math.max(0, rpm / this._barMax())) : 0;
            const q = Math.round(v * segs * 2) / (segs * 2);        // only resend on half-segment steps
            const key = q + (this.flash ? 'f' : '');
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_value', [q]);
            x.c.uniform(x.ref, 'u_flash', [this.flash ? 1 : 0]);
        } else if (w.type === 'arc') {
            const raw = this._raw(w.signal);
            const v = isNum(raw) ? Math.min(1, Math.max(0, (raw - w.min) / (w.max - w.min))) : 0;
            const q = Math.round(v * 200) / 200;
            if (!force && q === x.last) return;
            x.last = q;
            x.c.uniform(x.ref, 'u_value', [q]);
        } else if (w.type === 'e39panel' || w.type === 'e39dial_coolant' || w.type === 'e39dial_speed') {
            // Static matte panel & dial faces: uniforms are set once at creation (0 Hz traffic).
            return;
        } else if (w.type === 'e39dial_fuel') {
            const d = this._data();
            const sweep = this._e39Sweep(now);
            const fuel = d.demo ? null : this._raw('fuel');
            // Hysteresis around 15% prevents rapid amber lamp toggling on tank slosh.
            const low = sweep > 0.6 ? 1 : (isNum(fuel) ? (x.last === 1 ? (fuel < 0.16 ? 1 : 0) : (fuel < 0.15 ? 1 : 0)) : 0);
            if (!force && low === x.last) return;
            x.last = low;
            x.c.uniform(x.ref, 'u_fuelLow', [low]);
        } else if (w.type === 'e39dial_tach') {
            const d = this._data();
            const sweep = this._e39Sweep(now);
            const rpm = d.demo ? null : this._raw('rpm');
            const rpmEff = Math.min(6000, Math.max(isNum(rpm) ? rpm : 0, sweep * 6000));
            const ledCount = rpmEff >= 4101 ? Math.min(11, Math.floor((rpmEff - 4101) / 100) + 1) : 0;
            if (!force && ledCount === x.last) return;
            x.last = ledCount;
            x.c.uniform(x.ref, 'u_ledCount', [ledCount]);
        } else if (w.type === 'e39indicators') {
            const d = this._data();
            const sweep = this._e39Sweep(now);
            const isSweepCheck = sweep > 0.6;
            const rpm = d.demo ? null : this._raw('rpm'), oil = d.demo ? null : this._raw('oil'), cool = d.demo ? null : this._raw('coolant');
            const stg = d.stage === 'P' ? 0 : d.stage === 'R' ? 1 : d.stage === 'N' ? 2 : (this._program(d) === 'S' ? 5 : this._program(d) === 'M' ? 6 : 3);
            const lim = this._e39LimitRpm();
            const inWarn = isNum(rpm) && ((isNum(oil) && oil < 80 && rpm >= lim) || rpm >= this.setting('redline'));
            const inLim = isNum(rpm) && rpm >= this.setting('redline');
            const fl = (sweep >= 0.85) ? 1 : (inWarn ? (Math.floor(now / (inLim ? 80 : 100)) % 3 === 2 ? 1 : 0) : 0);
            const glat = this._raw('gLat') || 0, glon = this._raw('gLong') || 0;
            const dscAct = (isSweepCheck || Math.hypot(glat, glon) >= 0.35 || (this.driveMode === 'sport' && this.driveVariant === 'plus')) ? 1 : 0;
            const spMode = (isSweepCheck || this.driveMode === 'sport' || stg >= 5) ? 1 : 0;
            const shSt = (isSweepCheck || inLim) ? 2 : (isNum(rpm) && rpm >= lim - 250 ? 1 : 0);
            const brkTmp = isSweepCheck ? 2 : ((glon <= -0.25 || (isNum(cool) && cool >= 112)) ? 2 : ((isNum(oil) && oil < 65) ? 1 : 0));
            const key = dscAct + '|' + spMode + '|' + shSt + '|' + brkTmp + '|' + fl;
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_ind', [dscAct, spMode, shSt, brkTmp]);
            x.c.uniform(x.ref, 'u_flash', [fl]);
        } else if (w.type === 'e39strip') {
            const d = this._data();
            const stg = d.stage === 'P' ? 0 : d.stage === 'R' ? 1 : d.stage === 'N' ? 2 : (this._program(d) === 'S' ? 5 : this._program(d) === 'M' ? 6 : 3);
            const gr = (d.stage === 'P' || d.stage === 'R' || d.stage === 'N') ? 0 : (isNum(d.gear) && d.gear >= 1 && d.gear <= 8 ? Math.round(d.gear) : (d.demo ? 1 : 0));
            const svc = this._e39Service();
            const key = svc.green + '|' + svc.due + '|' + stg + '|' + gr;
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_svc', [svc.green, svc.due]);
            x.c.uniform(x.ref, 'u_sel', [stg, gr]);
        } else if (w.type === 'e39needle_speed') {
            const d = this._data();
            const sweep = this._e39Sweep(now);
            const spRaw = d.demo ? null : this._raw('speed');
            const sp = isNum(spRaw) ? this.needleMotion.value('speed', spRaw, now) : spRaw;
            const val = Math.min(1, Math.max(0, Math.max(isNum(sp) ? sp / (w.speedMax || 240) : 0, sweep)));
            if (!force && !needleChanged(val, x.last, 0.001)) return;
            x.last = val;
            x.c.uniform(x.ref, 'u_val', [val]);
        } else if (w.type === 'e39needle_tach') {
            const d = this._data();
            const sweep = this._e39Sweep(now);
            const rpm = d.demo ? null : (isNum(this.rpmNeedleF) ? this.rpmNeedleF : this._raw('rpm'));
            const oil = d.demo ? null : this._raw('oil');
            const val = Math.min(1.2, Math.max(0, Math.max(isNum(rpm) ? rpm / (w.rpmMax || this.setting('redline')) : 0, sweep)));
            const sub = Math.min(1, Math.max(0, Math.max(isNum(oil) ? (oil - 50) / 100 : 0, sweep)));
            const prev = x.last || { val: null, sub: null };
            const valChg = force || needleChanged(val, prev.val, 0.001);
            const subChg = force || needleChanged(sub, prev.sub, 0.002);
            if (!valChg && !subChg) return;
            x.last = { val: valChg ? val : prev.val, sub: subChg ? sub : prev.sub };
            if (valChg) x.c.uniform(x.ref, 'u_val', [val]);
            if (subChg) x.c.uniform(x.ref, 'u_sub', [sub]);
        } else if (w.type === 'e39needle_side') {
            const d = this._data();
            const sweep = this._e39Sweep(now);
            const raw = d.demo ? null : this._raw(w.signal);
            const norm = w.signal === 'coolant'
                ? (isNum(raw) ? (raw - 50) / 80 : 0)
                : (isNum(raw) ? raw : 0);
            const val = Math.min(1, Math.max(0, Math.max(norm, sweep)));
            if (!force && !needleChanged(val, x.last, 0.002)) return;
            x.last = val;
            x.c.uniform(x.ref, 'u_val', [val]);
        } else if (w.type === 'sdash') {
            const us = this.setting('units') === 'us';
            const sp = this._raw('speed'), rpm = this._raw('rpm'), fuel = this._raw('fuel'), oil = this._raw('oil');
            const q = (v) => Math.round(Math.min(1, Math.max(0, v)) * 500) / 500;
            const vals = [
                q(isNum(sp) ? scaleFrac(us ? sp * 0.621371 : sp, SPEED_SCALE[us ? 'us' : 'metric']) : 0),
                q(isNum(rpm) ? rpm / (w.rpmMax || this.setting('redline')) : 0),
                q(isNum(fuel) ? fuel : 0),
                q(isNum(oil) ? (oil - 50) / 100 : 0),
            ];
            const key = vals.join('|');
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_speed', [vals[0]]);
            x.c.uniform(x.ref, 'u_rpm', [vals[1]]);
            x.c.uniform(x.ref, 'u_fuel', [vals[2]]);
            x.c.uniform(x.ref, 'u_oil', [vals[3]]);
        } else if (w.type === 'mdash') {
            const vals = x.gauges.map(([u, G]) => {
                const v = G.signal ? this._raw(G.signal) : null;
                return [u, G, isNum(v) ? Math.round(Math.min(1, Math.max(0, (v - G.min) / (G.max - G.min))) * 200) / 200 : 0];
            });
            // the setup level bars: the segment at round(signal) is lit (1-based; 0 = none)
            const lit = [0, 1, 2, 3].map((i) => {
                const s = x.bars[i], v = s && s.signal ? this._raw(s.signal) : null;
                return s && isNum(v) ? Math.max(0, Math.min(s.max || 1, Math.round(v))) : 0;
            });
            const key = vals.map((v) => v[2]).join('|') + '|' + lit.join('|');
            if (!force && key === x.last) return;
            x.last = key;
            vals.forEach(([u, G, v]) => x.c.uniform(x.ref, u, [G.cx || 0, G.cy || 0, G.r || 0, v]));
            x.c.uniform(x.ref, 'u_segLit', lit);
        } else if (w.type === 'mtach') {
            const rpm = this._raw('rpm'), sp = this._shift();
            const v = isNum(rpm) ? Math.min(1, Math.max(0, rpm / (w.max || this.setting('redline')))) : 0;
            const key = Math.round(v * 600) + '|' + sp.now;
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_value', [v]);
            x.c.uniform(x.ref, 'u_shiftNow', [sp.now ? 1 : 0]);
        } else if (w.type === 'segbar') {
            const v = this._raw(w.signal);
            const lit = isNum(v) ? Math.max(0, Math.min(w.max, Math.round(v))) : 0;
            if (!force && lit === x.last) return;
            x.last = lit;
            x.c.uniform(x.ref, 'u_lit', [lit]);
        } else if (w.type === 'revbar') {
            const rpm = this._raw('rpm'), sp = this._shift();
            const v = isNum(rpm) ? Math.round(Math.max(0, rpm) / 10) * 10 : 0;
            const peak = Math.round(this.score.peak / 10) * 10;
            const key = v + '|' + sp.rpm + '|' + peak + '|' + sp.now;
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_value', [v]);
            x.c.uniform(x.ref, 'u_shift', [sp.rpm]);
            x.c.uniform(x.ref, 'u_peak', [peak]);
            x.c.uniform(x.ref, 'u_shiftNow', [sp.now ? 1 : 0]);
        } else if (w.type === 'lights') {
            const rpm = this._raw('rpm'), sp = this._shift(), n = w.count || 12;
            // the lights fill from "from" rpm (3000) up to the shift point; a "from" at or past it means the last 500 rpm
            const from = Math.min(isNum(w.from) ? w.from : 3000, sp.rpm - 500);
            const lit = isNum(rpm) ? Math.floor(Math.min(1, Math.max(0, (rpm - from) / (sp.rpm - from))) * n) : 0;
            const key = lit + '|' + sp.now;
            if (!force && key === x.last) return;
            x.last = key;
            x.c.uniform(x.ref, 'u_lit', [lit]);
            x.c.uniform(x.ref, 'u_strobe', [sp.now ? 1 : 0]);
        }
    }

    /** A rounded tag: fill in the tone colour (bright for a fresh grade), text centred on it. Empty text: nothing. */
    _paintBadge(w, s, tone, fresh) {
        const W = w.w, H = w.h, buf = Buffer.alloc(W * H * 4, 0);
        if (!s) return buf;
        const r = Math.min(6, H / 2), fillA = fresh ? 0.45 : 0.2;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                // rounded-rect coverage, 1 px soft edge
                const qx = Math.max(Math.abs(x + 0.5 - W / 2) - (W / 2 - r), 0), qy = Math.max(Math.abs(y + 0.5 - H / 2) - (H / 2 - r), 0);
                const cov = Math.min(1, Math.max(0, r + 0.5 - Math.sqrt(qx * qx + qy * qy)));
                if (cov <= 0) continue;
                const o = (y * W + x) * 4;
                buf[o] = tone[0]; buf[o + 1] = tone[1]; buf[o + 2] = tone[2]; buf[o + 3] = Math.round(255 * fillA * cov);
            }
        }
        const font = textRaster.loadFont(w.font);
        const ty = Math.round((H - font.metrics.cellHeight) / 2);
        const m = textRaster.mask(W, H, s, { font: w.font, align: 'center', spacing: w.spacing, offsetY: ty });
        const tc = fresh ? this.theme.fg : tone;
        for (let i = 0; i < m.length; i++) {
            if (!m[i]) continue;
            const a = m[i] / 255, o = i * 4, ba = buf[o + 3] / 255;
            const outA = a + ba * (1 - a);
            for (let c = 0; c < 3; c++) buf[o + c] = Math.round((tc[c] * a + buf[o + c] * ba * (1 - a)) / outA);
            buf[o + 3] = Math.round(outA * 255);
        }
        return buf;
    }

    /** "x/y" at every step, uploaded as small rects (not the whole, mostly empty, image). */
    _paintGridLabels(x) {
        const w = x.w, W = w.w, H = w.h, step = w.step || 100, font = w.font;
        const cell = textRaster.loadFont(font).metrics.cellHeight;
        const rects = [], parts = [];
        for (let gy = 0; gy < H; gy += step) {
            for (let gx = 0; gx < W; gx += step) {
                const label = (w.x + gx) + '/' + (w.y + gy);
                const lw = Math.min(W - gx - 2, textRaster.measure(label, font, 0) + 2);
                const lh = Math.min(H - gy - 2, cell);
                if (lw <= 0 || lh <= 0) continue;
                const buf = textRaster.drawText(lw, lh, label, { font, color: [255, 230, 0, 255] });
                rects.push({ x: gx + 2, y: gy + 2, w: lw, h: lh });
                parts.push(buf);
            }
        }
        this._blit(x, rects, Buffer.concat(parts));
    }

    _paintStripe(x) {
        const w = x.w, buf = Buffer.alloc(w.w * w.h * 4, 0);
        for (let px = 0; px < w.w; px++) {
            const c = M_STRIPE[Math.min(2, Math.floor(px * 3 / w.w))];
            for (let py = 0; py < w.h; py++) c.forEach((v, i) => { buf[(py * w.w + px) * 4 + i] = v; });
        }
        this._blit(x, null, buf);
    }

    _paintScale(x) {
        const w = x.w, n = this._barMax(w) / 1000 + 1, red = this.setting('redline');
        const m = Buffer.alloc(w.w * w.h, 0), hot = Buffer.alloc(w.w * w.h, 0);
        for (let i = 0; i < n; i++) {
            const label = String(i);
            const lw = textRaster.measure(label, w.font, 0);
            const cx = i / (n - 1) * w.w;
            const left = Math.round(Math.max(0, Math.min(w.w - lw, cx - lw / 2)));
            const one = textRaster.mask(w.w, w.h, label, { font: w.font, x: left });
            const into = w.redFrom && i * 1000 >= red ? hot : m;
            for (let k = 0; k < m.length; k++) if (one[k] > into[k]) into[k] = one[k];
        }
        const buf = textRaster.tint(m, w.w, w.h, { color: color(this.theme, w.color || 'dim'), font: w.font });
        if (w.redFrom) {
            const hb = textRaster.tint(hot, w.w, w.h, { color: this.theme.hot, font: w.font });
            for (let k = 0; k < hot.length; k++) if (hot[k]) hb.copy(buf, k * 4, k * 4, k * 4 + 4);
        }
        this._blit(x, null, buf);
    }
}

function needleChanged(next, prev, eps) {
    if (!isNum(prev)) return true;
    if ((next === 0 && prev !== 0) || (next === 1 && prev !== 1)) return true;
    return Math.abs(next - prev) >= eps;
}
function pad2(n) { return n < 10 ? '0' + n : String(n); }
function mib(bytes) { return (bytes / 1048576).toFixed(1) + ' MiB'; }

module.exports = HudApp;
