'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

// Resolve ./kit/* to kit/runtime/* for direct source-tree testing of shared/hud.js.
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain) {
    if (request.indexOf('./kit/') === 0 && parent && parent.filename.indexOf(path.sep + 'shared' + path.sep) >= 0) {
        return path.resolve(__dirname, '../kit/runtime', request.slice(6) + '.js');
    }
    return originalResolve.call(this, request, parent, isMain);
};

const shaders = require('../shared/shaders');
const Layouts = require('../shared/layouts');
const HudApp = require('../shared/hud');

Module._resolveFilename = originalResolve;

const ROOT = path.resolve(__dirname, '..');
const LAYOUT_DIR = path.join(ROOT, 'apps/apex_dash/hud/layouts');
const FONT_DIR = path.join(ROOT, 'apps/apex_dash/hud/fonts');
const APP_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/apex_dash/app.json'), 'utf8'));
const MODULAR_SHADERS = [
    'e39panel', 'e39dial_fuel', 'e39dial_coolant', 'e39dial_speed', 'e39dial_tach',
    'e39indicators', 'e39strip', 'e39needle_speed', 'e39needle_tach', 'e39needle_side',
];

// 1. Verify debug layouts are removed and only E39 M5 V2 Day/Night remain.
const layoutFiles = fs.readdirSync(LAYOUT_DIR).filter((f) => f.indexOf('.json') === f.length - 5).sort();
assert.deepStrictEqual(layoutFiles, ['e39_m5_v2.json', 'e39_m5_v2_night.json'],
    'only e39_m5_v2 Day and Night layouts should ship in apps/apex_dash/hud/layouts');
assert.strictEqual(fs.existsSync(path.join(ROOT, 'shared/e39_background.js')), false,
    'debug-only shared/e39_background.js must be removed');
assert.strictEqual(APP_JSON.shared.indexOf('e39_background.js'), -1,
    'app.json shared list must not include removed e39_background.js');

// 2. Verify app.json manifest settings & VehicleCondition NoCrc signal.
assert.strictEqual(APP_JSON.signals['de.bmw.infrastructure.VehicleCondition'].vehicleConditionNoCrc, 's',
    'app.json must subscribe to vehicleConditionNoCrc');
['hudLayout', 'inComfort', 'inSport', 'inEco'].forEach((key) => {
    const s = APP_JSON.settings.find((item) => item.key === key);
    assert.ok(s, 'setting ' + key + ' must exist');
    const opts = s.options.map((o) => o[0]).sort();
    assert.deepStrictEqual(opts, ['e39_m5_v2', 'e39_m5_v2_night', 'off'],
        'setting ' + key + ' must expose only E39 V2 Day/Night and Off');
    assert.ok(s.reset >= 2, 'setting ' + key + ' must auto-reset saved legacy/debug choices on upgrade');
});

// 3. Static GLSL ES 1.00 / KOMBI RAMSES GPU safety audit across all 10 modular shaders.
assert.strictEqual(shaders.e39dash, undefined, 'monolithic e39dash shader must be removed');
assert.strictEqual(shaders.e39needles, undefined, 'monolithic e39needles shader must be removed');
MODULAR_SHADERS.forEach((name) => {
    const src = shaders[name];
    assert.strictEqual(typeof src, 'string', 'shader ' + name + ' must be exported');
    assert.ok(src.length <= 16000, 'shader ' + name + ' exceeds 16 KB (' + src.length + ' B)');
    assert.strictEqual(/\bfor\s*\(/.test(src), false, 'shader ' + name + ' must contain zero for-loops');
    assert.strictEqual(/\bwhile\s*\(/.test(src), false, 'shader ' + name + ' must contain zero while-loops');
    assert.strictEqual(/\bpow\s*\(/.test(src), false, 'shader ' + name + ' must avoid pow() undefined-at-zero behavior');
    assert.strictEqual(/\bnormalize\s*\(/.test(src), false, 'shader ' + name + ' must avoid unsafe normalize(vec(0))');
    const opens = (src.match(/\{/g) || []).length;
    const closes = (src.match(/\}/g) || []).length;
    assert.strictEqual(opens, closes, 'shader ' + name + ' must have balanced braces');
});

// 4. Validate both layouts against Layouts schema, RAMSES bounds, layer budget, and pixel budget.
const layouts = new Layouts(ROOT, { info: function () {}, warn: function () {}, error: function () {} }, [1920, 720]);
const fakeHud = Object.create(HudApp.prototype);
fakeHud.size = [1920, 720];

const fontFiles = new Set(fs.readdirSync(FONT_DIR));
const usedFonts = new Set();
layoutFiles.forEach((file) => {
    const data = JSON.parse(fs.readFileSync(path.join(LAYOUT_DIR, file), 'utf8'));
    layouts._validate(data, file);

    // Every widget must stay strictly above BMW STRIP_Y (646) and never use overlay class.
    data.widgets.forEach((w) => {
        assert.ok(w.y + w.h <= 646, file + ' widget ' + w.id + ' exceeds STRIP_Y (y+h=' + (w.y + w.h) + ')');
        assert.notStrictEqual(w.class, 'overlay', file + ' widget ' + w.id + ' must not use overlay class');
        if (w.font) {
            assert.ok(fontFiles.has(w.font + '.json'),
                file + ' widget ' + w.id + ' references missing font ' + w.font);
            usedFonts.add(w.font + '.json');
        }
    });

    // Verify speedometer calibration fix (240 km/h dial scale matches speedMax: 240).
    const speedNeedle = data.widgets.find((w) => w.id === 'e39_needle_speed');
    assert.ok(speedNeedle, file + ' must include e39_needle_speed');
    assert.strictEqual(speedNeedle.speedMax, 240, file + ' speed needle must calibrate to 240 km/h scale');

    // Verify layer packing stays strictly within 8 layers per connection and <= 3 MiB pixel memory.
    const area = 1920 * 720;
    let maxPx = Math.floor(area / 4);
    let plan = fakeHud._plan(data.widgets, maxPx);
    while (fakeHud._connCounts(plan).some((k) => k > 8) && maxPx !== Infinity) {
        maxPx = maxPx * 2 >= area ? Infinity : maxPx * 2;
        plan = fakeHud._plan(data.widgets, maxPx);
    }
    const counts = fakeHud._connCounts(plan);
    assert.deepStrictEqual(counts, [8, 8], file + ' must pack into [8, 8] layers across 2 connections');
    let pixelBytes = 0;
    plan.forEach((e) => { if (e.kind === 'sheet') pixelBytes += e.w * e.h * 8; });
    assert.ok(pixelBytes <= 3 * 1024 * 1024, file + ' pixel memory must stay <= 3 MiB (got ' + pixelBytes + ')');
});

// 5. Verify _blit() straight-alpha src-over compositing preserves overlapping static glyphs.
{
    const sheet = { x: 0, y: 0, w: 4, h: 4, buf: Buffer.alloc(4 * 4 * 4, 0), ref: 1, c: { pixels: function () {} } };
    const w1 = { x: 0, y: 0, w: 4, h: 4 };
    const w2 = { x: 0, y: 0, w: 4, h: 4 };
    const px1 = Buffer.alloc(4 * 4 * 4, 0);
    // Pixel (0,0): opaque red from widget 1
    px1[0] = 255; px1[1] = 0; px1[2] = 0; px1[3] = 255;
    // Pixel (1,0): semi-transparent blue (a=128) from widget 1
    px1[4] = 0; px1[5] = 0; px1[6] = 255; px1[7] = 128;

    const px2 = Buffer.alloc(4 * 4 * 4, 0);
    // Pixel (0,0): transparent padding in widget 2 must NOT erase widget 1's red pixel!
    // Pixel (1,0): semi-transparent green (a=128) over widget 1's blue
    px2[4] = 0; px2[5] = 255; px2[6] = 0; px2[7] = 128;

    fakeHud._blit({ w: w1, sheet: sheet }, null, px1);
    fakeHud._blit({ w: w2, sheet: sheet }, null, px2);

    assert.strictEqual(sheet.buf[0], 255, 'transparent padding of second widget must preserve first widget R');
    assert.strictEqual(sheet.buf[3], 255, 'transparent padding of second widget must preserve first widget A');
    assert.ok(sheet.buf[5] > 150 && sheet.buf[6] > 70 && sheet.buf[7] > 180,
        'overlapping semi-transparent pixels must alpha-blend src-over');
}

// 6. Verify deadband uniform suppression keeps steady-state uniform traffic at 0 Hz and snaps cleanly to 0/1.
{
    const uniforms = [];
    const mockClient = { uniform: function (ref, name, val) { uniforms.push({ ref: ref, name: name, val: val }); } };
    const stub = Object.create(HudApp.prototype);
    let fakeData = { speed: 100, rpm: 2000, oil: 90, coolant: 90, fuel: 0.5, stage: 'D', gear: 4, demo: false };
    stub._data = function () { return fakeData; };
    stub._raw = function (k) { return fakeData[k]; };
    stub._e39Sweep = function () { return 0; };
    stub.needleMotion = { value: function (k, v) { return v; } };
    stub.setting = function (k) { return k === 'redline' ? 5000 : 'auto'; };

    const spd = { w: { id: 'e39_needle_speed', type: 'e39needle_speed', speedMax: 240 }, ref: 10, c: mockClient, last: null };
    stub._update(spd, 1000, true);
    assert.strictEqual(uniforms.length, 1, 'initial force update sends u_val');

    // Tiny sub-deadband jitter (< 0.001 * 240 = 0.24 km/h) must emit ZERO uniforms.
    fakeData.speed = 100.1;
    stub._update(spd, 1033, false);
    assert.strictEqual(uniforms.length, 1, 'sub-deadband speed jitter must send zero uniforms');

    // Exact snap to 0 must always transmit even if previous value was within 0.001 of 0.
    fakeData.speed = 0.1;
    stub._update(spd, 1066, false);
    const beforeZero = uniforms.length;
    fakeData.speed = 0;
    stub._update(spd, 1099, false);
    assert.strictEqual(uniforms.length, beforeZero + 1, 'snapping to exact 0 must transmit');
    assert.deepStrictEqual(uniforms[uniforms.length - 1].val, [0]);

    // Static e39panel must emit zero uniforms on _update().
    const panel = { w: { id: 'e39_panel', type: 'e39panel' }, ref: 1, c: mockClient, last: null };
    const beforePanel = uniforms.length;
    stub._update(panel, 1132, false);
    assert.strictEqual(uniforms.length, beforePanel, 'static e39panel emits 0 Hz uniforms');

    // Tachometer LEDs stay 0 Hz below 4101 RPM and step discretely 1..11 above 4101 RPM.
    const tach = { w: { id: 'e39_dial_tach', type: 'e39dial_tach' }, ref: 5, c: mockClient, last: null };
    stub._update(tach, 1200, true);
    assert.deepStrictEqual(uniforms[uniforms.length - 1].val, [0]);
    const beforeTach = uniforms.length;
    fakeData.rpm = 3800;
    stub._update(tach, 1233, false);
    assert.strictEqual(uniforms.length, beforeTach, 'tach LEDs emit 0 Hz below 4101 RPM');
    fakeData.rpm = 4101;
    stub._update(tach, 1266, false);
    assert.deepStrictEqual(uniforms[uniforms.length - 1].val, [1]);
    fakeData.rpm = 5101;
    stub._update(tach, 1299, false);
    assert.deepStrictEqual(uniforms[uniforms.length - 1].val, [11]);
}

console.log('e39_v2_safety: modular shaders, layout budgets, alpha compositing, deadband suppression passed');
