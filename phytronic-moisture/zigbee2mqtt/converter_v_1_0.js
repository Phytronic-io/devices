/**
 * Zigbee2MQTT external converter — Phytronic Moisture soil sensor (model "Phytronic-Moisture-01").
 *
 * https://github.com/phytronic-io
 *
 * Install: copy this file into data/external_converters/ and restart
 * Zigbee2MQTT (a plain "Reload" in the frontend is not enough — the addon /
 * process itself needs to restart to pick up a new external converter).
 *
 * Tested against zigbee-herdsman-converters 26.x / zigbee-herdsman 10.x.
 *
 * -----------------------------------------------------------------------
 * Entities
 * -----------------------------------------------------------------------
 *   measurement_interval    CONFIRMED value (select). Cluster 0xFC00,
 *                           attribute 0x0000. Only ever updates once the
 *                           device has actually replied to a write.
 *   target_interval_option  TARGET value (read-only). What was last
 *                           requested, shown even before delivery.
 *   interval_sync_status    'Confirmed' | 'Pending'. The transition from
 *                           Pending to Confirmed is the explicit signal
 *                           that the device applied the change.
 *   soil_moisture           Read from cluster 0x0405 (standard Relative
 *                           Humidity Measurement cluster, repurposed by
 *                           the firmware for soil moisture).
 *   battery / temperature   Standard clusters, via modernExtend.
 *
 * -----------------------------------------------------------------------
 * Firmware requirements this converter assumes
 * -----------------------------------------------------------------------
 * The device is a sleepy end device with a short wake window per cycle.
 * For reliable delivery of attribute writes within that window, the
 * firmware should:
 *   - Report itself with MAC capability rxOnWhenIdle = 0, and configure a
 *     short keep_alive / poll interval so the coordinator can flush
 *     buffered commands during the wake window.
 *   - Disable the ZCL Default Response on its own outgoing periodic
 *     reports, so the coordinator doesn't burn part of the wake window
 *     acknowledging them.
 *   - Reply to a Write Attributes request with a real status (SUCCESS /
 *     INVALID_VALUE / etc.) rather than silently dropping it.
 * Without these, writes will still work, just less reliably — they may
 * take more than one wake cycle to land.
 */

const {battery, temperature} = require('zigbee-herdsman-converters/lib/modernExtend');
const exposes = require('zigbee-herdsman-converters/lib/exposes');
const {Zcl} = require('zigbee-herdsman');
const {logger} = require('zigbee-herdsman-converters/lib/logger');

const NS = 'phytronic-soil-sensor';
const e = exposes.presets;
const ea = exposes.access;

const SOIL_CONFIG_CLUSTER = 0xfc00;
const INTERVAL_ATTR = 0x0000;

// Interval option codes, as mapped to seconds by the firmware.
const INTERVAL_CODE_TO_NAME = {
    0: '1_minute',
    1: '5_minutes',
    2: '10_minutes',
    3: '15_minutes',
    4: '30_minutes',
    5: '1_hour',
    6: '2_hours',
    7: '6_hours',
    8: '12_hours',
    9: '24_hours',
};
const INTERVAL_NAME_TO_CODE = Object.fromEntries(
    Object.entries(INTERVAL_CODE_TO_NAME).map(([code, name]) => [name, Number(code)]),
);
const INTERVAL_NAMES = Object.values(INTERVAL_CODE_TO_NAME);

const SOIL_HUMIDITY_CLUSTER = 'msRelativeHumidity'; // standard cluster, matches fine by name
const SOIL_MEASURED_VALUE_ATTR = 'measuredValue';

// Per-device bookkeeping for "a write is currently awaiting confirmation".
// Intentionally in-memory only (not persisted) — it only needs to survive
// until the next successful confirmation or the next Zigbee2MQTT restart.
const pendingWrites = new Map(); // ieeeAddr -> requested interval name

/**
 * Re-reads the real attribute and lets the resulting readResponse publish
 * through fzLocal.interval_report below — this is the single place that
 * ever marks the interval as Confirmed.
 *
 * Deliberately sent WITHOUT `sendWhen: 'active'`. This is only ever called
 * right after we've just proven the device is awake (a write just
 * resolved, or a report just arrived) — queuing the read again would stack
 * a second request behind whatever is already in flight for this device.
 * If the device has in fact gone back to sleep by the time this runs, the
 * read simply fails and the next wake's trigger tries again.
 */
async function confirmFromDevice(entity) {
    try {
        await entity.read(SOIL_CONFIG_CLUSTER, [INTERVAL_ATTR]);
    } catch (err) {
        logger.debug(`confirm re-read failed, will retry on next wake: ${err}`, NS);
    }
}

const fzLocal = {
    interval_report: {
        // Incoming messages on a cluster with no registered name get their
        // `cluster` field stringified (e.g. '64512'); outgoing read()/write()
        // calls accept the numeric form, but matching incoming messages
        // needs the string.
        cluster: String(SOIL_CONFIG_CLUSTER),
        type: ['attributeReport', 'readResponse'],
        convert: (model, msg, publish, options, meta) => {
            const code = msg.data[INTERVAL_ATTR];
            if (code === undefined) return;

            const confirmed = INTERVAL_CODE_TO_NAME[code];
            if (confirmed === undefined) {
                logger.warning(`unknown interval code ${code}`, NS);
                return;
            }

            const stillWaitingFor = pendingWrites.get(meta.device.ieeeAddr);
            if (stillWaitingFor !== undefined && stillWaitingFor !== confirmed) {
                // Late confirmation for a request that's already been
                // superseded (the user picked a second value before the
                // first write actually made it out). The device's real
                // value did change to `confirmed`, so report that — but
                // don't touch target/status, or this would clobber the
                // newer request still in flight.
                return {measurement_interval: confirmed};
            }

            pendingWrites.delete(meta.device.ieeeAddr);
            return {
                measurement_interval: confirmed,
                target_interval_option: confirmed,
                interval_sync_status: 'Confirmed',
            };
        },
    },

    soil_moisture: {
        cluster: SOIL_HUMIDITY_CLUSTER,
        type: ['attributeReport', 'readResponse'],
        convert: (model, msg, publish, options, meta) => {
            const result = {};
            if (msg.data[SOIL_MEASURED_VALUE_ATTR] !== undefined) {
                result.soil_moisture = Math.round(msg.data[SOIL_MEASURED_VALUE_ATTR] / 100);
            }

            // Fallback trigger: if a write is still pending when the device
            // wakes up, confirm it here too, in case the write's own
            // resolution handler (below) hasn't fired yet.
            if (pendingWrites.has(meta.device.ieeeAddr)) {
                confirmFromDevice(msg.endpoint);
            }

            return Object.keys(result).length ? result : undefined;
        },
    },
};

const tzLocal = {
    measurement_interval: {
        key: ['measurement_interval'],
        convertSet: async (entity, key, value, meta) => {
            const code = INTERVAL_NAME_TO_CODE[value];
            if (code === undefined) {
                throw new Error(
                    `Unsupported measurement_interval '${value}', expected one of: ${INTERVAL_NAMES.join(', ')}`,
                );
            }

            pendingWrites.set(meta.device.ieeeAddr, value);

            // Queued for delivery whenever the sleepy device next checks in.
            // We deliberately do NOT await this — we want to publish the
            // Pending state immediately, not once delivery eventually happens.
            entity
                .write(SOIL_CONFIG_CLUSTER, {[INTERVAL_ATTR]: {value: code, type: Zcl.DataType.ENUM8}}, {sendWhen: 'active'})
                .then(() => confirmFromDevice(entity))
                .catch((err) => {
                    logger.warning(`interval write rejected: ${err}`, NS);
                    confirmFromDevice(entity);
                });

            return {
                state: {
                    target_interval_option: value,
                    interval_sync_status: 'Pending',
                },
            };
        },
        convertGet: async (entity) => {
            await entity.read(SOIL_CONFIG_CLUSTER, [INTERVAL_ATTR], {sendWhen: 'active'});
        },
    },
};

// Own small extend so its configure step merges with whatever battery()/
// temperature() contribute, instead of a top-level `definition.configure`
// replacing them outright.
const initialIntervalRead = {
    configure: [
        async (device) => {
            const endpoint = device.getEndpoint(1);
            try {
                await endpoint.read(SOIL_CONFIG_CLUSTER, [INTERVAL_ATTR], {sendWhen: 'active'});
            } catch (err) {
                logger.debug(`initial interval read failed: ${err}`, NS);
            }
        },
    ],
    isModernExtend: true,
};

const definition = {
    zigbeeModel: ['SoilSensor-01'],
    fingerprint: [{modelID: 'SoilSensor-01', manufacturerName: 'MyPlant'}],
    model: 'SoilSensor-01',
    vendor: 'Phytronic Moisture',
    description: 'Soil moisture sensor with configurable measurement interval',
    extend: [battery(), temperature(), initialIntervalRead],
    fromZigbee: [fzLocal.interval_report, fzLocal.soil_moisture],
    toZigbee: [tzLocal.measurement_interval],
    exposes: [
        e.enum('measurement_interval', ea.STATE_SET, INTERVAL_NAMES).withDescription('Confirmed measurement interval'),
        e.enum('target_interval_option', ea.STATE, INTERVAL_NAMES).withDescription('Requested measurement interval'),
        e.enum('interval_sync_status', ea.STATE, ['Confirmed', 'Pending']).withDescription('Whether the requested interval has been applied by the device'),
        e.numeric('soil_moisture', ea.STATE).withUnit('%').withDescription('Soil moisture'),
    ],
};

module.exports = definition;
