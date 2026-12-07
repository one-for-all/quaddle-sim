// The physics engine and the robot are wasm (~8 MB), so they are imported
// only here, and dynamically, in initSimulator. A static import makes this
// module wait for the wasm, and with it every module that imports this one --
// index.ts, which wires the page's buttons -- so the buttons were on screen
// and did nothing until the download finished. Nothing else may import
// quaddle-sim or gorilla-physics-ui other than as types or dynamically.
import type { InterfaceHybrid } from "quaddle-sim";
import type { Simulator } from "gorilla-physics-ui";
import type { SimulatorHybrid } from "chimpanzee-ui";

let _simulator: Simulator | null = null;
let setReady!: (sim: Simulator) => void;
// Resolves once the simulator has loaded: a compile can finish before it has
export const simulatorReady = new Promise<Simulator>(
  (resolve) => (setReady = resolve),
);
let powerOnPose: () => Float64Array | number[] = () => [];

export const cameraPosition = {
  eye: { x: 0.0, y: -0.75, z: 0.2 },
  target: { x: 0.0, y: -0.15, z: 0.0 },
};

export async function initSimulator() {
  const [{ createQuaddle, quaddlePowerOnPose }, { Simulator }] =
    await Promise.all([import("quaddle-sim"), import("gorilla-physics-ui")]);
  powerOnPose = quaddlePowerOnPose;
  let interfaceSimulator = null;
  let showGrid = true;
  let simulator = new Simulator(interfaceSimulator, showGrid);
  simulator.showHalfspaces = false;

  createQuaddle().then((state) => {
    simulator.addHybrid(state);
    simulator.updateHybrid();

    simulator.graphics.lookAt(cameraPosition);

    simulator.run(30, 0);

    setSimulator(simulator);

    showRealtimeRate(simulator, state);

    const loadingUI = document.getElementById("loading");
    if (loadingUI) {
      loadingUI.remove();
    }
  });
}

// `Simulator.realtimeRatio` is recomputed once per smoothing window inside the
// run loop, so it is polled rather than pushed -- twice a second, which is slow
// enough to read and fast enough to show a motion dragging the loop down.
//
// The rate says the scene is behind; the breakdown under it says what is
// holding it up. That is a click away rather than always on: it is the answer
// to a question most sessions never ask, and open it covers the movement
// buttons it hangs over. `hybrid.profile_take` accumulates whether or not
// anyone is looking, so opening it mid-run needs nothing switched on first.
function showRealtimeRate(simulator: Simulator, hybrid: InterfaceHybrid) {
  const rate = document.getElementById("realtimeRatio");
  const value = document.getElementById("realtime-value");
  const profile = document.getElementById("realtime-profile");
  if (!rate || !value || !profile) {
    return;
  }

  const labels = hybrid.profile_labels().split(",");
  let lastPoll = performance.now();

  rate.addEventListener("click", () => {
    profile.hidden = !profile.hidden;
    // Whatever piled up while it was closed describes a window the user did not
    // ask about, and would land on screen as the first reading.
    hybrid.profile_take();
    lastPoll = performance.now();
  });

  setInterval(() => {
    value.textContent = `realtime rate: ${simulator.realtimeRatio.toFixed(2)}`;

    // Reading resets the accumulation, so this has to run every tick whether or
    // not the panel is up -- otherwise the first reading after it opens covers
    // however long it was shut.
    const taken = hybrid.profile_take();
    const now = performance.now();
    const wall = now - lastPoll;
    lastPoll = now;
    if (profile.hidden) {
      return;
    }

    const steps = taken[0];
    const phases = Array.from(taken.slice(1));
    if (steps === 0 || wall <= 0) {
      profile.textContent = "not stepping";
      return;
    }

    // Two numbers per phase, because they answer different questions: the share
    // of the wall clock is what identifies the bottleneck, and the cost per
    // step is what a change to that phase moves. Sorted, since the first line is
    // the answer.
    const order = phases
      .map((ms, i) => ({ name: labels[i] ?? `phase ${i}`, ms }))
      .sort((a, b) => b.ms - a.ms);
    const total = phases.reduce((sum, ms) => sum + ms, 0);
    const lines = order.map(
      ({ name, ms }) =>
        `${name.padEnd(12)}${((100 * ms) / wall).toFixed(0).padStart(3)}% ` +
        `${((1000 * ms) / steps).toFixed(0).padStart(5)} us`,
    );
    profile.textContent = [
      `${(steps / (wall / 1000)).toFixed(0)} steps/s, ` +
        `${((100 * total) / wall).toFixed(0)}% of wall in step`,
      ...lines,
    ].join("\n");
  }, 500);
}

function setSimulator(sim: Simulator) {
  _simulator = sim;
  setReady(sim);
  // A test hook, used by nothing on the page: the end-to-end tests (www/tests)
  // read the robot's joint angles through it, to see a sketch move the legs
  (window as any).quaddleTestSimulator = sim;
}

// Same pose the robot spawns in, see power_on_joint_qs in builder.rs
export function setPowerOnPose(hybrid: SimulatorHybrid) {
  const pose = powerOnPose();
  for (let i = 0; i < pose.length; i += 2) {
    hybrid.set_joint_q?.(pose[i], pose[i + 1]);
  }
}

export function getSimulator(): Simulator | null {
  return _simulator;
}
