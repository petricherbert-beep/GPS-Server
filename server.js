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

const API_KEY = (process.env.API_KEY || "").trim();
if (!API_KEY) {
    console.error("FATAL: API_KEY environment variable is not set. Refusing to start without an API key.");
    process.exit(1);
}
const AERODATABOX_API_KEY = (process.env.AERODATABOX_API_KEY || "").trim();
const ENABLE_TEST_ENDPOINT = process.env.ENABLE_TEST_ENDPOINT === 'true';
const PORT = process.env.PORT || 3000;
const GRPC_PORT = process.env.GRPC_PORT || 50051;
const SERVER_STARTED_AT = Date.now();
const DATA_FILE = path.join(__dirname, 'devices.json');
const DATA_BACKUP_FILE = `${DATA_FILE}.bak`;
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
const lastGeofencePushAt = new Map();
const aircraftRouteCache = new Map();
let telemetryCleanupPromise = null;

// --- PROTOBUF ---
const PROTO_PATH = path.join(__dirname, 'tracking.proto');
const packageDefinition = protoLoader.loadSync(PROTO_PATH, { keepCase: true, longs: Number, enums: String, defaults: false, oneofs: true });
const trackingProto = grpc.loadPackageDefinition(packageDefinition).tracking;
const root = protobuf.parse(await fs.readFile(PROTO_PATH, 'utf8')).root;

const LocationUpdateProto = root.lookupType("tracking.LocationUpdateProto");
const LocationBatchProto = root.lookupType("tracking.LocationBatchProto");
const DeviceLocationProto = root.lookupType("tracking.DeviceLocationProto");
const TrackingResponseProto = root.lookupType("tracking.TrackingResponse");
const BatchTrackingResponseProto = root.lookupType("tracking.BatchTrackingResponse");

// --- HELPERS ---
const RESERVED_DEVICE_IDS = new Set([
    'wakeup-all', 'alarm', 'wakeup', 'break-lock', 'proximity', 'watch', 'unwatch',
    'request-fresh-fix', 'request-telemetry', 'delete-telemetry', 'register-fcm',
    'batch', 'location', 'geofences', 'telemetry', 'test', 'health'
]);
function normalizeId(id) {
    if (!id) return null;
    const normalized = String(id).trim().toLowerCase();
    return normalized && !RESERVED_DEVICE_IDS.has(normalized) ? normalized : null;
}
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

const SAVE_DEBOUNCE_MS = 2000;
let lastSaveOkAt = 0;
let lastSaveError = null;
let scheduledSave = null;
let saveInFlight = null;

async function writeJsonAtomic(file, value) {
    const temporaryFile = `${file}.${process.pid}.tmp`;
    try {
        await fs.writeFile(temporaryFile, JSON.stringify(value, null, 2));
        await fs.rename(temporaryFile, file);
    } finally {
        await fs.unlink(temporaryFile).catch(e => {
            if (e.code !== 'ENOENT') console.error(`Failed to remove temporary file ${temporaryFile}:`, e.message);
        });
    }
}

async function writeDevicesAtomic() {
    const temporaryFile = `${DATA_FILE}.${process.pid}.tmp`;
    try {
        await fs.writeFile(temporaryFile, JSON.stringify(devices, null, 2));
        try {
            await fs.copyFile(DATA_FILE, DATA_BACKUP_FILE);
        } catch (e) {
            if (e.code !== 'ENOENT') throw e;
        }
        await fs.rename(temporaryFile, DATA_FILE);
        lastSaveOkAt = Date.now();
        lastSaveError = null;
        return true;
    } catch (e) {
        lastSaveError = e.message;
        console.error("Failed to save devices:", e.message);
        return false;
    } finally {
        await fs.unlink(temporaryFile).catch(e => {
            if (e.code !== 'ENOENT') console.error("Failed to remove temporary devices file:", e.message);
        });
    }
}

function saveDevices() {
    if (scheduledSave) return scheduledSave.promise;
    let resolveFlush;
    const promise = new Promise(resolve => { resolveFlush = resolve; });
    const delay = Math.max(0, SAVE_DEBOUNCE_MS - (Date.now() - lastSaveOkAt));
    const timer = setTimeout(() => {
        scheduledSave = null;
        void flushSaveDevices().then(resolveFlush);
    }, delay);
    timer.unref();
    scheduledSave = { promise, resolve: resolveFlush, timer };
    return promise;
}

async function flushSaveDevices() {
    if (scheduledSave) {
        clearTimeout(scheduledSave.timer);
        const { resolve } = scheduledSave;
        scheduledSave = null;
        const ok = await flushSaveDevices();
        resolve(ok);
        return ok;
    }
    if (saveInFlight) {
        await saveInFlight;
        if (scheduledSave) return flushSaveDevices();
        return lastSaveError === null;
    }
    saveInFlight = writeDevicesAtomic().finally(() => { saveInFlight = null; });
    const ok = await saveInFlight;
    if (scheduledSave) {
        const retryOk = await flushSaveDevices();
        return ok && retryOk;
    }
    return ok;
}

/**
 * Maps internal snake_case storage to camelCase for Socket.IO clients.
 */
function toClientDevice(d = {}) {
    expireStaleAlarm(d);
    return {
        deviceId: d.device_id || "",
        name: d.name || "",
        lat: Number(d.lat ?? 0),
        lon: Number(d.lon ?? 0),
        battery: d.battery,
        alarmActive: !!d.alarm_active,
        alarmId: d.alarm_id || "",
        alarmReason: d.alarm_reason || "",
        alarmStartedAt: d.alarm_started_at || 0,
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
        seqNr: d.seq_nr || 0,
        accident: !!d.accident,
        intermediateCoords: Array.isArray(d.intermediate_coords) ? d.intermediate_coords : [],
        color: d.color,
        timestamp: d.timestamp,
        lastSeen: d.lastSeen
    };
}

function getPositionRejection(raw, current = {}, now = Date.now()) {
    const timestamp = Number(raw.timestamp);
    const lat = Number(raw.lat);
    const lon = Number(raw.lon);
    const accuracy = Number(raw.accuracy);
    const ageMs = now - timestamp;

    if (!Number.isFinite(timestamp) || timestamp <= 0 ||
        ageMs < -POSITION_MAX_FUTURE_SKEW_MS || ageMs > POSITION_MAX_FIX_AGE_MS) {
        return { reason: 'stale', message: `stale or invalid timestamp (age=${ageMs}ms)` };
    }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        (Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001)) {
        return { reason: 'invalid_coordinates', message: 'invalid coordinates' };
    }
    if (!Number.isFinite(accuracy) || accuracy < 1 || accuracy > POSITION_MAX_ACCURACY_METERS) {
        return { reason: 'accuracy', message: `inaccurate fix (${accuracy}m)` };
    }
    const currentTimestamp = Number(current.timestamp || 0);
    if (currentTimestamp > 0 && timestamp < currentTimestamp) {
        return { reason: 'older', message: `older than stored position (${timestamp} < ${currentTimestamp})` };
    }
    return null;
}

function getPositionUpdateIssue(raw, current = {}, now = Date.now()) {
    const rejection = getPositionRejection(raw, current, now);
    return rejection ? rejection.message : null;
}

const MAX_PROCESSED_POINT_IDS = 500;

function isProcessedPoint(device, pointId) {
    return !!pointId && Array.isArray(device?.processed_point_ids) &&
        device.processed_point_ids.includes(pointId);
}

function rememberProcessedPoint(device, pointId) {
    if (!pointId || !device) return;
    if (!Array.isArray(device.processed_point_ids)) device.processed_point_ids = [];
    if (!device.processed_point_ids.includes(pointId)) {
        device.processed_point_ids.push(pointId);
        while (device.processed_point_ids.length > MAX_PROCESSED_POINT_IDS) {
            device.processed_point_ids.shift();
        }
    }
}

function getBatchPointRejection(raw) {
    const timestamp = Number(raw.timestamp);
    if (raw.timestamp !== undefined && (!Number.isFinite(timestamp) || timestamp <= 0)) {
        return 'invalid_timestamp';
    }
    const hasLat = raw.lat !== undefined;
    const hasLon = raw.lon !== undefined;
    const lat = Number(raw.lat);
    const lon = Number(raw.lon);
    if ((hasLat && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
        (hasLon && (!Number.isFinite(lon) || lon < -180 || lon > 180)) ||
        (hasLat && hasLon && Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001)) {
        return 'invalid_coordinates';
    }
    return null;
}

/**
 * Alarm state machine (server side).
 *
 * A device that missed an alarm-stop (e.g. FCM lost) keeps sounding and its
 * heartbeats carry alarm_active=true again. Without an epoch check that
 * would resurrect a stopped alarm on the server. Rules:
 *  - Activation carrying the exact alarm_id that was last stopped, or a
 *    legacy id-less activation not newer than the last stop, is rejected.
 *  - A new alarm_id (new incident) always wins while inactive; while active
 *    it only supersedes if its started_at is newer than the current one.
 *  - Explicit endpoint calls (fromEndpoint) are user actions and bypass the
 *    echo rejection so legacy clients without alarm_id keep working.
 * Deactivation records alarm_last_stopped_id/at for the echo check.
 * Additionally an active alarm expires lazily when the device has been
 * silent (lastSeen) for ALARM_OFFLINE_EXPIRY_MS, so a device that died
 * mid-alarm does not report "alarm active" forever.
 */
const ALARM_OFFLINE_EXPIRY_MS = 15 * 60 * 1000;

function expireStaleAlarm(d, now = Date.now()) {
    if (!d.alarm_active) return false;
    const lastSeen = Number(d.lastSeen ?? d.timestamp ?? 0);
    if (lastSeen > 0 && now - lastSeen > ALARM_OFFLINE_EXPIRY_MS) {
        d.alarm_active = false;
        if (d.alarm_id) d.alarm_last_stopped_id = d.alarm_id;
        d.alarm_last_stopped_at = now;
        d.alarm_updated_at = now;
        return true;
    }
    return false;
}

function applyAlarmTransition(d, inc, now = Date.now()) {
    const incId = inc.alarmId ? String(inc.alarmId) : null;
    const incStarted = Number(inc.startedAt || 0) > 0 ? Number(inc.startedAt) : 0;
    if (inc.active) {
        if (!d.alarm_active) {
            const stoppedAt = Number(d.alarm_last_stopped_at || 0);
            const stoppedId = d.alarm_last_stopped_id || null;
            const isStoppedEcho = !inc.fromEndpoint && (incId
                ? (stoppedId && incId === stoppedId)
                : (stoppedAt > 0 && incStarted <= stoppedAt));
            if (isStoppedEcho) return { changed: false, rejected: true };
            d.alarm_active = true;
            d.alarm_id = incId || d.alarm_id || `srv_${now}_${Math.random().toString(36).slice(2, 8)}`;
            d.alarm_reason = inc.reason ? String(inc.reason).slice(0, 32) : (d.alarm_reason || 'manual');
            d.alarm_started_at = incStarted || now;
            d.alarm_updated_at = now;
            return { changed: true, rejected: false };
        }
        let changed = false;
        const curStarted = Number(d.alarm_started_at || 0);
        if (incId && d.alarm_id && incId !== d.alarm_id) {
            const candStarted = incStarted || now;
            if (candStarted > curStarted) {
                d.alarm_id = incId;
                d.alarm_started_at = candStarted;
                if (inc.reason) d.alarm_reason = String(inc.reason).slice(0, 32);
                changed = true;
            } else {
                return { changed: false, rejected: true };
            }
        }
        if (!d.alarm_id && incId) { d.alarm_id = incId; changed = true; }
        if (inc.reason && !d.alarm_reason) { d.alarm_reason = String(inc.reason).slice(0, 32); changed = true; }
        if (changed) d.alarm_updated_at = now;
        return { changed, rejected: false };
    }
    const wasActive = !!d.alarm_active;
    const stopId = incId || d.alarm_id || null;
    if (!wasActive && !stopId) return { changed: false, rejected: false };
    d.alarm_active = false;
    if (stopId) {
        d.alarm_id = stopId;
        d.alarm_last_stopped_id = stopId;
    }
    d.alarm_last_stopped_at = now;
    d.alarm_updated_at = now;
    return { changed: wasActive, rejected: false };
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
    expireStaleAlarm(d);
    if (!old.alarm_id && !old.alarm_last_stopped_id) {
        // Startup migration (old = {}): adopt persisted alarm epoch fields.
        for (const k of ['alarm_id', 'alarm_reason', 'alarm_started_at', 'alarm_last_stopped_id', 'alarm_last_stopped_at']) {
            if (raw[k] !== undefined) d[k] = raw[k];
        }
    }
    if (!isOfflinePoint) {
        const alarmActiveRaw = raw.alarm_active ?? raw.alarmActive;
        if (alarmActiveRaw !== undefined) {
            applyAlarmTransition(d, {
                active: robustBool(alarmActiveRaw),
                alarmId: raw.alarm_id ?? raw.alarmId ?? null,
                reason: raw.alarm_reason ?? raw.alarmReason ?? null,
                // Legacy clients send no started_at: fall back to point time.
                startedAt: Number(raw.alarm_started_at ?? raw.alarmStartedAt ?? raw.timestamp ?? 0) || 0
            });
        }
    }

    if (d.seq_nr === undefined && raw.seq_nr !== undefined) d.seq_nr = Number(raw.seq_nr) || 0;
    if (d.lock_updated_at === undefined && raw.lock_updated_at !== undefined) d.lock_updated_at = Number(raw.lock_updated_at) || 0;
    if (d.wifi_lock_updated_at === undefined && raw.wifi_lock_updated_at !== undefined) d.wifi_lock_updated_at = Number(raw.wifi_lock_updated_at) || 0;
    if (!Array.isArray(d.processed_point_ids) && Array.isArray(raw.processed_point_ids)) {
        d.processed_point_ids = raw.processed_point_ids.slice(-MAX_PROCESSED_POINT_IDS);
    }

    const lockProvided = raw.is_locked !== undefined || raw.isLocked !== undefined;
    if (lockProvided) {
        const incomingLock = robustBool(raw.is_locked ?? raw.isLocked);
        const pointTimeForLock = incomingPositionTimestamp > 0 ? incomingPositionTimestamp : Date.now();
        const lastLockChange = Number(d.lock_updated_at || 0);
        const lockIsStale = lastLockChange > 0 && pointTimeForLock < lastLockChange;
        if (!lockIsStale) {
            if (d.is_locked !== incomingLock) d.lock_updated_at = pointTimeForLock;
            d.is_locked = incomingLock;
        }
    }

    const wifiLockProvided = raw.is_wifi_locked !== undefined || raw.isWifiLocked !== undefined;
    if (wifiLockProvided) {
        const incomingWifiLock = robustBool(raw.is_wifi_locked ?? raw.isWifiLocked);
        const pointTimeForWifiLock = incomingPositionTimestamp > 0 ? incomingPositionTimestamp : Date.now();
        const lastWifiLockChange = Number(d.wifi_lock_updated_at || 0);
        const wifiLockIsStale = lastWifiLockChange > 0 && pointTimeForWifiLock < lastWifiLockChange;
        if (!wifiLockIsStale) {
            if (d.is_wifi_locked !== incomingWifiLock) d.wifi_lock_updated_at = pointTimeForWifiLock;
            d.is_wifi_locked = incomingWifiLock;
        }
    }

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
    else if (raw.lat !== undefined && raw.lon !== undefined) d.geofence_event = '';

    const motion = raw.motion_state ?? raw.motionState;
    if (motion !== undefined) d.motion_state = motion;

    if (raw.status !== undefined) d.status = raw.status;

    const watcher = raw.watcher_name ?? raw.watcherName;
    if (watcher !== undefined) d.watcher_name = watcher;

    if (raw.ssid !== undefined) {
        const pointTimeForSsid = incomingPositionTimestamp > 0 ? incomingPositionTimestamp : Date.now();
        const lastSsidChange = Number(d.ssid_updated_at || 0);
        const ssidIsStale = lastSsidChange > 0 && pointTimeForSsid < lastSsidChange;
        if (!ssidIsStale) {
            const nextSsid = typeof raw.ssid === 'string' ? raw.ssid.trim().slice(0, 128) : '';
            // Always bump the confirmation timestamp (not only on change), so an
            // old offline batch point cannot overwrite a newer SSID state.
            d.ssid_updated_at = pointTimeForSsid;
            d.ssid = nextSsid;
        }
    }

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

    if (raw.accident !== undefined) d.accident = robustBool(raw.accident);

    if (updateLastSeen) d.seq_nr = (Number(d.seq_nr || 0)) + 1;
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

    // gRPC-Loader läuft mit keepCase:true und erwartet snake_case-Objekte
    // (fromObject). Kein protobufjs-create() darum wickeln: dessen Root
    // nutzt camelCase-Felder und würde alle Mehrwort-Felder verwerfen.
    for (const [sid, call] of grpcStreams) {
        try { if (!call.destroyed) call.write(eventPayload); else grpcStreams.delete(sid); }
        catch(e){ grpcStreams.delete(sid); }
    }
}

async function sendFcm(targetId, payload) {
    if (!firebaseReady) return false;
    const dev = devices[targetId];
    if (!dev?.fcm_token) return false;
    try {
        const stringData = Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, String(v ?? '')]));
        // Alarm commands are time-critical: a queued "start" must not be
        // delivered after a later "stop" (collapse) or hours late (ttl).
        const isAlarmCmd = payload.type === 'alarm' || payload.type === 'stop_alarm';
        const android = { priority: 'high', ...(isAlarmCmd ? { ttl: 15 * 60 * 1000, collapseKey: `alarm-${targetId}` } : {}) };
        await admin.messaging().send({ token: dev.fcm_token, data: stringData, android });
        return true;
    } catch (e) {
        console.error(`FCM Failed for ${targetId}:`, e.message);
        return false;
    }
}

const GEOFENCE_PUSH_DEDUP_MS = 15 * 1000;
const GEOFENCE_EVENT_MAX_AGE_MS = 5 * 60 * 1000;

function parseGeofenceEvent(rawEvent) {
    if (typeof rawEvent !== 'string') return null;
    const match = rawEvent.trim().match(/^(enter|exit):(.+)$/i);
    if (!match) return null;
    const transition = match[1].toLowerCase();
    const zoneName = match[2].trim();
    if (!zoneName) return null;
    return {
        transition,
        zoneName,
        action: transition === 'enter' ? 'betreten' : 'verlassen'
    };
}

async function notifyGeofenceTransition(device, raw, now = Date.now()) {
    if (!device?.device_id) return;
    if (raw?.offline !== undefined && robustBool(raw.offline)) return;
    const pointTime = Number(raw?.timestamp || 0);
    if (pointTime > 0 && now - pointTime > GEOFENCE_EVENT_MAX_AGE_MS) return;

    const parsed = parseGeofenceEvent(raw?.geofence_event ?? raw?.geofenceEvent);
    if (!parsed) return;

    const dedupKey = `${device.device_id}|${parsed.transition}|${parsed.zoneName.toLowerCase()}`;
    const lastSent = lastGeofencePushAt.get(dedupKey) || 0;
    if (now - lastSent < GEOFENCE_PUSH_DEDUP_MS) return;
    lastGeofencePushAt.set(dedupKey, now);
    if (lastGeofencePushAt.size > 500) {
        for (const [k, ts] of lastGeofencePushAt.entries()) {
            if (now - ts > GEOFENCE_PUSH_DEDUP_MS * 4) lastGeofencePushAt.delete(k);
        }
    }

    const deviceName = (device.name || '').trim() || 'Ein Gerät';
    const payload = {
        type: 'geofence_event',
        deviceId: device.device_id,
        deviceName,
        zoneName: parsed.zoneName,
        transition: parsed.transition,
        action: parsed.action,
        title: `Geofence: ${parsed.zoneName}`,
        message: `${deviceName} hat ${parsed.zoneName} ${parsed.action}`
    };

    const recipients = Object.values(devices).filter(t => t.fcm_token && t.device_id !== device.device_id);
    if (recipients.length === 0) return;

    const results = await Promise.all(recipients.map(async target => ({
        deviceId: target.device_id,
        delivered: await sendFcm(target.device_id, payload)
    })));
    const deliveredCount = results.filter(r => r.delivered).length;
    console.info(`Geofence FCM (${parsed.transition}:${parsed.zoneName} by ${device.device_id}): delivered to ${deliveredCount}/${recipients.length} devices`);
}

async function broadcastGeofenceReload(excludeDeviceId = null) {
    const targets = Object.values(devices).filter(d => d.fcm_token && d.device_id !== excludeDeviceId);
    if (targets.length === 0) return;
    await Promise.allSettled(targets.map(d =>
        sendFcm(d.device_id, { type: 'reload_geofences', deviceId: d.device_id })
    ));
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
    if (req.path === '/' || req.path === '/health' || req.path.startsWith('/socket.io')) return next();
    if ((req.headers['x-api-key'] || "").trim() !== API_KEY) return res.sendStatus(401);
    next();
});

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        uptimeMs: Date.now() - SERVER_STARTED_AT,
        startedAt: SERVER_STARTED_AT,
        testEndpointEnabled: ENABLE_TEST_ENDPOINT,
        devices: Object.keys(devices).length,
        grpcStreams: grpcStreams.size,
        sockets: io.of('/').sockets.size,
        lastSave: {
            ok: lastSaveError === null,
            lastOkAt: lastSaveOkAt || null,
            error: lastSaveError,
            pending: scheduledSave !== null || saveInFlight !== null
        }
    });
});

app.get('/v1/flights/callsign/:callsign', async (req, res) => {
    const callsign = String(req.params.callsign || '').trim().toUpperCase().replace(/\s+/g, '');
    const date = String(req.query.date || '').trim();
    if (!/^[A-Z0-9]{2,10}$/.test(callsign) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ||
        new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
        return res.status(400).json({ error: 'invalid_callsign_or_date' });
    }
    if (!AERODATABOX_API_KEY) {
        return res.status(503).json({ error: 'flight_route_provider_not_configured' });
    }

    const cacheKey = `${callsign}:${date}`;
    const cached = aircraftRouteCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.route ? res.json(cached.route) : res.sendStatus(404);
    }

    try {
        const requestedDate = new Date(`${date}T00:00:00Z`);
        const datesToTry = [-1, 0, 1].map(offset => {
            const candidate = new Date(requestedDate);
            candidate.setUTCDate(candidate.getUTCDate() + offset);
            return candidate.toISOString().slice(0, 10);
        });
        const normalizeCallsign = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

        let flight = null;
        for (const candidateDate of datesToTry) {
            const upstreamUrl = new URL(
                `https://api.aerodatabox.com/flights/CallSign/${encodeURIComponent(callsign)}/${candidateDate}`
            );
            upstreamUrl.searchParams.set('dateLocalRole', 'Both');
            const upstream = await fetch(upstreamUrl, {
                headers: { 'X-Api-Key': AERODATABOX_API_KEY, Accept: 'application/json' },
                signal: AbortSignal.timeout(8000)
            });
            if (upstream.status === 204 || upstream.status === 404) {
                continue;
            }
            if (!upstream.ok) {
                const upstreamMessage = (await upstream.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
                console.error(`AeroDataBox callsign lookup failed with HTTP ${upstream.status}: ${upstreamMessage}`);
                return res.status(502).json({
                    error: 'flight_route_provider_failed',
                    upstreamStatus: upstream.status,
                    upstreamMessage: upstreamMessage || undefined
                });
            }

            const flights = await upstream.json();
            flight = (Array.isArray(flights) ? flights : [])
                .filter(item => !item.callSign || normalizeCallsign(item.callSign) === callsign)
                .find(item => item.departure?.airport && item.arrival?.airport);
            if (flight) break;
        }
        if (!flight) {
            aircraftRouteCache.set(cacheKey, { route: null, expiresAt: Date.now() + 15 * 60 * 1000 });
            return res.sendStatus(404);
        }

        const toAirport = airport => {
            const location = airport.location || {};
            const latitude = Number(location.lat);
            const longitude = Number(location.lon);
            return {
                code: airport.icao || airport.iata || null,
                name: airport.name || null,
                latitude: Number.isFinite(latitude) ? latitude : null,
                longitude: Number.isFinite(longitude) ? longitude : null
            };
        };
        const origin = toAirport(flight.departure.airport);
        const destination = toAirport(flight.arrival.airport);
        const route = {
            originCode: origin.code,
            destinationCode: destination.code,
            originName: origin.name,
            destinationName: destination.name,
            originLatitude: origin.latitude,
            originLongitude: origin.longitude,
            destinationLatitude: destination.latitude,
            destinationLongitude: destination.longitude,
            airlineName: flight.airline?.name || null
        };
        aircraftRouteCache.set(cacheKey, { route, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
        if (aircraftRouteCache.size > 500) {
            const now = Date.now();
            for (const [key, value] of aircraftRouteCache) {
                if (value.expiresAt <= now || aircraftRouteCache.size > 500) aircraftRouteCache.delete(key);
                if (aircraftRouteCache.size <= 400) break;
            }
        }
        return res.json(route);
    } catch (error) {
        console.error('AeroDataBox callsign lookup failed:', error);
        return res.status(502).json({ error: 'flight_route_provider_failed' });
    }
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

const handleRegisterFcm = async (req, res) => {
    const rawId = req.body?.deviceId || req.body?.device_id;
    const id = typeof rawId === 'string' ? normalizeId(rawId) : null;
    const senderId = normalizeId(req.headers['x-device-id'] || req.headers['X-Device-Id']);
    const token = typeof req.body?.fcmToken === 'string' ? req.body.fcmToken.trim() : '';
    if (!id || (senderId && id !== senderId) || id.length > 128 || !token || token.length > 8192) {
        return res.status(400).json({ error: 'Valid deviceId and fcmToken are required' });
    }

    const device = devices[id] || { device_id: id, name: "Gerät", lat: 0.0, lon: 0.0, timestamp: Date.now() };
    device.fcm_token = token;
    devices[id] = device;
    if (!await flushSaveDevices()) {
        return res.status(500).json({ error: 'FCM registration could not be saved' });
    }
    return res.status(200).json({ status: 'registered' });
};

app.post('/v1/device/register-fcm', bodyParser.json({ limit: '16kb' }), handleRegisterFcm);
app.post('/v1/devices/register-fcm', bodyParser.json({ limit: '16kb' }), handleRegisterFcm);

app.post('/v1/location', bodyParser.raw({ type: 'application/x-protobuf', limit: '1mb' }), bodyParser.json(), async (req, res) => {
    try {
        let raw = req.body;
        if (Buffer.isBuffer(raw)) raw = LocationUpdateProto.toObject(LocationUpdateProto.decode(raw), { defaults: false, longs: Number });
        const id = normalizeId(raw.device_id || raw.deviceId);
        if (!id) return res.sendStatus(400);
        const pointId = raw.point_id || raw.pointId || "";

        const existing = devices[id];
        if (existing && isProcessedPoint(existing, pointId)) {
            const duplicateAck = TrackingResponseProto.fromObject({
                device: toClientDevice(existing),
                accepted: true,
                reason: 'duplicate',
                serverNow: Date.now(),
                pointId
            });
            res.set('Content-Type', 'application/x-protobuf');
            return res.status(200).send(Buffer.from(TrackingResponseProto.encode(duplicateAck).finish()));
        }

        const rejection = getPositionRejection(raw, existing || {});
        if (rejection) {
            console.warn(`Rejected location update for ${id}: ${rejection.message}`);
            return res.status(422).json({
                accepted: false,
                reason: rejection.reason,
                error: `Position rejected: ${rejection.message}`,
                serverNow: Date.now(),
                pointId
            });
        }

        const updated = applySmartUpdate(existing || {}, raw);
        if (updated) {
            rememberProcessedPoint(updated, pointId);
            devices[id] = updated;
            pushUpdate(updated);
            await saveDevices();
            await notifyGeofenceTransition(updated, raw);
        }
        const ackDevice = updated || existing;
        if (!ackDevice) return res.sendStatus(400);
        const ack = TrackingResponseProto.fromObject({
            device: toClientDevice(ackDevice),
            accepted: true,
            reason: '',
            serverNow: Date.now(),
            pointId
        });
        res.set('Content-Type', 'application/x-protobuf');
        return res.status(200).send(Buffer.from(TrackingResponseProto.encode(ack).finish()));
    } catch(e){ res.sendStatus(400); }
});

app.post('/v1/location/batch', bodyParser.raw({ type: 'application/x-protobuf', limit: '5mb' }), async (req, res) => {
    try {
        const decoded = LocationBatchProto.decode(req.body);
        const batch = LocationBatchProto.toObject(decoded, { defaults: false, longs: Number });
        const counters = { applied: 0, skippedOlder: 0, invalid: 0, duplicates: 0 };
        const processedPointIds = [];
        const affected = new Map();
        const geofenceCandidates = [];
        const updates = Array.isArray(batch.updates) ? [...batch.updates] : [];
        updates.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
        for (const up of updates) {
            const id = normalizeId(up.device_id || up.deviceId);
            const pointId = up.point_id || up.pointId || "";
            if (!id || getBatchPointRejection(up)) {
                counters.invalid++;
                if (pointId) processedPointIds.push(pointId);
                continue;
            }
            const current = devices[id];
            if (current && isProcessedPoint(current, pointId)) {
                counters.duplicates++;
                if (pointId) processedPointIds.push(pointId);
                continue;
            }
            const pointTime = Number(up.timestamp) || 0;
            const storedTime = Number(current?.timestamp || 0);
            if (pointTime > 0 && storedTime > 0 && pointTime < storedTime) counters.skippedOlder++;
            else counters.applied++;
            const updated = applySmartUpdate(current || {}, up);
            if (updated) {
                rememberProcessedPoint(updated, pointId);
                devices[id] = updated;
                affected.set(id, updated);
                if (parseGeofenceEvent(up.geofence_event ?? up.geofenceEvent)) {
                    geofenceCandidates.push({ device: updated, raw: up });
                }
                if (pointId) processedPointIds.push(pointId);
            }
        }
        for (const device of affected.values()) pushUpdate(device);
        if (affected.size > 0) await saveDevices();
        for (const candidate of geofenceCandidates) {
            await notifyGeofenceTransition(candidate.device, candidate.raw);
        }
        const response = BatchTrackingResponseProto.fromObject({
            applied: counters.applied,
            skippedOlder: counters.skippedOlder,
            invalid: counters.invalid,
            duplicates: counters.duplicates,
            processedPointIds
        });
        res.set('Content-Type', 'application/x-protobuf');
        return res.status(200).send(Buffer.from(BatchTrackingResponseProto.encode(response).finish()));
    } catch(e){ res.sendStatus(400); }
});

app.post('/v1/devices/wakeup-all', async (req, res) => {
    const targets = Object.values(devices).filter(d => d.fcm_token);
    const results = await Promise.all(targets.map(d =>
        sendFcm(d.device_id, { type: 'wakeup', deviceId: d.device_id })
    ));
    const delivered = results.filter(Boolean).length;
    console.info(`Wakeup-all: delivered to ${delivered}/${targets.length} devices`);
    res.json({ delivered, attempted: targets.length });
});

app.post('/v1/devices/:id/alarm', async (req, res) => {
    const id = normalizeId(req.params.id);
    if (!id) return res.sendStatus(400);

    // Auto-create minimal device entry if device is not in memory yet (e.g. after server restart)
    if (!devices[id]) {
        devices[id] = { device_id: id, name: "Gerät", lat: 0.0, lon: 0.0, alarm_active: false, timestamp: Date.now() };
    }

    const active = req.query.active === 'true';
    expireStaleAlarm(devices[id]);
    const { changed, rejected } = applyAlarmTransition(devices[id], {
        active,
        alarmId: req.query.alarmId || null,
        reason: req.query.reason || null,
        startedAt: Number(req.query.startedAt || 0) || 0,
        fromEndpoint: true
    });
    if (changed) {
        pushUpdate(devices[id]);
        await saveDevices();
    }
    if (active && rejected) {
        return res.status(200).json({ accepted: false, reason: 'stale_alarm' });
    }

    // Always deliver stop commands: server state may already be false while a
    // device is still sounding due to a missed push or stale local state.
    const shouldSendCommand = changed || !active;
    if (shouldSendCommand) {
        const delivered = await sendFcm(id, {
            type: active ? 'alarm' : 'stop_alarm',
            deviceId: id,
            alarmId: devices[id].alarm_id || '',
            reason: devices[id].alarm_reason || '',
            startedAt: String(devices[id].alarm_started_at || 0),
            message: active ? "Alarm!" : "Stop"
        });
        if (!delivered) return res.status(503).json({ error: "Alarm command could not be delivered to the device" });
    }

    if (changed) {
        const name = devices[id].name || "Gerät";
        const notify = {
            type: active ? 'remote_alarm_start' : 'remote_alarm_stop',
            deviceId: id,
            alarmId: devices[id].alarm_id || '',
            reason: devices[id].alarm_reason || '',
            startedAt: String(devices[id].alarm_started_at || 0),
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
    if (!id) return res.sendStatus(400);
    const delivered = await sendFcm(id, { type: 'wakeup', deviceId: id });
    if (!delivered) return res.status(503).json({ error: 'Wakeup could not be delivered to the device' });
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
        devices[id].ssid = '';
        devices[id].ssid_updated_at = Date.now();
        delete devices[id].snapped_lat;
        delete devices[id].snapped_lon;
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
    await sendFcm(id, { type: 'being_watched', deviceId: id, isWatched: 'true', watcherName: devices[id].watcher_name });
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
        await sendFcm(id, { type: 'being_watched', deviceId: id, isWatched: 'false' });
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

// Always registered so clients get a precise JSON error instead of an
// opaque Express 404 when tests are disabled (route still sits behind the
// API-key middleware above, and stays inert unless explicitly enabled).
app.post('/v1/test/notification', bodyParser.json({ limit: '16kb' }), async (req, res) => {
    if (!ENABLE_TEST_ENDPOINT) {
        return res.status(503).json({ error: 'test_endpoint_disabled' });
    }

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
        // Same shape as notifyGeofenceTransition so tests exercise the real handler path.
        payload.zoneName = 'TEST_ZONE';
        payload.transition = 'enter';
        payload.action = 'betreten';
        payload.title = 'Geofence: TEST_ZONE';
        payload.message = `${source.name || 'Testgerät'} hat TEST_ZONE betreten (Test)`;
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
    const senderId = normalizeId(req.headers['x-device-id'] || req.headers['X-Device-Id']);
    if (gf && gf.id) {
        geofences[gf.id] = gf;
        await writeJsonAtomic(GEOFENCE_FILE, geofences);
        pushUpdate(null, 'reload_geofences');
        void broadcastGeofenceReload(senderId);
        res.sendStatus(200);
    } else {
        res.sendStatus(400);
    }
});
app.delete('/v1/geofences/:id', async (req, res) => {
    const id = req.params.id;
    const senderId = normalizeId(req.headers['x-device-id'] || req.headers['X-Device-Id']);
    if (id && geofences[id]) {
        delete geofences[id];
        await writeJsonAtomic(GEOFENCE_FILE, geofences);
        pushUpdate(null, 'reload_geofences');
        void broadcastGeofenceReload(senderId);
    }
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
            .filter(d => d.lat !== undefined && d.lon !== undefined) });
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
                if (isProcessedPoint(devices[id], up.point_id || up.pointId || "")) return;
                const issue = getPositionUpdateIssue(up, devices[id]);
                if (issue) {
                    console.warn(`Rejected gRPC location update for ${id}: ${issue}`);
                    return;
                }
                const updated = applySmartUpdate(devices[id] || {}, up);
                if (updated) {
                    rememberProcessedPoint(updated, up.point_id || up.pointId || "");
                    devices[id] = updated; pushUpdate(updated); await saveDevices();
                    await notifyGeofenceTransition(updated, up);
                }
        } else if (id && devices[id]) {
            call.write({
                device_id: id,
                timestamp: Date.now(),
                server_response: { device: devices[id] }
            });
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
        let stored;
        try {
            stored = JSON.parse(await fs.readFile(DATA_FILE, 'utf8'));
            if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
                throw new Error('devices.json does not contain a JSON object');
            }
        } catch (mainError) {
            try {
                stored = JSON.parse(await fs.readFile(DATA_BACKUP_FILE, 'utf8'));
                if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
                    throw new Error('devices.json.bak does not contain a JSON object');
                }
                console.error(`CRITICAL: Loading ${DATA_FILE} failed (${mainError.message}); recovered ${Object.keys(stored).length} devices from ${DATA_BACKUP_FILE}.`);
            } catch (backupError) {
                if (mainError.code === 'ENOENT' && backupError.code === 'ENOENT') {
                    console.warn(`No devices file found at ${DATA_FILE}; starting with an empty device store.`);
                    stored = {};
                } else {
                    console.error(`FATAL: Neither ${DATA_FILE} (${mainError.message}) nor ${DATA_BACKUP_FILE} (${backupError.message}) could be loaded. Refusing to start with an empty device store.`);
                    process.exit(1);
                }
            }
        }
        const migrated = {};
        for (const [key, raw] of Object.entries(stored)) {
            const id = normalizeId(raw.device_id || raw.deviceId || key);
            if (!id) continue;
            const normalized = applySmartUpdate({}, raw, false);
            if (normalized) migrated[id] = { ...normalized, lastSeen: raw.lastSeen || Date.now() };
        }
        devices = migrated;
        await flushSaveDevices();
        console.log(`📦 Loaded and migrated ${Object.keys(devices).length} devices.`);
    } catch(e){
        console.error("FATAL: Failed to load devices:", e);
        process.exit(1);
    }
    try { geofences = JSON.parse(await fs.readFile(GEOFENCE_FILE, 'utf8')); } catch(e){ geofences = {}; }
    await initFirebase();
    server.listen(PORT, () => console.log(`🚀 Port ${PORT}`));
    grpcServer.bindAsync(`0.0.0.0:${GRPC_PORT}`, grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (!err) grpcServer.start();
    });
}

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`${signal} received, flushing pending device save...`);
    await flushSaveDevices();
    server.close();
    grpcServer.tryShutdown(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000);
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

start();
