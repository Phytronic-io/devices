# Phytronic Moisture — Zigbee2MQTT external converter

Zigbee2MQTT external converter for the Phytronic Moisture soil sensor
(`Phytronic-Moisture-01`), adding support for a custom measurement-interval
setting that Zigbee2MQTT don't know about out of the box.

[Читать на русском](README.ru.md)

## What this adds

The sensor exposes a private Zigbee cluster (`0xFC00`) that lets you
choose how often it wakes up and measures. This converter exposes that
as three linked entities, so you can always tell what's set, what's
requested, and whether it's actually taken effect yet:

| Entity                   | Type          | Meaning                                                              |
|---------------------------|---------------|------------------------------------------------------------------------|
| `measurement_interval`    | select, r/w   | The **confirmed** interval — only updates once the device has replied |
| `target_interval_option`  | sensor        | The interval you last **requested**, shown immediately                |
| `interval_sync_status`    | sensor        | `Pending` while waiting on the device, `Confirmed` once applied        |
| `soil_moisture`           | sensor        | Soil moisture, %                                                       |
| `battery`                 | sensor        | Battery percentage (standard)                                          |
| `temperature`             | sensor        | Enclosure temperature (standard)                                       |

Available `measurement_interval` / `target_interval_option` values:
`1_minute`, `5_minutes`, `10_minutes`, `15_minutes`, `30_minutes`,
`1_hour`, `2_hours`, `6_hours`, `12_hours`, `24_hours`.

## Installation

1. Download [`converters/phytronic-soil-sensor.js`](converters/phytronic-soil-sensor.js).
2. Copy it into your Zigbee2MQTT `data/external_converters/` folder
   (create the folder if it doesn't exist yet).
3. Restart Zigbee2MQTT — the addon/process itself, not just a "Reload" in
   the frontend.
4. Pair the sensor as usual, or re-pair it if it was already added before
   installing the converter.

No `configuration.yaml` changes are needed; files placed in
`data/external_converters/` are picked up automatically.

## Why the interval doesn't just "write and done"

The sensor is a battery-powered sleepy end device: its radio is off most
of the time and only wakes briefly on a timer. A plain select entity that
optimistically shows your choice as applied the moment you pick it would
be misleading — the write might sit queued for a while before the device
actually wakes up to receive it. This converter instead:

- shows your pick instantly as the **target**, with status `Pending`;
- queues the actual write for delivery on the device's next wake
  (`sendWhen: 'active'`, handled by `zigbee-herdsman`'s own request
  queue — no custom retry loop needed);
- flips `measurement_interval` to the new value and `interval_sync_status`
  to `Confirmed` only once the device has actually replied.

## Firmware requirements for reliable delivery

This converter will work with any firmware that implements cluster
`0xFC00` / attribute `0x0000` (`ENUM8`, codes 0–9 as listed above,
read/write). For **reliable** delivery within one wake cycle specifically,
the firmware should additionally:

- Report MAC capability `rxOnWhenIdle = 0` and configure a short
  `keep_alive` / poll interval, so the coordinator can flush buffered
  commands while the device is actually listening.
- Disable the ZCL Default Response on its own outgoing periodic reports
  (humidity/temperature/battery), so the coordinator doesn't spend part
  of the wake window acknowledging them.
- Reply to a Write Attributes request with a real ZCL status
  (`SUCCESS` / `INVALID_VALUE` / etc.) instead of silently dropping it.

Without these, interval changes still work, they may just take more than
one wake cycle to land.

## Troubleshooting

- **Nothing happens when I change the interval**: check the Zigbee2MQTT
  log at `debug` level. If you see "No converter available for ... with
  cluster '64512'", the converter isn't loaded — confirm the file is in
  `data/external_converters/` and that you restarted the whole process,
  not just reloaded the frontend.
- **`interval_sync_status` stays `Pending`**: this is normal for a little
  while after a sleepy device's wake cycle — it should resolve on the
  following report. If it never resolves, enable `debug` logging and look
  for `MAC_NO_ACK` errors surrounding the device's own periodic reports;
  that usually points to the wake-window issue described above rather
  than a converter bug.
