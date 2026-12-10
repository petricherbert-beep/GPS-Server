import express from 'express';
import http from 'http';
import cors from 'cors';
import { Server } from 'socket.io';
import bodyParser from 'body-parser';
import fs from 'fs/promises';
import admin from 'firebase-admin';
import protobuf from 'protobufjs';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import compression from 'compression';
import multer from 'multer';

/**
 * 🔥 V374: Structural Stability & Contract Hardening
 * - Persistence Migration (camelCase to snake_case) on startup with immediate write.
 * - Smart Merging: Only update provided fields; protect name/fcm_token from null overwrite.
 * - Socket.IO camelCase Contract: Restored for client compatibility.
 * - Alarm Semantics: Siren for target, Notification for remote devices.
 * - Robust gRPC: Proper error status (UNAUTHENTICATED) and identity checks.
 */

process.on("uncaughtException", (err) => { console.error("💥 UNCAUGHT EXCEPTION:", err); });
process.on("unhandledRejection", (err) => { console.error("💥 UNHANDLED REJECTION:", err); });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const API_KEY = (process.env.API_KEY || "test").trim();
const PORT = process.env.PORT || 3000;
const GRPC_PORT = process.env.GRPC_PORT || 50051;
const DATA_FILE = path.join(__dirname, 'devices.json');
const GEOFENCE_FILE = path.join(__dirname, 'geofences.json');
const TELEMETRY_DIR = path.join(__dirname, 'telemetry');
const LOG_DIR = path.join(__dirname, 'server_logs');
const TELEMETRY_RETENTION_MS = 24 * 60 * 60 * 1000;
const TELEMETRY_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const POSITION_MAX_FIX_AGE_MS = 60 * 1000;
const POSITION_MAX_FUTURE_SKEW_MS = 10 * 1000;
const POSITION_MAX_ACCURACY_METERS = 60;

await fs.mkdir(TELEMETRY_DIR, { recursive: true }).catch(() => {});
await fs.mkdir(LOG_DIR, { recursive: true }).catch(() => {});

let devices = {};
let geofences = {};
let firebaseReady = false;
const grpcStreams = new Map();
const logFileLocks = new Map();
const pendingBreakLockCommands = new Map();
let telemetryCleanupPromise = null;

// --- PROTOBUF ---
const PROTO_PATH = path.join(__dirname, 'tracking.proto');
const packageDefinition = protoLoader.loadSync(PROTO_PATH, { keepCase: true, longs: Number, enums: String, defaults: false, oneofs: true });
const trackingProto = grpc.loadPackageDefinition(packageDefinition).tracking;
const root = protobuf.parse(await fs.readFile(PROTO_PATH, 'utf8')).root;

const LocationUpdateProto = root.lookupType("tracking.LocationUpdateProto");
const DeviceLocationProto = root.lookupType("tracking.DeviceLocationProto");
const LocationBatchProto = root.lookupType("tracking.LocationBatchProto");
const TrackingEventProto = root.lookupType("tracking.TrackingEvent");

// --- HELPERS ---
function normalizeId(id) { return id ? id.trim().toLowerCase() : null; }
function hasValue(v) { return v !== undefined && v !== null && v !== ''; }

function robustBool(v) {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return v.toLowerCase() === 'true';
    return Number(v) === 1;
}

async function withLogFileLock(id, operation) {
    const previous = logFileLocks.get(id) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    logFileLocks.set(id, current);
    await previous;
    try {
        return await operation();
    } finally {
        release();
        if (logFileLocks.get(id) === current) logFileLocks.delete(id);
    }
}

async function cleanupTelemetryData() {
    if (telemetryCleanupPromise) return telemetryCleanupPromise;
    telemetryCleanupPromise = (async () => {
        const cutoff = Date.now() - TELEMETRY_RETENTION_MS;
        let deletedFiles = 0;
        let removedLogEntries = 0;

        const telemetryFiles = await fs.readdir(TELEMETRY_DIR, { withFileTypes: true });
        for (const entry of telemetryFiles) {
            if (!entry.isFile() || !/^telemetry_[a-z0-9_-]+_\d+\.bin$/i.test(entry.name)) continue;
            const file = path.join(TELEMETRY_DIR, entry.name);
            try {
                const stat = await fs.stat(file);
                if (stat.mtimeMs < cutoff) {
                    await fs.unlink(file);
                    deletedFiles++;
                }
            } catch (e) {
                if (e.code !== 'ENOENT') console.error(`Telemetry file cleanup failed for ${entry.name}:`, e.message);
            }
        }

        const logFiles = await fs.readdir(LOG_DIR, { withFileTypes: true });
        for (const entry of logFiles) {
            if (!entry.isFile() || !/^[a-z0-9_-]{1,128}\.jsonl$/i.test(entry.name)) continue;
            const id = entry.name.slice(0, -'.jsonl'.length);
            const file = path.join(LOG_DIR, entry.name);
            try {
                const removed = await withLogFileLock(id, async () => {
                    const content = await fs.readFile(file, 'utf8');
                    const lines = content.split('\n').filter(Boolean);
                    const retained = [];
                    let removedCount = 0;
                    for (const line of lines) {
                        try {
                            const log = JSON.parse(line);
                            const timestamp = Number(log.received_at ?? log.ts);
                            if (Number.isFinite(timestamp) && timestamp >= cutoff) retained.push(line);
                            else removedCount++;
                        } catch (e) {
                            console.error(`Malformed telemetry log retained in ${entry.name}:`, e.message);
                            retained.push(line);
                        }
                    }

                    if (removedCount > 0) {
                        if (retained.length === 0) {
                            await fs.unlink(file);
                        } else {
                            const temporaryFile = `${file}.${process.pid}.tmp`;
                            try {
                                await fs.writeFile(temporaryFile, `${retained.join('\n')}\n`);
                                await fs.rename(temporaryFile, file);
                            } finally {
                                await fs.unlink(temporaryFile).catch(e => {
                                    if (e.code !== 'ENOENT') throw e;
                                });
                            }
                        }
                    }
                    return removedCount;
                });
                removedLogEntries += removed;
            } catch (e) {
                if (e.code !== 'ENOENT') console.error(`Telemetry log cleanup failed for ${entry.name}:`, e.message);
            }
        }

        console.log(`Telemetry retention cleanup: removed ${removedLogEntries} log entries and ${deletedFiles} binary files.`);
    })().finally(() => {
        telemetryCleanupPromise = null;
    });
    return telemetryCleanupPromise;
}

async function saveDevices() {
    try { await fs.writeFile(DATA_FILE, JSON.stringify(devices, null, 2)); }
    catch(e) { console.error("Failed to save devices:", e.message); }
}

/**
 * Maps internal snake_case storage to camelCase for Socket.IO clients.
 */
function toClientDevice(d = {}) {
    return {
        deviceId: d.device_id || "",
        name: d.name || "",
        lat: Number(d.lat ?? 0),
        lon: Number(d.lon ?? 0),
        battery: d.battery,
        alarmActive: !!d.alarm_active,
        isLocked: !!d.is_locked,
        isWifiLocked: !!d.is_wifi_locked,
        isWatched: !!d.is_watched,
        fcmToken: d.fcm_token || "",
        geofenceEvent: d.geofence_event || "",
        motionState: d.motion_state || "STILL",
        sats: d.sats,
        snappedLat: d.snapped_lat,
        snappedLon: d.snapped_lon,
        visualLat: d.visual_lat,
        visualLon: d.visual_lon,
        offline: !!d.offline,
        status: d.status || "online",
        watcherName: d.watcher_name || "",
        ssid: d.ssid || "",
        isAwake: !!d.is_awake,
        pointId: d.point_id || "",
        intermediateCoords: Array.isArray(d.intermediate_coords) ? d.intermediate_coords : [],
        color: d.color,
        timestamp: d.timestamp,
        lastSeen: d.lastSeen
    };
}

function getPositionUpdateIssue(raw, current = {}, now = Date.now()) {
    const timestamp = Number(raw.timestamp);
    const lat = Number(raw.lat);
    const lon = Number(raw.lon);
    const accuracy = Number(raw.accuracy);
    const ageMs = now - timestamp;

    if (!Number.isFinite(timestamp) || timestamp <= 0 ||
        ageMs < -POSITION_MAX_FUTURE_SKEW_MS || ageMs > POSITION_MAX_FIX_AGE_MS) {
        return `stale or invalid timestamp (age=${ageMs}ms)`;
    }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        (Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001)) {
        return 'invalid coordinates';
    }
    if (!Number.isFinite(accuracy) || accuracy < 1 || accuracy > POSITION_MAX_ACCURACY_METERS) {
        return `inaccurate fix (${accuracy}m)`;
    }
    const currentTimestamp = Number(current.timestamp || 0);
    if (currentTimestamp > 0 && timestamp < currentTimestamp) {
        return `older than stored position (${timestamp} < ${currentTimestamp})`;
    }
    return null;
}

/**
 * Partial update logic: Only apply fields that are explicitly provided in the 'raw' object.
 * This preserves metadata (name, tokens) during location-only updates.
 */
function applySmartUpdate(old = {}, raw = {}, updateLastSeen = true) {
    const d = { ...old };
    const id = normalizeId(raw.device_id || raw.deviceId);
    if (!id) return null;

    d.device_id = id;
    if (raw.name !== undefined) d.name = raw.name;
    const oldPositionTimestamp = Number(d.timestamp || 0);
    const incomingPositionTimestamp = Number(raw.timestamp || 0);
    const isOlderPosition = oldPositionTimestamp > 0 &&
        incomingPositionTimestamp > 0 &&
        incomingPositionTimestamp < oldPositionTimestamp;
    if (!isOlderPosition && raw.lat !== undefined) d.lat = Number(raw.lat);
    if (!isOlderPosition && raw.lon !== undefined) d.lon = Number(raw.lon);

    // Historical offline points must not roll back the current alarm state.
    const isOfflinePoint = raw.offline !== undefined && robustBool(raw.offline);
    if (!isOfflinePoint) {
        if (raw.alarm_active !== undefined) d.alarm_active = robustBool(raw.alarm_active);
        else if (raw.alarmActive !== undefined) d.alarm_active = robustBool(raw.alarmActive);
    }

    if (raw.is_locked !== undefined) d.is_locked = robustBool(raw.is_locked);
    else if (raw.isLocked !== undefined) d.is_locked = robustBool(raw.isLocked);

    if (raw.is_wifi_locked !== undefined) d.is_wifi_locked = robustBool(raw.is_wifi_locked);
    else if (raw.isWifiLocked !== undefined) d.is_wifi_locked = robustBool(raw.isWifiLocked);

    const snappedLat = raw.snapped_lat ?? raw.snappedLat;
    const snappedLon = raw.snapped_lon ?? raw.snappedLon;
    if (!isOlderPosition && snappedLat !== undefined) d.snapped_lat = Number(snappedLat);
    if (!isOlderPosition && snappedLon !== undefined) d.snapped_lon = Number(snappedLon);
    const lockStateProvided = raw.is_locked !== undefined || raw.isLocked !== undefined ||
        raw.is_wifi_locked !== undefined || raw.isWifiLocked !== undefined;
    if (lockStateProvided && !d.is_locked && !d.is_wifi_locked &&
        snappedLat === undefined && snappedLon === undefined) {
        delete d.snapped_lat;
        delete d.snapped_lon;
    }

    if (raw.is_watched !== undefined) d.is_watched = robustBool(raw.is_watched);
    else if (raw.isWatched !== undefined) d.is_watched = robustBool(raw.isWatched);

    if (raw.offline !== undefined) d.offline = robustBool(raw.offline);

    if (raw.is_awake !== undefined) d.is_awake = robustBool(raw.is_awake);
    else if (raw.isAwake !== undefined) d.is_awake = robustBool(raw.isAwake);

    // Strings
    const fcm = raw.fcm_token ?? raw.fcmToken;
    if (fcm !== undefined) d.fcm_token = fcm;

    const gf = raw.geofence_event ?? raw.geofenceEvent;
    if (gf !== undefined) d.geofence_event = gf;

    const motion = raw.motion_state ?? raw.motionState;
    if (motion !== undefined) d.motion_state = motion;

    if (raw.status !== undefined) d.status = raw.status;

    const watcher = raw.watcher_name ?? raw.watcherName;
    if (watcher !== undefined) d.watcher_name = watcher;

    if (raw.ssid !== undefined) d.ssid = typeof raw.ssid === 'string' ? raw.ssid.trim().slice(0, 128) : '';

    const point = raw.point_id ?? raw.pointId;
    if (point !== undefined) d.point_id = point;

    // Numbers
    if (raw.battery !== undefined) d.battery = Math.round(Number(raw.battery));
    if (raw.speed !== undefined) d.speed = Number(raw.speed);
    if (raw.bearing !== undefined) d.bearing = Number(raw.bearing);
    if (raw.accuracy !== undefined) d.accuracy = Number(raw.accuracy);
    if (raw.sats !== undefined) d.sats = Math.round(Number(raw.sats));
    if (raw.temperature !== undefined) d.temperature = Number(raw.temperature);
    if (raw.color !== undefined) d.color = Math.round(Number(raw.color));
    if (!isOlderPosition && raw.timestamp !== undefined) d.timestamp = incomingPositionTimestamp;

    const vLat = raw.visual_lat ?? raw.visualLat;
    const vLon = raw.visual_lon ?? raw.visualLon;
    if (!isOlderPosition && vLat !== undefined) d.visual_lat = Number(vLat);
    if (!isOlderPosition && vLon !== undefined) d.visual_lon = Number(vLon);

    const coords = raw.intermediate_coords || raw.intermediatePoints;
    if (Array.isArray(coords)) d.intermediate_coords = coords.map(Number);

    if (updateLastSeen) d.lastSeen = Date.now();

    return d;
}

function pushUpdate(device, signal = null) {
    if (device) {
        io.to('tracking').emit('location_update', toClientDevice(device));
    }
    if (signal === 'reload_geofences') io.to('tracking').emit('reload_geofences', true);

    const eventPayload = {
        device_id: device ? device.device_id : "system",
        timestamp: Date.now()
    };

    if (signal === 'reload_geofences') {
        eventPayload.server_response = { reload_geofences: true };
    } else if (device) {
        eventPayload.server_response = { device: device };
    }

    const message = TrackingEventProto.create(eventPayload);
    for (const [sid, call] of grpcStreams) {
        try { if (!call.destroyed) call.write(message); else grpcStreams.delete(sid); }
        catch(e){ grpcStreams.delete(sid); }
    }
}

async function sendFcm(targetId, payload) {
    if (!firebaseReady) return false;
    const dev = devices[targetId];
    if (!dev?.fcm_token) return false;
    try {
        const stringData = Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, String(v ?? '')]));
        await admin.messaging().send({ token: dev.fcm_token, data: stringData, android: { priority: 'high' } });
        return true;
    } catch (e) {
        console.error(`FCM Failed for ${targetId}:`, e.message);
        return false;
    }
}

// --- APP & STORAGE ---
const storage = multer.diskStorage({
    destination: TELEMETRY_DIR,
    filename: (req, file, cb) => {
        const devId = normalizeId(req.headers['x-device-id']) || "unknown";
        cb(null, `telemetry_${devId}_${Date.now()}.bin`);
    }
});
const upload = multer({ storage });

const app = express();
app.use(cors());
app.use(compression());

app.use((req, res, next) => {
    if (req.path === '/' || req.path.startsWith('/socket.io')) return next();
    if ((req.headers['x-api-key'] || "").trim() !== API_KEY) return res.sendStatus(401);
    next();
});

app.get('/v1/devices', (req, res) => res.json(
    Object.values(devices)
        .filter(d => d.lat !== undefined && d.lon !== undefined)
        .map(toClientDevice)
));
app.get('/v1/devices/:id', (req, res) => {
    const id = normalizeId(req.params.id);
    if (id && devices[id]) res.json(toClientDevice(devices[id]));
    else res.sendStatus(404);
});

app.post('/v1/device/register-fcm', bodyParser.json({ limit: '16kb' }), async (req, res) => {
    const rawId = req.body?.deviceId || req.body?.device_id;
    const id = typeof rawId === 'string' ? normalizeId(rawId) : null;
    const senderId = normalizeId(req.headers['x-device-id']);
    const token = typeof req.body?.fcmToken === 'string' ? req.body.fcmToken.trim() : '';
    if (!id || id !== senderId || id.length > 128 || !token || token.length > 8192) {
        return res.status(400).json({ error: 'Valid deviceId and fcmToken are required' });
    }

    const device = devices[id] || { device_id: id };
    device.fcm_token = token;
    devices[id] = device;
    try {
        await fs.writeFile(DATA_FILE, JSON.stringify(devices, null, 2));
    } catch (e) {
        console.error(`Failed to persist FCM registration for ${id}:`, e.message);
        return res.status(500).json({ error: 'FCM registration could not be saved' });
    }
    return res.status(200).json({ status: 'registered' });
});

app.post('/v1/location', bodyParser.raw({ type: 'application/x-protobuf', limit: '1mb' }), bodyParser.json(), async (req, res) => {
    try {
        let raw = req.body;
        if (Buffer.isBuffer(raw)) raw = LocationUpdateProto.toObject(LocationUpdateProto.decode(raw), { defaults: false, longs: Number });
        const id = normalizeId(raw.device_id || raw.deviceId);
        if (!id) return res.sendStatus(400);

        const issue = getPositionUpdateIssue(raw, devices[id]);
        if (issue) {
            console.warn(`Rejected location update for ${id}: ${issue}`);
            return res.status(422).json({ error: `Position rejected: ${issue}` });
        }

        const updated = applySmartUpdate(devices[id] || {}, raw);
        if (updated) {
            devices[id] = updated;
            pushUpdate(updated);
            await saveDevices();
        }
        res.sendStatus(200);
    } catch(e){ res.sendStatus(400); }
});

app.post('/v1/location/batch', bodyParser.raw({ type: 'application/x-protobuf', limit: '5mb' }), async (req, res) => {
    try {
        const decoded = LocationBatchProto.decode(req.body);
        const batch = LocationBatchProto.toObject(decoded, { defaults: false, longs: Number });
        let changed = false;
        if (batch.updates) {
            for (const up of batch.updates) {
                const id = normalizeId(up.device_id);
                if (id) {
                    const updated = applySmartUpdate(devices[id] || {}, up);
                    if (updated) { devices[id] = updated; pushUpdate(updated); changed = true; }
                }
            }
            if (changed) await saveDevices();
        }
        res.sendStatus(200);
    } catch(e){ res.sendStatus(400); }
});

app.post('/v1/devices/:id/alarm', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (!id || !devices[id]) return res.sendStatus(404);

    const active = req.query.active === 'true';
    const changed = devices[id].alarm_active !== active;
    if (changed) {
        devices[id].alarm_active = active;
        pushUpdate(devices[id]);
        await saveDevices();
    }

    // Always deliver stop commands: server state may already be false while a
    // device is still sounding due to a missed push or stale local state.
    const shouldSendCommand = changed || !active;
    if (shouldSendCommand) {
        const delivered = await sendFcm(id, {
            type: active ? 'alarm' : 'stop_alarm',
            deviceId: id,
            message: active ? "Alarm!" : "Stop"
        });
        if (!delivered) return res.status(503).json({ error: "Alarm command could not be delivered to the device" });
    }

    if (changed) {
        const name = devices[id].name || "Gerät";
        const notify = {
            type: active ? 'remote_alarm_start' : 'remote_alarm_stop',
            deviceId: id,
            name,
            title: active ? "ALARM!" : "Alarm beendet",
            message: active ? `${name} hat einen Alarm!` : `Der Alarm von ${name} wurde beendet.`
        };
        const recipients = Object.values(devices).filter(t => t.fcm_token && t.device_id !== id);
        const results = await Promise.all(recipients.map(async target => ({
            deviceId: target.device_id,
            delivered: await sendFcm(target.device_id, notify)
        })));
        results.filter(result => !result.delivered).forEach(result => {
            console.warn(`Remote alarm notification failed for ${result.deviceId}`);
        });
    }
    res.sendStatus(200);
});

app.post('/v1/devices/:id/wakeup', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (id) sendFcm(id, { type: 'wakeup', deviceId: id });
    res.sendStatus(200);
});

app.post('/v1/devices/:id/break-lock', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (!id || !devices[id]) return res.sendStatus(404);

    const commandId = crypto.randomUUID();
    const acknowledgementToken = crypto.randomBytes(32).toString('hex');
    const command = { commandId, acknowledgementToken, createdAt: Date.now(), acknowledged: false };
    pendingBreakLockCommands.set(id, command);
    const delivered = await sendFcm(id, {
        type: 'break_lock',
        deviceId: id,
        commandId,
        acknowledgementToken
    });
    if (!delivered) {
        if (pendingBreakLockCommands.get(id) === command) pendingBreakLockCommands.delete(id);
        console.warn(`Break-lock push delivery failed for ${id}`);
        return res.status(503).json({ commandId, status: 'delivery_failed' });
    }

    res.status(202).json({ commandId, status: 'sent' });
});

app.get('/v1/devices/:id/break-lock/:commandId', (req, res) => {
    const id = normalizeId(req.params.id);
    const command = id ? pendingBreakLockCommands.get(id) : null;
    if (!command || command.commandId !== req.params.commandId) return res.sendStatus(404);
    if (Date.now() - command.createdAt > 5 * 60 * 1000) {
        pendingBreakLockCommands.delete(id);
        return res.sendStatus(410);
    }
    res.status(command.acknowledged ? 200 : 202).json({
        commandId: command.commandId,
        status: command.acknowledged ? 'acknowledged' : 'sent'
    });
});

app.post('/v1/devices/:id/break-lock/ack', bodyParser.json({ limit: '16kb' }), async (req, res) => {
    const id = normalizeId(req.params.id);
    const senderId = normalizeId(req.headers['x-device-id']);
    const command = id ? pendingBreakLockCommands.get(id) : null;
    const receivedToken = req.body?.acknowledgementToken;
    const tokenMatches = typeof receivedToken === 'string' &&
        receivedToken.length === command?.acknowledgementToken.length &&
        crypto.timingSafeEqual(Buffer.from(receivedToken), Buffer.from(command.acknowledgementToken));
    if (!id || senderId !== id || !command ||
        req.body?.commandId !== command.commandId ||
        !tokenMatches) {
        return res.sendStatus(409);
    }
    if (Date.now() - command.createdAt > 5 * 60 * 1000) {
        pendingBreakLockCommands.delete(id);
        return res.sendStatus(410);
    }

    command.acknowledged = true;
    if (devices[id]) {
        devices[id].is_locked = false;
        devices[id].is_wifi_locked = false;
        pushUpdate(devices[id]);
        await saveDevices();
    }
    console.log(`Break-lock acknowledged by ${id} (${command.commandId})`);
    res.sendStatus(200);
});

app.post('/v1/devices/:id/watch', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (!id || !devices[id]) return res.sendStatus(404);
    const watcherId = normalizeId(req.query.watcherId);
    const registeredWatcherName = watcherId ? devices[watcherId]?.name : null;
    const requestedWatcherName = typeof req.query.watcherName === 'string' ? req.query.watcherName.trim() : '';
    devices[id].is_watched = true;
    devices[id].watcher_name = registeredWatcherName?.trim() || requestedWatcherName || "Unbekannter Watcher";
    pushUpdate(devices[id]);
    await sendFcm(id, { type: 'wakeup', deviceId: id, reason: 'watched' });
    await saveDevices();
    res.sendStatus(200);
});

app.post('/v1/devices/:id/request-fresh-fix', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (!id || !devices[id]) return res.sendStatus(404);
    const requestId = typeof req.query.requestId === 'string' ? req.query.requestId.trim().slice(0, 100) : '';
    if (!requestId) return res.status(400).json({ error: 'requestId is required' });
    const sent = await sendFcm(id, { type: 'fresh_fix', deviceId: id, requestId, reason: 'live_watch' });
    if (!sent) return res.status(503).json({ error: 'Fresh GPS fix request could not be delivered' });
    res.sendStatus(202);
});

app.post('/v1/devices/:id/unwatch', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (id && devices[id]) {
        devices[id].is_watched = false;
        devices[id].watcher_name = "";
        pushUpdate(devices[id]);
        await saveDevices();
    }
    res.sendStatus(200);
});

app.post('/v1/telemetry/upload', upload.single('file'), (req, res) => res.sendStatus(200));
app.get('/v1/telemetry/download/:id', async (req, res) => {
    const id = normalizeId(req.params.id);
    const files = await fs.readdir(TELEMETRY_DIR);
    const target = files.filter(f => f.startsWith(`telemetry_${id}_`)).sort().reverse()[0];
    if (target) res.sendFile(path.join(TELEMETRY_DIR, target));
    else res.sendStatus(404);
});
app.post('/v1/devices/:id/request-telemetry', async (req, res) => {
    const id = normalizeId(req.params.id);
    const sent = await sendFcm(id, { type: 'request_telemetry' });
    if (!sent) return res.status(503).json({ error: 'Telemetry request could not be delivered' });
    res.sendStatus(202);
});

app.post('/v1/test/notification', bodyParser.json({ limit: '16kb' }), async (req, res) => {
    const type = typeof req.body?.type === 'string' ? req.body.type : '';
    const targetId = normalizeId(req.body?.targetDeviceId);
    const sourceId = normalizeId(req.body?.sourceDeviceId);
    const allowedTypes = new Set([
        'geofence_event',
        'accident_alert',
        'alarm',
        'stop_alarm',
        'wakeup',
        'proximity_alert'
    ]);

    if (!allowedTypes.has(type)) {
        return res.status(400).json({ error: 'Unsupported notification test type' });
    }
    if (!targetId || !sourceId || !devices[targetId] || !devices[sourceId]) {
        return res.status(404).json({ error: 'Source or target device is not registered' });
    }

    const source = devices[sourceId];
    const payload = {
        type,
        deviceId: targetId,
        name: source.name || 'Testgerät',
        test: 'true'
    };
    if (type === 'geofence_event') {
        payload.zoneName = 'TEST_ZONE';
        payload.action = 'hat ein Test-Ereignis ausgelöst';
    } else if (type === 'proximity_alert') {
        payload.distance = '0';
    } else if (type === 'alarm') {
        payload.message = 'Test-Notfallalarm';
    } else if (type === 'stop_alarm') {
        payload.message = 'Test-Alarm gestoppt';
    }

    const delivered = await sendFcm(targetId, payload);
    if (!delivered) {
        console.warn(`Firebase test delivery failed: type=${type}, source=${sourceId}, target=${targetId}`);
        return res.status(503).json({ error: 'Firebase message was not accepted for delivery', type, targetId });
    }

    console.info(`Firebase test accepted: type=${type}, source=${sourceId}, target=${targetId}`);
    res.status(202).json({ status: 'accepted_by_fcm', type, targetId });
});

// --- CENTRAL TELEMETRY LOGS ---
app.post('/v1/telemetry/logs', bodyParser.json({ limit: '2mb' }), async (req, res) => {
    try {
        const { deviceId, traceId, logs } = req.body || {};
        const id = normalizeId(deviceId);
        const headerId = normalizeId(req.headers['x-device-id']);
        if (!id || id !== headerId || !Array.isArray(logs) || logs.length === 0 || logs.length > 1000) {
            return res.sendStatus(400);
        }
        if (!/^[a-z0-9_-]{1,128}$/.test(id)) return res.sendStatus(400);

        const file = path.join(LOG_DIR, `${id}.jsonl`);
        const lines = logs.map(e => {
            if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
            return JSON.stringify({
                ...e,
                device_id: id,
                received_at: Date.now(),
                trace_id: e.trace_id || traceId || null
            });
        });
        if (lines.some(line => line === null)) return res.sendStatus(400);

        await withLogFileLock(id, () => fs.appendFile(file, lines.join('\n') + '\n'));
        res.sendStatus(200);
    } catch(e) {
        console.error('Log ingest failed:', e.message);
        res.sendStatus(500);
    }
});

app.get('/v1/telemetry/logs', async (req, res) => {
    try {
        const id = normalizeId(req.query.deviceId);
        const parsedLimit = Number.parseInt(req.query.limit, 10);
        if (!id || !/^[a-z0-9_-]{1,128}$/.test(id)) return res.sendStatus(400);

        const parseTimestamp = (value) => {
            if (value === undefined) return null;
            if (typeof value !== 'string' || value.trim() === '') return NaN;
            const numeric = Number(value);
            const timestamp = Number.isFinite(numeric) ? numeric : Date.parse(value);
            return Number.isFinite(timestamp) ? timestamp : NaN;
        };
        const from = parseTimestamp(req.query.from);
        const to = parseTimestamp(req.query.to);
        if (Number.isNaN(from) || Number.isNaN(to) || (from !== null && to !== null && from > to)) {
            return res.status(400).json({ error: 'Invalid time range; use epoch milliseconds or ISO-8601 timestamps.' });
        }
        const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 10000) : 1000;
        const component = typeof req.query.component === 'string' ? req.query.component.trim() : '';
        const event = typeof req.query.event === 'string' ? req.query.event.trim() : '';
        const traceId = typeof req.query.traceId === 'string' ? req.query.traceId.trim() : '';

        const file = path.join(LOG_DIR, `${id}.jsonl`);
        try {
            const content = await fs.readFile(file, 'utf8');
            const matchingLogs = content.split('\n').filter(Boolean)
                .map(line => JSON.parse(line))
                .filter(log => {
                    const timestamp = Number(log.ts);
                    return Number.isFinite(timestamp) &&
                        (from === null || timestamp >= from) &&
                        (to === null || timestamp <= to) &&
                        (!component || log.component === component) &&
                        (!event || log.event === event) &&
                        (!traceId || log.trace_id === traceId);
                });
            const logs = matchingLogs.slice(-limit);
            res.json({
                deviceId: id,
                count: logs.length,
                matchedCount: matchingLogs.length,
                truncated: matchingLogs.length > limit,
                filters: { from, to, component: component || null, event: event || null, traceId: traceId || null },
                logs
            });
        } catch(e) {
            if (e.code === 'ENOENT') return res.json({ deviceId: id, count: 0, matchedCount: 0, truncated: false, logs: [] });
            throw e;
        }
    } catch(e) {
        console.error('Log query failed:', e.message);
        res.sendStatus(500);
    }
});

app.get('/v1/geofences', (req, res) => res.json(Object.values(geofences)));
app.post('/v1/geofences', bodyParser.json(), async (req, res) => {
    const gf = req.body;
    if (gf && gf.id) { geofences[gf.id] = gf; await fs.writeFile(GEOFENCE_FILE, JSON.stringify(geofences, null, 2)); pushUpdate(null, 'reload_geofences'); res.sendStatus(200); }
    else res.sendStatus(400);
});
app.delete('/v1/geofences/:id', async (req, res) => {
    const id = req.params.id;
    if (id && geofences[id]) { delete geofences[id]; await fs.writeFile(GEOFENCE_FILE, JSON.stringify(geofences, null, 2)); pushUpdate(null, 'reload_geofences'); }
    res.sendStatus(200);
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
io.use((socket, next) => {
    const requestKey = (socket.handshake.headers['x-api-key'] || '').trim();
    const deviceId = normalizeId(socket.handshake.headers['x-device-id']);
    if (requestKey !== API_KEY || !deviceId) {
        return next(new Error('Unauthorized Socket.IO connection'));
    }
    socket.data.deviceId = deviceId;
    next();
});
io.on('connection', (socket) => {
    socket.join('tracking');
    console.info(`Socket.IO connected: ${socket.data.deviceId}`);
    socket.on('disconnect', (reason) => {
        console.info(`Socket.IO disconnected: ${socket.data.deviceId} (${reason})`);
    });
});

const grpcServer = new grpc.Server();
grpcServer.addService(trackingProto.TrackingService.service, {
    GetDevices: (call, cb) => {
        const metaKey = call.metadata.get('x-api-key')?.[0];
        const reqKey = call.request?.api_key;
        if (metaKey !== API_KEY && reqKey !== API_KEY) return cb({ code: grpc.status.UNAUTHENTICATED });
        cb(null, { devices: Object.values(devices)
            .filter(d => d.lat !== undefined && d.lon !== undefined)
            .map(d => DeviceLocationProto.create(d)) });
    },
    TrackLocation: (call) => {
        if (call.metadata.get('x-api-key')?.[0] !== API_KEY) {
            call.destroy({ code: grpc.status.UNAUTHENTICATED, details: 'Invalid API key' });
            return;
        }
        const sid = crypto.randomUUID(); grpcStreams.set(sid, call);
        call.on('data', async (ev) => {
        const up = ev.location_update;
        const id = normalizeId(up?.device_id || ev.device_id);
        if (up && id) {
                const issue = getPositionUpdateIssue(up, devices[id]);
                if (issue) {
                    console.warn(`Rejected gRPC location update for ${id}: ${issue}`);
                    return;
                }
                const updated = applySmartUpdate(devices[id] || {}, up);
                if (updated) { devices[id] = updated; pushUpdate(updated); await saveDevices(); }
        } else if (id && devices[id]) {
            call.write(TrackingEventProto.create({
                device_id: id,
                timestamp: Date.now(),
                server_response: { device: devices[id] }
            }));
        }
        });
        call.on('end', () => grpcStreams.delete(sid));
        call.on('error', () => grpcStreams.delete(sid));
    }
});

async function initFirebase() {
    try {
        const envKey = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.firebase_service_account;
        if (envKey) {
            admin.initializeApp({ credential: admin.credential.cert(JSON.parse(envKey)) });
            firebaseReady = true;
            console.log("🔥 Firebase initialized.");
        } else console.warn("⚠️ Firebase Service Account missing.");
    } catch(e){ console.error("❌ Firebase Failed:", e.message); }
}

async function start() {
    try {
        await cleanupTelemetryData();
    } catch (e) {
        console.error('Initial telemetry retention cleanup failed:', e.message);
    }
    const telemetryCleanupTimer = setInterval(() => {
        cleanupTelemetryData().catch(e => console.error('Scheduled telemetry retention cleanup failed:', e.message));
    }, TELEMETRY_CLEANUP_INTERVAL_MS);
    telemetryCleanupTimer.unref();

    try {
        const stored = JSON.parse(await fs.readFile(DATA_FILE, 'utf8'));
        const migrated = {};
        for (const [key, raw] of Object.entries(stored)) {
            const id = normalizeId(raw.device_id || raw.deviceId || key);
            if (!id) continue;
            const normalized = applySmartUpdate({}, raw, false);
            if (normalized) migrated[id] = { ...normalized, lastSeen: raw.lastSeen || Date.now() };
        }
        devices = migrated;
        await saveDevices();
        console.log(`📦 Loaded and migrated ${Object.keys(devices).length} devices.`);
    } catch(e){ devices = {}; }
    try { geofences = JSON.parse(await fs.readFile(GEOFENCE_FILE, 'utf8')); } catch(e){ geofences = {}; }
    await initFirebase();
    server.listen(PORT, () => console.log(`🚀 Port ${PORT}`));
    grpcServer.bindAsync(`0.0.0.0:${GRPC_PORT}`, grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (!err) grpcServer.start();
    });
}
start();
