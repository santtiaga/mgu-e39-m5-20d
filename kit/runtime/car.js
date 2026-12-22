'use strict';
/**
 * car.js - the common driving signals, scaled, with demo fallback.
 *
 *   const car = new Car(ctx, ['rpm', 'speed', 'accel', 'temps', 'gear', 'torque'], extra);
 *   extra (optional) = { iface: { field: fn } }, more fields on the same watches (one proxy per interface);
 *   a "$pollMs" number in an interface's object re-reads its fields that often (for fields the car never notifies)
 *   car.setRedline(rpm) -> the demo drive revs to this rpm (default 7000)
 *   car.data()      -> { rpm, speed, gLong, gLat, coolant, oil, gear, torque, demo }
 *   car.onSample(fn)-> fn(data, tMs) on every new speed/rpm/accel sample (also in demo, 20 Hz)
 *
 * Scalings are BMW's own (M Laptimer TypeConverters); an app's app.json
 * "config.scaling" entries override them. The app's app.json "signals" must
 * list the interfaces (see SIGNALS below for the exact entries).
 * Demo: setting "demo" = auto (until the car answers) / on / off.
 * data().stage = the selector position 'P' / 'R' / 'N' / 'D' (gearbox signal), else undefined.
 * data().condition = BMW's vehicle state number ('condition' group; 10 = drive-ready), else undefined.
 * data().conditionKnown = false until a recognised state arrives, and again on no-value or provider loss.
 */
const Sim = require('./sim');

const SCALE = {
    rpm: { factor: 0.25, offset: 0, invalid: 65535 },
    speed: { factor: 0.015625, offset: 0, invalid: 65535 },
    accel: { factor: 0.002, offset: -65, invalid: 65535 },
    temp: { factor: 1, offset: -48, invalid: 255 },
    // 12 bit, 0.5 Nm per bit with 0 Nm at raw 2047 (negative = engine braking), 4095 = 'no value'
    torque: { factor: 0.5, offset: -1023.5, invalid: 65535, invalidFrom: 4095 },
};
const GEARS = { G1: 1, G2: 2, G3: 3, G4: 4, G5: 5, G6: 6, G7: 7, G8: 8, G9: 9, G10: 10, R: -1, N_OR_P: 0 };
// the binding may hand enums over as names or as wire numbers (G1 = 3 ... G10 = 12, R = 1, N_OR_P = 2)
const gearOf = (x) => (typeof x === 'number' ? (x >= 3 && x <= 12 ? x - 2 : x === 1 ? -1 : x === 2 ? 0 : undefined) : GEARS[x]);
// selector position (statusActualStageDrive): names or wire numbers (P = 1, R = 2, N = 3, D = 4);
// the gear field alone can't tell P from N (both N_OR_P)
const STAGES = { P: 'P', R: 'R', N: 'N', D: 'D', 1: 'P', 2: 'R', 3: 'N', 4: 'D' };
const stageOf = (x) => STAGES[x];
/**
 * The shifter programme (D / S / M) from the gearbox status, when the car puts one there: field names differ
 * between cars, so every selector-like field is looked at, enum names or on/off flags (after
 * cauliflowermossgrape's car_vitals, MIT). 'D' when nothing says S or M.
 */
function programOf(o) {
    for (const k of Object.keys(o || {})) {
        if (k === 'statusActualGearDrive' || /StageDrive/.test(k) || !/select|lever|position|program|mode|range|manual|sport|tip/i.test(k)) continue;
        const v = o[k];
        if (v === true || v === 1) { if (/manual|tip/i.test(k)) return 'M'; if (/sport/i.test(k)) return 'S'; continue; }
        const x = String(v).toUpperCase();
        if (/NOT|INACTIVE|INVALID|SIGNAL|UNKNOWN|OFF|NO_/.test(x)) continue;
        if (/MANU|TIPP|^M$|^M_|_M$|^M\d/.test(x)) return 'M';
        if (/SPORT|^S$|_S$|^DS$/.test(x)) return 'S';
    }
    return 'D';
}
// VehicleCondition.statusConditionVehicle (BMW's vehicle state): names or wire numbers -> number.
// 5 = WOHNEN (living, no ignition), 7 = PRUEFEN_ANALYSE_DIAGNOSE (ignition on), 8 = drive
// readiness starting, 10 = FAHREN (drive-ready / READY, also with the engine off on a hybrid),
// 12 = drive readiness ending; 15 = no value.
const CONDITIONS = { PARKEN_BN_NIO: 1, PARKEN_BN_IO: 2, STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG: 3, WOHNEN: 5,
    PRUEFEN_ANALYSE_DIAGNOSE: 7, FAHRBEREITSCHAFT_HERSTELLEN: 8, FAHREN: 10, FAHRBEREITSCHAFT_BEENDEN: 12 };
const VALID_CONDITIONS = [1, 2, 3, 5, 7, 8, 10, 12];
const conditionOf = (x) => { const n = typeof x === 'number' ? x : CONDITIONS[x]; return VALID_CONDITIONS.indexOf(n) >= 0 ? n : undefined; };

// On the B47 MHEV the engine-speed signal can remain near 160 rpm after the ICE has stopped.
// Apply the configured floor to the scaled rpm, not the raw SOME/IP value.
function engineRpm(value, stoppedRpm) {
    return typeof value === 'number' && typeof stoppedRpm === 'number' && stoppedRpm > 0 && value < stoppedRpm ? 0 : value;
}

// A quiet torque signal must not be paired with newer RPM/speed samples.
// Redline uses 300 ms for learning and 2 s for a displayed readout; keep the
// same 2 s live-data validity window here.
function freshTorque(value, at, now, maxAge) {
    const age = now - at;
    return typeof value === 'number' && isFinite(value) && typeof at === 'number' &&
        at > 0 && age >= 0 && age <= (maxAge || 2000) ? value : null;
}
/**
 * DataPowerTrain2.statusGearSelectionDrive: P / R / N and the engaged gear in one enum, names or
 * wire numbers (N = 1, R = 2, P = 3, NP = 4, _1 = 5 ... _9 = 13) -> { stage, gear } or undefined.
 * Some cars never send statusGearboxDrive; this field comes in another event group.
 */
function selectionOf(x) {
    const n = typeof x === 'number' ? x : { N: 1, R: 2, P: 3, NP: 4 }[x] || (/^_\d$/.test(String(x)) ? 4 + Number(String(x).slice(1)) : undefined);
    if (n === 1) return { stage: 'N', gear: 0 };
    if (n === 2) return { stage: 'R', gear: -1 };
    if (n === 3) return { stage: 'P', gear: 0 };
    if (n === 4) return { stage: undefined, gear: 0 };              // N or P, not told apart
    if (n >= 5 && n <= 13) return { stage: 'D', gear: n - 4 };
    return undefined;                                               // initialising / invalid
}

// app.json "signals" entries per group (copy into the app)
const SIGNALS = {
    rpm: ['de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2'],
    temps: ['de.bmw.infotainment.vehicle.CDS', 'statusEngineTemperature'],
    speed: ['de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2'],
    accel: ['de.bmw.infotainment.vehicle.CDS2', 'statusLongitudinalAccelerationMassCenter', 'statusLateralAccelerationMassCenter'],
    gear: ['de.bmw.infrastructure.VehicleInformation', 'statusGearboxDrive', 'DataPowerTrain2'],
    torque: ['de.bmw.infotainment.drivingexcitement.FES', 'statusActualValueTorque2'],
    condition: ['de.bmw.infrastructure.VehicleCondition', 'VehicleCondition', 'vehicleConditionNoCrc'],
};

/**
 * Learns the gearbox from rpm/speed ratios (one cluster per gear) so a gear
 * can be shown even when the car doesn't publish statusGearboxDrive.
 */
class GearGuess {
    constructor() { this.cl = []; }
    feed(rpm, kmh) {
        if (!(rpm > 1100 && kmh > 8)) return null;
        const k = rpm / kmh;
        let c = this.cl.find((x) => Math.abs(x.k - k) / x.k < 0.05);
        if (!c) { if (this.cl.length > 24) this.cl.sort((a, b) => b.n - a.n).pop(); c = { k, n: 0 }; this.cl.push(c); }
        c.n++; c.k += (k - c.k) / Math.min(c.n, 50);
        const gears = this.cl.filter((x) => x.n > 30).sort((a, b) => b.k - a.k);
        const i = gears.findIndex((x) => Math.abs(x.k - k) / x.k < 0.05);
        return i < 0 ? null : i + 1;
    }
}

class Car {
    constructor(ctx, groups, extra) {
        this.ctx = ctx; this.log = ctx.log;
        const over = (ctx.spec.config && ctx.spec.config.scaling) || {};
        this.S = Object.assign({}, SCALE, over);
        this.live = { conditionKnown: false }; this.lastCar = 0; this.listeners = [];
        this.sim = new Sim(); this.simData = this.sim.sample();
        this.demoActive = false; this.guess = new GearGuess();
        this.stopped = false; this.simTimer = null; this.subs = []; this.watchPromises = [];
        const engineStoppedRpm = ctx.spec.config && ctx.spec.config.engine && ctx.spec.config.engine.stoppedRpm;
        const sc = (k, raw) => {
            const c = this.S[k];
            if (!c || raw === undefined || raw === null || raw === c.invalid || (c.invalidFrom !== undefined && raw >= c.invalidFrom)) return null;
            return raw * c.factor + (c.offset || 0);
        };
        const put = (k, v, tick) => {
            if (v === undefined) return;
            if (v === null || (typeof v === 'number' && !isFinite(v))) {
                if (this.live[k] !== null) {
                    this.live[k] = null;
                    if (tick && !this.demoActive) this._emit(this.live, Date.now());
                }
                return;
            }
            this.live[k] = v; this.lastCar = Date.now();
            // learned gear while driving; nothing at a standstill - the guess can't tell P, N or D
            // there, and "N" shown in park or in D was wrong
            if (k === 'rpm' || k === 'speed') { const g = this.guess.feed(this.live.rpm, this.live.speed); if (g !== null || this.live.speed < 3) this.guessed = this.live.speed < 3 ? undefined : g; }
            if (tick && !this.demoActive) this._emit(this.live, this.lastCar);
        };
        const watches = {};
        const add = (iface, field, fn) => { (watches[iface] = watches[iface] || {})[field] = fn; };
        if (groups.includes('rpm')) add('de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2', (v) => put('rpm', engineRpm(sc('rpm', v.actualValueRPMEngineCrankshaft), engineStoppedRpm), true));
        if (groups.includes('temps')) add('de.bmw.infotainment.vehicle.CDS', 'statusEngineTemperature', (v) => { put('coolant', sc('temp', v.temperatureEngineDrive)); put('oil', sc('temp', v.temperatureEngineOilDrive)); });
        if (groups.includes('speed')) add('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', (v) => put('speed', sc('speed', v.speedVehicleCentreOfGravity), true));
        if (groups.includes('accel')) {
            add('de.bmw.infotainment.vehicle.CDS2', 'statusLongitudinalAccelerationMassCenter', (v) => { const a = sc('accel', v.longitudinalAccelerationCentreOfGravity); put('gLong', a === null ? null : a / 9.80665, true); });
            add('de.bmw.infotainment.vehicle.CDS2', 'statusLateralAccelerationMassCenter', (v) => { const a = sc('accel', v.lateralAccelerationCentreOfGravity); put('gLat', a === null ? null : a / 9.80665); });
        }
        if (groups.includes('gear')) {
            add('de.bmw.infrastructure.VehicleInformation', 'statusGearboxDrive', (v) => {
                const g = gearOf(v.statusActualGearDrive), s = stageOf(v.statusActualStageDrive);
                if (s !== undefined) put('stage', s);
                put('program', programOf(v));
                if (g !== undefined) put('gear', g);
            });
            const selSeen = [];
            add('de.bmw.infrastructure.VehicleInformation', 'DataPowerTrain2', (v) => {
                const raw = v && v.statusGearSelectionDrive, sel = selectionOf(raw);
                if (selSeen.length < 12 && selSeen.indexOf(String(raw)) < 0) { selSeen.push(String(raw)); this.log.info('gear selection: ' + JSON.stringify(raw)); }
                if (!sel) return;
                if (sel.stage !== undefined) put('stage', sel.stage);
                put('gear', sel.gear);
            });
        }
        const condSeen = [];
        if (groups.includes('condition')) {
            const onVehicleCondition = (v) => {
                const raw = v && v.statusConditionVehicle, n = conditionOf(raw);
                if (raw === undefined || raw === null) return;
                // An explicit no-value enum still proves the live provider answered;
                // do not let demo=auto replace unknown live vehicle state with a fake drive.
                this.lastCar = Date.now();
                if (condSeen.length < 16 && condSeen.indexOf(String(raw)) < 0) {
                    condSeen.push(String(raw));
                    this.log.info('vehicle state: ' + JSON.stringify(raw) + (n === undefined ? ' (not known)' : ''));
                }
                const wasKnown = this.live.conditionKnown;
                const previous = this.live.condition;
                this.live.conditionKnown = n !== undefined;
                if (n !== undefined) {
                    // Vehicle state changes must reach the HUD immediately: the
                    // shutdown gate cannot wait for the next RPM/speed sample.
                    if (previous !== n || !wasKnown) put('condition', n, true);
                } else if (wasKnown && !this.demoActive) {
                    // An explicit no-value state (e.g. 15) must close the gate
                    // immediately, even if the drivetrain signals are quiet.
                    this._emit(this.live, Date.now());
                }
            };
            add('de.bmw.infrastructure.VehicleCondition', 'VehicleCondition', onVehicleCondition);
            add('de.bmw.infrastructure.VehicleCondition', 'vehicleConditionNoCrc', onVehicleCondition);
        }
        // negative torque (engine braking while the rpm falls) counts as 0
        if (groups.includes('torque')) add('de.bmw.infotainment.drivingexcitement.FES', 'statusActualValueTorque2', (v) => {
            const tq = sc('torque', v && v.actualValueTorqueCrankshaft);
            if (tq === null) {
                this.live.torqueAt = 0;
                put('torque', null);
            } else {
                this.live.torqueAt = Date.now();
                put('torque', Math.max(0, tq));
            }
        });
        // extra[iface].$pollMs: re-read that interface's fields that often (signals.js), for fields the car never notifies
        const pollMs = {};
        Object.keys(extra || {}).forEach((iface) => Object.keys(extra[iface]).forEach((f) => { if (f === '$pollMs') pollMs[iface] = extra[iface][f]; else add(iface, f, extra[iface][f]); }));
        // a parked car sends nothing new for minutes (fields are notified on change), so "no data for
        // a while" doesn't mean "no car": once a signal's provider is there, stay on live data
        this.t0 = Date.now();
        Object.keys(watches).forEach((iface) => {
            const watchOptions = {};
            if (pollMs[iface]) watchOptions.pollMs = pollMs[iface];
            if (iface === 'de.bmw.infrastructure.VehicleCondition') {
                watchOptions.onAvailability = (available) => {
                    if (this.stopped || available || !this.live.conditionKnown) return;
                    this.live.conditionKnown = false;
                    this.log.warn('VehicleCondition provider unavailable; live vehicle state is unknown');
                    if (!this.demoActive) this._emit(this.live, Date.now());
                };
            }
            const pending = ctx.signals.watch(iface, '1', watches[iface], this.log,
                Object.keys(watchOptions).length ? watchOptions : undefined)
                .then((s) => {
                    if (this.stopped) { if (s && s.shutdown) return s.shutdown(); return; }
                    this.subs.push(s);
                    if (iface === 'de.bmw.infrastructure.VehicleCondition' && s && s.availabilityMonitored === false) {
                        this.log.warn('VehicleCondition provider availability cannot be monitored by this SOME/IP binding');
                    }
                    this.log.info('signal ' + iface.split('.').pop() + (s.error ? ' error: ' + s.error : ' subscribed'));
                });
            this.watchPromises.push(pending);
        });

        // demo feed (20 Hz) - also keeps the sim warm so switching is seamless. On a busy or
        // slow CPU the timer fires late; replay every missed 50 ms step (up to 3 s) with its own
        // timestamp, so timers, dyno and brake maths see the same data on any machine.
        let simT = Date.now();
        this.simTimer = setInterval(() => {
            if (this.stopped) return;
            const now = Date.now();
            if (now - simT > 3000) simT = now - 3000;
            const d = this._wantDemo();
            if (d !== this.demoActive) { this.demoActive = d; this.log.info(d ? 'demo data on' : 'live car data'); this.listeners.forEach((l) => l.reset && l.reset()); }
            while (simT + 50 <= now) {
                simT += 50;
                this.simData = this.sim.sample(simT);
                if (d) this._emit(this.simData, simT);
            }
        }, 50);
    }

    /** Has the car answered: a value arrived, or a signal's provider is available. */
    carPresent() { return this.lastCar > 0 || this.subs.some((s) => s.available); }

    _wantDemo() {
        const m = this.ctx.settings.get('demo');
        const panelTarget = this.ctx.spec && this.ctx.spec.config && this.ctx.spec.config.target === 'panel';
        // Never replace an instrument panel with a simulated drive just because
        // its live providers are absent. Manual demo=on remains available.
        return m === 'on' || (m !== 'off' && !panelTarget && !this.carPresent() && Date.now() - this.t0 > 5000);
    }

    data() {
        const src = this.demoActive ? this.simData : this.live;
        const d = Object.assign({}, src, { demo: this.demoActive });
        if (!this.demoActive) d.torque = freshTorque(d.torque, d.torqueAt, Date.now());
        if (d.gear === undefined && !this.demoActive) { d.gear = this.guessed; d.gearGuessed = true; }
        return d;
    }

    /** Stop timers and release every SOME/IP subscription owned by this reader. */
    stop() {
        if (this.stopped) return;
        this.stopped = true;
        if (this.simTimer) clearInterval(this.simTimer);
        this.simTimer = null;
        this.subs.forEach((s) => { try { if (s && s.shutdown) s.shutdown(); } catch (e) { this.log.warn('signal shutdown: ' + e); } });
        this.subs.length = 0;
        this.listeners.length = 0;
    }

    /** fn(data, tMs) per sample; fn.reset() (optional) when the source switches live<->demo. */
    onSample(fn, reset) { this.listeners.push({ fn, reset }); }
    /** The demo drive's rev limit (the app's redline). */
    setRedline(rpm) { this.sim.setRedline(rpm); }

    _emit(d, t) {
        const data = Object.assign({}, d, { demo: this.demoActive });
        if (!this.demoActive) data.torque = freshTorque(data.torque, data.torqueAt, Date.now());
        this.listeners.forEach((l) => { try { l.fn(data, t); } catch (e) { this.log.warn('sample: ' + e); } });
    }
}

Car.SIGNALS = SIGNALS;
Car.GearGuess = GearGuess;
Car.selectionOf = selectionOf;
Car.conditionOf = conditionOf;
Car.engineRpm = engineRpm;
Car.freshTorque = freshTorque;
module.exports = Car;
