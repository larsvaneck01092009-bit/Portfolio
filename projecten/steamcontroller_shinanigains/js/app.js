const connectButton = document.querySelector("#connectButton");
const testButton = document.querySelector("#testButton");
const stopMotors = document.querySelector("#stopMotors");
const statusElement = document.querySelector("#status");
const deviceInfo = document.querySelector("#deviceInfo");
const driveButtons = [...document.querySelectorAll("[data-direction]")];

const VENDOR_ID = 0x28DE;
const TRITON_PIDS = [0x1302, 0x1303, 0x1304, 0x1305];
const LEGACY_PIDS = [0x1102, 0x1142];
const TRITON_HAPTIC_REPORT = 0x83;
const LEGACY_RUMBLE_REPORT = 0x8F;
const LEGACY_TRACKPAD_STOP_REPORT = 0x81;
const PULSE_FREQUENCY = 70;

let devices = [];
let activeDirection = null;
let pulseTimer = null;
let emergencyStopped = false;
const activeChannels = new Map();

function isValveController(device) {
  return device.vendorId === VENDOR_ID &&
    [...TRITON_PIDS, ...LEGACY_PIDS].includes(device.productId);
}

function isUsableInterface(device) {
  return isValveController(device) &&
    device.collections.some(collection =>
      collection.usagePage === 0xFF00 &&
      collection.usage !== 0x0002
    );
}

function updateDisplay() {
  deviceInfo.textContent = JSON.stringify(
    devices.map(device => ({
      productName: device.productName,
      vendorId: `0x${device.vendorId.toString(16)}`,
      productId: `0x${device.productId.toString(16)}`,
      opened: device.opened,
      collections: device.collections.map(collection => ({
        usagePage: `0x${collection.usagePage.toString(16)}`,
        usage: `0x${collection.usage.toString(16)}`
      }))
    })),
    null,
    2
  );
}

async function openDevices() {
  const permitted = await navigator.hid.getDevices();
  const interfaces = permitted.filter(isUsableInterface);

  if (interfaces.length === 0) {
    devices = [];
    throw new Error("No usable Steam Controller interface found.");
  }

  devices = interfaces;

  for (const device of devices) {
    if (!device.opened) {
      await device.open();
    }
  }

  updateDisplay();
  return true;
}

connectButton.addEventListener("click", async () => {
  try {
    if (!navigator.hid) {
      throw new Error("WebHID is not supported. Use Chrome or Edge over HTTPS or localhost.");
    }

    statusElement.textContent = "Requesting controller access...";

    const selected = await navigator.hid.requestDevice({
      filters: [{ vendorId: VENDOR_ID }]
    });

    if (selected.length === 0) {
      statusElement.textContent = "No controller selected.";
      return;
    }

    await openDevices();
    emergencyStopped = false;
    testButton.disabled = false;
    stopMotors.disabled = false;
    driveButtons.forEach(button => button.disabled = false);

    statusElement.textContent =
      `Connected to ${devices.length} Steam Controller interface${devices.length === 1 ? "" : "s"}.`;
  } catch (error) {
    statusElement.textContent = `Error: ${error.message}`;
    console.error(error);
  }
});

function fitReport(device, reportId, bytes) {
  for (const collection of device.collections) {
    for (const report of collection.outputReports || []) {
      if (report.reportId === reportId) {
        const bitLength = (report.items || []).reduce(
          (total, item) => total + item.reportSize * item.reportCount,
          0
        );
        const byteLength = bitLength / 8;

        if (byteLength > bytes.length) {
          return new Uint8Array([
            ...bytes,
            ...new Array(byteLength - bytes.length).fill(0)
          ]);
        }
      }
    }
  }

  return bytes;
}

function tritonPacket(channel, frequency) {
  const mappedChannel = channel === 0 ? 4 : 3;
  const gainByte = (200 - 128) & 0xFF;
  const packet = new Uint8Array(9);
  packet[0] = mappedChannel;
  packet[1] = gainByte;
  packet[2] = frequency & 0xFF;
  packet[3] = (frequency >> 8) & 0xFF;
  packet[4] = 0xFF;
  packet[5] = 0x7F;
  return packet;
}

function legacyPacket(channel, frequency) {
  const periodTicks = Math.floor(495483 / frequency);
  const packet = new Uint8Array(63);
  packet[1] = channel;
  packet[2] = periodTicks & 0xFF;
  packet[3] = (periodTicks >> 8) & 0xFF;
  packet[4] = periodTicks & 0xFF;
  packet[5] = (periodTicks >> 8) & 0xFF;
  packet[6] = 0xFF;
  packet[7] = 0x7F;
  return packet;
}

async function sendPulse(channel, frequency) {
  if (emergencyStopped) return;

  await Promise.all(devices.map(async device => {
    if (!device.opened) return;

    if (TRITON_PIDS.includes(device.productId)) {
      await device.sendReport(
        TRITON_HAPTIC_REPORT,
        fitReport(device, TRITON_HAPTIC_REPORT, tritonPacket(channel, frequency))
      ).catch(error => console.error("Triton haptic error:", error));
    }

    if (LEGACY_PIDS.includes(device.productId)) {
      await device.sendReport(
        LEGACY_RUMBLE_REPORT,
        fitReport(device, LEGACY_RUMBLE_REPORT, legacyPacket(channel, frequency))
      ).catch(error => console.error("Legacy haptic error:", error));
    }
  }));
}

async function sendStop(channel) {
  activeChannels.delete(channel);

  await Promise.all(devices.map(async device => {
    if (!device.opened) return;

    if (TRITON_PIDS.includes(device.productId)) {
      const stopPacket = new Uint8Array(9);
      stopPacket[0] = channel === 0 ? 4 : 3;
      await device.sendReport(
        TRITON_HAPTIC_REPORT,
        fitReport(device, TRITON_HAPTIC_REPORT, stopPacket)
      ).catch(() => {});
    }

    if (LEGACY_PIDS.includes(device.productId)) {
      const stopPacket = new Uint8Array(63);
      stopPacket[1] = channel;
      stopPacket[7] = 0x80;
      await device.sendReport(
        LEGACY_RUMBLE_REPORT,
        fitReport(device, LEGACY_RUMBLE_REPORT, stopPacket)
      ).catch(() => {});
      await device.sendReport(
        LEGACY_TRACKPAD_STOP_REPORT,
        fitReport(device, LEGACY_TRACKPAD_STOP_REPORT, new Uint8Array(7).fill(0))
      ).catch(() => {});
    }
  }));
}

function ensurePulseLoop() {
  if (pulseTimer) return;

  pulseTimer = setInterval(() => {
    if (emergencyStopped || activeChannels.size === 0) return;
    activeChannels.forEach((frequency, channel) => {
      void sendPulse(channel, frequency);
    });
  }, 50);
}

async function startDirection(direction) {
  if (devices.length === 0 || emergencyStopped) return;

  activeDirection = direction;
  statusElement.textContent = `Driving ${direction.toLowerCase()}...`;

  if (direction === "FORWARD") {
    activeChannels.set(0, PULSE_FREQUENCY);
    activeChannels.set(1, PULSE_FREQUENCY);
  } else if (direction === "LEFT") {
    activeChannels.set(0, PULSE_FREQUENCY);
    activeChannels.delete(1);
  } else {
    activeChannels.set(1, PULSE_FREQUENCY);
    activeChannels.delete(0);
  }

  ensurePulseLoop();
  activeChannels.forEach((frequency, channel) => {
    void sendPulse(channel, frequency);
  });
}

async function stopDirection(direction) {
  if (activeDirection !== direction) return;

  activeDirection = null;
  activeChannels.clear();
  await stopAll();

  if (devices.length > 0) {
    statusElement.textContent = "Controller connected. Ready.";
  }
}

async function stopAll() {
  if (pulseTimer) {
    clearInterval(pulseTimer);
    pulseTimer = null;
  }

  activeChannels.clear();
  activeDirection = null;

  await Promise.all([
    sendStop(0),
    sendStop(1)
  ]);
}

stopMotors.addEventListener("click", async () => {
  if (!emergencyStopped) {
    emergencyStopped = true;
    await stopAll();
    stopMotors.textContent = "Release emergency stop";
    statusElement.textContent = "Emergency stop active.";
  } else {
    emergencyStopped = false;
    stopMotors.textContent = "Emergency stop";
    statusElement.textContent = "Emergency stop released.";
  }
});

testButton.addEventListener("click", async () => {
  if (devices.length === 0 || emergencyStopped) return;

  emergencyStopped = false;
  activeChannels.set(0, PULSE_FREQUENCY);
  activeChannels.set(1, PULSE_FREQUENCY);
  ensurePulseLoop();
  await Promise.all([
    sendPulse(0, PULSE_FREQUENCY),
    sendPulse(1, PULSE_FREQUENCY)
  ]);

  setTimeout(() => {
    void stopAll();
  }, 1000);
});

for (const button of driveButtons) {
  const direction = button.dataset.direction;

  button.addEventListener("pointerdown", event => {
    event.preventDefault();
    if (emergencyStopped) return;
    emergencyStopped = false;
    void startDirection(direction);
  });

  button.addEventListener("pointerup", () => {
    void stopDirection(direction);
  });

  button.addEventListener("pointerleave", () => {
    void stopDirection(direction);
  });
}

const keyDirections = {
  w: "FORWARD",
  i: "FORWARD",
  a: "LEFT",
  j: "LEFT",
  d: "RIGHT",
  l: "RIGHT"
};

window.addEventListener("keydown", event => {
  if (event.repeat) return;
  const direction = keyDirections[event.key.toLowerCase()];
  if (!direction) return;
  if (emergencyStopped) return;
  emergencyStopped = false;
  void startDirection(direction);
});

window.addEventListener("keyup", event => {
  const direction = keyDirections[event.key.toLowerCase()];
  if (direction) void stopDirection(direction);
});

window.addEventListener("beforeunload", () => {
  void stopAll();
});
