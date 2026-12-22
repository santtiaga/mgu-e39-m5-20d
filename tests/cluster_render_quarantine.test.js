'use strict';

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { ClusterRender } = require('../shared/cluster_render_client');

function frameJson(obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const out = Buffer.alloc(5 + body.length);
    out.writeUInt32LE(body.length + 1, 0);
    out[4] = 0x4a;
    body.copy(out, 5);
    return out;
}

function parseFrames(buf, onMsg) {
    while (buf.length >= 5) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const type = buf[4];
        const body = buf.slice(5, 4 + len);
        buf = buf.slice(4 + len);
        onMsg(type, body);
    }
    return buf;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-quarantine-'));
const sockPath = path.join(dir, 'render.sock');
const received = [];
let serverSock = null;

const server = net.createServer((sock) => {
    serverSock = sock;
    let inbuf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
        inbuf = parseFrames(Buffer.concat([inbuf, chunk]), (type, body) => {
            if (type === 0x4a) {
                const msg = JSON.parse(body.toString('utf8'));
                received.push(msg);
                if (msg.op === 'hello') {
                    sock.write(frameJson({ ev: 'hello', proto: 1, backend: 'ramses', targets: 'panel' }));
                }
            } else {
                received.push({ op: 'binary', type: type, bytes: body.length });
            }
        });
    });
});

function cleanup(exitCode) {
    try { client.close(); } catch (e) {}
    try { server.close(); } catch (e) {}
    try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch (e) {}
    try { if (fs.existsSync(dir)) fs.rmdirSync(dir); } catch (e) {}
    if (exitCode) process.exitCode = exitCode;
}

const client = new ClusterRender('apex_dash_test', sockPath);
const quarantineEvents = [];
const fpsCapEvents = [];

client.on('quarantine', (reason) => quarantineEvents.push(reason));
client.on('fps_cap', (fps, app) => fpsCapEvents.push({ fps: fps, app: app }));

server.listen(sockPath, () => {
    client.connect();
});

client.once('ready', () => {
    const ref = client.effect({ target: 'panel', klass: 'content', z: 1, x: 0, y: 0, w: 64, h: 64, visible: true, fs: 'void main(){gl_FragColor=vec4(0.0);}' });
    const imgRef = client.image({ target: 'panel', klass: 'content', z: 2, x: 0, y: 0, w: 4, h: 4, iw: 4, ih: 4, visible: true });

    // 1. Test fps_cap event from cluster-render 0.9.x
    serverSock.write(frameJson({ ev: 'fps_cap', fps: 15, app: 'apex_dash_test' }));
    setTimeout(() => {
        try {
            assert.strictEqual(client.fpsCap, 15, 'fps_cap event updates client.fpsCap');
            assert.strictEqual(client.fpsCapApp, 'apex_dash_test');
            assert.deepStrictEqual(fpsCapEvents[0], { fps: 15, app: 'apex_dash_test' });

            // 2. Test quarantine event from cluster-render 0.9.x
            const beforeQuarantineCount = received.length;
            serverSock.write(frameJson({ ev: 'quarantine', reason: 'kombi reboot loop' }));

            setTimeout(() => {
                try {
                    assert.strictEqual(client.quarantine, 'kombi reboot loop');
                    assert.deepStrictEqual(quarantineEvents, ['kombi reboot loop']);

                    // Writes to uniforms/layers/pixels must be suppressed while quarantined
                    const countAtQuarantine = received.length;
                    client.uniform(ref, 'u_val', [0.5]);
                    client.pixels(imgRef, null, Buffer.alloc(4 * 4 * 4, 255));
                    // drop and status remain allowed for cleanup and diagnostics
                    client.drop(ref);
                    client.status();

                    setTimeout(() => {
                        try {
                            const sentAfter = received.slice(countAtQuarantine);
                            assert.strictEqual(sentAfter.some((m) => m.op === 'uniform'), false,
                                'uniform writes must be suppressed while quarantined');
                            assert.strictEqual(sentAfter.some((m) => m.op === 'binary'), false,
                                'pixel frame uploads must be suppressed while quarantined');
                            assert.strictEqual(sentAfter.some((m) => m.op === 'drop' && m.ref === ref), true,
                                'drop remains allowed while quarantined so app can release layers');
                            assert.strictEqual(sentAfter.some((m) => m.op === 'status'), true,
                                'status query remains allowed while quarantined');
                            assert.ok(beforeQuarantineCount >= 2);
                            client.close();
                            assert.strictEqual(client.quarantine, '', 'close clears transient quarantine on client');
                            assert.strictEqual(client.fpsCap, 0, 'close clears transient fps_cap on client');
                            console.log('cluster_render_quarantine: 0.9.x quarantine suppression and fps_cap handling passed');
                            cleanup(0);
                        } catch (err) {
                            console.error(err.stack || err);
                            cleanup(1);
                        }
                    }, 80);
                } catch (err) {
                    console.error(err.stack || err);
                    cleanup(1);
                }
            }, 80);
        } catch (err) {
            console.error(err.stack || err);
            cleanup(1);
        }
    }, 80);
});
